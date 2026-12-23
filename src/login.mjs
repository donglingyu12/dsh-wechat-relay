import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import QRCode from 'qrcode';
import { ACCOUNTS_DIR } from 'weixin-mcp/dist/paths.js';

const BASE_URL = 'https://ilinkai.weixin.qq.com';
const BOT_TYPE = '3';
const POLL_MS = 2000;
const MAX_CYCLES = 1800;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function qrPathFor(stateDir) {
  return path.join(stateDir, 'qr', 'weixin-login.png');
}

async function fetchQRCode() {
  const res = await fetch(`${BASE_URL}/ilink/bot/get_bot_qrcode?bot_type=${BOT_TYPE}`, {
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`QR fetch failed: HTTP ${res.status}`);
  const data = await res.json();
  if (!data?.qrcode || !data?.qrcode_img_content) {
    throw new Error('QR response missing qrcode or qrcode_img_content');
  }
  return data;
}

async function pollStatus(qrcodeToken) {
  const res = await fetch(
    `${BASE_URL}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcodeToken)}`,
    {
      headers: { 'iLink-App-ClientVersion': '1' },
      signal: AbortSignal.timeout(40000),
    },
  );
  if (!res.ok) throw new Error(`status poll failed: HTTP ${res.status}`);
  return res.json();
}

function saveAccount(status) {
  if (!status?.bot_token) throw new Error('confirmed response has no bot_token');
  const accountId = String(status.ilink_bot_id ?? `weixin-${crypto.randomBytes(6).toString('hex')}`)
    .replaceAll('@', '-')
    .replaceAll('.', '-');
  const userId = status.ilink_user_id ?? undefined;
  const baseUrl = status.baseurl ?? BASE_URL;
  fs.mkdirSync(ACCOUNTS_DIR, { recursive: true });

  // Reuse the existing file when the same WeChat account logs in again.
  let finalId = accountId;
  try {
    for (const file of fs.readdirSync(ACCOUNTS_DIR)) {
      if (!file.endsWith('.json') || file.endsWith('.cursor.json')) continue;
      const other = JSON.parse(fs.readFileSync(path.join(ACCOUNTS_DIR, file), 'utf8'));
      if (userId && other.userId === userId) {
        finalId = file.replace(/\.json$/, '');
        break;
      }
    }
  } catch {}

  const filePath = path.join(ACCOUNTS_DIR, `${finalId}.json`);
  let existing = {};
  try { existing = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch {}
  const record = {
    ...existing,
    token: status.bot_token,
    baseUrl,
    ...(userId ? { userId } : {}),
    savedAt: new Date().toISOString(),
  };
  fs.writeFileSync(filePath, JSON.stringify(record, null, 2), { mode: 0o600 });
  return { accountId: finalId, userId };
}

/**
 * Run the WeChat ClawBot QR login flow and persist the account for weixin-mcp.
 * The QR image is (re)written to <stateDir>/qr/weixin-login.png.
 */
export async function loginWechat({ stateDir, print = (...args) => console.log(...args) }) {
  const qrPath = qrPathFor(stateDir);
  const statePath = path.join(stateDir, 'qr', 'login-state.json');
  const setState = (state, extra = {}) => {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, JSON.stringify({ state, updatedAt: new Date().toISOString(), ...extra }, null, 2));
  };
  const showQR = async (qrContent, label) => {
    await QRCode.toFile(qrPath, qrContent, {
      type: 'png', width: 420, margin: 2, errorCorrectionLevel: 'M',
    });
    print(`${label}: ${qrPath}`);
  };

  print('获取微信登录二维码…');
  let qr = await fetchQRCode();
  await showQR(qr.qrcode_img_content, 'QR_READY');
  setState('waiting_scan');
  print('请用微信扫码，并在手机上确认。');
  print('提示：需要最新版微信并启用「微信 ClawBot」插件；二维码过期会自动刷新。');

  let lastStatus = '';
  let refreshes = 0;
  for (let i = 0; i < MAX_CYCLES; i++) {
    await sleep(POLL_MS);
    let status;
    try {
      status = await pollStatus(qr.qrcode);
    } catch (err) {
      print(`轮询暂时失败，将重试: ${err?.message ?? String(err)}`);
      continue;
    }

    const state = status.status ?? 'unknown';
    if (state !== lastStatus) {
      print(`状态: ${state}`);
      lastStatus = state;
      if (state === 'scaned') setState('scanned');
    }

    if (state === 'confirmed') {
      const saved = saveAccount(status);
      setState('confirmed', { accountId: saved.accountId, userId: saved.userId ?? null });
      print(`LOGIN_OK account=${saved.accountId}`);
      print('登录凭证已保存。现在可以运行 start 启动机器人。');
      return saved;
    }

    if (state === 'expired') {
      refreshes++;
      print(`二维码已过期，正在刷新（第 ${refreshes} 次）…`);
      try {
        qr = await fetchQRCode();
        await showQR(qr.qrcode_img_content, 'QR_REFRESHED');
        setState('waiting_scan', { refreshes });
        lastStatus = '';
      } catch (err) {
        print(`刷新二维码失败，稍后重试: ${err?.message ?? String(err)}`);
      }
    }
  }
  setState('timeout');
  throw new Error('等待扫码超时');
}
