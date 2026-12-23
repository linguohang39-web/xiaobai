/**
 * 每用户专属聊天 API 配置（管理员在后台逐个用户配置）
 *
 * 设计：
 *   - 表 user_api_configs（account_id 唯一）：base_url / api_key_enc / model /
 *     fallback_model / enabled。没配或未启用的用户走全局默认（.env 的
 *     CHAT_PROVIDER 配置，如 OpenAI 兼容端点的模型名）。
 *   - Key 用 AES-256-GCM 加密落库，密钥由 AUTH_SECRET / .auth-secret 派生
 *     （sha256(secret + ':user-api-config')），与 auth.mjs 同源 secret，
 *     不新增密钥文件。接口只回脱敏值（***后4位），不打日志。
 *   - 请求上下文用 AsyncLocalStorage 传 account_id：入口（API 中间件 /
 *     微信 handleMessage / 主动与定时任务逐 companion）setAccountApiContext，
 *     ai.mjs 的 chatCompleteWithRetry 读当前上下文决定走谁的配置。
 *     ALS 天然按异步链隔离，A 用户的请求绝不会串到 B 的 Key。
 *
 * Copyright (c) 2026 Xiaobai Contributors. MIT License.
 */

import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDb } from './db.mjs';
import { log } from './logger.mjs';

// ─── 请求上下文（account_id） ───────────────────────────────────────────────
const _als = new AsyncLocalStorage();

/** 在 accountId 上下文里跑 fn（入口包装用）。accountId 为空 = 全局默认。 */
export function runWithAccountApi(accountId, fn) {
  return _als.run({ accountId: accountId ? Number(accountId) : null }, fn);
}

/**
 * 把当前异步链的上下文切到 accountId（循环逐 companion 处理时用）。
 * 注意：调用方须处于 runWithAccountApi 包裹内（或每轮都重新 set），
 * 避免上下文泄漏到下一轮处理。
 */
export function setAccountApiContext(accountId) {
  _als.enterWith({ accountId: accountId ? Number(accountId) : null });
}

/** 按 companion 反查 owner 并切上下文（后台任务逐 companion 用）。 */
export function setAccountApiContextForCompanion(companionId) {
  let accountId = null;
  try {
    const row = getDb().prepare('SELECT owner_account_id FROM companions WHERE id = ?').get(companionId);
    accountId = row?.owner_account_id || null;
  } catch { /* 表/列异常时走全局 */ }
  setAccountApiContext(accountId);
  return accountId;
}

export function currentAccountId() {
  return _als.getStore()?.accountId || null;
}

// ─── Key 加密（AES-256-GCM，secret 派生） ───────────────────────────────────
const SECRET_FILE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)), '..', '.auth-secret',
);
let _encKey = null;
function encKey() {
  if (_encKey) return _encKey;
  let secret = '';
  if (process.env.AUTH_SECRET && process.env.AUTH_SECRET.length >= 32) {
    secret = process.env.AUTH_SECRET;
  } else if (existsSync(SECRET_FILE)) {
    secret = readFileSync(SECRET_FILE, 'utf-8').trim();
  }
  if (!secret || secret.length < 32) {
    // auth.mjs 首次启动会生成 .auth-secret；走到这里说明 secret 不可用。
    // 退化为进程内随机密钥：本次进程内可解密，重启后旧密文解不开（走全局兜底，
    // 管理员重填即可），绝不落明文。
    log('warn', '[user-api] AUTH_SECRET/.auth-secret 不可用，Key 加密退化为进程内密钥');
    secret = crypto.randomBytes(32).toString('hex');
  }
  _encKey = crypto.createHash('sha256').update(`${secret}:user-api-config`).digest();
  return _encKey;
}

function encryptKey(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encKey(), iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf-8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${enc.toString('base64')}`;
}

function decryptKey(stored) {
  if (!stored || typeof stored !== 'string') return null;
  const parts = stored.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') return null;
  try {
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm', encKey(), Buffer.from(parts[1], 'base64'),
    );
    decipher.setAuthTag(Buffer.from(parts[2], 'base64'));
    return Buffer.concat([
      decipher.update(Buffer.from(parts[3], 'base64')), decipher.final(),
    ]).toString('utf-8');
  } catch {
    return null; // secret 变更/密文损坏 → 视为未配置，走全局
  }
}

export function maskApiKey(key) {
  if (!key) return null;
  const s = String(key);
  return s.length <= 4 ? '***' : `***${s.slice(-4)}`;
}

// ─── 表 + CRUD ──────────────────────────────────────────────────────────────
let _tableReady = false;
function ensureTable() {
  if (_tableReady) return;
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS user_api_configs (
      account_id     INTEGER PRIMARY KEY REFERENCES user_accounts(id) ON DELETE CASCADE,
      base_url       TEXT NOT NULL,
      api_key_enc    TEXT NOT NULL,
      model          TEXT NOT NULL,
      fallback_model TEXT,
      enabled        INTEGER NOT NULL DEFAULT 1,
      updated_at     TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  _tableReady = true;
}

/**
 * 取某用户生效中的专属配置（含明文 Key，仅供服务端调用链使用，绝不回前端）。
 * 未配 / 未启用 / 解密失败 → null（走全局默认）。
 */
export function getUserApiConfig(accountId) {
  if (!accountId) return null;
  try {
    ensureTable();
    const row = getDb().prepare(
      'SELECT * FROM user_api_configs WHERE account_id = ? AND enabled = 1',
    ).get(Number(accountId));
    if (!row) return null;
    const apiKey = decryptKey(row.api_key_enc);
    if (!apiKey || !row.base_url || !row.model) return null;
    return {
      accountId: row.account_id,
      baseURL: row.base_url,
      apiKey,
      model: row.model,
      fallbackModel: row.fallback_model || '',
    };
  } catch (e) {
    log('warn', `[user-api] 读取配置失败 account=${accountId}: ${e.message}`);
    return null;
  }
}

/** 当前请求上下文对应的专属配置（无上下文/未配 → null 走全局）。 */
export function currentUserApiConfig() {
  return getUserApiConfig(currentAccountId());
}

/** 后台展示用状态（脱敏，绝不含明文 Key）。 */
export function getUserApiConfigStatus(accountId) {
  ensureTable();
  const row = getDb().prepare(
    'SELECT * FROM user_api_configs WHERE account_id = ?',
  ).get(Number(accountId));
  if (!row) return { configured: false, enabled: false };
  const apiKey = decryptKey(row.api_key_enc);
  return {
    configured: true,
    enabled: !!row.enabled,
    base_url: row.base_url,
    model: row.model,
    fallback_model: row.fallback_model || '',
    api_key_masked: maskApiKey(apiKey),
    key_decryptable: !!apiKey,
    updated_at: row.updated_at,
  };
}

/** 批量状态（账号列表徽标用）：Map<accountId, {configured, enabled, model}> */
export function listUserApiConfigStates() {
  ensureTable();
  const rows = getDb().prepare(
    'SELECT account_id, enabled, model FROM user_api_configs',
  ).all();
  return new Map(rows.map(r => [r.account_id, {
    configured: true, enabled: !!r.enabled, model: r.model,
  }]));
}

/**
 * 保存某用户配置。apiKey 留空 = 保留已存 Key（首次保存必须填）。
 * 调用方负责校验 URL/模型格式。返回脱敏状态。
 */
export function saveUserApiConfig(accountId, { baseURL, apiKey, model, fallbackModel, enabled }) {
  ensureTable();
  const db = getDb();
  const existing = db.prepare(
    'SELECT api_key_enc FROM user_api_configs WHERE account_id = ?',
  ).get(Number(accountId));
  const keyEnc = apiKey ? encryptKey(apiKey) : existing?.api_key_enc;
  if (!keyEnc) throw new Error('首次配置必须填写 API Key');
  db.prepare(`
    INSERT INTO user_api_configs (account_id, base_url, api_key_enc, model, fallback_model, enabled, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(account_id) DO UPDATE SET
      base_url = excluded.base_url,
      api_key_enc = excluded.api_key_enc,
      model = excluded.model,
      fallback_model = excluded.fallback_model,
      enabled = excluded.enabled,
      updated_at = CURRENT_TIMESTAMP
  `).run(
    Number(accountId), baseURL, keyEnc, model,
    fallbackModel || null, enabled ? 1 : 0,
  );
  return getUserApiConfigStatus(accountId);
}

export function deleteUserApiConfig(accountId) {
  ensureTable();
  getDb().prepare('DELETE FROM user_api_configs WHERE account_id = ?').run(Number(accountId));
}
