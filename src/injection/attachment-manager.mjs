/**
 * 附件生命周期管理器（ARCHITECTURE.md §4.5）
 *
 * 铁律：要么在最新回合收口折叠，要么沉入历史中段后绝不中途挖洞（由整体压缩一并清理）。
 * - 重型资料（PDF/长文档/代码集）：自动标 heavy，推入工作/专题态全程保留；
 * - 对话模式中小附件：零重读成本——复用主模型首轮控制信道产出 mode (ephemeral/topic) + 一句话存根；
 * - 用户显式 Pin 覆写：无视活跃倒计时，直至手动取消或压缩。
 */

import { ATTACHMENT_MODE, CONTEXT_MODE, DEFAULT_CONFIG, estimateTokens } from '../contracts/types.mjs';
import { INLINE_PROMPTS } from '../contracts/prompts.mjs';

export function ingestAttachments(db, sessionId, turnId, rawAttachments = [], config = DEFAULT_CONFIG) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const inserted = [];
  for (const raw of rawAttachments || []) {
    const contentText = String(raw.contentText ?? raw.content ?? '');
    const imageDataUrl = String(raw.imageDataUrl ?? '');
    const isImage = Boolean(imageDataUrl) || String(raw.mimeType || '').startsWith('image/');
    // 图片未提供显式 Token 估算时按典型视觉块约 750 tokens 计
    const estimated =
      raw.estimatedTokens ?? (isImage ? 750 + estimateTokens(contentText) : estimateTokens(contentText));
    const isHeavy = estimated >= cfg.heavyAttachmentTokenThreshold;

    // 若用户显式选择 pinned，最高优先级生效
    let initialMode = isHeavy ? ATTACHMENT_MODE.HEAVY : ATTACHMENT_MODE.EPHEMERAL;
    if (raw.pinned === true || raw.mode === ATTACHMENT_MODE.PINNED) {
      initialMode = ATTACHMENT_MODE.PINNED;
    } else if (raw.mode === ATTACHMENT_MODE.TOPIC) {
      initialMode = ATTACHMENT_MODE.TOPIC;
    }

    const att = db.insertAttachment({
      id: raw.id,
      sessionId,
      turnId,
      name: raw.name || 'unnamed-attachment',
      mimeType: raw.mimeType || (isImage ? 'image/jpeg' : 'text/plain'),
      byteSize: raw.byteSize ?? Buffer.byteLength(imageDataUrl || contentText, 'utf8'),
      estimatedTokens: estimated,
      contentText,
      imageDataUrl,
      mode: initialMode,
      stubText: raw.stubText || '',
      ttlRemaining: initialMode === ATTACHMENT_MODE.TOPIC ? cfg.topicAttachmentDefaultTtl : 0,
    });
    inserted.push(att);
  }
  return inserted;
}

/**
 * 消费主模型控制信道里的附件定性/续命/释放指令（零重读附件成本）
 */
export function applyAttachmentDirectives(db, directives = [], config = DEFAULT_CONFIG) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const updated = [];

  for (const d of directives || []) {
    const cur = db.getAttachment(d.id);
    if (!cur) continue;
    // 用户显式 Pin 和大部头 heavy 附件不受模型降级覆写
    if (cur.mode === ATTACHMENT_MODE.PINNED || cur.mode === ATTACHMENT_MODE.HEAVY) {
      if (d.stub && !cur.stub_text) {
        updated.push(db.updateAttachment(cur.id, { stubText: d.stub }));
      }
      continue;
    }

    if (d.action === 'classify') {
      const nextMode =
        d.mode === ATTACHMENT_MODE.TOPIC ? ATTACHMENT_MODE.TOPIC : ATTACHMENT_MODE.EPHEMERAL;
      const ttl =
        nextMode === ATTACHMENT_MODE.TOPIC
          ? Math.max(1, Math.min(10, Number(d.ttl) || cfg.topicAttachmentDefaultTtl))
          : 0;
      updated.push(
        db.updateAttachment(cur.id, {
          mode: nextMode,
          stubText: d.stub || cur.stub_text || `${cur.name}（已查看）`,
          ttlRemaining: ttl,
        })
      );
    } else if (d.action === 'keep' && cur.mode === ATTACHMENT_MODE.TOPIC) {
      updated.push(
        db.updateAttachment(cur.id, {
          ttlRemaining: cfg.topicAttachmentDefaultTtl,
          folded: false,
        })
      );
    } else if (d.action === 'release') {
      updated.push(
        db.updateAttachment(cur.id, {
          ttlRemaining: 0,
          folded: true,
          stubText: cur.stub_text || `${cur.name}（讨论结束已折叠）`,
        })
      );
    }
  }
  return updated;
}

/**
 * 用户显式 Pin / Unpin 覆写开关
 */
export function setAttachmentPinned(db, attachmentId, pinned) {
  const cur = db.getAttachment(attachmentId);
  if (!cur) return null;
  if (pinned) {
    return db.updateAttachment(attachmentId, {
      mode: ATTACHMENT_MODE.PINNED,
      folded: false,
    });
  }
  return db.updateAttachment(attachmentId, {
    mode: ATTACHMENT_MODE.TOPIC,
    ttlRemaining: DEFAULT_CONFIG.topicAttachmentDefaultTtl,
  });
}

/**
 * 在新一轮人类输入到来前，推进旧附件的代谢生命周期：
 * - 工作模式：绝不中途挖洞，全部留存直至压缩；
 * - 对话模式：ephemeral 立刻折叠为首轮生成的存根；topic 倒计时归零自动折叠；pinned 永不自动折叠。
 */
export function advanceAttachmentLifecycle(db, sessionId, mode, excludeIds = []) {
  if (mode === CONTEXT_MODE.WORK) {
    return { foldedIds: [] };
  }
  const excluded = new Set(excludeIds);
  const all = db.listSessionAttachments(sessionId);
  const foldedIds = [];

  for (const att of all) {
    if (att.folded || excluded.has(att.id)) continue;
    if (att.mode === ATTACHMENT_MODE.PINNED || att.mode === ATTACHMENT_MODE.HEAVY) continue;

    if (att.mode === ATTACHMENT_MODE.EPHEMERAL) {
      db.updateAttachment(att.id, {
        folded: true,
        stubText: att.stub_text || `${att.name}（即时附件已查看）`,
      });
      foldedIds.push(att.id);
    } else if (att.mode === ATTACHMENT_MODE.TOPIC) {
      const nextTtl = (att.ttl_remaining || 0) - 1;
      if (nextTtl <= 0) {
        db.updateAttachment(att.id, {
          ttlRemaining: 0,
          folded: true,
          stubText: att.stub_text || `${att.name}（延留滑窗到期已折叠）`,
        });
        foldedIds.push(att.id);
      } else {
        db.updateAttachment(att.id, { ttlRemaining: nextTtl });
      }
    }
  }
  return { foldedIds };
}

/**
 * 渲染附件供模型阅读（未折叠给完整内容 + ID，折叠后仅给极轻文本存根，图片载荷自动撤出）
 */
export function renderAttachmentForPrompt(att, { isFirstTurn = false, mode = CONTEXT_MODE.CHAT } = {}) {
  if (att.folded) {
    return INLINE_PROMPTS.attachmentFoldedStub(att.id, att.name, att.stub_text);
  }
  // 仅在对话模式首轮、且为非重型/非 Pin 中小附件时，就地附一行分类提示；工作态重附件绝不误导分类
  const classifyHint =
    isFirstTurn &&
    mode !== CONTEXT_MODE.WORK &&
    att.mode !== ATTACHMENT_MODE.HEAVY &&
    att.mode !== ATTACHMENT_MODE.PINNED
      ? ' ' + INLINE_PROMPTS.attachmentFirstTurnClassify(att.id)
      : '';
  const header = `[附件 ${att.id} | ${att.name} | ${att.mime_type} | mode=${att.mode}]${classifyHint}`;
  return att.content_text ? `${header}\n${att.content_text}` : header;
}
