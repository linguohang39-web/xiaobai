/**
 * 管理员认证模块
 *
 * - 首次启动自动生成 20 位随机密码，写入 .admin-credentials（mode 0600）
 * - 用户名固定为 'admin'
 * - 登录后下发 30 分钟有效的 admin JWT（与普通用户 token 区分：payload.role = 'admin'）
 * - requireAdmin 中间件校验 token 并注入 req.adminUser
 *
 * 查看密码：cat ./.admin-credentials（项目根目录）
 *
 * Copyright (c) 2026 Xiaobai Contributors. MIT License.
 */

import crypto from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, chmodSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { log } from './logger.mjs';

// 凭据落 XIAOBAI_DATA_DIR（Docker=可写的 /app/data 卷·非 root 亦可写·且随卷持久=重启不轮换）；
// 未设时回退项目根（裸机旧行为字节不变）。修 Docker 非 root 写 /app 根 EACCES。
const DATA_DIR = process.env.XIAOBAI_DATA_DIR || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CRED_FILE = path.join(DATA_DIR, '.admin-credentials');
const SECRET_FILE = path.join(DATA_DIR, '.admin-secret');
const TOKEN_TTL_MS = 30 * 60 * 1000;
const PASSWORD_LEN = 20;
const PASSWORD_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'; // 去掉易混淆字符

let SECRET = null;
// systemd ProtectSystem=strict 下项目根只读（EROFS），secret 落 data/ 子目录
// （ReadWritePaths 已放行）；主路径可读时优先用主路径，兼容旧部署。
const SECRET_FILE_FALLBACK = path.join(DATA_DIR, 'data', '.admin-secret');
function getSecret() {
  if (SECRET) return SECRET;
  for (const f of [SECRET_FILE, SECRET_FILE_FALLBACK]) {
    try {
      if (existsSync(f)) {
        const v = readFileSync(f, 'utf-8').trim();
        if (v.length >= 32) { SECRET = v; return SECRET; }
      }
    } catch { /* 继续试下一个路径 */ }
  }
  SECRET = crypto.randomBytes(48).toString('hex');
  for (const f of [SECRET_FILE, SECRET_FILE_FALLBACK]) {
    try {
      mkdirSync(path.dirname(f), { recursive: true });
      writeFileSync(f, SECRET, { encoding: 'utf-8', mode: 0o600 });
      chmodSync(f, 0o600);
      return SECRET;
    } catch { /* 主路径只读时落 fallback，不刷错误日志 */ }
  }
  log('warn', '[Admin] admin secret 无法落盘（重启后 admin token 失效，需重新登录）');
  return SECRET;
}

function generatePassword(len = PASSWORD_LEN) {
  const bytes = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) {
    out += PASSWORD_CHARS[bytes[i] % PASSWORD_CHARS.length];
  }
  return out;
}

// admin 密码 scrypt 哈希（P0：.admin-credentials 不再明文存密码）
function hashPassword(password, salt = crypto.randomBytes(16)) {
  const saltBuf = Buffer.isBuffer(salt) ? salt : Buffer.from(String(salt), 'hex');
  return { saltHex: saltBuf.toString('hex'), hashHex: crypto.scryptSync(String(password), saltBuf, 32).toString('hex') };
}
function verifyPassword(password, saltHex, hashHex) {
  try {
    const hash = crypto.scryptSync(String(password), Buffer.from(saltHex, 'hex'), 32);
    const want = Buffer.from(hashHex, 'hex');
    return hash.length === want.length && crypto.timingSafeEqual(hash, want);
  } catch { return false; }
}

/**
 * 读取或初始化管理员凭据。返回 { username, salt, hash }。
 * 没有凭据文件时自动生成并打印一次明文密码到日志；旧明文凭据自动升级为 scrypt 哈希（密码不变）。
 */
export function loadAdminCredentials() {
  if (existsSync(CRED_FILE)) {
    const raw = readFileSync(CRED_FILE, 'utf-8').trim();
    const parts = raw.split(':');
    // 新格式：username:scrypt:salt:hash
    if (parts.length === 4 && parts[1] === 'scrypt') {
      return { username: parts[0], salt: parts[2], hash: parts[3] };
    }
    // 旧明文格式 username:password → 自动升级为 scrypt 哈希（密码不变，用户继续用原密码登录）
    if (parts.length === 2 && parts[0] && parts[1]) {
      const { saltHex, hashHex } = hashPassword(parts[1]);
      try {
        writeFileSync(CRED_FILE, `${parts[0]}:scrypt:${saltHex}:${hashHex}`, { encoding: 'utf-8', mode: 0o600 });
        chmodSync(CRED_FILE, 0o600);
        log('info', '[Admin] 凭据已从明文升级为 scrypt 哈希（密码不变，仍用原密码登录）');
      } catch (e) { log('warn', `[Admin] 哈希升级写入失败: ${e.message}`); }
      return { username: parts[0], salt: saltHex, hash: hashHex };
    }
    log('warn', `[Admin] 凭据文件格式损坏，将重新生成`);
  }
  const username = 'admin';
  const password = generatePassword();
  const { saltHex, hashHex } = hashPassword(password);
  try {
    writeFileSync(CRED_FILE, `${username}:scrypt:${saltHex}:${hashHex}`, { encoding: 'utf-8', mode: 0o600 });
    chmodSync(CRED_FILE, 0o600);
    log('info', '======================================================');
    log('info', '  [Admin] 已生成管理员凭据：');
    log('info', `  username: ${username}`);
    log('info', `  password: ${password}`);
    log('info', `  文件位置：${CRED_FILE}（仅存哈希）`);
    log('info', '  请妥善保存此密码，登录后无法找回（可重新生成）');
    log('info', '======================================================');
  } catch (e) {
    log('error', `[Admin] 无法写入凭据文件: ${e.message}`);
  }
  return { username, salt: saltHex, hash: hashHex };
}

/**
 * Docker/远程首次初始化令牌（不弱化安全）。
 * local 模式 + 零账号 + 未显式设 XIAOBAI_SETUP_TOKEN 时，自动生成一次性强随机 setup token 并打印日志：
 *   · 本机 localhost 建号：isLocalhostRequest 直接放行，无需它；
 *   · Docker/远程建号：容器端口映射下 req.ip=网桥网关≠127.0.0.1，用此 token 走同一 setupTokenMatches
 *     校验路径（与显式设 XIAOBAI_SETUP_TOKEN 等价）。零账号窗口一过（首账号建成）即永久失效。
 */
export function ensureSetupToken(userCount = 0) {
  if (process.env.XIAOBAI_SETUP_TOKEN) return;                                  // 用户已显式设，尊重
  const isLocalMode = (process.env.AUTH_MODE || 'local').toLowerCase() !== 'email';
  if (!isLocalMode || userCount > 0) return;                                 // 非 local 或已初始化
  const token = crypto.randomBytes(24).toString('hex');
  process.env.XIAOBAI_SETUP_TOKEN = token;
  log('info', '======================================================');
  log('info', '  [Setup] 首次初始化令牌（Docker/远程首次建号用）：');
  log('info', `  ${token}`);
  log('info', '  · 本机 localhost 打开 setup 页建号：无需填它');
  log('info', '  · Docker/远程：在 setup 页「初始化令牌」栏填入此值');
  log('info', '======================================================');
}

/**
 * 重新生成管理员密码并写回文件。返回新密码。
 */
export function regenerateAdminPassword() {
  const current = loadAdminCredentials();
  const newPassword = generatePassword();
  const { saltHex, hashHex } = hashPassword(newPassword);
  writeFileSync(CRED_FILE, `${current.username}:scrypt:${saltHex}:${hashHex}`, { encoding: 'utf-8', mode: 0o600 });
  chmodSync(CRED_FILE, 0o600);
  log('info', `[Admin] 管理员密码已重新生成`);
  return newPassword;
}

function b64u(buf) {
  return Buffer.from(buf).toString('base64')
    .replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}
function b64uDecode(str) {
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  return Buffer.from(str.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64');
}

export function signAdminToken(payload = {}, ttlMs = TOKEN_TTL_MS) {
  const body = { ...payload, role: 'admin', iat: Date.now(), exp: Date.now() + ttlMs };
  const head = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const data = b64u(JSON.stringify(body));
  const sig = b64u(crypto.createHmac('sha256', getSecret()).update(`${head}.${data}`).digest());
  return `${head}.${data}.${sig}`;
}

export function verifyAdminToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [head, data, sig] = parts;
  const expected = b64u(crypto.createHmac('sha256', getSecret()).update(`${head}.${data}`).digest());
  const got = Buffer.from(sig);
  const want = Buffer.from(expected);
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  try {
    const payload = JSON.parse(b64uDecode(data).toString('utf-8'));
    if (payload.role !== 'admin') return null;
    if (typeof payload.exp === 'number' && payload.exp > Date.now()) return payload;
  } catch { /* fall through */ }
  return null;
}

/**
 * 校验登录凭据 — 常量时间比较，防止时序攻击
 */
export function verifyAdminCredentials(username, password) {
  const cred = loadAdminCredentials();
  if (typeof username !== 'string' || typeof password !== 'string') return false;
  const u = Buffer.from(username);
  const eu = Buffer.from(cred.username);
  if (u.length !== eu.length || !crypto.timingSafeEqual(u, eu)) return false;
  return verifyPassword(password, cred.salt, cred.hash);
}

export function requireAdmin(req, res, next) {
  const bearer = req.get('authorization') || '';
  const m = bearer.match(/^Bearer\s+(.+)$/i);
  const token = m ? m[1].trim() : (req.get('x-admin-token') || '').trim();
  if (!token) return res.status(401).json({ ok: false, message: '需要管理员登录' });
  const payload = verifyAdminToken(token);
  if (!payload) return res.status(401).json({ ok: false, message: '管理员登录已过期，请重新登录' });
  req.adminUser = { username: payload.username || 'admin' };
  next();
}
