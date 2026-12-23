/**
 * 小白 · 记忆陪伴 — 导入聊天记录生成记忆（MVP）
 *
 * 流程：解析（txt/json/csv）→ 用户确认哪一方是自己/哪一方是伴侣
 *      → 分批调用已配置的 chat provider 提取记忆 → 预览 → 用户确认后入库。
 * 隐私：导入原文只在请求内处理，不落库、不写文件；入库的只有用户确认过的
 *       提取记忆（memory_source='imported'，且仍过 saveMemory 的隐私过滤）。
 */
import { extractStructuredInfo } from './ai.mjs';
import { hasActiveChatKey } from './providers/chat.mjs';
import { log } from './logger.mjs';

export const MAX_IMPORT_CHARS = 1_500_000;   // 受 express.json 2mb 上限约束
export const MAX_IMPORT_MESSAGES = 30000;   // 分段提取后可处理上万条（受 150 万字上限约束）
const BATCH_MESSAGES = 60;
const BATCH_CHARS = 6000;
const MAX_BATCHES = 20;                      // 单次请求最多处理 1200 条，前端按 offset 分段循环
const MEMORY_TYPES = new Set(['fact', 'preference', 'event', 'emotion']);

// ─── 解析 ────────────────────────────────────────────────────────────────────

function cleanContent(s) {
  return String(s ?? '').replace(/\r/g, '').trim();
}

function pushMsg(list, time, speaker, content) {
  const sp = cleanContent(speaker).slice(0, 40);
  const ct = cleanContent(content);
  if (!sp || !ct) return;
  list.push({ time: cleanContent(time) || null, speaker: sp, content: ct.slice(0, 2000) });
}

function parseJson(text) {
  const data = JSON.parse(text);
  const arr = Array.isArray(data) ? data
    : Array.isArray(data?.messages) ? data.messages
    : Array.isArray(data?.data) ? data.data : null;
  if (!arr) throw new Error('JSON 格式不支持：需要消息数组，或 {messages:[...]}');
  const out = [];
  for (const m of arr) {
    if (!m || typeof m !== 'object') continue;
    const speaker = m.sender ?? m.speaker ?? m.from ?? m.nickname ?? m.name ?? m.talker ?? m.user ?? '';
    const content = m.content ?? m.text ?? m.message ?? m.msg ?? '';
    const time = m.time ?? m.timestamp ?? m.date ?? m.createTime ?? m.created_at ?? '';
    pushMsg(out, typeof time === 'number' ? new Date(time * (time < 1e12 ? 1000 : 1)).toISOString() : time, speaker, content);
  }
  return out;
}

// 极简 CSV 解析（支持引号包裹与引号内逗号/换行）
function parseCsvRows(text) {
  const rows = [];
  let row = [], cell = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQ) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; } else inQ = false;
      } else cell += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (ch !== '\r') cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.some(c => c.trim() !== ''));
}

function parseCsv(text) {
  const rows = parseCsvRows(text);
  if (!rows.length) return [];
  const head = rows[0].map(c => c.trim().toLowerCase());
  const find = (...names) => head.findIndex(h => names.some(n => h.includes(n)));
  let ti = find('time', 'date', '时间', '日期');
  let si = find('sender', 'speaker', 'from', 'name', '发送', '昵称', '说话人', '用户');
  let ci = find('content', 'text', 'message', 'msg', '内容', '消息');
  let start = 0;
  if (si >= 0 && ci >= 0) start = 1;                    // 有表头
  else if (rows[0].length >= 3) { ti = 0; si = 1; ci = 2; }  // 无表头三列：时间,发送者,内容
  else if (rows[0].length === 2) { ti = -1; si = 0; ci = 1; }
  else throw new Error('CSV 格式不支持：需要「时间,发送者,内容」三列（可带表头）');
  const out = [];
  for (const r of rows.slice(start)) pushMsg(out, ti >= 0 ? r[ti] : '', r[si], r.slice(ci).join(','));
  return out;
}

const TIME_RE = String.raw`\d{4}[-/]\d{1,2}[-/]\d{1,2}[ T]\d{1,2}:\d{2}(?::\d{2})?`;
const TXT_PATTERNS = [
  // 2026-01-01 12:00:00 昵称   （QQ/微信导出：内容在下一行）
  { re: new RegExp(`^(${TIME_RE})\\s+(.+?)\\s*$`), head: m => ({ time: m[1], speaker: m[2], content: '' }) },
  // 昵称 2026-01-01 12:00:00   （内容在下一行）
  { re: new RegExp(`^(.+?)\\s+(${TIME_RE})\\s*$`), head: m => ({ time: m[2], speaker: m[1], content: '' }) },
  // [2026-01-01 12:00] 昵称：内容 / 2026-01-01 12:00 昵称：内容
  { re: new RegExp(`^\\[?(${TIME_RE})\\]?\\s*([^:：]{1,40})[:：]\\s*(.*)$`), head: m => ({ time: m[1], speaker: m[2], content: m[3] }) },
  // 昵称：内容（无时间兜底）
  { re: /^([^:：\s][^:：]{0,39})[:：]\s*(.+)$/, head: m => ({ time: '', speaker: m[1], content: m[2] }) },
];

function parseTxt(text) {
  const lines = text.split('\n');
  const out = [];
  let cur = null;
  const flush = () => { if (cur) pushMsg(out, cur.time, cur.speaker, cur.content); cur = null; };
  for (const raw of lines) {
    const line = raw.replace(/\r$/, '');
    if (!line.trim()) continue;
    let matched = null;
    for (const p of TXT_PATTERNS) {
      const m = line.match(p.re);
      if (m) { matched = p.head(m); break; }
    }
    // 无时间兜底模式容易误伤续行：已有当前消息且该行像普通句子时并入续行
    if (matched && !matched.time && cur && matched.speaker.length > 12) matched = null;
    if (matched) { flush(); cur = matched; }
    else if (cur) cur.content += (cur.content ? '\n' : '') + line.trim();
  }
  flush();
  return out;
}

/** 解析聊天记录。format: 'txt'|'json'|'csv'|undefined(自动嗅探) */
export function parseChatLog(text, format) {
  const raw = String(text ?? '');
  if (!raw.trim()) throw new Error('聊天记录为空');
  if (raw.length > MAX_IMPORT_CHARS) throw new Error(`聊天记录太长（上限约 ${Math.round(MAX_IMPORT_CHARS / 10000)} 万字），请分段导入`);
  let fmt = (format || '').toLowerCase();
  if (!fmt) {
    const head = raw.trimStart();
    if (head.startsWith('[') || head.startsWith('{')) fmt = 'json';
    else if (/^[^,\n]+,[^,\n]+,[^,\n]*/.test(head.split('\n')[0]) && !new RegExp(TIME_RE).test(head.split('\n')[0].split(',')[0].replace(/"/g, '')) === false) fmt = 'csv';
    else if (head.split('\n').slice(0, 5).some(l => (l.match(/,/g) || []).length >= 2) && !new RegExp(`^(${TIME_RE})\\s`).test(head)) fmt = 'csv';
    else fmt = 'txt';
  }
  const messages = fmt === 'json' ? parseJson(raw) : fmt === 'csv' ? parseCsv(raw) : parseTxt(raw);
  if (!messages.length) throw new Error('没解析出任何消息，请确认格式（txt/json/csv）或换一种格式重试');
  const truncated = messages.length > MAX_IMPORT_MESSAGES;
  const kept = truncated ? messages.slice(0, MAX_IMPORT_MESSAGES) : messages;
  const counts = new Map();
  for (const m of kept) counts.set(m.speaker, (counts.get(m.speaker) || 0) + 1);
  const speakers = [...counts.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);
  return { format: fmt, messages: kept, speakers, total: messages.length, truncated };
}

// ─── 提取记忆 ────────────────────────────────────────────────────────────────

function chunkMessages(messages) {
  const batches = [];
  let cur = [], chars = 0;
  for (const m of messages) {
    const line = `${m.speaker}：${m.content}`;
    if (cur.length >= BATCH_MESSAGES || (chars + line.length > BATCH_CHARS && cur.length)) {
      batches.push(cur); cur = []; chars = 0;
      if (batches.length >= MAX_BATCHES) return { batches, truncated: true };
    }
    cur.push(line); chars += line.length;
  }
  if (cur.length) batches.push(cur);
  return { batches, truncated: false };
}

function parseExtracted(text) {
  if (!text) return [];
  const m = String(text).match(/\[[\s\S]*\]/);
  if (!m) return [];
  try {
    const arr = JSON.parse(m[0]);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter(x => x && MEMORY_TYPES.has(x.type) && cleanContent(x.content))
      .map(x => ({
        type: x.type,
        content: cleanContent(x.content).slice(0, 300),
        importance: Math.max(1, Math.min(10, Math.round(Number(x.importance) || 5))),
      }));
  } catch { return []; }
}

/**
 * 分批提取记忆（不入库）。无模型 Key 时抛 code='NO_MODEL_KEY' 的明确错误。
 * 返回 { memories, stats }；memories 已按内容去重。
 */
export async function extractMemoriesFromChat(messages, { selfName, companionName, companionDisplayName = '小白' } = {}) {
  if (!hasActiveChatKey()) {
    const e = new Error('还没有配置模型 Key，无法提取记忆。请先到配置向导（/app/setup.html）填好模型 API Key，再回来导入。');
    e.code = 'NO_MODEL_KEY';
    throw e;
  }
  const { batches, truncated } = chunkMessages(messages);
  const system = [
    '你负责从一段历史聊天记录里提取值得长期记住的记忆，供 AI 陪伴角色以后自然地想起来。',
    `聊天双方：「${selfName}」是用户本人，「${companionName}」是陪伴角色（现在的名字叫${companionDisplayName}）。`,
    '只提取四类：fact（关于用户的事实：身份/经历/家人/宠物/重要日期等）、preference（用户的喜好与忌口）、event（两人之间发生过的重要事件/约定/纪念日）、emotion（用户表达过的强烈情绪或心事）。',
    '要求：每条一句话、第三人称（以"用户"或"你们"开头）；只写记录里明确出现的信息，不推测、不编造；忽略寒暄、表情包、系统提示和无意义闲聊；不要记录密码、证件号、银行卡、详细住址等敏感信息。',
    '只输出 JSON 数组，格式：[{"type":"fact","content":"用户……","importance":7}]，importance 为 1-10。没有可提取的就输出 []。不要输出任何解释文字。',
  ].join('\n');

  const seen = new Set();
  const memories = [];
  let failedBatches = 0;
  // 批次并发 2：长记录分段提取提速，同时避免打爆模型服务商限流
  const CONCURRENCY = Math.max(1, Math.min(4, Number(process.env.IMPORT_EXTRACT_CONCURRENCY) || 2));
  const results = new Array(batches.length);
  let cursor = 0;
  async function worker() {
    while (cursor < batches.length) {
      const i = cursor++;
      results[i] = await extractStructuredInfo(system, batches[i].join('\n'), { maxTokens: 1200, temperature: 0.1 });
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, batches.length) }, worker));
  for (const text of results) {
    const items = parseExtracted(text);
    if (!items.length && (!text || text.trim() === '{}')) failedBatches++;
    for (const it of items) {
      // 去重键：去空白与标点，防同一事实换个标点重复入库
      const key = it.content.replace(/[\s，。！？!?、,.~～…"'“”‘’：:；;（）()]/g, '');
      if (seen.has(key)) continue;
      seen.add(key);
      memories.push(it);
    }
  }
  if (!memories.length && failedBatches === batches.length && batches.length > 0) {
    const e = new Error('模型调用失败（Key 无效、额度不足或网络问题），没有提取到记忆。请到配置向导检查模型配置后重试。');
    e.code = 'EXTRACT_FAILED';
    throw e;
  }
  log('info', `[ImportChat] 提取完成 batches=${batches.length} failed=${failedBatches} memories=${memories.length}`);
  return {
    memories: memories.slice(0, 500),
    stats: { batches: batches.length, failedBatches, truncated, processedMessages: Math.min(messages.length, MAX_BATCHES * BATCH_MESSAGES) },
  };
}
