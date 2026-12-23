#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { ACCOUNTS_DIR } from 'weixin-mcp/dist/paths.js';
import {
  assertDshConfig, defaultConfig, expandHome, loadConfig, resolveConfigPath,
} from './config.mjs';
import { createLogger } from './logger.mjs';
import { loginWechat, qrPathFor } from './login.mjs';
import { runRelay } from './relay.mjs';
import { DshAcpConnection } from './acp.mjs';
import { formatModelValue, modelChoices } from './text.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));

const HELP = `dsh-wechat-relay ${PKG.version}
WeChat ClawBot <-> DeepSeek Harness bridge (ACP)

Usage:
  dsh-wechat-relay <command> [options]

Commands:
  init           Create the default config file (~/.dsh-wechat-relay/config.json)
  login          Scan a QR code to log in to WeChat ClawBot
  start          Run the relay in the foreground (Ctrl+C to stop)
  status         Check a running relay's /health endpoint
  models         Show the live model catalog exposed by DSH ACP
  doctor         Check config, paths, login state and relay health

Options:
  -c, --config <path>   Config file path (default $DSH_WECHAT_RELAY_CONFIG or ~/.dsh-wechat-relay/config.json)
      --dry-run         (start) Do not start WeChat; write replies to state/dryrun-outbox.jsonl
  -v, --verbose         Log debug details (DSH stderr, weixin-mcp output)
      --force           (init) Overwrite an existing config file
  -h, --help            Show this help
  -V, --version         Print version
`;

function outConfigPath(values) {
  return resolveConfigPath(values.config);
}

function printInit(configPath) {
  console.log(`配置已写入：${configPath}`);
  console.log('下一步：');
  console.log('  1. 按需编辑配置：dshBin / dshNode / dshHome / model（见 README）；');
  console.log(`  2. node src/cli.mjs login ${valuesString(configPath)}`);
  console.log(`  3. node src/cli.mjs start ${valuesString(configPath)}`);
  console.log('注意：dshNode/dshBin 必须指向你的 DSH 安装；如果当前装了 DSH 但不清楚路径，请看 README 的“配置 DSH 路径”。');
}

function valuesString(configPath) {
  return `--config "${configPath}"`;
}

async function cmdInit(values) {
  const configPath = outConfigPath(values);
  if (fs.existsSync(configPath) && !values.force) {
    console.error(`配置文件已存在：${configPath}\n如需覆盖请加 --force。`);
    process.exitCode = 1;
    return;
  }
  const cfg = defaultConfig();
  // Convenient auto-fill when running inside a DSH shell.
  if (process.env.DSH_NODE_EXECUTABLE) cfg.dshNode = process.env.DSH_NODE_EXECUTABLE;
  if (process.env.DSH_INSTALL_DIR) cfg.dshBin = path.join(process.env.DSH_INSTALL_DIR, 'lib', 'bin.js');
  if (process.env.DSH_HOME) cfg.dshHome = process.env.DSH_HOME;
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2) + '\n');
  printInit(configPath);
}

async function cmdLogin(values) {
  const cfg = loadConfig(outConfigPath(values));
  await loginWechat({ stateDir: cfg.stateDir, print: (msg) => console.log(msg) });
  console.log(`二维码图片：${qrPathFor(cfg.stateDir)}`);
}

async function cmdStart(values) {
  const cfg = loadConfig(outConfigPath(values));
  assertDshConfig(cfg);
  const verbose = Boolean(values.verbose);
  const log = createLogger({ logFile: path.join(cfg.stateDir, 'relay.log'), verbose });
  await runRelay({ config: cfg, dryRun: Boolean(values['dry-run']), verbose, logger: log });
}

async function cmdStatus(values) {
  let cfg;
  try { cfg = loadConfig(outConfigPath(values)); } catch (err) { console.error(err.message); process.exitCode = 1; return; }
  const url = `http://127.0.0.1:${cfg.bridgePort}/health`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    const text = await res.text();
    console.log(text);
    if (!res.ok) process.exitCode = 1;
  } catch (err) {
    console.error(`无法连接 Relay (${url})：${err?.message ?? String(err)}`);
    process.exitCode = 1;
  }
}

async function cmdModels(values) {
  const cfg = loadConfig(outConfigPath(values));
  assertDshConfig(cfg);
  const log = createLogger({ logFile: path.join(cfg.stateDir, 'models.log'), verbose: Boolean(values.verbose) });
  const conn = await DshAcpConnection.launch({
    dshNode: cfg.dshNode, dshBin: cfg.dshBin, acpProfile: cfg.acpProfile,
    dshHome: cfg.dshHome, sessionCwd: cfg.sessionCwd, model: {}, log, autoApprove: false,
  });
  try {
    const { sessionId, configOptions } = await conn.readCatalog();
    const modelOpt = configOptions.find((o) => o.id === 'model');
    const choices = modelChoices(configOptions);
    console.log('\nDSH 当前可用的模型（来自 acp profile 的实时模型目录）：');
    let lastProvider = '';
    for (const choice of choices) {
      if (choice.provider !== lastProvider) {
        console.log(`\n  ${choice.providerName} [${choice.provider}]`);
        lastProvider = choice.provider;
      }
      console.log(`    ${choice.provider}/${choice.id}${choice.current ? '   ← 当前' : ''}${choice.description ? ' — ' + choice.description : ''}`);
    }
    if (!choices.length) console.log('  （没有返回模型；请检查 DSH acp profile 的 provider 凭据）');
    console.log(`当前模型：${formatModelValue(modelOpt?.currentValue)}`);
    const reasoning = configOptions.find((o) => o.id === 'reasoning_effort');
    if (reasoning) {
      console.log(`\n推理强度（reasoningEffort）可选值：`);
      for (const option of reasoning.options || []) {
        console.log(`    ${option.value === '' ? '"" (provider default)' : option.value}  ${option.name}${String(option.value) === String(reasoning.currentValue) ? '   ← 当前' : ''}`);
      }
    }
    const current = choices.find((c) => c.current);
    console.log('\n可写入 config.json 的示例：');
    console.log(JSON.stringify({
      model: {
        provider: current?.provider ?? '',
        model: current?.id ?? '',
        reasoningEffort: reasoning?.currentValue ?? '',
      },
    }, null, 2));
    console.log('\n留空 model 三项 = 使用 DSH acp profile 的默认模型/设置。');
    await conn.closeSession(sessionId);
  } finally {
    await conn.close();
  }
}

async function cmdDoctor(values) {
  const configPath = outConfigPath(values);
  console.log(`配置：${configPath}`);
  if (!fs.existsSync(configPath)) {
    console.error('❌ 配置文件不存在。先运行：node src/cli.mjs init');
    process.exitCode = 1;
    return;
  }
  let cfg;
  try { cfg = loadConfig(configPath); } catch (err) { console.error('❌ ' + err.message); process.exitCode = 1; return; }

  let problems = 0;
  const ok = (msg) => console.log('✅ ' + msg);
  const bad = (msg) => { problems++; console.log('❌ ' + msg); };
  const info = (msg) => console.log('ℹ️  ' + msg);

  info(`Node ${process.version} (${process.execPath})`);
  info(`平台 ${process.platform} ${process.arch}`);
  info(`stateDir ${cfg.stateDir}`);
  info(`sessionCwd ${cfg.sessionCwd}`);

  if (!cfg.dshBin) bad('dshBin 为空：请配置 DSH 的 lib/bin.js 路径');
  else if (cfg.dshBin.includes('.asar')) ok(`dshBin（ASAR 安装路径，由 Electron 运行时读取）：${cfg.dshBin}`);
  else if (fs.existsSync(cfg.dshBin)) ok(`dshBin 存在：${cfg.dshBin}`);
  else bad(`dshBin 不存在：${cfg.dshBin}`);

  if (!cfg.dshNode) bad('dshNode 为空');
  else if (!/[\\/]/.test(cfg.dshNode) || fs.existsSync(cfg.dshNode)) ok(`dshNode：${cfg.dshNode}`);
  else bad(`dshNode 不存在：${cfg.dshNode}`);

  if (cfg.dshHome && fs.existsSync(cfg.dshHome)) ok(`DSH home 存在：${cfg.dshHome}`);
  else bad(`DSH home 不存在：${cfg.dshHome}`);

  if (cfg.model.provider) info(`模型偏好：${cfg.model.provider}/${cfg.model.model}${cfg.model.reasoningEffort ? ' effort=' + cfg.model.reasoningEffort : ''}`);
  else info('模型偏好：未设置（使用 DSH acp profile 的默认模型）');

  try {
    const files = fs.readdirSync(ACCOUNTS_DIR).filter((f) => f.endsWith('.json') && !f.endsWith('.cursor.json'));
    if (files.length) ok(`微信登录凭证：${files.length} 个账号文件（${ACCOUNTS_DIR}）`);
    else bad('未找到微信登录凭证：请先运行 login');
  } catch { bad(`未找到微信登录凭证目录：${ACCOUNTS_DIR}（请先运行 login）`); }

  if (cfg.allowedUsers.length) info(`allowedUsers：${cfg.allowedUsers.length} 个自定义账号`);
  else info('allowedUsers：空（只允许扫码的微信账号本人）');

  try {
    const res = await fetch(`http://127.0.0.1:${cfg.bridgePort}/health`, { signal: AbortSignal.timeout(3000) });
    if (res.ok) {
      const h = await res.json();
      ok(`relay 正在运行：acpAlive=${h.acpAlive} weixinServerRunning=${h.weixinServerRunning}`);
    } else bad(`relay 健康检查返回 HTTP ${res.status}`);
  } catch {
    info(`relay 当前未运行（无法访问 http://127.0.0.1:${cfg.bridgePort}/health）`);
  }

  console.log(problems ? `\n发现 ${problems} 个需要处理的问题。` : '\n检查通过。');
  if (problems) process.exitCode = 1;
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      args: process.argv.slice(2),
      allowPositionals: true,
      strict: true,
      options: {
        config: { type: 'string', short: 'c' },
        'dry-run': { type: 'boolean' },
        verbose: { type: 'boolean', short: 'v' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'V' },
        force: { type: 'boolean' },
      },
    });
  } catch (err) {
    console.error(err.message + '\n运行 --help 查看用法。');
    process.exitCode = 2;
    return;
  }
  const values = parsed.values;
  if (values.version) { console.log(PKG.version); return; }
  const command = parsed.positionals[0] || 'help';
  if (values.help || command === 'help') { console.log(HELP); return; }

  if (command === 'init') return cmdInit(values);
  if (command === 'login') return cmdLogin(values);
  if (command === 'start') return cmdStart(values);
  if (command === 'status') return cmdStatus(values);
  if (command === 'models') return cmdModels(values);
  if (command === 'doctor') return cmdDoctor(values);

  console.error(`未知命令：${command}\n`);
  console.log(HELP);
  process.exitCode = 2;
}

main().catch((err) => {
  console.error('\n错误：' + (err?.message ?? String(err)));
  process.exitCode = 1;
});
