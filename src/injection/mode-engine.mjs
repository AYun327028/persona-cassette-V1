/**
 * 三维情景判定引擎（ARCHITECTURE.md §3）
 *
 * 严格弃用“对话轮数”，采用三维物理信号驱动对话模式（轻量态）与工作模式（重量态）：
 * 1. 执行阶段门禁：工具循环内无条件冻结 L1 与 L2；
 * 2. 缓存活性与免费窗口：新会话 / 刚压缩 / 超出 Prompt Cache TTL → 零成本同步 L1；
 * 3. 动态上下文实际体量：L1 之后实际挂载总 Token（含工具记录、活跃附件）决定模式分流。
 */

import { CHANNEL_TYPE, CONTEXT_MODE, DEFAULT_CONFIG, estimateTokens } from '../contracts/types.mjs';

export function computeDynamicContextTokens(
  activeMessages = [],
  activeAttachments = [],
  incomingText = '',
  { ledger = null, mode = CONTEXT_MODE.WORK } = {}
) {
  let total = estimateTokens(incomingText);
  const enforceLedger = mode !== CONTEXT_MODE.WORK && ledger !== null && ledger !== undefined;
  const ledgerMap = ledger || {};

  for (const msg of activeMessages) {
    total += estimateTokens(msg.content);
    // 对齐实际送进模型的 l2Entries 字段（工作模式全留；对话模式仅计当前账本仍在场的条目）
    if (Array.isArray(msg.l2Entries) && msg.l2Entries.length > 0) {
      for (const e of msg.l2Entries) {
        if (enforceLedger) {
          const st = ledgerMap[e.id]?.state;
          if (!st || st === 'none') continue;
          if (e.kind === 'full' && st !== 'full') continue;
        }
        total += estimateTokens(e.text);
      }
    }
    // 兼容历史旧字段名
    if (msg.l2BriefBlock) total += estimateTokens(msg.l2BriefBlock);
    if (msg.l2FullBlock) total += estimateTokens(msg.l2FullBlock);
  }
  for (const att of activeAttachments) {
    if (att.folded) {
      total += estimateTokens(att.stub_text || att.name);
    } else {
      total += att.estimated_tokens || estimateTokens(att.content_text);
    }
  }
  return total;
}

export function evaluateContextMode({
  session,
  activeAttachments = [],
  incomingText = '',
  incomingAttachments = [],
  justCompacted = false,
  now = Date.now(),
  config = DEFAULT_CONFIG,
}) {
  const cfg = { ...DEFAULT_CONFIG, ...config };

  // === 维度 1：执行阶段门禁（最高优先级） ===
  if (session.inToolLoop) {
    return {
      mode: session.mode,
      freezeL1: true,
      freezeL2: true,
      refreshL1: false,
      freeWindow: false,
      freeWindowReason: null,
      dynamicTokens: session.dynamicTokens,
      shouldWarnCompaction: false,
      shouldCompact: false,
      compactionReason: null,
      reason: 'tool_loop_frozen',
    };
  }

  // === 维度 2：缓存活性与零成本免费窗口 ===
  const isNewSession = !session.lastInferenceAt || session.lastInferenceAt === 0;
  const idleMs = isNewSession ? Infinity : Math.max(0, now - session.lastInferenceAt);
  const cacheExpired = !isNewSession && idleMs >= cfg.cacheTtlMs;

  let freeWindow = false;
  let freeWindowReason = null;
  if (isNewSession) {
    freeWindow = true;
    freeWindowReason = 'session_start';
  } else if (justCompacted) {
    freeWindow = true;
    freeWindowReason = 'post_compaction';
  } else if (cacheExpired) {
    freeWindow = true;
    freeWindowReason = 'cache_ttl_expired';
  }

  // === 维度 3：动态上下文实际体量 ===
  const isWorkChannel = session.channelType === CHANNEL_TYPE.WORK;
  const allAttachments = [...activeAttachments, ...incomingAttachments];
  const dynamicTokens = computeDynamicContextTokens(
    session.activeMessages || [],
    allAttachments,
    incomingText,
    { ledger: session.ledger, mode: isWorkChannel ? CONTEXT_MODE.WORK : session.mode }
  );

  const hasHeavyAttachment = allAttachments.some(
    att =>
      !att.folded &&
      (att.mode === 'heavy' ||
        (att.estimated_tokens || estimateTokens(att.content_text)) >= cfg.heavyAttachmentTokenThreshold)
  );

  const isHeavyVolume = dynamicTokens >= cfg.workModeTokenThreshold;

  const mode =
    isWorkChannel || hasHeavyAttachment || isHeavyVolume
      ? CONTEXT_MODE.WORK
      : CONTEXT_MODE.CHAT;

  // === L1 刷新决策 ===
  // - 免费窗口：边际缓存成本 = 0，强制刷新
  // - 对话模式：轻量态，实时活板刷新
  // - 工作模式且缓存尚热：锁板保护前缀缓存与专注度
  const refreshL1 = freeWindow || mode === CONTEXT_MODE.CHAT || !session.l1SnapshotText;
  const freezeL1 = !refreshL1;

  // === 压缩与着陆提醒判定 ===
  let shouldCompact = false;
  let compactionReason = null;
  let shouldWarnCompaction = false;

  if (cacheExpired && dynamicTokens >= cfg.compactionFreeWindowMinTokens) {
    // 黄金免费窗口：旧缓存本已过期 + 历史较重
    shouldCompact = true;
    compactionReason = 'ttl_free_window';
  } else if (dynamicTokens >= cfg.compactionSoftTokenLimit) {
    shouldCompact = true;
    compactionReason = 'soft_token_limit';
  } else if (
    mode === CONTEXT_MODE.WORK &&
    !session.compactionWarningSent &&
    dynamicTokens >= cfg.compactionSoftTokenLimit * cfg.compactionWarningRatio
  ) {
    // 工作模式容量快满前发出着陆提醒（Pre-Compaction Warning）
    shouldWarnCompaction = true;
  }

  return {
    mode,
    freezeL1,
    freezeL2: false,
    refreshL1,
    freeWindow,
    freeWindowReason,
    dynamicTokens,
    hasHeavyAttachment,
    shouldWarnCompaction,
    shouldCompact,
    compactionReason,
    reason: isWorkChannel
      ? 'work_channel'
      : hasHeavyAttachment
        ? 'heavy_attachment_escalation'
        : isHeavyVolume
          ? 'dynamic_token_volume'
          : 'light_chat',
  };
}
