/**
 * Persona Cassette V1 — 核心常量、枚举与轻量工具
 */

export const CONTEXT_MODE = Object.freeze({
  CHAT: 'chat',
  WORK: 'work',
});

export const CHANNEL_TYPE = Object.freeze({
  USER_DM: 'user_dm',
  GROUP: 'group',
  WORK: 'work',
  THIRD_PARTY_DM: 'third_party_dm',
  A2A: 'a2a',
  HEARTBEAT: 'heartbeat',
  SCHEDULE: 'schedule',
});

export const DIARY_TYPE = Object.freeze({
  PERSONAL: 'personal',
  WORK: 'work',
});

export const VISIBILITY = Object.freeze({
  PRIVATE_USER: 'private_user',
  PEER_SCOPED: 'peer_scoped',
  SHAREABLE: 'shareable',
  SELF: 'self',
});

export const LEDGER_STATE = Object.freeze({
  NONE: 'none',
  BRIEF: 'brief',
  FULL: 'full',
});

export const ATTACHMENT_MODE = Object.freeze({
  HEAVY: 'heavy',
  EPHEMERAL: 'ephemeral',
  TOPIC: 'topic',
  PINNED: 'pinned',
});

export const L1_SLOT = Object.freeze({
  FEED: 'feed',
  LOOP: 'loop',
});

export const DEFAULT_CONFIG = Object.freeze({
  // 全局模板变量默认值（可在运行时通过 setUserName / PMV_USER_NAME 修改）
  userName: 'User',

  // 情景切换三维物理参数
  cacheTtlMs: 5 * 60 * 1000,         // Prompt Cache 活性参考窗口（5分钟）
  workModeTokenThreshold: 6000,      // 动态上下文超过此值切入工作/重量态
  heavyAttachmentTokenThreshold: 3000, // 单附件超过此值直接推入工作/专题态
  compactionSoftTokenLimit: 48000,   // 质量/注意力软红线
  compactionWarningRatio: 0.82,      // 工作模式达到软红线 82% 发出着陆提醒
  compactionFreeWindowMinTokens: 12000, // 超过 TTL 且历史超过此体量，优先触发免费窗口压缩

  // L1 三槽与入水口控制
  l1MaxFeedItems: 4,
  l1MaxLoopItems: 4,
  l1MaxChars: 360,
  groupFlushMessageWatermark: 40,
  groupFlushTokenWatermark: 3500,
  thirdPartyIdleMs: 90 * 60 * 1000,  // 第三方人类私聊长静默（1.5小时）
  a2aOrphanTimeoutMs: 60 * 60 * 1000,

  // L0-c 容量与挂起巡检
  l0cSoftLimit: 8,
  l0cStaleDays: 21,
  l1EscalationHours: 36,

  // TimetempMemo 召回参数
  recallMaxBriefs: 3,
  recallMinBaseRelevance: 0.24,      // 绝对基础相关性硬底线（宁缺毋滥）
  peerAffinityBoost: 0.12,           // 当前对话对象共同记忆亲和度温和加权（仅在过硬底线后影响排序，不锁全局知情权）
  timetempBase: 0.15,
  timetempHalfLifeDays: 10,
  timetempAlpha: 0.30,
  timetempExpandDelta: 0.40,
  timetempBriefDelta: 0.0,           // 仅浮现简报默认不升温，严防假命中马太效应
  timetempNeighborDelta: 0.15,
  timetempReigniteThreshold: 0.85,
  topicContinuationMinScore: 0.28,   // 两拍预约兑现话题延续门槛（兼顾真实向量基线与零哈希误碰）

  // 对话模式闸门二延迟焚毁（话题偏离后继续保留若干轮维持认知连贯，不瞬间断片）
  chatBriefOffTopicBurnTurns: 6,     // 简报在话题偏离后累积 6 轮才焚毁（5~10轮区间）
  chatFullDowngradeTurns: 2,         // 详版展开后存活 2 轮折叠回简报态

  // 附件延留默认滑窗
  topicAttachmentDefaultTtl: 4,
});

/**
 * 轻量 Token 估算器（无需外部 tokenizer，兼顾 CJK 与 ASCII）
 * 中文约 1 字 ≈ 1.4 tokens，ASCII 约 4 字符 ≈ 1 token
 */
export function estimateTokens(text) {
  if (!text) return 0;
  const str = String(text);
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++;
    } else {
      other++;
    }
  }
  return Math.ceil(cjk * 1.4 + other / 4);
}

export function generateId(prefix = 'id') {
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 7);
  return `${prefix}-${ts}-${rand}`;
}

export function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

export function nowMs(clock) {
  return typeof clock === 'function' ? clock() : Date.now();
}

/**
 * 全局轻量变量插值（支持 ${user} 等已注册变量，未注册变量原样保留）
 */
export function interpolateVars(text, vars = {}) {
  if (text == null) return '';
  return String(text).replace(/\$\{(\w+)\}/g, (match, key) =>
    Object.prototype.hasOwnProperty.call(vars, key) && vars[key] != null ? String(vars[key]) : match
  );
}
