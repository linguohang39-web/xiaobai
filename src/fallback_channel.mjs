/**
 * 第二聊天渠道兜底（管理员后台「备用渠道」管理）
 *
 * 全局 hollow / 每用户专属 API 的主+备用模型都失败或熔断时，
 * 切到这条异构渠道（默认智谱 GLM-5.3-Flash，OpenAI 兼容）回复，
 * 避免 hollow 全线 429 时伙伴沉默。配置存 app_settings（优先于 env），
 * 保存立即生效；Key 只回脱敏值，不打日志。
 *
 * Copyright (c) 2026 Xiaobai Contributors. MIT License.
 */

import { getAppSetting } from './db.mjs';
import { isPlaceholderSetting } from './web_search.mjs';
import { testUserApiConfig } from './providers/chat.mjs';

export const FALLBACK_CHANNEL_DEFAULTS = {
  baseURL: 'https://open.bigmodel.cn/api/paas/v4',
  model: 'glm-5.3-flash',
  label: '智谱 GLM',
  link: 'https://open.bigmodel.cn/usercenter/apikeys',
};

// app_settings 优先于 env；空字符串是管理员显式清除，同样优先；
// 占位符视为未配置（继续看 env）。
function effectiveSetting(key) {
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

export function maskFallbackApiKey(s) {
  if (!s || s.length < 8) return '****';
  return `${s.slice(0, 4)}-***${s.slice(-4)}`;
}

/**
 * 生效中的备用渠道配置（含明文 Key，仅供服务端调用链，绝不回前端）。
 * 未启用 / 未配 Key → null（不兜底，行为与旧版一致）。
 */
export function getFallbackChannelConfig() {
  const enabledSetting = effectiveSetting('FALLBACK_CHANNEL_ENABLED');
  // 默认启用（配了 Key 才真正生效）；显式存 '0'/'off' 才关闭
  const enabled = !['0', 'off', 'none', 'disabled', 'false'].includes(enabledSetting.value.toLowerCase());
  if (!enabled) return null;
  const apiKey = effectiveSetting('FALLBACK_CHANNEL_API_KEY').value;
  if (!apiKey) return null;
  return {
    baseURL: (effectiveSetting('FALLBACK_CHANNEL_BASE_URL').value || FALLBACK_CHANNEL_DEFAULTS.baseURL).replace(/\/$/, ''),
    model: effectiveSetting('FALLBACK_CHANNEL_MODEL').value || FALLBACK_CHANNEL_DEFAULTS.model,
    apiKey,
  };
}

/** 管理员后台用状态（脱敏）。 */
export function getFallbackChannelStatus() {
  const enabledSetting = effectiveSetting('FALLBACK_CHANNEL_ENABLED');
  const enabled = !['0', 'off', 'none', 'disabled', 'false'].includes(enabledSetting.value.toLowerCase());
  const key = effectiveSetting('FALLBACK_CHANNEL_API_KEY');
  const base = effectiveSetting('FALLBACK_CHANNEL_BASE_URL');
  const model = effectiveSetting('FALLBACK_CHANNEL_MODEL');
  return {
    enabled,
    configured: Boolean(enabled && key.value),
    label: FALLBACK_CHANNEL_DEFAULTS.label,
    link: FALLBACK_CHANNEL_DEFAULTS.link,
    base_url: base.value || FALLBACK_CHANNEL_DEFAULTS.baseURL,
    base_url_source: base.source,
    default_base_url: FALLBACK_CHANNEL_DEFAULTS.baseURL,
    model: model.value || FALLBACK_CHANNEL_DEFAULTS.model,
    model_source: model.source,
    default_model: FALLBACK_CHANNEL_DEFAULTS.model,
    masked_key: key.value ? maskFallbackApiKey(key.value) : '',
    key_status: key.value ? 'configured' : key.source,
    key_source: key.source,
  };
}

/** 管理员测试连通：真发一条短 chat。overrides 可带未保存的 Key/Base/模型。 */
export async function testFallbackChannel(overrides = {}) {
  const stored = getFallbackChannelConfig();
  const baseURL = (typeof overrides.baseURL === 'string' && overrides.baseURL.trim())
    ? overrides.baseURL.trim().replace(/\/$/, '')
    : (stored?.baseURL || effectiveSetting('FALLBACK_CHANNEL_BASE_URL').value || FALLBACK_CHANNEL_DEFAULTS.baseURL);
  const model = (typeof overrides.model === 'string' && overrides.model.trim())
    ? overrides.model.trim()
    : (stored?.model || effectiveSetting('FALLBACK_CHANNEL_MODEL').value || FALLBACK_CHANNEL_DEFAULTS.model);
  const apiKey = (typeof overrides.apiKey === 'string' && overrides.apiKey.trim())
    ? overrides.apiKey.trim()
    : (stored?.apiKey || effectiveSetting('FALLBACK_CHANNEL_API_KEY').value);
  if (!apiKey) throw new Error('未配置 API Key，请先填写');
  const result = await testUserApiConfig({ baseURL, apiKey, model });
  return { ...result, label: FALLBACK_CHANNEL_DEFAULTS.label, base_url: baseURL };
}
