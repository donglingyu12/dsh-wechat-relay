import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const RELAY_HOME = path.join(os.homedir(), '.dsh-wechat-relay');
export const DEFAULT_CONFIG_PATH = path.join(RELAY_HOME, 'config.json');

export function defaultConfig() {
  return {
    dshNode: '',
    dshBin: '',
    dshHome: '~/.dsh',
    acpProfile: 'acp',
    sessionCwd: 'workspace',
    model: {
      provider: '',
      model: '',
      reasoningEffort: '',
    },
    bridgePort: 8787,
    mcpPort: 3001,
    allowedUsers: [],
    replyChunkSize: 1800,
    promptTimeoutMs: 300000,
    autoApprove: false,
  };
}

export function expandHome(value) {
  if (typeof value !== 'string') return '';
  const s = value.trim();
  if (!s) return '';
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(os.homedir(), s.slice(2));
  return s;
}

export function resolveConfigPath(explicit) {
  const value = explicit || process.env.DSH_WECHAT_RELAY_CONFIG || DEFAULT_CONFIG_PATH;
  return path.resolve(expandHome(value));
}

function resolveFromDir(value, baseDir) {
  const s = expandHome(value);
  if (!s) return '';
  return path.isAbsolute(s) ? s : path.resolve(baseDir, s);
}

function resolveExecutable(value, baseDir) {
  const s = expandHome(value);
  if (!s) return '';
  // Bare command names such as "node" or "dsh" are left for PATH lookup by spawn().
  if (!/[\\/]/.test(s) && !/^[A-Za-z]:/.test(s)) return s;
  return path.isAbsolute(s) ? s : path.resolve(baseDir, s);
}

function requireInt(value, name, min, max) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`配置项 ${name} 必须是 ${min}..${max} 之间的整数（当前值：${JSON.stringify(value)}）`);
  }
  return n;
}

/**
 * Read and normalize the config. Relative filesystem paths are resolved against
 * the directory containing config.json, so the repo itself stays location-independent.
 */
export function loadConfig(configPath) {
  const abs = path.resolve(expandHome(configPath));
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(abs, 'utf8'));
  } catch (err) {
    if (err?.code === 'ENOENT') throw new Error(`找不到配置文件：${abs}\n先运行：node src/cli.mjs init --config "${abs}"`);
    throw new Error(`无法读取配置文件 ${abs}：${err?.message ?? String(err)}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`配置文件必须是 JSON 对象：${abs}`);
  }

  const defaults = defaultConfig();
  const baseDir = path.dirname(abs);
  const cfg = {
    ...defaults,
    ...raw,
    model: { ...defaults.model, ...(raw.model && typeof raw.model === 'object' ? raw.model : {}) },
  };

  cfg.configPath = abs;
  cfg.stateDir = raw.stateDir
    ? resolveFromDir(raw.stateDir, baseDir)
    : path.join(baseDir, 'state');
  cfg.dshHome = resolveFromDir(raw.dshHome || defaults.dshHome, baseDir);

  // Environment variables are a convenience when launched from a DSH session.
  cfg.dshNode = resolveExecutable(
    raw.dshNode || process.env.DSH_NODE_EXECUTABLE || process.execPath,
    baseDir,
  );
  cfg.dshBin = resolveExecutable(
    raw.dshBin || (process.env.DSH_INSTALL_DIR ? path.join(process.env.DSH_INSTALL_DIR, 'lib', 'bin.js') : ''),
    baseDir,
  );
  cfg.sessionCwd = resolveFromDir(raw.sessionCwd || defaults.sessionCwd, baseDir);

  cfg.bridgePort = requireInt(cfg.bridgePort, 'bridgePort', 1, 65535);
  cfg.mcpPort = requireInt(cfg.mcpPort, 'mcpPort', 1, 65535);
  if (cfg.bridgePort === cfg.mcpPort) throw new Error('bridgePort 和 mcpPort 不能相同');

  cfg.replyChunkSize = requireInt(cfg.replyChunkSize, 'replyChunkSize', 100, 20000);
  cfg.promptTimeoutMs = requireInt(cfg.promptTimeoutMs, 'promptTimeoutMs', 5000, 3600000);
  cfg.autoApprove = cfg.autoApprove === true;

  if (!Array.isArray(cfg.allowedUsers)) throw new Error('allowedUsers 必须是字符串数组');
  cfg.allowedUsers = cfg.allowedUsers.map((v) => String(v).trim()).filter(Boolean);

  cfg.acpProfile = String(cfg.acpProfile || 'acp').trim() || 'acp';
  cfg.model = {
    provider: String(cfg.model.provider ?? '').trim(),
    model: String(cfg.model.model ?? '').trim(),
    reasoningEffort: String(cfg.model.reasoningEffort ?? '').trim(),
  };
  if (Boolean(cfg.model.provider) !== Boolean(cfg.model.model)) {
    throw new Error('model.provider 和 model.model 必须同时填写，或同时留空（留空表示使用 DSH acp profile 的默认模型）');
  }
  return cfg;
}

export function assertDshConfig(cfg) {
  if (!cfg.dshBin) {
    throw new Error(
      '未配置 dshBin。请把 config.json 的 dshBin 设为 DSH 安装目录下的 lib/bin.js；' +
      '例如 DSH Desktop 的 DSH_INSTALL_DIR 下的 lib/bin.js。若在 DSH 环境中运行，可设置 DSH_INSTALL_DIR 自动推导。',
    );
  }
  if (!cfg.dshNode) throw new Error('未配置 dshNode（运行 DSH 的 Node 或 Electron 可执行文件路径）');
}
