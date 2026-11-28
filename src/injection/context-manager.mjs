/**
 * 注入工程与上下文生命周期总控（ARCHITECTURE.md §4）
 *
 * 完整实现：
 * - L0 / L1 物理隔离挂载与锁板/活板切换
 * - L2 双闸门（闸门一去重账本 + 闸门二分情景留存/阅后即焚）
 * - 工具调用期间冻结 L1/L2 + 对话模式回合收口剥离过程垃圾
 * - 附件折叠渲染联动
 * - 工作模式压缩前着陆提醒（Pre-Compaction Warning）与压缩瞬间三同步
 */

import { CONTEXT_MODE, DEFAULT_CONFIG, estimateTokens } from '../contracts/types.mjs';
import { INLINE_PROMPTS } from '../contracts/prompts.mjs';
import { renderAgentsDocument, renderL1BoardMarkdown } from '../storage/agents-renderer.mjs';
import { computeDynamicContextTokens, evaluateContextMode } from './mode-engine.mjs';
import { SessionMemoryLedger } from './memory-ledger.mjs';
import {
  advanceAttachmentLifecycle,
  renderAttachmentForPrompt,
} from './attachment-manager.mjs';

export const PRE_COMPACTION_LANDING_NOTICE = INLINE_PROMPTS.preCompactionLanding;

export class ContextManager {
  constructor(db, config = {}) {
    this.db = db;
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * 为当前轮次组装完整的 Prompt 上下文（System Prompt + Messages）
   * 前端绝不参与此步骤的任何拼接！
   */
  assembleTurn({
    session,
    userText,
    newAttachments = [],
    recallBundle = null, // { briefs: [], expanded: [], burnedIds: [] }
    justCompacted = false,
    now = Date.now(),
  }) {
    const existingAttachments = this.db.listSessionAttachments(session.sessionId);
    const newAttIds = newAttachments.map(a => a.id);

    // 1. 先按三维物理判据判定情景模式与 L1 锁放策略
    const decision = evaluateContextMode({
      session,
      activeAttachments: existingAttachments,
      incomingText: userText,
      incomingAttachments: newAttachments,
      justCompacted,
      now,
      config: this.config,
    });

    // 2. 推进上一轮对话模式下中小附件的存根折叠（工作模式绝不中途挖洞）
    const attLifecycle = advanceAttachmentLifecycle(
      this.db,
      session.sessionId,
      decision.mode,
      newAttIds
    );
    const currentAttachments = this.db.listSessionAttachments(session.sessionId);

    // 3. 物理隔离渲染 L0（纯净） + L1-Protocol（按渠道精准投放情景指令） + L1-Board（锁板/活板）
    const l0 = this.db.getL0Sections();
    const l1Board = this.db.getL1Board();
    let effectiveL1Text = session.l1SnapshotText;
    let effectiveL1Version = session.l1VersionSynced || l1Board.version;

    const peerNameResolver = (id, opts) => this.db.resolvePeerDisplayName(id, opts);
    if (decision.refreshL1 || !effectiveL1Text) {
      effectiveL1Text = renderL1BoardMarkdown(l1Board, { peerNameResolver });
      effectiveL1Version = l1Board.version;
    }

    const relationship =
      session.peerId && session.peerId !== 'user'
        ? this.db.getRelationship(session.peerId)
        : null;

    const selfAliases =
      typeof this.db.getSelfAliases === 'function'
        ? this.db.getSelfAliases({ currentScope: session.peerId || 'user' })
        : [];

    const agentsDoc = renderAgentsDocument({
      l0,
      l1Board,
      lockedL1Text: effectiveL1Text,
      l1Version: effectiveL1Version,
      vars: this.db.getAllVars(),
      peerNameResolver,
      scenario: {
        channelType: session.channelType,
        mode: decision.mode,
        peerId: session.peerId,
        relationship,
        selfAliases,
      },
    });

    // 4. 构建消息历史流（在对话模式下，已被闸门二焚毁的旧轮 L2 块不会再拼入上下文；未折叠图片以多模态附带）
    const ledger = new SessionMemoryLedger(session.ledger);
    const presentIds = new Set(ledger.listPresent().map(x => x.id));
    const messages = [];

    for (const turn of session.activeMessages || []) {
      const parts = [];
      const turnImages = [];
      // 历史轮次的 L2 块：工作模式全部留存；对话模式仅当记忆 ID 仍在去重账本在场时保留，已焚则抽离
      if (turn.l2Entries && turn.l2Entries.length > 0) {
        const surviving =
          decision.mode === CONTEXT_MODE.WORK
            ? turn.l2Entries
            : turn.l2Entries.filter(e => {
                if (!presentIds.has(e.id)) return false;
                if (e.kind === 'full' && ledger.getState(e.id) !== 'full') return false;
                return true;
              });
        if (surviving.length > 0) {
          parts.push(this._formatL2Entries(surviving));
        }
      }

      if (turn.attachmentIds && turn.attachmentIds.length > 0) {
        for (const attId of turn.attachmentIds) {
          const att = currentAttachments.find(a => a.id === attId);
          if (att) {
            parts.push(renderAttachmentForPrompt(att, { isFirstTurn: false }));
            if (!att.folded && att.image_data_url) {
              turnImages.push({ id: att.id, name: att.name, dataUrl: att.image_data_url });
            }
          }
        }
      }

      if (turn.content) parts.push(turn.content);

      messages.push({
        role: turn.role,
        content: parts.join('\n\n'),
        ...(turnImages.length > 0 ? { images: turnImages } : {}),
        ...(turn.name ? { name: turn.name } : {}),
        ...(turn.toolCallId ? { toolCallId: turn.toolCallId } : {}),
      });
    }

    // 5. 组装当前用户轮次（按需挂载本轮 L2 简报与异步展开的详版 + 新附件 + 压缩着陆提醒）
    const currentParts = [];
    const currentL2Entries = [];
    const currentImages = [];

    if (!decision.freezeL2 && recallBundle) {
      for (const exp of recallBundle.expanded || []) {
        currentL2Entries.push({
          id: exp.id,
          kind: 'full',
          type: exp.type,
          peerId: exp.peerId,
          timestamp: exp.timestampStart,
          l3Pointer: exp.l3Pointer || {},
          text: exp.body,
        });
      }
      for (const brief of recallBundle.briefs || []) {
        currentL2Entries.push({
          id: brief.id,
          kind: 'brief',
          type: brief.type,
          peerId: brief.peerId,
          timestamp: brief.timestampStart,
          text: brief.briefCue,
        });
      }
      if (currentL2Entries.length > 0) {
        currentParts.push(this._formatL2Entries(currentL2Entries));
      }
    }

    for (const att of newAttachments) {
      currentParts.push(renderAttachmentForPrompt(att, { isFirstTurn: true, mode: decision.mode }));
      if (!att.folded && att.image_data_url) {
        currentImages.push({ id: att.id, name: att.name, dataUrl: att.image_data_url });
      }
    }

    // 仅当对话模式中已有未折叠的旧 topic 延留附件在场时，就地附一行极简 keep/release 提示
    if (decision.mode === CONTEXT_MODE.CHAT) {
      const activeOldTopics = currentAttachments
        .filter(a => !a.folded && a.mode === 'topic' && !newAttIds.includes(a.id))
        .map(a => a.id);
      if (activeOldTopics.length > 0) {
        currentParts.push(INLINE_PROMPTS.attachmentTopicActiveHint(activeOldTopics));
      }
    }

    if (decision.shouldWarnCompaction) {
      currentParts.push(PRE_COMPACTION_LANDING_NOTICE);
    }

    currentParts.push(userText);

    messages.push({
      role: 'user',
      content: currentParts.join('\n\n'),
      ...(currentImages.length > 0 ? { images: currentImages } : {}),
    });

    return {
      decision,
      agentsDoc,
      messages,
      currentL2Entries,
      foldedAttachmentIds: attLifecycle.foldedIds,
      effectiveL1Text,
      effectiveL1Version,
    };
  }

  /**
   * 回合收口：将本轮对话落入会话 activeMessages
   * - 对话模式遇到工具调用：剥离 tool_call 与 tool_result 过程痕迹，仅留用户话 + 最终答复（不伤旧缓存 P）
   * - 工作模式遇到工具调用：保留完整工具过程作为工作细节判据，直至容量快满统一压缩
   */
  commitTurnToSession({
    session,
    decision,
    userText,
    assistantCleanText,
    newAttachmentIds = [],
    currentL2Entries = [],
    toolTrace = [], // Array<{ callId, name, arguments, output }>
    effectiveL1Text,
    effectiveL1Version,
    now = Date.now(),
  }) {
    const activeMessages = [...(session.activeMessages || [])];

    activeMessages.push({
      role: 'user',
      content: userText,
      attachmentIds: newAttachmentIds,
      l2Entries: currentL2Entries,
      createdAt: now,
    });

    // 工具调用过程保留/修剪规则（ARCHITECTURE.md §4.4）
    // 工作模式将完整工具参数与回执保留在上下文中作为工作细节判据（以单条工作记录形态持久化，兼容所有模型 API 协议）
    if (toolTrace.length > 0 && decision.mode === CONTEXT_MODE.WORK) {
      const traceLines = toolTrace.map(
        step =>
          `[工作工具记录 ${step.name}]\n参数: ${JSON.stringify(step.arguments || {})}\n回执: ${String(step.output ?? '')}`
      );
      activeMessages.push({
        role: 'assistant',
        content: traceLines.join('\n\n'),
        isToolProcess: true,
        createdAt: now,
      });
    }
    // 对话模式下 toolTrace 在回合收口时直接剥离，不写入 activeMessages！

    activeMessages.push({
      role: 'assistant',
      content: assistantCleanText,
      createdAt: now,
    });

    const attachments = this.db.listSessionAttachments(session.sessionId);
    const dynamicTokens = computeDynamicContextTokens(activeMessages, attachments, '', {
      ledger: session.ledger,
      mode: decision.mode,
    });

    session.mode = decision.mode;
    session.lastInferenceAt = now;
    session.l1SnapshotText = effectiveL1Text;
    session.l1VersionSynced = effectiveL1Version;
    session.dynamicTokens = dynamicTokens;
    session.inToolLoop = false;
    session.activeMessages = activeMessages;
    if (decision.shouldWarnCompaction) {
      session.compactionWarningSent = true;
    }

    return this.db.saveSession(session);
  }

  /**
   * 上下文压缩与瞬间三同步（ARCHITECTURE.md §4.6）：
   * 1. 记忆抢救归档（由调用方回调执行：工作态产工作手记，日常态保鲜 L1，原文稳存 L3）
   * 2. 重置闸门一去重账本（恢复可召回资格）
   * 3. 顺风车零成本解锁刷新 L1 动态板
   */
  async compactSession({ session, summaryText, onArchiveBeforeCompact = null, now = Date.now() }) {
    const oldMessages = [...(session.activeMessages || [])];

    // 同步 1：压缩前抢救归档
    let archiveResult = null;
    if (typeof onArchiveBeforeCompact === 'function' && oldMessages.length > 0) {
      archiveResult = await onArchiveBeforeCompact({ session, oldMessages, summaryText });
    }

    // 所有旧附件标记折叠，防止压缩后继续占重体量
    for (const att of this.db.listSessionAttachments(session.sessionId)) {
      if (!att.folded) {
        this.db.updateAttachment(att.id, {
          folded: true,
          stubText: att.stub_text || `${att.name}（随上下文压缩折叠）`,
        });
      }
    }

    // 同步 2：重置闸门一去重账本
    const ledger = new SessionMemoryLedger(session.ledger);
    ledger.resetAfterCompaction();

    // 同步 3：顺风车刷新最新 L1 动态板
    const freshL1 = this.db.getL1Board();
    const freshL1Text = renderL1BoardMarkdown(freshL1, {
      peerNameResolver: (id, opts) => this.db.resolvePeerDisplayName(id, opts),
    });

    const compactSummary =
      summaryText ||
      `[此前对话已压缩归档：共 ${oldMessages.length} 条记录，核心要点已沉淀至记忆层与 L3 档案。]`;

    session.activeMessages = [
      {
        role: 'system',
        content: compactSummary,
        createdAt: now,
      },
    ];
    session.ledger = ledger.toJSON();
    session.pendingPrefetch = [];
    session.l1SnapshotText = freshL1Text;
    session.l1VersionSynced = freshL1.version;
    session.dynamicTokens = estimateTokens(compactSummary);
    session.compactionCount = (session.compactionCount || 0) + 1;
    session.compactionWarningSent = false;

    const saved = this.db.saveSession(session);
    return {
      session: saved,
      compactedMessageCount: oldMessages.length,
      archiveResult,
    };
  }

  _formatL2Entries(entries) {
    const lines = ['<recalled_memory>'];
    for (const e of entries) {
      const dateStr = e.timestamp ? new Date(e.timestamp).toISOString().slice(0, 10) : '';
      const peerNote =
        e.peerId && e.peerId !== 'user' && e.peerId !== 'self'
          ? ` | 来源:${this.db.resolvePeerDisplayName(e.peerId)}`
          : '';
      if (e.kind === 'full') {
        const ptr = e.l3Pointer;
        const ptrHint =
          ptr && (ptr.sessionIds?.length || ptr.messageIds?.length)
            ? `\n${INLINE_PROMPTS.l2FullPointerHint(ptr)}`
            : '';
        lines.push(`[L2详版原文 ${e.id} | ${dateStr}${peerNote}]\n${e.text}${ptrHint}`);
      } else {
        lines.push(`[L2记忆简报 ${e.id} | ${dateStr}${peerNote}] ${e.text} ${INLINE_PROMPTS.l2BriefHint(e.id)}`);
      }
    }
    lines.push('</recalled_memory>');
    return lines.join('\n');
  }
}
