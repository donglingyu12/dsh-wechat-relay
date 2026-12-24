import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { defaultConfig, loadConfig, resolveConfigPath } from './config.mjs';

const CLI_PATH = fileURLToPath(new URL('./cli.mjs', import.meta.url));

export const name = 'wechat-relay';

function makeLogger(ctx) {
  const logger = ctx?.logger;
  return (level, ...args) => {
    const fn = (logger && (logger[level] || logger.info)) || console[level] || console.log;
    try { fn.apply(logger || console, ['[wechat-relay]', ...args]); }
    catch { try { console.log('[wechat-relay]', ...args); } catch {} }
  };
}

function ensureConfigFile(configPath, log) {
  if (fs.existsSync(configPath)) return;
  const cfg = defaultConfig();
  if (process.env.DSH_NODE_EXECUTABLE) cfg.dshNode = process.env.DSH_NODE_EXECUTABLE;
  if (process.env.DSH_INSTALL_DIR) cfg.dshBin = path.join(process.env.DSH_INSTALL_DIR, 'lib', 'bin.js');
  if (process.env.DSH_HOME) cfg.dshHome = process.env.DSH_HOME;
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2) + '\n');
  log('info', `已创建默认配置 ${configPath}`);
  log('info', `首次使用请先登录：node "${CLI_PATH}" login --config "${configPath}"`);
  if (!cfg.dshBin) log('warn', '配置里没有 dshBin：请手动把 DSH 的 lib/bin.js 路径写入该配置文件。');
}

async function relayIsRunning(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) });
    return response.ok;
  } catch { return false; }
}

function terminateTree(proc) {
  return new Promise((resolve) => {
    if (!proc || proc.exitCode !== null) return resolve();
    if (process.platform === 'win32') {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      const killer = spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
        windowsHide: true, stdio: 'ignore',
      });
      const timer = setTimeout(finish, 5000);
      if (typeof timer.unref === 'function') timer.unref();
      killer.once('exit', finish);
      killer.once('error', () => {
        try { proc.kill(); } catch {}
        finish();
      });
      return;
    }
    proc.once('exit', resolve);
    try { proc.kill('SIGTERM'); } catch { return resolve(); }
    const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} }, 3000);
    if (typeof timer.unref === 'function') timer.unref();
  });
}

/**
 * Host side of the DSH bundle: starts the dsh-wechat-relay CLI as a child
 * process when DSH loads, restarts it if it exits, and stops it on dispose.
 *
 * If a relay is already running on the configured port (for example the user
 * started the standalone CLI), the plugin leaves it alone and periodically
 * re-checks. This makes CLI and plugin modes safe to combine.
 */
export function apply(ctx, pluginConfig = {}) {
  const log = makeLogger(ctx);
  const configPath = resolveConfigPath(pluginConfig?.configPath || undefined);
  let active = true;
  let child = null;
  let childStartedAt = 0;
  let retryTimer = null;
  let attempts = 0;
  let starting = false;
  let alreadyNotice = false;

  function schedule(ms) {
    if (!active) return;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => { void attempt(); }, ms);
    if (typeof retryTimer.unref === 'function') retryTimer.unref();
  }

  async function attempt() {
    if (!active || child || starting) return;
    starting = true;
    try {
      ensureConfigFile(configPath, log);
      let cfg;
      try {
        cfg = loadConfig(configPath);
      } catch (err) {
        log('error', '无法读取配置：' + (err?.message ?? String(err)));
        schedule(15000);
        return;
      }
      if (await relayIsRunning(cfg.bridgePort)) {
        if (!alreadyNotice) {
          log('info', `relay 已在 127.0.0.1:${cfg.bridgePort} 运行；插件不重复启动。`);
          alreadyNotice = true;
        }
        schedule(15000);
        return;
      }
      alreadyNotice = false;
      if (!cfg.dshBin) {
        log('warn', `配置里没有 dshBin：${configPath}。请按 README 填写 DSH 安装路径，稍后会自动重试。`);
        schedule(30000);
        return;
      }

      log('info', `启动 relay 子进程 (config=${configPath})`);
      const proc = spawn(process.execPath, [CLI_PATH, 'start', '--config', configPath], {
        cwd: path.dirname(configPath),
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
      });
      child = proc;
      childStartedAt = Date.now();
      let stderrTail = '';
      proc.stderr.on('data', (chunk) => {
        const text = chunk.toString();
        stderrTail = (stderrTail + text).slice(-2000);
        for (const line of text.split(/\r?\n/)) if (line.trim()) log('warn', line.trim().slice(0, 800));
      });
      proc.on('error', (err) => log('error', 'relay 子进程启动失败：' + (err?.message ?? String(err))));
      proc.on('exit', (code, signal) => {
        if (child === proc) child = null;
        if (!active) return;
        const lived = Date.now() - childStartedAt;
        if (lived > 60000) attempts = 0;
        attempts++;
        const delay = lived > 60000 ? 3000 : Math.min(30000, 3000 * attempts);
        log('warn', `relay 子进程退出 (code=${code}, signal=${signal ?? 'null'})，${Math.round(delay / 1000)} 秒后重试。日志：${path.join(cfg.stateDir, 'relay.log')}`);
        if (stderrTail) log('warn', stderrTail.trim().slice(-800));
        schedule(delay);
      });
    } finally {
      starting = false;
    }
  }

  ctx.effect(() => {
    void attempt();
    return () => {
      active = false;
      clearTimeout(retryTimer);
      const proc = child;
      child = null;
      return terminateTree(proc);
    };
  }, 'wechat-relay.auto-start');
}
