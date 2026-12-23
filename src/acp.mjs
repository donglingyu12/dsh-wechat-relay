import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { Writable, Readable } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk';
import { modelChoices } from './text.mjs';

function deferred() {
  let settled = false;
  let resolvePromise;
  let rejectPromise;
  const promise = new Promise((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return {
    promise,
    resolve(value) { if (!settled) { settled = true; resolvePromise(value); } },
    reject(error) { if (!settled) { settled = true; rejectPromise(error); } },
    get settled() { return settled; },
  };
}

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function userError(message) {
  const err = new Error(message);
  err.userVisible = true;
  err.code = 'RELAY_CONFIG_ERROR';
  return err;
}

/**
 * One DSH ACP connection = one child process: <dshNode> <dshBin> --profile <acpProfile>.
 *
 * The connection implements the small part of Agent Client Protocol that the
 * relay needs: session/new, session/resume, session/prompt,
 * session/set_config_option, permission requests, and session/update streaming.
 */
export class DshAcpConnection {
  static async launch(options) {
    const connection = new DshAcpConnection(options);
    await connection._start();
    return connection;
  }

  constructor({
    dshNode, dshBin, acpProfile, dshHome, sessionCwd,
    model = {}, log, autoApprove = false,
  }) {
    this.dshNode = dshNode;
    this.dshBin = dshBin;
    this.acpProfile = acpProfile || 'acp';
    this.dshHome = dshHome;
    this.sessionCwd = sessionCwd;
    this.model = model || {};
    this.log = log || (() => {});
    this.autoApprove = autoApprove;
    this.proc = null;
    this.ctx = null;
    this.alive = false;
    this.closing = false;
    this.attached = new Set();
    this.pending = new Map();
    this.initInfo = null;
    this._done = null;
    this._run = null;
  }

  _say(level, message, extra) {
    try { this.log(level, message, extra); } catch {}
  }

  async _start() {
    fs.mkdirSync(this.sessionCwd, { recursive: true });
    const child = spawn(this.dshNode, [this.dshBin, '--profile', this.acpProfile], {
      cwd: this.sessionCwd,
      // DSH Desktop ships an Electron executable. Setting this makes it behave
      // as Node. The variable is harmless for an ordinary node.exe.
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: this.dshHome },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc = child;
    this._done = deferred();
    const ready = deferred();
    let stderrTail = '';

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      stderrTail = (stderrTail + text).slice(-4000);
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) this._say('debug', `[dsh] ${line.trim().slice(0, 1000)}`);
      }
    });
    child.stdout.on('error', () => {});
    child.stdin.on('error', () => {});
    child.on('error', (err) => {
      ready.reject(err);
      this._say('error', 'DSH ACP 子进程启动失败: ' + (err?.message ?? String(err)));
    });
    child.on('exit', (code, signal) => {
      this.alive = false;
      this._say(this.closing ? 'info' : 'warn', `DSH ACP 进程退出 (code=${code}, signal=${signal ?? 'null'})`);
      if (!ready.settled) {
        ready.reject(new Error(`DSH ACP 进程在初始化前退出 (code=${code})\n${stderrTail.slice(-1000)}`));
      }
      this._finish();
    });

    const stream = acp.ndJsonStream(
      Writable.toWeb(child.stdin),
      Readable.toWeb(child.stdout),
    );

    const app = acp.client({ name: 'dsh-wechat-relay' })
      .onRequest(acp.methods.client.session.requestPermission, async (ctx) => this._handlePermission(ctx.params))
      .onNotification(acp.methods.client.session.update, async (ctx) => this._handleUpdate(ctx.params));

    this._run = app.connectWith(stream, async (ctx) => {
      this.ctx = ctx;
      try {
        const init = await ctx.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: {},
        });
        this.initInfo = init;
        this.alive = true;
        ready.resolve(init);
        await this._done.promise;
      } catch (err) {
        ready.reject(err);
        if (!this.closing) this._say('error', 'DSH ACP 连接失败: ' + (err?.message ?? String(err)));
      }
    }).catch((err) => {
      ready.reject(err);
      if (!this.closing) this._say('error', 'DSH ACP 连接异常: ' + (err?.message ?? String(err)));
    }).finally(() => {
      this.alive = false;
      this._finish();
    });

    try {
      await withTimeout(ready.promise, 30000, 'DSH ACP 初始化超时（30 秒）');
    } catch (err) {
      await this.close();
      throw err;
    }
    this._say('info', `DSH ACP 已连接 (${this.initInfo?.agentInfo?.name ?? 'agent'} ${this.initInfo?.agentInfo?.version ?? ''})`);
    return this;
  }

  _finish() {
    this.alive = false;
    if (this._done) {
      const d = this._done;
      this._done = null;
      d.resolve();
    }
    for (const rec of this.pending.values()) rec.failed = true;
  }

  /**
   * Apply optional provider/model/reasoningEffort from the relay config to a
   * session. ACP exposes the live model catalog as config options and uses an
   * opaque JSON value ("[provider, model]") for the model selector.
   */
  async _applyModelPreference(sessionId, configOptions) {
    let options = Array.isArray(configOptions) ? configOptions : [];
    const { provider, model, reasoningEffort } = this.model || {};

    if (provider && model) {
      const choices = modelChoices(options);
      const wanted = choices.find((c) => c.provider === provider && c.id === model);
      if (!wanted) {
        const available = [...new Set(choices.map((c) => `${c.provider}/${c.id}`))];
        throw userError(
          `配置的模型 ${provider}/${model} 不在 DSH 的可用模型目录中。` +
          (available.length ? `可用模型：${available.join('、')}。` : 'DSH 没有返回任何模型，请检查 provider 凭据。') +
          ' 可运行 `dsh-wechat-relay models` 查看。',
        );
      }
      if (!wanted.current) {
        const changed = await this.ctx.request('session/set_config_option', {
          sessionId,
          configId: 'model',
          value: wanted.value,
        });
        options = Array.isArray(changed?.configOptions) ? changed.configOptions : options;
        this._say('info', `会话模型已设为 ${provider}/${model}`);
      } else {
        this._say('debug', `会话模型已是 ${provider}/${model}`);
      }
    }

    if (reasoningEffort) {
      const opt = options.find((o) => o.id === 'reasoning_effort');
      if (!opt) {
        throw userError(`当前模型 ${provider && model ? `${provider}/${model}` : ''} 不支持 reasoningEffort 配置，请把 config.json 的 model.reasoningEffort 留空。`);
      }
      const choice = (opt.options || []).find((o) => String(o.value) === String(reasoningEffort));
      if (!choice) {
        const allowed = (opt.options || []).map((o) => String(o.value)).join('、');
        throw userError(`reasoningEffort=${reasoningEffort} 对该模型不可用。可选值：${allowed || '（无）'}`);
      }
      if (String(opt.currentValue) !== String(reasoningEffort)) {
        await this.ctx.request('session/set_config_option', {
          sessionId,
          configId: 'reasoning_effort',
          value: String(reasoningEffort),
        });
        this._say('info', `推理强度已设为 ${reasoningEffort}`);
      } else {
        this._say('debug', `推理强度已是 ${reasoningEffort}`);
      }
    }
    return options;
  }

  async newSession() {
    if (!this.alive || !this.ctx) throw new Error('DSH ACP 未连接');
    const response = await this.ctx.request('session/new', {
      cwd: this.sessionCwd,
      mcpServers: [],
    });
    this.attached.add(response.sessionId);
    await this._applyModelPreference(response.sessionId, response.configOptions);
    return response.sessionId;
  }

  async resumeSession(sessionId) {
    if (!this.alive || !this.ctx) throw new Error('DSH ACP 未连接');
    const response = await this.ctx.request('session/resume', {
      sessionId,
      cwd: this.sessionCwd,
      mcpServers: [],
    });
    this.attached.add(sessionId);
    await this._applyModelPreference(sessionId, response.configOptions);
    return response;
  }

  /** Create a temporary session just to read the live ACP config catalog. */
  async readCatalog() {
    if (!this.alive || !this.ctx) throw new Error('DSH ACP 未连接');
    const response = await this.ctx.request('session/new', {
      cwd: this.sessionCwd,
      mcpServers: [],
    });
    this.attached.add(response.sessionId);
    return { sessionId: response.sessionId, configOptions: response.configOptions || [] };
  }

  async closeSession(sessionId) {
    if (!this.alive || !this.ctx) return;
    try { await this.ctx.request('session/close', { sessionId }); } catch {}
    this.attached.delete(sessionId);
  }

  async prompt(sessionId, text) {
    if (!this.alive || !this.ctx) throw new Error('DSH ACP 未连接');
    if (this.pending.has(sessionId)) throw new Error('该 DSH 会话已有正在处理的 prompt');
    const rec = { chunks: [], toolCalls: 0, failed: false };
    this.pending.set(sessionId, rec);
    try {
      const response = await this.ctx.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text }],
      });
      if (rec.failed && !rec.chunks.length) throw new Error('DSH ACP 连接在回复前断开');
      return {
        text: rec.chunks.join(''),
        stopReason: response?.stopReason,
        toolCalls: rec.toolCalls,
      };
    } finally {
      this.pending.delete(sessionId);
    }
  }

  _handleUpdate(params) {
    const update = params?.update;
    const rec = this.pending.get(params?.sessionId);
    if (!update) return;
    if (update.sessionUpdate === 'agent_message_chunk') {
      if (update.content?.type === 'text' && rec) rec.chunks.push(update.content.text);
      return;
    }
    if (update.sessionUpdate === 'tool_call') {
      if (rec) rec.toolCalls++;
      const title = String(update.title ?? update.toolCallId ?? '').replace(/\s+/g, ' ').slice(0, 160);
      this._say('info', `DSH 工具调用: ${title} [${update.status ?? ''}]`);
      return;
    }
    if (update.sessionUpdate === 'tool_call_update' && update.status === 'failed') {
      this._say('warn', `DSH 工具调用失败: ${String(update.toolCallId ?? '').slice(0, 80)}`);
    }
  }

  async _handlePermission(params) {
    const options = Array.isArray(params?.options) ? params.options : [];
    const title = String(params?.toolCall?.title ?? params?.toolCall?.toolCallId ?? '未知工具')
      .replace(/\s+/g, ' ').slice(0, 200);
    if (!this.autoApprove) {
      this._say('warn', `权限请求被拒绝（自动批准已关闭）: ${title}`);
      return { outcome: { outcome: 'cancelled' } };
    }
    const option = options.find((o) => o.kind === 'allow_once') || options.find((o) => o.kind === 'allow_always');
    if (!option) {
      this._say('warn', `权限请求没有可用的允许选项，已取消: ${title}`);
      return { outcome: { outcome: 'cancelled' } };
    }
    this._say('info', `已自动允许工具（本次）: ${title}`);
    return { outcome: { outcome: 'selected', optionId: option.optionId } };
  }

  async close() {
    if (this.closing) return;
    this.closing = true;
    this.alive = false;
    const proc = this.proc;
    try { this._done?.resolve(); } catch {}
    try { proc?.stdin?.end(); } catch {}
    if (proc && proc.exitCode === null) {
      const killTimer = setTimeout(() => { try { proc.kill(); } catch {} }, 1500);
      if (typeof killTimer.unref === 'function') killTimer.unref();
    }
  }
}
