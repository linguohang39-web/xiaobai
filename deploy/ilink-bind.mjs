#!/usr/bin/env node
// 小白 · iLink 扫码绑定：申请二维码 -> 存 PNG -> 轮询 -> 保存凭据
import { writeFileSync, chmodSync, appendFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BASE = 'https://ilinkai.weixin.qq.com';
const QR_PNG = resolve(ROOT, 'data/ilink-qr.png');
const LOG = resolve(ROOT, 'data/ilink-bind.log');
const CREDS = resolve(ROOT, '.weixin-credentials.json');
const log = (m) => { const line = `[${new Date().toISOString()}] ${m}\n`; appendFileSync(LOG, line); console.log(line.trim()); };

async function req(method, url, body) {
  const r = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', 'iLink-App-Id': 'bot' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return text ? JSON.parse(text) : {};
}
const pick = (o, paths) => { for (const p of paths) { let c = o; for (const s of p.split('.')) c = c?.[s]; if (c) return c; } return null; };

const data = await req('POST', `${BASE}/ilink/bot/get_bot_qrcode?bot_type=3`, { local_token_list: [] })
  .catch(() => req('GET', `${BASE}/ilink/bot/get_bot_qrcode?bot_type=3`));
const key = pick(data, ['qrcode', 'data.qrcode']);
const img = pick(data, ['qrcode_img_content', 'data.qrcode_img_content']);
if (!key && !img) { log('FAIL no qrcode field'); process.exit(1); }
await QRCode.toFile(QR_PNG, String(img || key), { width: 640, margin: 2 });
log('QR_READY');

const started = Date.now();
let last = '';
while (Date.now() - started < 5 * 60 * 1000) {
  await new Promise(r => setTimeout(r, 2000));
  let resp;
  try { resp = await req('GET', `${BASE}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(key)}`); }
  catch (e) { log(`poll error ${e.message}`); continue; }
  const status = String(resp?.status ?? resp?.data?.status ?? 'wait').toLowerCase();
  if (status !== last) { log(`STATUS ${status}`); last = status; }
  if (status === 'confirmed') {
    const creds = {
      baseurl: (pick(resp, ['baseurl', 'data.baseurl']) || BASE).replace(/\/$/, ''),
      ilink_bot_id: pick(resp, ['ilink_bot_id', 'data.ilink_bot_id']),
      ilink_user_id: pick(resp, ['ilink_user_id', 'data.ilink_user_id']),
      bot_token: pick(resp, ['bot_token', 'data.bot_token']),
      created_at: new Date().toISOString(),
    };
    if (!creds.bot_token || !creds.ilink_bot_id) { log('FAIL confirmed but missing token/bot_id'); process.exit(1); }
    writeFileSync(CREDS, JSON.stringify(creds, null, 2) + '\n');
    try { chmodSync(CREDS, 0o600); } catch {}
    log('CONFIRMED credentials saved');
    process.exit(0);
  }
  if (['expired', 'cancelled', 'need_verifycode', 'verify_code_blocked'].includes(status)) { log(`END ${status}`); process.exit(1); }
}
log('TIMEOUT');
process.exit(1);
