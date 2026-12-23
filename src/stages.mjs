/**
 * stages.mjs —— 关系阶段单源（模块4·2026-12-23 改名）。
 *
 * 旧名（恋爱向）：陌生人 / 朋友 / 暧昧 / 恋人 / 深爱
 * 新名（陪伴向）：初识   / 熟悉 / 亲近 / 信赖 / 家人
 *
 * 注意：「朋友」「恋人」「家人」作为人类伙伴的 relationship_status（关系定位）
 * 是另一回事，不在本表内、不要改。这里只管 relationship_stage（关系阶段）。
 * LEGACY_STAGE_MAP 是全仓唯一保留旧阶段名的地方，供存量 DB 幂等迁移与
 * 旧导出文件导入时归一化使用。
 */

export const STAGES = ['初识', '熟悉', '亲近', '信赖', '家人'];

export const LEGACY_STAGE_MAP = Object.freeze({
  '陌生': '初识',
  '陌生人': '初识',
  '朋友': '熟悉',
  '暧昧': '亲近',
  '恋人': '信赖',
  '深爱': '家人',
});

/** 任意输入 → 新阶段名；已是新名原样返回，旧名映射，未知返回 fallback。 */
export function normalizeStage(value, fallback = null) {
  if (typeof value !== 'string') return fallback;
  const v = value.trim();
  if (STAGES.includes(v)) return v;
  return LEGACY_STAGE_MAP[v] ?? fallback;
}

export function stageRank(value) {
  const s = normalizeStage(value);
  return s ? STAGES.indexOf(s) : 0;
}
