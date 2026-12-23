/**
 * 文本 embedding 提供商抽象
 *
 * 支持的 provider：
 *   - siliconflow 硅基流动 BAAI/bge-m3（免费，1024 维截断存 768，OpenAI 兼容）
 *   - zhipu     智谱 embedding-3（OpenAI 兼容）
 *   - gemini    Google gemini-embedding-001 (可截断维度)
 *   - openai    text-embedding-3-small
 *   - qwen      text-embedding-v3 (DashScope)
 *   - off       关闭（记忆走关键词召回）
 *
 * 配置：管理员后台「记忆 Embedding」保存到 app_settings（优先于 env），
 * 保存立即生效；占位符视为未配置；无 Key 优雅降级（返回 null，不刷屏）。
 * Key 只回脱敏值，不打日志。
 *
 * Copyright (c) 2026 Xiaobai Contributors. MIT License.
 */

import { log } from '../logger.mjs';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { getAppSetting, getDb } from '../db.mjs';
import { isPlaceholderSetting } from '../web_search.mjs';

export const EMBEDDING_REGISTRY = {
  siliconflow: {
    label: '硅基流动（免费）',
    apiKeyEnv: 'SILICONFLOW_API_KEY',
    baseURL: 'https://api.siliconflow.cn/v1',
    baseURLEnv: 'SILICONFLOW_EMBEDDING_BASE_URL',
    defaultModel: 'BAAI/bge-m3',
    note: '硅基流动 BAAI/bge-m3 免费（1024 维，存 768 维与现有记忆对齐）',
    link: 'https://cloud.siliconflow.cn/account/ak',
  },
  zhipu: {
    label: '智谱（推荐）',
    apiKeyEnv: 'ZHIPU_API_KEY',
    baseURL: 'https://open.bigmodel.cn/api/paas/v4',
    baseURLEnv: 'ZHIPU_EMBEDDING_BASE_URL',
    defaultModel: 'embedding-3',
    note: '智谱开放平台，embedding 有免费额度',
    link: 'https://open.bigmodel.cn/',
  },
  gemini: {
    label: 'Google Gemini',
    apiKeyEnv: 'GEMINI_API_KEY',
    defaultModel: 'gemini-embedding-001',
    note: 'gemini-embedding-001',
    link: 'https://aistudio.google.com/',
  },
  openai: {
    label: 'OpenAI',
    apiKeyEnv: 'OPENAI_API_KEY',
    baseURL: 'https://api.openai.com/v1',
    baseURLEnv: 'OPENAI_EMBEDDING_BASE_URL',
    defaultModel: 'text-embedding-3-small',
    note: 'text-embedding-3-small',
    link: 'https://platform.openai.com/',
  },
  qwen: {
    label: '通义千问 DashScope',
    apiKeyEnv: 'QWEN_API_KEY',
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    baseURLEnv: 'QWEN_EMBEDDING_BASE_URL',
    defaultModel: 'text-embedding-v3',
    note: 'text-embedding-v3',
    link: 'https://dashscope.console.aliyun.com/',
  },
};

const DISABLED = new Set(['', 'off', 'none', 'disabled']);
const DIM = Number(process.env.EMBEDDING_DIM) || 768;

// app_settings 优先于 env；空字符串/'off' 是管理员显式清除/关闭，同样优先；
// 占位符视为未配置（继续看 env，env 也是占位符则未配置）。
function effectiveSetting(key) {
  if (!key) return { value: '', source: 'missing' };
  let dbValue;
  try { dbValue = getAppSetting(key); } catch { dbValue = undefined; }
  if (dbValue !== undefined && dbValue !== null && !isPlaceholderSetting(String(dbValue))) {
    return { value: String(dbValue).trim(), source: 'app_settings' };
  }
  const envValue = process.env[key];
  if (envValue && !isPlaceholderSetting(envValue)) {
    return { value: String(envValue).trim(), source: 'env' };
  }
  const hasPlaceholder = isPlaceholderSetting(String(dbValue ?? '')) || isPlaceholderSetting(envValue || '');
  return { value: '', source: hasPlaceholder ? 'placeholder' : 'missing' };
}

function activeProviderId() {
  const raw = effectiveSetting('EMBEDDING_PROVIDER');
  // 未配置时默认 zhipu（无 Key 仍降级），与后台默认选择一致
  const name = (raw.value || 'zhipu').toLowerCase();
  return DISABLED.has(name) ? '' : name;
}

function resolveConfig(providerId, overrides = {}) {
  const entry = EMBEDDING_REGISTRY[providerId];
  if (!entry) return null;
  const keySetting = effectiveSetting(entry.apiKeyEnv);
  const modelSetting = effectiveSetting('EMBEDDING_MODEL');
  const baseSetting = entry.baseURLEnv ? effectiveSetting(entry.baseURLEnv) : { value: '', source: 'missing' };
  return {
    id: providerId,
    entry,
    apiKey: (typeof overrides.apiKey === 'string' && overrides.apiKey.trim())
      ? overrides.apiKey.trim() : keySetting.value,
    keySource: keySetting.source,
    model: (typeof overrides.model === 'string' && overrides.model.trim())
      ? overrides.model.trim()
      : (modelSetting.value || entry.defaultModel),
    baseURL: (typeof overrides.baseURL === 'string' && overrides.baseURL.trim())
      ? overrides.baseURL.trim().replace(/\/$/, '')
      : (baseSetting.value || entry.baseURL || ''),
  };
}

export function maskEmbeddingApiKey(s) {
  if (!s || s.length < 8) return '****';
  return `${s.slice(0, 4)}-***${s.slice(-4)}`;
}

export function getActiveEmbeddingProvider() {
  const id = activeProviderId();
  if (!id) return { id: '', label: '', model: '', dim: DIM, configured: false };
  const cfg = resolveConfig(id);
  if (!cfg) return { id, label: '(未知)', model: '', dim: DIM, configured: false };
  return {
    id, label: cfg.entry.label, model: cfg.model, dim: DIM,
    configured: Boolean(cfg.apiKey),
  };
}

/** 管理员后台用：当前生效配置 + 各 provider 状态（Key 只给脱敏值）。 */
export function getEmbeddingConfigStatus() {
  const providerSetting = effectiveSetting('EMBEDDING_PROVIDER');
  const activeId = activeProviderId();
  const providers = {};
  for (const [id, entry] of Object.entries(EMBEDDING_REGISTRY)) {
    const key = effectiveSetting(entry.apiKeyEnv);
    providers[id] = {
      label: entry.label,
      note: entry.note || '',
      link: entry.link || '',
      default_model: entry.defaultModel,
      configured: Boolean(key.value),
      status: key.value ? 'configured' : key.source,
      masked_key: key.value ? maskEmbeddingApiKey(key.value) : '',
      key_source: key.source,
    };
  }
  const modelSetting = effectiveSetting('EMBEDDING_MODEL');
  const active = getActiveEmbeddingProvider();
  return {
    provider: activeId,
    provider_source: providerSetting.source,
    configured: Boolean(active.configured),
    model: active.model || '',
    model_source: modelSetting.source,
    dim: DIM,
    providers,
  };
}

async function geminiEmbed({ apiKey, model, text }) {
  const genAI = new GoogleGenerativeAI(apiKey);
  const m = genAI.getGenerativeModel({ model });
  const result = await m.embedContent({
    content: { parts: [{ text }] },
    outputDimensionality: DIM,
  });
  return result?.embedding?.values || null;
}

async function openaiCompatEmbed({ baseURL, apiKey, model, text }) {
  const resp = await fetch(`${baseURL}/embeddings`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, input: text }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!resp.ok) {
    // 错误体可能回显请求信息，只取状态码与短摘要，调用方再脱敏
    const body = (await resp.text()).slice(0, 200);
    throw new Error(`embedding HTTP ${resp.status}: ${body}`);
  }
  const data = await resp.json();
  const vec = data?.data?.[0]?.embedding;
  if (!Array.isArray(vec)) return null;
  return vec.slice(0, DIM);
}

async function embedWithConfig(cfg, text) {
  if (cfg.id === 'gemini') return geminiEmbed({ apiKey: cfg.apiKey, model: cfg.model, text });
  return openaiCompatEmbed({ baseURL: cfg.baseURL, apiKey: cfg.apiKey, model: cfg.model, text });
}

let _warnedNoKeyFor = '';
export async function embedText(text) {
  if (!text || typeof text !== 'string') return null;
  const trimmed = text.trim().slice(0, 2000);
  if (!trimmed) return null;
  const id = activeProviderId();
  if (!id) return null; // 已关闭：静默降级
  const cfg = resolveConfig(id);
  if (!cfg) return null;
  if (!cfg.apiKey) {
    if (_warnedNoKeyFor !== id) {
      _warnedNoKeyFor = id;
      log('info', `[embedding] ${id} 未配置 API Key，记忆语义检索降级为关键词召回（后台「记忆 Embedding」可填）`);
    }
    return null;
  }
  try {
    return await embedWithConfig(cfg, trimmed);
  } catch (err) {
    log('warn', `[embedding] 失败 provider=${id}: ${String(err.message).slice(0, 160)}`);
    return null;
  }
}

/** 管理员测试连通：真发一条短文本，返回维度/耗时。overrides 可带未保存的 Key/模型。 */
export async function testEmbeddingProvider(providerId, overrides = {}) {
  const id = (providerId || activeProviderId() || '').toLowerCase();
  const cfg = resolveConfig(id, overrides);
  if (!cfg) throw new Error(`未知 embedding provider: ${id || '(空)'}`);
  if (!cfg.apiKey) throw new Error('未配置 API Key，请先填写');
  const t0 = Date.now();
  const vec = await embedWithConfig(cfg, '小白记忆测试');
  if (!Array.isArray(vec) || vec.length === 0) throw new Error('上游未返回向量');
  return {
    provider: id, label: cfg.entry.label, model: cfg.model,
    dim: vec.length, latency_ms: Date.now() - t0,
  };
}

// ─── 已有记忆向量补建 ──────────────────────────────────────────────────────
// 配置生效后分批给 embedding IS NULL 的记忆补向量：单并发、批间停顿、
// 失败冷却，不抢聊天。日志只记数量。
let _backfillRunning = false;
let _backfillCooldownUntil = 0;

export function scheduleEmbeddingBackfill(reason = 'config') {
  if (_backfillRunning) return { scheduled: false, reason: 'already-running' };
  if (Date.now() < _backfillCooldownUntil) return { scheduled: false, reason: 'cooldown' };
  const active = getActiveEmbeddingProvider();
  if (!active.configured) return { scheduled: false, reason: 'not-configured' };
  _backfillRunning = true;
  setImmediate(() => {
    runEmbeddingBackfill()
      .catch((e) => log('warn', `[embedding] 补建异常: ${String(e.message).slice(0, 160)}`))
      .finally(() => { _backfillRunning = false; });
  });
  log('info', `[embedding] 已安排记忆向量补建 reason=${reason}`);
  return { scheduled: true };
}

async function runEmbeddingBackfill() {
  const db = getDb();
  let total = 0;
  let failed = 0;
  for (;;) {
    const rows = db.prepare(
      `SELECT id, content FROM companion_memories
       WHERE embedding IS NULL AND content IS NOT NULL AND length(content) > 0
       ORDER BY id ASC LIMIT 20`,
    ).all();
    if (!rows.length) break;
    for (const row of rows) {
      const vec = await embedText(row.content);
      if (Array.isArray(vec) && vec.length) {
        const buf = Buffer.from(new Float32Array(vec).buffer);
        db.prepare('UPDATE companion_memories SET embedding = ? WHERE id = ? AND embedding IS NULL')
          .run(buf, row.id);
        total += 1;
      } else {
        failed += 1;
      }
      // 单并发 + 小停顿，给聊天让路
      await new Promise((r) => setTimeout(r, 120));
    }
    if (failed > 0 && total === 0) {
      // 整批全失败：上游大概率不可用，冷却 30 分钟别打爆
      _backfillCooldownUntil = Date.now() + 30 * 60_000;
      log('warn', `[embedding] 补建整批失败，冷却 30 分钟 failed=${failed}`);
      return;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  if (total || failed) log('info', `[embedding] 补建完成 updated=${total} failed=${failed}`);
}
