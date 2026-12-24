/**
 * dsh-wechat-relay — weixin-mcp HTTP server + local webhook receiver.
 *
 *   WeChat ClawBot (iLink)
 *        -> weixin-mcp HTTP server (long-poll; also exposes outbound MCP on mcpPort)
 *        -> POST http://127.0.0.1:<bridgePort>/weixin-hook
 *        -> this relay -> DSH ACP (dsh --profile acp) -> model
 *        -> iLink sendmessage -> WeChat
 *
 * Only loopback listeners are opened. Only the scanning WeChat account (or
 * config.allowedUsers) is answered. In --dry-run mode, weixin-mcp is not started
 * and replies are appended to <stateDir>/dryrun-outbox.jsonl instead of being sent.
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { DshAcpConnection } from './acp.mjs';
import { sendTextMessage } from 'weixin-mcp/dist/api.js';
import { ACCOUNTS_DIR } from 'weixin-mcp/dist/paths.js';
import { createLogger } from './logger.mjs';
import { startActiveTimeWatchdog } from './watchdog.mjs';
import {
  buildWechatPrompt, extractMessageText, maskId, normalizeId, splitReply,
} from './text.mjs';

const require = createRequire(import.meta.url);
const WEIXIN_SERVER_SCRIPT = path.join(
  path.dirname(require.resolve('weixin-mcp/package.json')),
  'dist',
  'server-http.js',
);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function runRelay({ config, dryRun = false, verbose = false, logger }) {
  const stateDir = config.stateDir;
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(config.sessionCwd, { recursive: true });

  const logFile = path.join(stateDir, 'relay.log');
  const log = logger || createLogger({ logFile, verbose });
  const sessionsFile = path.join(stateDir, 'sessions.json');
  const seenFile = path.join(stateDir, 'seen.json');
  const outboxFile = path.join(stateDir, 'dryrun-outbox.jsonl');

  const stats = {
    startedAt: new Date().toISOString(),
    lastInboundAt: null,
    lastReplyAt: null,
    handled: 0,
    errors: 0,
  };

  // ── persistent per-user DSH session mapping + message dedupe ─────────────
  let sessions = {};
  try { sessions = JSON.parse(fs.readFileSync(sessionsFile, 'utf8')) || {}; } catch {}
  function saveSessions() {
    const tmp = sessionsFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(sessions, null, 2));
    fs.renameSync(tmp, sessionsFile);
  }

  let seenMessages = [];
  try { seenMessages = JSON.parse(fs.readFileSync(seenFile, 'utf8')) || []; } catch {}
  const seenSet = new Set(Array.isArray(seenMessages) ? seenMessages : []);
  function rememberMessage(hash) {
    if (seenSet.has(hash)) return false;
    seenSet.add(hash);
    seenMessages.push(hash);
    if (seenMessages.length > 1000) {
      for (const old of seenMessages.splice(0, seenMessages.length - 1000)) seenSet.delete(old);
    }
    try { fs.writeFileSync(seenFile, JSON.stringify(seenMessages)); } catch {}
    return true;
  }

  // ── local WeChat account + allow list ────────────────────────────────────
  function loadAccount() {
    try {
      const files = fs.readdirSync(ACCOUNTS_DIR)
        .filter((f) => f.endsWith('.json') && !f.endsWith('.cursor.json') &&
          f !== 'contacts.json' && f !== 'daemon.json');
      if (!files.length) return null;
      let file = files[0];
      if (process.env.WEIXIN_ACCOUNT_ID) file = `${process.env.WEIXIN_ACCOUNT_ID}.json`;
      const data = JSON.parse(fs.readFileSync(path.join(ACCOUNTS_DIR, file), 'utf8'));
      if (!data.token) return null;
      return {
        accountId: file.replace(/\.json$/, ''),
        token: data.token,
        baseUrl: data.baseUrl || 'https://ilinkai.weixin.qq.com',
        userId: data.userId || null,
      };
    } catch { return null; }
  }

  function allowedUserIds() {
    const envList = String(process.env.DSH_WECHAT_RELAY_ALLOWED_USERS ?? '')
      .split(',').map(normalizeId).filter(Boolean);
    if (envList.length) return new Set(envList);
    if (Array.isArray(config.allowedUsers) && config.allowedUsers.length) {
      return new Set(config.allowedUsers.map(normalizeId));
    }
    const account = loadAccount();
    return new Set(account?.userId ? [normalizeId(account.userId)] : []);
  }

  // ── DSH ACP connection pool ──────────────────────────────────────────────
  let acp = null;
  let acpLaunching = null;

  async function getAcp() {
    if (acp?.alive) return acp;
    if (acpLaunching) return acpLaunching;
    acpLaunching = DshAcpConnection.launch({
      dshNode: config.dshNode,
      dshBin: config.dshBin,
      acpProfile: config.acpProfile,
      dshHome: config.dshHome,
      sessionCwd: config.sessionCwd,
      model: config.model,
      log,
      autoApprove: config.autoApprove !== false,
    }).then((connection) => {
      acp = connection;
      return connection;
    }).catch((err) => {
      log('error', 'DSH ACP 连接失败: ' + (err?.message ?? String(err)).slice(0, 1500));
      throw err;
    }).finally(() => { acpLaunching = null; });
    return acpLaunching;
  }

  async function ensureSession(conn, userId) {
    const saved = sessions[userId]?.sessionId;
    if (saved) {
      if (conn.attached.has(saved)) return saved;
      try {
        await conn.resumeSession(saved);
        log('info', `已恢复 DSH 会话 ${saved} (${maskId(userId)})`);
        return saved;
      } catch (err) {
        log('warn', `恢复 DSH 会话失败，将新建：${(err?.message ?? String(err)).slice(0, 500)}`);
        delete sessions[userId];
        saveSessions();
      }
    }
    const sessionId = await conn.newSession();
    sessions[userId] = { sessionId, createdAt: new Date().toISOString() };
    saveSessions();
    log('info', `已为 ${maskId(userId)} 新建 DSH 会话 ${sessionId}`);
    return sessionId;
  }

  async function answerWithDsh(userId, text) {
    const conn = await getAcp();
    const sessionId = await ensureSession(conn, userId);
    const started = Date.now();
    const timeoutMs = config.promptTimeoutMs;
    const promptPromise = conn.prompt(sessionId, buildWechatPrompt(text));
    let rejectTimeout;
    const timeoutPromise = new Promise((_, reject) => { rejectTimeout = reject; });
    // Count only active time: if the PC sleeps while a prompt is in flight, the
    // timer must not fire immediately after wake-up. A 1-hour suspend should
    // not consume the 5-minute budget, while the active-time budget still stops
    // an actively looping agent.
    const watchdog = startActiveTimeWatchdog({
      limitMs: timeoutMs,
      maxGapMs: 60000,
      onTimeout: () => {
        const err = new Error(`DSH 处理超过 ${Math.round(timeoutMs / 1000)} 秒（活跃时间），已中止本轮。可以稍后重试，或把问题描述得更具体一些。`);
        err.code = 'DSH_PROMPT_TIMEOUT';
        err.userVisible = true;
        rejectTimeout(err);
      },
    });
    try {
      const result = await Promise.race([promptPromise, timeoutPromise]);
      log('info', `DSH 回复完成：${result.text.length} 字，stop=${result.stopReason ?? '?'}，工具=${result.toolCalls}，耗时=${Date.now() - started}ms`);
      return result.text;
    } catch (err) {
      if (err?.code === 'DSH_PROMPT_TIMEOUT') {
        log('error', `DSH 超过 ${Math.round(timeoutMs / 1000)} 秒活跃时间仍在运行，关闭这个 ACP 连接以中止本轮。`);
        promptPromise.catch(() => {});
        try { await conn.close(); } catch {}
        if (acp === conn) acp = null;
        // Reconnect in the background so the next message starts quickly.
        const reconnectTimer = setTimeout(() => { if (!shuttingDown) getAcp().catch(() => {}); }, 1500);
        if (typeof reconnectTimer.unref === 'function') reconnectTimer.unref();
      }
      throw err;
    } finally {
      watchdog.stop();
    }
  }

  // ── send replies back to WeChat ──────────────────────────────────────────
  async function sendWechat(account, to, text, contextToken) {
    const chunks = splitReply(text, config.replyChunkSize);
    if (!chunks.length) return;
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      if (dryRun) {
        fs.appendFileSync(outboxFile, JSON.stringify({
          ts: new Date().toISOString(), to, text: chunk,
          part: i + 1, parts: chunks.length, hasContextToken: Boolean(contextToken),
        }) + '\n');
        log('info', `[dry-run] 将发送 ${chunk.length} 字给 ${maskId(to)}${chunks.length > 1 ? ` (${i + 1}/${chunks.length})` : ''}`);
        continue;
      }
      let lastErr;
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          await sendTextMessage(to, chunk, account.token, account.baseUrl, contextToken);
          lastErr = undefined;
          break;
        } catch (err) {
          lastErr = err;
          log('warn', `发送微信失败（第 ${attempt} 次）：${(err?.message ?? String(err)).slice(0, 300)}`);
          if (attempt < 2) await sleep(800);
        }
      }
      if (lastErr) throw lastErr;
    }
    stats.lastReplyAt = new Date().toISOString();
  }

  // ── inbound message handling ─────────────────────────────────────────────
  async function processInbound(msg) {
    const from = normalizeId(msg.from_user_id);
    const started = Date.now();
    let reply;
    try {
      reply = await answerWithDsh(from, extractMessageText(msg).text);
    } catch (err) {
      stats.errors++;
      const detail = (dryRun || err?.userVisible)
        ? `\n\n${String(err?.message ?? err).slice(0, 500)}`
        : '';
      log('error', 'DSH 处理出错: ' + (err?.message ?? String(err)).slice(0, 1000));
      if (loadAccount() || dryRun) {
        await sendWechat(loadAccount() ?? { token: '', baseUrl: '' }, from,
          `⚠️ DSH 处理失败，请稍后再试。${detail}`, msg.context_token);
      }
      return;
    }
    if (!reply || !reply.trim()) reply = '（DSH 这次没有返回文本内容）';
    if (loadAccount() || dryRun) {
      await sendWechat(loadAccount() ?? { token: '', baseUrl: '' }, from, reply, msg.context_token);
      stats.handled++;
      log('info', `已回复 ${maskId(from)}，耗时=${Date.now() - started}ms`);
    }
  }

  const queues = new Map();
  function enqueueForUser(userId, fn) {
    const previous = queues.get(userId) ?? Promise.resolve();
    const next = previous.then(fn).catch((err) => {
      stats.errors++;
      log('error', `处理 ${maskId(userId)} 的消息失败：${(err?.message ?? String(err)).slice(0, 1200)}`);
    }).finally(() => {
      if (queues.get(userId) === next) queues.delete(userId);
    });
    queues.set(userId, next);
  }

  function ingestWebhook(payload) {
    if (!payload || payload.event !== 'weixin_messages' || !Array.isArray(payload.messages)) return 0;
    const allowed = allowedUserIds();
    let accepted = 0;
    for (const msg of payload.messages) {
      if (!msg || typeof msg !== 'object') continue;
      if (Number(msg.message_type) !== 1) continue; // user messages only; skip the bot's own messages
      const from = normalizeId(msg.from_user_id);
      if (!from) continue;
      if (!allowed.size || !allowed.has(from)) {
        log('warn', `忽略未授权发送者 ${maskId(from)}（当前允许 ${allowed.size} 个账号）`);
        continue;
      }
      const { text, kinds } = extractMessageText(msg);
      if (!text && !kinds.length) continue;
      const hash = crypto.createHash('sha256').update(JSON.stringify({
        from, context: msg.context_token ?? '', items: msg.item_list ?? [], ts: msg.create_time ?? '',
      })).digest('hex');
      if (!rememberMessage(hash)) {
        log('info', `跳过重复投递 msg=${hash.slice(0, 12)}`);
        continue;
      }
      accepted++;
      stats.lastInboundAt = new Date().toISOString();
      log('info', `收到微信消息 from=${maskId(from)} chars=${text.length}${kinds.length ? ` other=${kinds.join(',')}` : ''}`);
      enqueueForUser(from, async () => {
        if (!text) {
          const account = loadAccount();
          if (account || dryRun) {
            await sendWechat(account ?? { token: '', baseUrl: '' }, from,
              `目前微信桥接只处理文字消息，暂不能识别${kinds.join('、') || '这种'}消息。`, msg.context_token);
          }
          return;
        }
        await processInbound(msg);
      });
    }
    return accepted;
  }

  // ── weixin-mcp HTTP MCP server child process ─────────────────────────────
  class WeixinHttpSupervisor {
    constructor() { this.proc = null; this.stopping = false; this.restartTimer = null; }

    start() {
      if (this.proc || this.stopping || dryRun) return;
      const webhook = `http://127.0.0.1:${config.bridgePort}/weixin-hook`;
      const child = spawn(process.execPath, [
        WEIXIN_SERVER_SCRIPT, '--port', String(config.mcpPort), '--webhook', webhook,
      ], {
        cwd: stateDir,
        env: { ...process.env },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      this.proc = child;
      log('info', `weixin-mcp HTTP server 已启动 (pid=${child.pid}, MCP=http://127.0.0.1:${config.mcpPort}/mcp)`);
      for (const stream of [child.stdout, child.stderr]) {
        let carry = '';
        stream.on('data', (chunk) => {
          carry += chunk.toString();
          const lines = carry.split(/\r?\n/);
          carry = lines.pop() ?? '';
          for (const line of lines) if (line.trim()) log('debug', `[weixin] ${line.trim().slice(0, 500)}`);
        });
      }
      child.stdin?.on('error', () => {});
      child.on('error', (err) => log('error', 'weixin-mcp 子进程错误: ' + (err?.message ?? String(err))));
      child.on('exit', (code, signal) => {
        if (this.proc === child) this.proc = null;
        log('warn', `weixin-mcp HTTP server 退出 (code=${code}, signal=${signal ?? 'null'})`);
        if (!this.stopping) {
          this.restartTimer = setTimeout(() => { if (!this.stopping) this.start(); }, 3000);
          if (typeof this.restartTimer.unref === 'function') this.restartTimer.unref();
        }
      });
    }

    stop() {
      this.stopping = true;
      if (this.restartTimer) clearTimeout(this.restartTimer);
      const child = this.proc;
      this.proc = null;
      if (!child) return;
      try { child.kill(); } catch {}
    }
  }

  const weixinSupervisor = new WeixinHttpSupervisor();

  // ── HTTP: health + webhook receiver ──────────────────────────────────────
  function readBody(req, limit = 2 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  function accountPublic() {
    const a = loadAccount();
    return a ? { accountId: a.accountId, userId: a.userId ? maskId(a.userId) : null } : null;
  }

  const httpServer = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/health') {
        const body = {
          ok: true,
          dryRun,
          acpAlive: Boolean(acp?.alive),
          acpLaunching: Boolean(acpLaunching),
          weixinServerRunning: Boolean(weixinSupervisor.proc),
          weixinMcpUrl: `http://127.0.0.1:${config.mcpPort}/mcp`,
          account: accountPublic(),
          modelPreference: config.model,
          queueUsers: queues.size,
          stats,
        };
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(body));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/weixin-hook') {
        if (req.headers.origin) { res.writeHead(403); res.end('origin not allowed'); return; }
        const raw = await readBody(req);
        let payload;
        try { payload = JSON.parse(raw); } catch { res.writeHead(400); res.end('bad json'); return; }
        // Reply immediately: weixin-mcp retries a webhook that takes more than 10 seconds.
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end('{"ok":true}');
        try {
          const accepted = ingestWebhook(payload);
          log('debug', `webhook 收到一批消息，接收 ${accepted} 条`);
        } catch (err) {
          log('error', '解析 webhook 消息失败: ' + (err?.message ?? String(err)));
        }
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
    } catch (err) {
      log('error', 'HTTP 处理失败: ' + (err?.message ?? String(err)));
      try { res.writeHead(500); res.end('error'); } catch {}
    }
  });

  function startHttpServer() {
    return new Promise((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(config.bridgePort, '127.0.0.1', () => {
        log('info', `relay webhook 监听 http://127.0.0.1:${config.bridgePort}/weixin-hook`);
        log('info', `健康检查 http://127.0.0.1:${config.bridgePort}/health`);
        resolve();
      });
    });
  }

  // ── startup / shutdown ───────────────────────────────────────────────────
  let shuttingDown = false;
  let loginWatch = null;
  let resolveStopped;
  const stopped = new Promise((resolve) => { resolveStopped = resolve; });

  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    log('info', `收到 ${signal}，正在退出…`);
    if (loginWatch) clearInterval(loginWatch);
    try { weixinSupervisor.stop(); } catch {}
    try { httpServer.close(); } catch {}
    try { await acp?.close(); } catch {}
    resolveStopped();
  }

  process.once('SIGINT', () => { void shutdown('SIGINT'); });
  process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
  process.on('unhandledRejection', (err) => {
    log('error', 'unhandledRejection: ' + (err?.stack ?? String(err)).slice(0, 1500));
  });
  process.on('uncaughtException', (err) => {
    log('error', 'uncaughtException: ' + (err?.stack ?? String(err)).slice(0, 1500));
  });

  log('info', `dsh-wechat-relay 启动${dryRun ? '（dry-run）' : ''}`);
  log('info', `config=${config.configPath}`);
  log('info', `DSH profile=${config.acpProfile}, session cwd=${config.sessionCwd}`);
  log('info', `微信账号目录=${ACCOUNTS_DIR}`);
  if (config.model.provider) log('info', `模型偏好=${config.model.provider}/${config.model.model}${config.model.reasoningEffort ? ` (effort=${config.model.reasoningEffort})` : ''}`);

  try {
    await startHttpServer();
  } catch (err) {
    log('error', '无法监听 relay 端口（是否已经有一个 relay 在运行？）: ' + (err?.message ?? String(err)));
    throw err;
  }

  // After QR login completes, start weixin-mcp. It re-reads the account file each poll.
  let lastAccountNotice = '';
  function tryStartWeixin() {
    if (dryRun || shuttingDown) return;
    const account = loadAccount();
    if (!account) return;
    if (weixinSupervisor.proc) return;
    if (lastAccountNotice !== account.accountId) {
      lastAccountNotice = account.accountId;
      log('info', `已检测到微信账号 ${account.accountId}（用户 ${maskId(account.userId)}），启动 weixin-mcp…`);
    }
    weixinSupervisor.start();
  }
  tryStartWeixin();
  loginWatch = setInterval(tryStartWeixin, 3000);
  if (typeof loginWatch.unref === 'function') loginWatch.unref();

  // Prewarm ACP to reduce the first message latency. Failure is non-fatal; a message retries.
  getAcp().catch(() => {});

  await stopped;
}
