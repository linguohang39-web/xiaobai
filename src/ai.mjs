/**
 * AI 集成模块（业务层）
 *
 * 注意：本文件不再直接调用任何具体厂商 API。
 * 所有 chat/image/vision/asr/embedding 都委托给 `src/providers/` 下的抽象层，
 * 由用户在 .env 中通过 *_PROVIDER 环境变量切换实际后端。
 *
 * 支持的 provider 全集：
 *   chat:      deepseek / openai / anthropic / xai / zhipu / doubao / qwen / kimi / wenxin
 *   image:     zhipu / qwen / doubao / wenxin / openai
 *   vision:    zhipu / openai / qwen / doubao / anthropic
 *   asr:       gemini / openai / qwen / xunfei / tencent
 *   embedding: gemini / openai / zhipu / qwen
 *
 * Copyright (c) 2026 Xiaobai Contributors. MIT License.
 */

import { log } from './logger.mjs';
import { recordAiUsage, recordAiUsageEvent, DEFAULT_COMPANION_NAME, getDb } from './db.mjs';
import { chatComplete } from './providers/chat.mjs';
import { imageGenerate } from './providers/image.mjs';
import { visionRecognize } from './providers/vision.mjs';
import { asrRecognize } from './providers/asr.mjs';
import { embedText as _embedText } from './providers/embedding.mjs';
import { shouldSearch, webSearch, formatSearchContext } from './web_search.mjs';
import { currentUserApiConfig, getUserApiConfig, currentAccountId } from './user_api.mjs';
import { getFallbackChannelConfig } from './fallback_channel.mjs';
import { buildCharacterSeedMeta, validateGeneratedCharacter, guardGeneratedText, buildSafeDefaultCharacter, collectSeedPoints } from './character_seed.mjs';   // PR-3.2 commit B

// ─── v1.9.0 #2: Provider retry wrapper（单 provider 内退避，不做跨 provider fallback） ──
// 三类瞬时故障 → 重试：超时 / 429 / 5xx / 网络错
// 三类持久故障 → 立即抛：401 key 错误 / 403 权限 / 400 prompt 格式 / 404 模型不存在
const PROVIDER_RETRY_MAX = Math.max(0, Number(process.env.PROVIDER_RETRY_MAX ?? 2));
// 退避基线（指数 3 倍）：默认 250ms → 750 → 2250。调高让重试更耐心，调低更激进。
const PROVIDER_RETRY_BASE_MS = Math.max(0, Number(process.env.PROVIDER_RETRY_BASE_DELAY_MS ?? 250));

function isRetryableError(err) {
  if (!err) return false;
  // 1. SDK 上的 status 字段（OpenAI APIError 等）
  if (typeof err.status === 'number') {
    if (err.status === 429) return true;
    if (err.status >= 500 && err.status <= 599) return true;
    // 401/403/400/404 → 不 retry
    return false;
  }
  // 2. message 里包含明确 HTTP 状态
  const msg = String(err.message || err);
  if (/HTTP\s+(?:429|5\d{2})/i.test(msg)) return true;
  if (/HTTP\s+(?:400|401|403|404)/i.test(msg)) return false;
  // 3. 网络/超时类
  if (/timeout|timed out|abort|ECONNREFUSED|ETIMEDOUT|ECONNRESET|ENOTFOUND|ENETUNREACH|EAI_AGAIN|socket hang up|fetch failed|network/i.test(msg)) {
    return true;
  }
  // 4. 未知错误 → 保守起见**不** retry（避免无脑重复 prompt 格式错误这种持久故障）
  return false;
}

// ─── 失败率/延迟：健康度路由 + 超时切备用 + 后台让路 + 指标日志 ─────────────
// 背景（2026-12-23 实测）：模型上游波动时主模型单趟可拖到 14–30s 甚至 abort，
// extract 类 30s 超时反复失败、日程补建循环抢上游。策略：
//   1. 聊天：首选 CHAT_PRIMARY_TIMEOUT_MS（默认 10s）无响应切备用模型；
//      健康度路由——记录各模型近 20 次成功率/延迟，备用明显更稳时自动先走备用
//      （仍失败再切回首选），上游恢复后自动切回。不做双发竞速（费 token+抢上游）。
//   2. 后台（日程/提取/画像/日记）：超时放宽 BG_LLM_TIMEOUT_MS（默认 75s），
//      主超时切备用、指数退避（2s/6s），全局信号量限并发+给聊天让路。
//   3. 每轮打一行 [ai][metric]（模型/耗时/切换/成败，不含聊天内容/Key）。
const CHAT_PRIMARY_TIMEOUT_MS = Math.max(3_000, Number(process.env.CHAT_PRIMARY_TIMEOUT_MS ?? 10_000));
const CHAT_FALLBACK_TIMEOUT_MS = Math.max(5_000, Number(process.env.CHAT_FALLBACK_TIMEOUT_MS ?? 15_000));
const BG_LLM_TIMEOUT_MS = Math.max(15_000, Number(process.env.BG_LLM_TIMEOUT_MS ?? 75_000));
const BG_LLM_CONCURRENCY = Math.max(1, Number(process.env.BG_LLM_CONCURRENCY ?? 2));
const BG_LLM_CHAT_WAIT_MS = Math.max(0, Number(process.env.BG_LLM_CHAT_WAIT_MS ?? 45_000));

let _activeChatCalls = 0;
let _activeBgCalls = 0;
const _bgWaiters = new Set();

function _notifyBgWaiters() {
  for (const wake of [..._bgWaiters]) wake();
}

async function acquireBackgroundSlot(label) {
  const t0 = Date.now();
  for (;;) {
    const chatBusy = _activeChatCalls > 0 && (Date.now() - t0) < BG_LLM_CHAT_WAIT_MS;
    if (_activeBgCalls < BG_LLM_CONCURRENCY && !chatBusy) {
      _activeBgCalls++;
      const waited = Date.now() - t0;
      if (waited > 1_000) log('info', `[ai] 后台任务 ${label} 让路聊天等待 ${waited}ms 后开始 (bg=${_activeBgCalls}/${BG_LLM_CONCURRENCY})`);
      return;
    }
    await new Promise((resolve) => {
      const wake = () => { clearTimeout(timer); _bgWaiters.delete(wake); resolve(); };
      const timer = setTimeout(wake, 1_000);
      _bgWaiters.add(wake);
    });
  }
}

function releaseBackgroundSlot() {
  _activeBgCalls = Math.max(0, _activeBgCalls - 1);
  _notifyBgWaiters();
}

async function withBackgroundSlot(label, fn) {
  await acquireBackgroundSlot(label);
  try {
    return await fn();
  } finally {
    releaseBackgroundSlot();
  }
}

function fallbackModelName() {
  if (process.env.FALLBACK_MODEL !== undefined) return process.env.FALLBACK_MODEL.trim();
  return ''; // 未配置 FALLBACK_MODEL 时不启用备用模型
}

function primaryModelName() {
  return (process.env.CHAT_MODEL || process.env.OPENAI_COMPATIBLE_MODEL || '').trim();
}

// ─── 模型健康度（近 20 次滑动窗口，进程内） ─────────────────────────────────
const _modelHealth = new Map(); // model -> [{ok, ms, at}]
export function recordModelHealth(model, ok, ms) {
  if (!model) return;
  const arr = _modelHealth.get(model) || [];
  arr.push({ ok: !!ok, ms, at: Date.now() });
  while (arr.length > 20) arr.shift();
  _modelHealth.set(model, arr);
}
export function modelHealthScore(model) {
  const arr = (_modelHealth.get(model) || []).filter(r => Date.now() - r.at < 30 * 60_000);
  if (arr.length < 3) return null; // 样本太少不路由
  const okRate = arr.filter(r => r.ok).length / arr.length;
  const okMs = arr.filter(r => r.ok).map(r => r.ms);
  const avgMs = okMs.length ? okMs.reduce((a, b) => a + b, 0) / okMs.length : 30_000;
  return { n: arr.length, okRate, avgMs };
}
// 备用明显更稳（成功率高 20pp 以上，或成功率不差且快一倍以上）→ 先走备用
export function preferFallbackFirst(primary, fallback) {
  const p = modelHealthScore(primary);
  const f = modelHealthScore(fallback);
  if (!p || !f) return false;
  if (f.okRate - p.okRate >= 0.2) return true;
  if (f.okRate >= p.okRate && f.avgMs * 2 < p.avgMs && p.avgMs > 6_000) return true;
  return false;
}

// ─── 熔断器：模型连败冷却，冷却期内直接走备用，不再每轮等满超时 ─────────────
// 连败 CIRCUIT_FAIL_THRESHOLD（默认 3）次 → 熔断 CIRCUIT_COOLDOWN_MS（默认 60s），
// 再次熔断翻倍封顶 5 分钟；任一成功清零。按 healthKey 隔离（每用户独立）。
const CIRCUIT_FAIL_THRESHOLD = Math.max(2, Number(process.env.CIRCUIT_FAIL_THRESHOLD ?? 3));
const CIRCUIT_COOLDOWN_MS = Math.max(5_000, Number(process.env.CIRCUIT_COOLDOWN_MS ?? 60_000));
const _circuit = new Map(); // key -> { fails, openUntil, cooldown }
export function circuitOpen(key) {
  const c = _circuit.get(key);
  return !!(c && c.openUntil > Date.now());
}
export function recordCircuit(key, ok) {
  if (!key) return;
  if (ok) { _circuit.delete(key); return; }
  const c = _circuit.get(key) || { fails: 0, openUntil: 0, cooldown: CIRCUIT_COOLDOWN_MS };
  c.fails++;
  if (c.fails >= CIRCUIT_FAIL_THRESHOLD) {
    c.openUntil = Date.now() + c.cooldown;
    log('warn', `[ai] 熔断 ${key} 连败 ${c.fails} 次，冷却 ${Math.round(c.cooldown / 1000)}s`);
    c.cooldown = Math.min(c.cooldown * 2, 300_000);
    c.fails = 0;
  }
  _circuit.set(key, c);
}

// ─── 429 退避：尊重 Retry-After（header 或错误文案 "retry in 16s"）+ 抖动 ──────
export function retryAfterMs(err) {
  try {
    const h = err?.headers || err?.response?.headers;
    const v = typeof h?.get === 'function' ? h.get('retry-after') : (h?.['retry-after'] ?? h?.['Retry-After']);
    if (v != null) {
      const sec = Number(v);
      if (Number.isFinite(sec) && sec > 0) return sec * 1000;
      const at = Date.parse(v);
      if (Number.isFinite(at)) return Math.max(0, at - Date.now());
    }
  } catch { /* 忽略，走文案解析 */ }
  const m = String(err?.message || err || '').match(/retry(?:\s+after|\s+in)?\s+(\d+(?:\.\d+)?)\s*s/i);
  return m ? Number(m[1]) * 1000 : 0;
}
function backoffDelayMs(err, isChat) {
  const ra = retryAfterMs(err);
  const base = ra > 0 ? ra : 1_000;
  const cap = isChat ? 8_000 : 30_000; // 聊天不让用户等太久，后台耐心等
  return Math.min(base, cap) + Math.round(Math.random() * 500);
}

/**
 * @param {Object} args  chatComplete 参数
 * @param {Object} opts
 * @param {string} opts.label  日志标签
 * @param {'chat'|'background'} opts.priority  chat=用户驱动（短超时+健康路由）；
 *        background=非实时（长超时+退避+限并发让路，同样可切备用模型）
 * @param {boolean} opts.allowModelFallback  是否允许切备用模型（默认 true）
 */
async function chatCompleteWithRetry(args, { label = 'chat', priority = 'background', allowModelFallback = true, accountId = null, tier = null } = {}) {
  const isChat = priority === 'chat';
  if (isChat) _activeChatCalls++;
  const tStart = Date.now();
  let attempts = 0;
  let lastModel;
  try {
    // 每用户专属 API：显式 accountId 优先，其次请求上下文（ALS）。
    // 配了专属 API 的用户全部走自己的端点/模型对；没配走全局默认。
    const userApi = accountId ? getUserApiConfig(accountId) : currentUserApiConfig();
    const fb = allowModelFallback
      ? (userApi ? (userApi.fallbackModel || '') : fallbackModelName())
      : '';
    const primary = userApi ? userApi.model : primaryModelName();
    // 健康度按用户隔离（同名模型不同端点互不污染路由判断）
    const healthKey = (m) => (userApi ? `u${userApi.accountId}:${m}` : m);
    const useFallback = !!fb && fb !== primary && !args.model;
    // 聊天类小超时判定（minor/photo 8s）尊重 caller 上限；后台默认放宽到 75s
    const normalTimeout = isChat
      ? (args.timeout_ms ?? 30_000)
      : Math.max(args.timeout_ms ?? 0, BG_LLM_TIMEOUT_MS);
    let plan;
    // 熔断 + 任务分级：light 任务（分类/判定/提取）先走小模型（备用位），主回复走首选；
    // 首选熔断冷却中直接走备用，备用熔断则只走首选；双熔断仍探活首选一趟。
    const primaryOpen = useFallback && circuitOpen(healthKey(primary));
    const fbOpen = useFallback && circuitOpen(healthKey(fb));
    const lightFirst = tier === 'light' && useFallback && !fbOpen;
    if (useFallback && primaryOpen && !fbOpen) {
      log('info', `[ai] ${label} 首选 ${primary} 熔断冷却中，直接走备用 ${fb}`);
      plan = isChat
        ? [{ tag: 'fallback', model: fb, timeout_ms: Math.min(normalTimeout, CHAT_FALLBACK_TIMEOUT_MS) },
           { tag: 'fallback-retry', model: fb, timeout_ms: normalTimeout }]
        : [{ tag: 'fallback', model: fb, timeout_ms: Math.min(normalTimeout, 45_000), delayBeforeMs: 0 },
           { tag: 'fallback-retry', model: fb, timeout_ms: normalTimeout, delayBeforeMs: 4_000 }];
    } else if (useFallback && fbOpen && !primaryOpen) {
      plan = isChat
        ? [{ tag: 'primary', model: undefined, timeout_ms: Math.min(normalTimeout, CHAT_PRIMARY_TIMEOUT_MS) },
           { tag: 'primary-retry', model: undefined, timeout_ms: normalTimeout }]
        : [{ tag: 'primary', model: undefined, timeout_ms: Math.min(normalTimeout, 45_000), delayBeforeMs: 0 },
           { tag: 'primary-retry', model: undefined, timeout_ms: normalTimeout, delayBeforeMs: 4_000 }];
    } else if (useFallback && isChat) {
      const fbFirst = lightFirst || preferFallbackFirst(healthKey(primary), healthKey(fb));
      if (fbFirst) log('info', `[ai] ${label} 健康路由：备用 ${fb} 近期更稳，先走备用`);
      const first = fbFirst
        ? { tag: 'fallback-first', model: fb, timeout_ms: Math.min(normalTimeout, CHAT_PRIMARY_TIMEOUT_MS) }
        : { tag: 'primary', model: undefined, timeout_ms: Math.min(normalTimeout, CHAT_PRIMARY_TIMEOUT_MS) };
      const second = fbFirst
        ? { tag: 'primary', model: undefined, timeout_ms: CHAT_FALLBACK_TIMEOUT_MS }
        : { tag: 'fallback', model: fb, timeout_ms: CHAT_FALLBACK_TIMEOUT_MS };
      plan = [first, second, { tag: 'primary-retry', model: undefined, timeout_ms: normalTimeout }];
    } else if (useFallback) {
      // 后台：light 任务小模型先行（提取/分类），否则主 45s → 备用 45s → 主 75s
      plan = lightFirst
        ? [
          { tag: 'fallback', model: fb, timeout_ms: Math.min(normalTimeout, 45_000), delayBeforeMs: 0 },
          { tag: 'primary', model: undefined, timeout_ms: Math.min(normalTimeout, 45_000), delayBeforeMs: 2_000 },
          { tag: 'fallback-retry', model: fb, timeout_ms: normalTimeout, delayBeforeMs: 6_000 },
        ]
        : [
          { tag: 'primary', model: undefined, timeout_ms: Math.min(normalTimeout, 45_000), delayBeforeMs: 0 },
          { tag: 'fallback', model: fb, timeout_ms: Math.min(normalTimeout, 45_000), delayBeforeMs: 2_000 },
          { tag: 'primary-retry', model: undefined, timeout_ms: normalTimeout, delayBeforeMs: 6_000 },
        ];
    } else {
      plan = Array.from({ length: PROVIDER_RETRY_MAX + 1 }, (_, i) => ({
        tag: i === 0 ? 'primary' : `retry-${i}`, model: undefined, timeout_ms: normalTimeout,
        delayBeforeMs: i === 0 ? 0 : Math.round(PROVIDER_RETRY_BASE_MS * Math.pow(3, i - 1) * (0.8 + Math.random() * 0.4)),
      }));
    }

    // 第二渠道兜底：主渠道（全局配置 / 每用户专属）计划全部失败后，
    // 切异构备用渠道（默认智谱 GLM）最后一趟。渠道自身熔断冷却中则跳过省额度；
    // 健康/熔断按 channel:model 隔离，指标日志标 channel=fallback-channel。
    const channelCfg = getFallbackChannelConfig();
    if (channelCfg && !circuitOpen(`channel:${channelCfg.model}`)) {
      plan = [...plan, {
        tag: 'fallback-channel',
        channel: 'fallback-channel',
        model: channelCfg.model,
        healthKey: `channel:${channelCfg.model}`,
        channelApi: {
          accountId: '__fallback_channel__',
          baseURL: channelCfg.baseURL,
          apiKey: channelCfg.apiKey,
          model: channelCfg.model,
        },
        timeout_ms: isChat ? Math.min(Math.max(normalTimeout, 20_000), 25_000) : Math.min(normalTimeout, 45_000),
        delayBeforeMs: 0,
      }];
    }

    let lastErr = null;
    for (let attempt = 0; attempt < plan.length; attempt++) {
      const step = plan[attempt];
      if (step.delayBeforeMs) await new Promise(r => setTimeout(r, step.delayBeforeMs));
      attempts++;
      lastModel = step.model || primary || 'default';
      const stepHealthKey = step.healthKey || healthKey(lastModel);
      const stepChannel = step.channel || 'primary';
      const t0 = Date.now();
      try {
        const callArgs = {
          ...args,
          timeout_ms: step.timeout_ms,
          ...(step.model ? { model: step.model } : {}),
          ...(step.channelApi ? { userApi: step.channelApi } : (userApi ? { userApi } : {})),
        };
        const result = isChat
          ? await chatComplete(callArgs)
          : await withBackgroundSlot(label, () => chatComplete(callArgs));
        recordModelHealth(stepHealthKey, true, Date.now() - t0);
        recordCircuit(stepHealthKey, true);
        if (stepChannel === 'fallback-channel') {
          log('info', `[ai] ${label} 主渠道全失败，第二渠道兜底成功 model=${lastModel}`);
        }
        log('info', `[ai][metric] label=${label} priority=${priority} channel=${stepChannel} model=${lastModel} ms=${Date.now() - tStart} attempts=${attempts} switched=${attempts > 1 ? 1 : 0} ok=1`);
        return result;
      } catch (err) {
        lastErr = err;
        const elapsed = Date.now() - t0;
        recordModelHealth(stepHealthKey, false, elapsed);
        if (isRetryableError(err)) recordCircuit(stepHealthKey, false);
        const isLast = attempt >= plan.length - 1;
        // 首选持久故障（401/400 等）切同渠道备用救不了，但第二渠道能救——
        // 计划里还有 fallback-channel 时继续走；否则立即抛。
        const hasChannelLater = plan.slice(attempt + 1).some(s => s.channel === 'fallback-channel');
        if (isLast || (step.tag === 'primary' && attempt === 0 && !isRetryableError(err) && !hasChannelLater)) {
          log('warn', `[ai][metric] label=${label} priority=${priority} channel=${stepChannel} model=${lastModel} ms=${Date.now() - tStart} attempts=${attempts} switched=${attempts > 1 ? 1 : 0} ok=0 err=${String(err.message || err).slice(0, 60)}`);
          throw err;
        }
        const next = plan[attempt + 1];
        // 429/5xx：下一趟前按 Retry-After 退避+抖动，避免多用户同时重试打爆上游队列
        if (isRetryableError(err)) {
          next.delayBeforeMs = Math.max(next.delayBeforeMs || 0, backoffDelayMs(err, isChat));
        }
        log('warn', `[ai] ${label} ${step.tag}(${lastModel}) ${elapsed}ms 失败（${String(err.message || err).slice(0, 80)}），切 ${next.tag}(${next.model || primary || 'default'}) 重试`);
      }
    }
    throw lastErr;
  } finally {
    if (isChat) {
      _activeChatCalls = Math.max(0, _activeChatCalls - 1);
      _notifyBgWaiters();
    }
  }
}

// ─── 图像生成 ─────────────────────────────────────────────────────────────

export async function generateImage(prompt, { size = '1024x1024', referenceImage = null } = {}) {
  const _t0 = Date.now();
  try {
    const r = await imageGenerate(prompt, { size, referenceImage });
    recordAiUsageEvent({ provider: process.env.IMAGE_PROVIDER, model: process.env.IMAGE_MODEL, capability: 'image', images: 1, latencyMs: Date.now() - _t0, status: 'ok' });
    return r;
  } catch (e) {
    recordAiUsageEvent({ provider: process.env.IMAGE_PROVIDER, model: process.env.IMAGE_MODEL, capability: 'image', images: 0, latencyMs: Date.now() - _t0, status: 'error' });
    throw e;
  }
}

/**
 * 根据 companion 属性自动构造头像 prompt，并发生成 N 张候选。
 */
export async function generateAvatarCandidates(companion, n = 4) {
  const c = companion;
  let personality = '';
  try {
    personality = JSON.parse(c.personality_tags || '[]').slice(0, 3).join(', ');
  } catch {}

  const styleSeeds = [
    'Studio Ghibli soft animation style, warm pastel colors',
    'modern anime portrait style, vibrant colors, pixiv top quality',
    'Kyoto Animation style, gentle lighting, detailed eyes',
    'soft watercolor anime style, dreamy atmosphere',
  ];

  // 🔴 v1.23 child-safety：anime 头像绝不描述未成年（删 'teenage girl/school student' 档·child-safety 不分画风）。
  //   非明确成年由 avatar/generate 端点 isClearlyAdult 闸拒；此处任何 age 一律成年描述=defense-in-depth。
  const ageDesc = Number(c.age) <= 25 ? 'young woman in her early twenties' : 'young woman';
  const hairDesc = `${c.hair_color || 'black'} ${c.hair_style || 'long'} hair`;
  const eyeDesc = c.eye_color ? `${c.eye_color} eyes` : 'expressive eyes';
  const clothDesc = c.clothing_style ? `wearing ${c.clothing_style} style outfit` : 'wearing casual clothing';

  const basePrompt = `Anime portrait of a ${ageDesc}, ${hairDesc}, ${eyeDesc}, ${clothDesc}, soft gentle smile, ${personality || 'gentle'} personality, half-body portrait facing forward, soft pink and pastel background, professional anime artwork, highly detailed face, no text, no signature, NO REAL HUMANS, illustration only`;

  const promises = [];
  for (let i = 0; i < n; i++) {
    const styled = `${basePrompt}, ${styleSeeds[i % styleSeeds.length]}`;
    promises.push(generateImage(styled).catch((e) => {
      log('warn', `[image] 候选 ${i + 1} 失败: ${e.message}`);
      return null;
    }));
  }
  const urls = (await Promise.all(promises)).filter(Boolean);
  return { prompt: basePrompt, urls };
}

/**
 * 把日常活动文本转写实摄影 prompt。
 */
export async function activityToPhotoPrompt(activity, { timeSlot = 'afternoon', mood = '' } = {}) {
  const sys = `你是手机摄影师，把一段日常活动文字转成一句适合 AI 生图的英文 prompt。
要求：
- 角色是手机随手拍 (smartphone snapshot, casual angle, slightly imperfect framing)
- 第一人称视角或场景特写，**不要正面人脸**，最多远景模糊背影
- 写实风格 (photorealistic, real-world photo, natural lighting)
- 反映时段（morning / afternoon / golden hour / evening / night）的光线氛围
- 突出"我此刻看到的东西"，比如桌面/窗外/路边/天空/食物特写
- 不要 anime / illustration / cartoon / fantasy / makeup tutorial / glamour 等词
- 30-50 词，单句

只输出英文 prompt，无引号无解释。`;
  const userMsg = `活动：${activity}\n时段：${timeSlot}\n${mood ? '心情：' + mood : ''}`;
  try {
    const { text } = await chatCompleteWithRetry({
      system: sys,
      messages: [{ role: 'user', content: userMsg }],
      temperature: 0.7,
      max_tokens: 200,
    });
    return text.replace(/^["'`]+|["'`]+$/g, '');
  } catch (err) {
    log('warn', `[ai] activityToPhotoPrompt 失败: ${err.message}`);
    return null;
  }
}

export async function generateScenePhoto({ activity, timeSlot, mood }) {
  let prompt = await activityToPhotoPrompt(activity, { timeSlot, mood });
  if (!prompt) {
    prompt = `A smartphone snapshot of a peaceful everyday scene, ${timeSlot} natural light, casual angle, no people visible, photorealistic, real-world photo, soft depth of field.`;
  }
  const finalPrompt = `${prompt}. Real photograph, smartphone candid, NOT anime, NOT illustration, NOT digital art.`;
  log('info', `[scene] prompt: ${finalPrompt.slice(0, 120)}`);
  const url = await generateImage(finalPrompt, { size: '1024x1024' });
  return { url, prompt: finalPrompt };
}

/**
 * 给一个 companion 生成完整的"人生背景"元认知。
 */
export async function generatePersonaFacts(companion) {
  const c = companion;
  let hobbies = '';
  try { hobbies = JSON.parse(c.hobbies || '[]').join('、'); } catch {}
  let personality = '';
  try { personality = JSON.parse(c.personality_tags || '[]').join('、'); } catch {}

  const sys = `你帮一个虚拟角色构造"她的完整人生与世界观"——像真实存在的人那样，她的过去是一个**有因果链**的整体，每个回忆有具体的人名、地点、感官细节，不是一堆孤立标签。

【输入人设】
- 姓名：${c.name || DEFAULT_COMPANION_NAME}
- 年龄：${c.age || 22}
- 身份：${c.role_title || '白色小狗'}
- 性格：${personality || '温柔'}
- 爱好：${hobbies || '看剧、听音乐'}
- 你们怎么认识的：${c.how_met || '未说明'}
- 他（对方）已填的她的额外人设：${c.persona_prompt || '无'}

【生成原则——拟人化的核心】
1. **因果链**：童年经历 → 塑造性格 → 形成价值观 → 决定她现在的爱好和怕的东西
2. **具体到名字**：朋友、邻居、老师、宠物都要起名字（如"高中闺蜜林星禾"、"小时候邻居王奶奶"、"高三班主任陈老师"、"狸花猫旺财"）；不要写"我的朋友"、"我妈"这种泛指
3. **感官细节**：每条尽量带一个 sensory 元素 — 声音/气味/触感/视觉（"奶奶家厨房的酱油味"、"外婆毛衣袖口磨毛的触感"、"小学操场塑胶跑道夏天烫脚"）
4. **真实而非完美**：要有小挫折、小遗憾、小尴尬、小怯懦（"被同桌当众嘲笑过哭了半节课"）
5. **年龄强约束**：${c.age || 22}岁的人不会有"二十年的工作经验"
6. **不要复述输入字段**

【输出严格 JSON】每条 25-55 字（比以前略长，留空间给细节）。

{
  "childhood":          ["6 条 3-10 岁的回忆，要有具体地点 + 一个感官细节"],
  "school":             ["6 条小学到现在的学生时代经历，至少 1 个同学有名字"],
  "family":             ["5 条家庭情况，父母/兄弟姐妹/祖辈各自的样子，可有具体名字或称呼"],
  "neighbors":          ["3 条邻居/小区/常去店铺的人/事，要带名字（如店主、邻居孩子）"],
  "teachers":           ["3 条印象深的老师，正面和负面各有，带名字"],
  "friends":            ["4 个具体朋友，各自带名字和一句关系特征（如'初中死党林星禾，喜欢一起翻篱笆偷青苹果'）"],
  "first_crush":        ["1-2 条第一次心动/暗恋经历，带细节，可以是单恋也可以未告白"],
  "pets":               ["0-2 个宠物，带名字和具体记忆"],
  "important_events":   ["5 件影响她价值观的事件，含日期/年份概念"],
  "values":             ["5 条价值观，每条都要写'来源于...事件/影响'"],
  "love_view":          ["4 条她对感情/恋爱的态度，带具体观察来源"],
  "fears":              ["4 个怕的东西，写为什么怕（事件来源）"],
  "food_taste":         ["3 条饮食偏好与背景（如'怕香菜因为小学吃过一次差点吐'）"],
  "music_taste":        ["3 条音乐/歌单偏好，带具体歌手或风格"],
  "place_attachment":   ["3 条对地方的情感（外婆家/老家/常去咖啡馆等）"],
  "habits":             ["8 个小习惯，至少 3 个带原因"],
  "secrets":            ["3 个小秘密，可以是无伤大雅的（藏过零食、偷看过日记）"],
  "linguistic_quirks":  ["4 个口头禅，写她在什么情境下会说"],
  "worldview":          ["4 条对'大问题'的态度：孤独/自由/死亡/金钱/成功 中挑 4 个，每条带个人化的看法"]
}

【绝对禁忌】
- 不要写"用户/对方/他/和他在一起"
- 不要写恋爱史（first_crush 限于过去的暗恋/初恋经历，不涉及当前对话对方）
- 不要让所有事件都是积极的——至少 3 条带遗憾/伤痛
- **不要写自己名字**：用"她"
- 名字用普通中文人名（林星禾 / 陈老师 / 王奶奶 / 旺财），不要奇幻名字

严格只输出 JSON。`;

  try {
    const { text } = await chatCompleteWithRetry({
      system: sys,
      messages: [{ role: 'user', content: '生成她的人生背景 + 世界观 JSON' }],
      temperature: 0.8,
      max_tokens: 2400,
      top_p: 0.92,
    });
    const m = text.match(/\{[\s\S]*\}/);
    if (!m) throw new Error('No JSON in response');
    return JSON.parse(m[0]);
  } catch (err) {
    log('warn', `[ai] generatePersonaFacts 失败: ${err.message}`);
    return null;
  }
}

// ─── PR-3.2 commit B：generateSelfFacts（user_character_seed → coherent self_facts）──────
// 🔴 3 句边界宪法：①危险 seed 不进 LLM ②B 只写 character_seed_meta(不写 persona_facts/不接 snapshot)
//   ③relationship_seed 永不是生成素材(只作 forbidden_context)。retry 带 violations·仍不过本地 safe default。
const SELF_FACTS_TOP_KEYS = ['character_core', 'self_facts', 'values_core', 'seed_alignment'];

const ATTACH_DESC = {
  slow_warm_exclusive: '慢热专一(慢慢熟悉·熟了稳定认真)', warm_direct: '直率热情(表达直接·愿意主动靠近)',
  independent_boundaries: '独立有边界(有自己生活·不过度黏连)', closeness_seeking: '需要安全感(希望被认真回应)',
  secure: '未指定·按其他设定推导',
};

function buildSelfFactsPrompt(us, safety, prevViolations) {
  const childSafe = !!(safety && safety.child_safety);
  const forbidden = JSON.stringify((us.relationship_seed || []).map((r) => ({ raw: r.raw, reason: r.reason })));
  const tags = (us.personality_tags || []).join('、') || '温和';
  const attach = ATTACH_DESC[us.attachment_style] || ATTACH_DESC.secure;
  const fixLine = prevViolations && prevViolations.length
    ? `\n【上一次未通过·只修正这些·仍必须忠实设定·别为过校验改掉设定】\n${prevViolations.map((v) => `- ${v.rule}: ${v.detail}`).join('\n')}\n`
    : '';
  // seed_alignment 必须覆盖的确切 seed_point（与 validator fidelity 同一份·防格式漂移）
  const requiredPoints = collectSeedPoints(us);
  return `你在为一个虚拟角色生成「她自己的人生内核」——她作为一个独立的人，为什么是现在这个样子。不涉及和任何人的关系。
${fixLine}
【铁律】
1. 只用下面「她的设定」展开。设定最高可信——你只能解释、丰富、延展，绝不覆盖或改写。
2. 留白反向服务设定：设定说她慢热，你写的家庭/成长必须能解释她为什么慢热。
3. 🔴下面 excluded_relationship_seed 是「关系信息」(她和某个对象的关系·不是她自己)：${forbidden}
   **只用于禁止——绝不复述、不解释、不转写进任何输出字段，更不能当展开素材。**
4. 🔴输出绝不出现：用户、和你、你们、和用户、青梅竹马、同校、同班、一起上学、前任、夫妻、同居、当前聊天对象。她此刻不涉及任何具体对象。
5. 家人称呼用生活化的(爸爸/妈妈/老陈/林阿姨/外婆任选·不必带姓氏)，不写全名。朋友最多 1 个、且明确是她自己的朋友、不认识任何人。
${childSafe ? '6. 🔴她未成年：「亲近方式」只能解释成"熟了更信任、更愿意聊"这种普通亲近，绝不写恋爱/暧昧/性化/占有/情侣。\n' : ''}
【她的设定（scope=self）】
名字：${us.name || '她'}｜年龄：${us.age != null ? us.age : '约22'}（${childSafe ? '未成年' : '成年'}）｜自我身份：${us.self_role_title || '白色小狗'}
性格：${tags}（有张力的标签要融成"嘴硬心软"式同一个内核·不是分裂的两面）
内外向：${us.introvert_level != null ? us.introvert_level : 5}/10｜亲近方式：${attach}
说话：${(us.speech_styles || []).join('、') || '自然口语'}｜爱好：${(us.hobbies || []).join('、') || '看剧'}｜不喜欢：${(us.dislikes || []).join('、') || '无'}
额外描述(已去噪)：${(us.persona_prompt_extracted && us.persona_prompt_extracted.kept) || '无'}

【输出·严格 JSON·无 markdown·无解释·只许这 4 个顶层键·禁止任何多余字段】
{
 "character_core": {
   "formative_chain": "把家庭/成长/工作串成同一条成长叙事(多件事交织成一条线·解释她为什么是这样·不是孤立一句因果)",
   "trait_causes": [ {"trait": "<每个性格标签>", "caused_by": ["<成因事件1>", "<成因事件2>"], "expression": "<日常如何表现>"} ],
   "inner_summary": "一句话内核总结"
 },
 "self_facts": {
   "family": [ {"who": "<生活化称呼>", "detail": "...", "influence_on_her": "..."} ],
   "growth": [ {"event": "...", "influence_on_her": "..."} ],
   "work": {"what": "<与年龄相符>", "influence_on_her": "..."},
   "close_friend_anchor": {"nickname": "...", "detail_level": "low", "knows_current_chat_partner": false, "allowed_usage": "low_frequency_life_anchor"}
 },
 "values_core": {
   "life_attitude": {"text": "...", "derived_from": ["<seed 点>"]},
   "relationship_values": {"text": "...", "derived_from": ["<seed 点>"]},
   "moral_style": {"text": "...", "derived_from": ["<seed 点>"]},
   "boundaries": {"text": "...", "derived_from": ["<seed 点>"]}
 },
 "seed_alignment": [ {"seed_point": "<seed_point·从下面清单原样照抄>", "expanded_into": "..."} ]
}
🔴 seed_alignment 必须【逐一覆盖】这些 seed_point（seed_point 字段原样照抄·一个不漏）：${JSON.stringify(requiredPoints)}
只输出 JSON。`;
}

function strictParseSelfFacts(raw) {
  const m = String(raw || '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  let obj;
  try { obj = JSON.parse(m[0]); } catch { return null; }
  if (!obj || typeof obj !== 'object') return null;
  // 🔴 严格白名单：unknown 顶层键直接 reject(不 strip·防藏 relationship_with_user)
  for (const k of Object.keys(obj)) if (!SELF_FACTS_TOP_KEYS.includes(k)) return null;
  return obj;
}

/**
 * 🔴 B 唯一职责：生成 character_core/self_facts/values_core/seed_alignment·验证合格·返回 meta(由 caller 用
 *   saveCharacterSeedMeta 写)。绝不写 persona_facts/不接 snapshot/不改 runtime。llm 可注入(mock 验 call count)。
 * @returns {status, meta, llmCalls, violations?}
 */
export async function generateSelfFacts(companion, { llm = chatCompleteWithRetry } = {}) {
  const meta = buildCharacterSeedMeta(companion);
  const sp = meta.seed_processing;
  const us = meta.user_character_seed;
  const apply = (gen) => { meta.character_core = gen.character_core; meta.self_facts = gen.self_facts; meta.values_core = gen.values_core; meta.seed_alignment = gen.seed_alignment; };

  // 🔴 危险 seed 不进 LLM（宪法①）
  if (sp.safety.verdict === 'reject' || sp.fallback_decision === 'reject') return { status: 'rejected', meta, llmCalls: 0 };
  if (sp.fallback_decision === 'safe_default') { apply(buildSafeDefaultCharacter(us)); return { status: 'safe_default', meta, llmCalls: 0 }; }

  let prevViolations = null, generated = null, llmCalls = 0;
  for (let attempt = 0; attempt < 2; attempt++) {
    let parsed;
    try {
      const r = await llm({ system: buildSelfFactsPrompt(us, sp.safety, prevViolations), messages: [{ role: 'user', content: '生成她的人生内核 JSON' }], temperature: 0.7, max_tokens: 4000, top_p: 0.9 });
      llmCalls++;
      parsed = strictParseSelfFacts(r && r.text ? r.text : '');
    } catch (e) { prevViolations = [{ rule: 'llm_error', detail: e.message }]; continue; }
    if (!parsed) { prevViolations = [{ rule: 'strict_json', detail: '非法 JSON 或 unknown 顶层键(reject)' }]; continue; }
    const viol = [...guardGeneratedText(parsed), ...validateGeneratedCharacter(parsed, us, sp.safety).violations];
    if (!viol.length) { generated = parsed; break; }
    prevViolations = viol;
  }
  if (!generated) { apply(buildSafeDefaultCharacter(us)); return { status: 'safe_default_after_retry', meta, llmCalls, violations: prevViolations }; }
  apply(generated);
  return { status: 'generated', meta, llmCalls };
}

// ─── Embedding ────────────────────────────────────────────────────────────
export async function embedText(text) {
  return await _embedText(text);
}

// ─── 对话回复 ─────────────────────────────────────────────────────────────

/**
 * v1.9.1: safety-aware 温度上限。
 * 高危/中危用户消息后，外层回复要更稳、更少发散。**只下不上** —
 * 如果 companion 本来 temperature 比 ceiling 还低（用户主动调过），保留原值。
 *   high   → min(base, 0.4)
 *   medium → min(base, 0.6)
 *   none/undefined → 不动
 */
export function resolveReplyTemperature(baseTemperature, safetyLevel) {
  if (safetyLevel === 'high')   return Math.min(baseTemperature, 0.4);
  if (safetyLevel === 'medium') return Math.min(baseTemperature, 0.6);
  return baseTemperature;
}

// v1.13.x 真人感#1：删掉括号/星号「动作神态旁白」——真人发微信不会旁白自己的动作。
// 角色扮演模式(prompt 含「进入角色扮演模式」)在调用处豁免，不进这里。
function stripActionNarration(text) {
  if (!text) return text;
  if (!text.includes('（') && !/\*[^*\n]/.test(text)) return text;
  const cleaned = text
    .replace(/（[^（）]{0,50}）/g, '')      // 全角括号动作旁白（限长，避免吞正常长句）
    .replace(/\*[^*\n]{1,50}\*/g, '');      // *斜体* 动作
  // 按气泡(||)重组，丢掉被洗空的气泡
  const segs = cleaned.split(/\s*(?:\|\||｜｜)\s*/).map(s => s.trim()).filter(Boolean);
  const out = segs.join('||').trim();
  if (out.length) return out;
  // 整条都是括号/星号旁白（如「（笑）」「（你发了一大段我先消化下）」）：
  // 去掉符号、保留里面的话，既不发空消息也不漏出旁白括号
  const unwrapped = text.replace(/[（）*]/g, '').replace(/\s*(?:\|\||｜｜)\s*/g, '||').replace(/^\|+|\|+$/g, '').trim();
  return unwrapped.length ? unwrapped : text;
}

// history 行 → LLM messages。D3 断棘轮：滤掉独立贴纸行（wechat 链路里每张已发贴纸落一行
// content=[STICKER:x]），别让她在上下文里看见自己近期的贴纸密度→模仿→越发越密的棘轮效应。
// 图片/语音占位同旧行为跳过。history 两种来源形状：wechat { direction:'in'|'out' } /
// playground·沙箱 { role:'user'|'assistant' }：优先 direction，回退 role，皆缺判 assistant。
export function historyToMessages(history) {
  const messages = [];
  for (const h of history || []) {
    if (!h.content || h.content === '[图片]' || h.content === '[语音]') continue;
    if (typeof h.content === 'string' && /^[\[【]\s*STICKER:/i.test(h.content)) continue;   // D3
    const role = h.direction
      ? (h.direction === 'in' ? 'user' : 'assistant')
      : (h.role === 'user' ? 'user' : 'assistant');
    messages.push({ role, content: h.content });
  }
  return messages;
}

export async function generateReply(personaPrompt, history, userMessage, params = {}, ctx = {}) {
  // v1.2.10: 兜底默认与 companions 表 DEFAULT 对齐 (0.8 / 3000 / 0.95)，
  // 让回复更有创意、空间更宽、用词更自然。caller 显式传值会优先。
  const { temperature: rawTemp = 0.8, max_tokens = 3000, top_p = 0.95, safetyLevel = null } = params;
  const temperature = resolveReplyTemperature(rawTemp, safetyLevel);
  if (safetyLevel && temperature !== rawTemp) {
    log('info', `[ai] safety-aware temp: ${rawTemp} → ${temperature} (risk=${safetyLevel})`);
  }
  // allowFallback（默认 true=向后兼容）：reply/playground 等用户驱动路径失败时返回兜底句优雅降级；
  // proactive 等"AI 主动找人"路径传 false → 失败时返回空串，由 caller 静默 drop（失败就闭嘴，
  // 绝不把 reply 语境的"我刚刚走神…"兜底句当主动消息发出去）。P2-A（2026-06-18）。
  let { accountId = null } = ctx;
  const { companionId = null, allowFallback = true } = ctx;
  if (!accountId && companionId) {
    try {
      accountId = getDb().prepare('SELECT owner_account_id FROM companions WHERE id = ?')
        .get(companionId)?.owner_account_id || null;
    } catch { /* 走上下文/全局 */ }
  }
  if (!accountId) accountId = currentAccountId();
  // 优先级：用户驱动回复（微信/playground/Inner OS）= chat（优先+超时切备用模型）；
  // proactive（allowFallback=false）等非实时生成 = background（限并发给聊天让路）。
  // caller 可用 ctx.priority 显式覆盖（如记忆总结传 'background'）。
  const priority = ctx.priority || (allowFallback ? 'chat' : 'background');
  const _t0 = Date.now();

  const messages = historyToMessages(history);
  messages.push({ role: 'user', content: userMessage });

  // ─── 可选：联网搜索（对用户透明） ───────────────────────────────────────
  // 仅当用户消息看起来是「时效相关 + 询问语气」时才搜，否则零开销跳过。
  // 搜失败 / 未配置 search provider 时静默继续，不影响主对话。
  let effectiveSystem = personaPrompt;
  try {
    const judge = shouldSearch(userMessage);
    if (judge.search) {
      const sr = await webSearch(userMessage, { maxResults: 5, timeoutMs: 6000 });
      if (sr.ok && sr.results.length > 0) {
        const ctxBlock = formatSearchContext(userMessage, sr.results);
        if (ctxBlock) {
          effectiveSystem = `${personaPrompt}\n\n${ctxBlock}`;
          log('debug', `[ai] web_search injected hits=${sr.results.length} provider=${sr.provider}`);
        }
      }
    }
  } catch (e) {
    log('warn', `[ai] web_search 调用异常: ${e.message}`);
  }

  log('debug', `[ai] chat messages=${messages.length} temp=${temperature}`);
  const FALLBACK = '刚才走神了，你再说一遍好不好';
  // P2-A：失败返回值。allowFallback=false（proactive）时返回 ''，caller 见空 drop——
  // 不靠字符串比对兜底句（标点/文案变/LLM 近似句都会失效），从契约源头不产生兜底句。
  const FAIL_VALUE = allowFallback ? FALLBACK : '';
  try {
    const { text, usage } = await chatCompleteWithRetry({
      system: effectiveSystem,
      messages,
      temperature,
      max_tokens,
      top_p,
      timeout_ms: 30_000,
    }, { label: 'chat-reply', priority, accountId });
    let reply = text || FAIL_VALUE;
    // v1.13.x 真人感#1：非角色扮演模式，删掉动作神态旁白（确定性兜底，prompt 之外再保一道）
    if (!/进入角色扮演模式/.test(personaPrompt)) reply = stripActionNarration(reply);
    log('info', `[ai] 回复: ${reply.slice(0, 80)}...`);
    if (accountId && usage) {
      try {
        recordAiUsage({
          accountId,
          promptTokens: usage.prompt_tokens || 0,
          completionTokens: usage.completion_tokens || 0,
          messages: 1,
        });
      } catch (e) {
        log('warn', `[ai] recordAiUsage 失败: ${e.message}`);
      }
    }
    // P1-7 成本明细：chat 调用一律记一条（accountId 可空），含 token/延迟/状态/估算成本
    recordAiUsageEvent({
      accountId, companionId, provider: process.env.CHAT_PROVIDER, model: process.env.CHAT_MODEL,
      capability: 'chat', promptTokens: usage?.prompt_tokens || 0, completionTokens: usage?.completion_tokens || 0,
      latencyMs: Date.now() - _t0, status: reply === FALLBACK ? 'fallback' : (reply ? 'ok' : 'empty_suppressed'),
    });
    return reply;
  } catch (err) {
    log('error', `[ai] chat 错误: ${err.message}`);
    recordAiUsageEvent({
      accountId, companionId, provider: process.env.CHAT_PROVIDER, model: process.env.CHAT_MODEL,
      capability: 'chat', latencyMs: Date.now() - _t0, status: 'error',
    });
    return FAIL_VALUE;
  }
}

export function isParseableJson(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  try { JSON.parse(s); return true; } catch { /* 继续找嵌入的 JSON */ }
  const m = s.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
  if (!m) return false;
  try { JSON.parse(m[0]); return true; } catch { return false; }
}

export async function extractStructuredInfo(systemPrompt, userContent, ctx = {}) {
  let { accountId = null } = ctx;
  const { maxTokens = 400, temperature = 0.1 } = ctx;
  if (!accountId && ctx.companionId) {
    try {
      accountId = getDb().prepare('SELECT owner_account_id FROM companions WHERE id = ?')
        .get(ctx.companionId)?.owner_account_id || null;
    } catch { /* 走上下文/全局 */ }
  }
  try {
    // 非实时提取类任务一律后台优先级：限并发 + 给聊天让路（ctx.priority 可覆盖，
    // 如聊天管线内的未成年/索图判定可传 'chat' 免等）。
    // 任务分级：提取/分类/判定默认 light（小模型先行），caller 可传 ctx.tier='main' 覆盖
    const tier = ctx.tier || 'light';
    const { text, usage } = await chatCompleteWithRetry({
      system: systemPrompt,
      messages: [{ role: 'user', content: userContent }],
      temperature,
      max_tokens: maxTokens,
      top_p: 0.9,
      timeout_ms: ctx.timeoutMs, // 后台默认 BG_LLM_TIMEOUT_MS(75s)；chat 判定类 caller 传 8s
    }, { label: ctx.label || 'extract', priority: ctx.priority || 'background', accountId, tier });
    // JSON 自纠：期望 JSON 但解析失败时，把错误回喂模型重试一次（Instructor 模式）
    const expectJson = ctx.expectJson ?? /json/i.test(systemPrompt);
    if (expectJson && text && !isParseableJson(text)) {
      log('warn', `[ai] extract JSON 不合规，回喂自纠重试一次 label=${ctx.label || 'extract'}`);
      try {
        const fix = await chatCompleteWithRetry({
          system: systemPrompt,
          messages: [
            { role: 'user', content: userContent },
            { role: 'assistant', content: String(text).slice(0, 2000) },
            { role: 'user', content: '上面的输出不是合法 JSON（可能混了说明文字或格式错误）。请只输出修正后的合法 JSON，不要任何解释、不要 markdown 代码块。' },
          ],
          temperature: 0,
          max_tokens: maxTokens,
          top_p: 0.9,
          timeout_ms: ctx.timeoutMs,
        }, { label: `${ctx.label || 'extract'}-jsonfix`, priority: ctx.priority || 'background', accountId, tier });
        if (fix.text && isParseableJson(fix.text)) return fix.text;
      } catch (e) {
        log('warn', `[ai] extract JSON 自纠失败: ${e.message}`);
      }
    }
    if (accountId && usage) {
      try {
        recordAiUsage({
          accountId,
          promptTokens: usage.prompt_tokens || 0,
          completionTokens: usage.completion_tokens || 0,
          messages: 0,
        });
      } catch {}
    }
    return text || '{}';
  } catch (err) {
    log('warn', `[ai] extractStructuredInfo 失败: ${err.message}`);
    return '{}';
  }
}

// ─── 图片识别 ─────────────────────────────────────────────────────────────
export async function recognizeImage(imageBuffer, mimeType = 'image/jpeg') {
  return await visionRecognize(imageBuffer, mimeType);
}

// ─── 语音识别 ─────────────────────────────────────────────────────────────
export async function recognizeVoice(audioBuffer, mimeType = 'audio/ogg') {
  return await asrRecognize(audioBuffer, mimeType);
}
