/**
 * L2 双轨记忆生产器（ARCHITECTURE.md §5.3）
 *
 * 1. 日常态（personal）：日终/固定闲置时段，通读当日未归档 L3 流水，由带人设的深度模型自主判断有几个独立事件、
 *    各写一篇第一人称私密日记（记录事件 + 感受情绪 + 联想 related_ids + 严格有序叙事 Tag 链 + L3 指针）。
 * 2. 工作态（work）：承接压缩前着陆收尾或明确阶段里程碑，产出搭档视角的工程手记，
 *    并立即把现成的 brief_cue 零成本串流至 L1！
 */

import {
  CHANNEL_TYPE,
  DEFAULT_CONFIG,
  DIARY_TYPE,
  VISIBILITY,
  interpolateVars,
  nowMs,
} from '../contracts/types.mjs';
import { BACKGROUND_PROMPTS } from '../contracts/prompts.mjs';
import { expandTextWithAliases } from '../recall/silence-gate.mjs';

/**
 * 构建 L2 日记向量化语料：
 * 自动融合对话对象的「正式名 + 全部昵称」以及正文中提及的其他联系人的别名桥接，
 * 使存储的记忆向量原生具备「正式名 <-> 昵称」双向语义关联。
 */
export function buildDiaryEmbeddingText(db, { briefCue = '', body = '', tags = [], peerId = 'user' } = {}) {
  const baseText = `${briefCue} ${(tags || []).join(' ')} ${body}`.trim();
  const peerNames =
    typeof db?.getPeerNameAndAliases === 'function' ? db.getPeerNameAndAliases(peerId) : [];
  const aliasGroups =
    typeof db?.getAllEntityAliasGroups === 'function' ? db.getAllEntityAliasGroups() : [];
  const lexiconEntries =
    typeof db?.getEffectiveLexiconEntries === 'function'
      ? db.getEffectiveLexiconEntries({ currentScope: peerId || 'user' })
      : [];
  const expanded = expandTextWithAliases(baseText, aliasGroups, lexiconEntries);

  const bridgeSet = new Set([...peerNames, ...expanded.addedAliases]);
  const bridgeText = [...bridgeSet].join(' ');
  return bridgeText ? `${briefCue} ${(tags || []).join(' ')} ${bridgeText} ${body}`.trim() : baseText;
}

function parseJsonArrayOrObject(text) {
  const raw = String(text || '').trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  const candidate = fenced ? fenced[1].trim() : raw;
  try {
    return JSON.parse(candidate);
  } catch {
    return null;
  }
}

export const MAX_NIGHTLY_BATCH = 80;
export const MAX_WORK_BATCH = 50;

export class DiaryConsolidator {
  constructor(db, { llmProvider, embeddingProvider, l1Steward, config = {} }) {
    this.db = db;
    this.llmProvider = llmProvider;
    this.embeddingProvider = embeddingProvider;
    this.l1Steward = l1Steward;
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * 日终/固定闲置时段：通读未审核日常对话，自主切分事件写入第一人称私密日记
   * - 仅对实际送进模型阅读的 batch 标为 diary_reviewed=1（超出批次的留待下次）；
   * - 绝不碰 l1_flushed，彻底解耦夜间日记审核与 L1 刷新状态；
   * - 保留她决定返回 [] 不写日记的结果，同一批话不会每晚重扫。
   */
  async runNightlyPersonalDiary({
    now = nowMs(this.db.clock),
    sessionId = null,
    maxBatchSize = MAX_NIGHTLY_BATCH,
  } = {}) {
    const rawMsgs = this.db.listUndiarizedL3Messages({
      channelTypes: [
        CHANNEL_TYPE.USER_DM,
        CHANNEL_TYPE.THIRD_PARTY_DM,
        CHANNEL_TYPE.A2A,
        CHANNEL_TYPE.HEARTBEAT,
      ],
      sessionId,
    });

    if (rawMsgs.length === 0) {
      return { createdDiaries: [], processedMessages: 0, remainingMessages: 0 };
    }

    // 按 peer_id 分组以清晰区分不同对象经历
    const byPeer = new Map();
    for (const m of rawMsgs) {
      const key = m.peer_id || 'user';
      if (!byPeer.has(key)) byPeer.set(key, []);
      byPeer.get(key).push(m);
    }

    const l0 = this.db.getL0Sections();
    const recentDiaries = this.db.listDiaries({ limit: 15 });
    const recentBriefHint = recentDiaries
      .map(d => `${d.id}: ${d.briefCue} [Tags: ${d.tags.join(', ')}]`)
      .join('\n');

    const createdDiaries = [];
    let processedCount = 0;
    let remainingCount = 0;

    for (const [peerId, allMsgs] of byPeer.entries()) {
      // 批处理铁律：只按序取最早一批完整送进模型，仅确认这批实际送进去的消息！
      const msgs = allMsgs.slice(0, Math.max(1, maxBatchSize));
      remainingCount += Math.max(0, allMsgs.length - msgs.length);

      const peerDisplay = this.db.resolvePeerDisplayName(peerId, { fallback: '未命名朋友' });
      const peerRel = peerId && peerId !== 'self' ? this.db.getRelationship(peerId) : null;
      const peerAliases = peerRel?.aliases || [];
      const transcript = msgs
        .map((m, idx) => {
          const speaker = m.role === 'user' ? peerDisplay : m.role === 'assistant' ? '我' : m.role;
          return `#${idx + 1} (${m.id}) [${speaker}]: ${m.content}`;
        })
        .join('\n');

      const vars = this.db.getAllVars();
      const prompt = BACKGROUND_PROMPTS.nightlyDiaryUserPrompt({
        peerId: peerDisplay,
        peerAliases,
        user: this.db.getUserName(),
        recentBriefHint,
        transcript,
      });

      let entries = null;
      if (this.llmProvider) {
        const renderedL0a = interpolateVars(l0.l0a || '', vars);
        const renderedL0c = interpolateVars(l0.l0c || '', vars);
        const res = await this.llmProvider.complete({
          role: 'consolidator',
          systemPrompt: `${renderedL0a}\n\n${renderedL0c ? '近期脉络：\n' + renderedL0c : ''}`.trim(),
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.4,
          maxTokens: 1200,
        });
        const parsed = parseJsonArrayOrObject(res.text);
        if (Array.isArray(parsed)) entries = parsed;
      }

      // 仅当模型不可用或解析失败（null）时走 fallback；若模型自主判断无营养寒暄返回 []，尊重决定不写！
      if (entries === null) {
        entries = [this._buildFallbackPersonalEntry(msgs, peerDisplay)];
      }

      const visibility =
        peerId === 'user'
          ? VISIBILITY.PRIVATE_USER
          : peerId === 'self'
            ? VISIBILITY.SELF
            : VISIBILITY.PEER_SCOPED;

      for (const entry of entries) {
        if (!entry || !entry.body) continue;

        // 夜间整理顺手沉淀白天聊漏的新昵称与小圈子黑话（零额外调用，仅当模型主动产出时落库）
        if (Array.isArray(entry.new_aliases) && entry.new_aliases.length > 0 && peerId && peerId !== 'self') {
          const existingRel = this.db.getRelationship(peerId);
          this.db.upsertRelationship({
            peerId,
            displayName:
              peerId === 'user'
                ? existingRel?.display_name || this.db.getUserName()
                : existingRel?.display_name || '',
            addAliases: entry.new_aliases,
            relationType:
              existingRel?.relation_type || (peerId === 'user' ? 'primary_user' : 'human_friend'),
            briefSummary: existingRel?.brief_summary || '',
            boundaryNote: existingRel?.boundary_note || '',
          });
        }
        if (Array.isArray(entry.new_lexicon) && entry.new_lexicon.length > 0) {
          for (const lex of entry.new_lexicon) {
            if (!lex || !lex.term) continue;
            const targets = Array.isArray(lex.targets)
              ? lex.targets
              : typeof lex.targets === 'string'
                ? lex.targets.split(/[,，、/|；;]+/)
                : [];
            if (targets.length > 0) {
              this.db.upsertLexiconEntry({
                term: lex.term,
                targets,
                scope: peerId || 'global',
                note: lex.note || '',
              });
            }
          }
        }

        const indices = Array.isArray(entry.message_indices)
          ? entry.message_indices
              .map(i => msgs[i - 1]?.id)
              .filter(Boolean)
          : msgs.map(m => m.id);
        const linkedIds = indices.length > 0 ? indices : msgs.map(m => m.id);

        const embedSource = buildDiaryEmbeddingText(this.db, {
          briefCue: entry.brief_cue || '',
          body: entry.body,
          tags: Array.isArray(entry.tags) ? entry.tags : [],
          peerId,
        });
        const embedding = await this.embeddingProvider.embed(embedSource);

        const diary = this.db.insertDiary({
          type: DIARY_TYPE.PERSONAL,
          timestampStart: msgs[0].created_at,
          timestampEnd: msgs[msgs.length - 1].created_at,
          briefCue: String(entry.brief_cue || entry.body.slice(0, 60)).trim(),
          body: String(entry.body).trim(),
          tags: Array.isArray(entry.tags) ? entry.tags : [],
          relatedIds: Array.isArray(entry.related_ids) ? entry.related_ids : [],
          temperature: this.config.timetempBase,
          peerId,
          visibility,
          l3Pointer: {
            channelType: msgs[0].channel_type,
            sessionIds: [...new Set(msgs.map(m => m.session_id))],
            messageIds: linkedIds,
          },
          embedding,
        });

        this.db.linkL3MessagesToDiary(linkedIds, diary.id);
        createdDiaries.push(diary);
      }

      // 只标记本批实际送进模型审阅过的消息为 diary_reviewed=1；绝不碰 l1_flushed！
      this.db.markL3MessagesDiaryReviewed(msgs.map(m => m.id));
      processedCount += msgs.length;
    }

    return {
      createdDiaries,
      processedMessages: processedCount,
      remainingMessages: remainingCount,
    };
  }

  /**
   * 工作态节点手记：承接压缩前着陆收尾或阶段里程碑，写完立刻把 brief_cue 零成本串流进 L1！
   * 仅把实际送进模型阅读的 batch 关联到该工作手记并标记 diary_reviewed=1。
   */
  async writeWorkMilestoneDiary({
    sessionId,
    projectId = 'default-project',
    triggerReason = 'milestone',
    messagesOverride = null,
    maxBatchSize = MAX_WORK_BATCH,
    now = nowMs(this.db.clock),
  }) {
    const rawMsgs =
      messagesOverride ||
      this.db.listUndiarizedL3Messages({ sessionId });

    if (!rawMsgs || rawMsgs.length === 0) {
      return { diary: null, streamedL1Id: null, processedMessages: 0, remainingMessages: 0 };
    }

    // 只按序取实际送给模型的 batch，没送进去的留待后续处理
    const batch = rawMsgs.slice(0, Math.max(1, maxBatchSize));
    const remainingMessages = Math.max(0, rawMsgs.length - batch.length);

    const transcript = batch
      .map(m => `[${m.role}]: ${String(m.content || '').slice(0, 260)}`)
      .join('\n');

    let entry = null;
    if (this.llmProvider) {
      const res = await this.llmProvider.complete({
        role: 'consolidator',
        systemPrompt: BACKGROUND_PROMPTS.workMilestoneSystem,
        messages: [
          {
            role: 'user',
            content: `项目：${projectId} | 触发原因：${triggerReason}\n阶段记录：\n${transcript}`,
          },
        ],
        temperature: 0.25,
        maxTokens: 900,
      });
      const parsed = parseJsonArrayOrObject(res.text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        entry = parsed;
      }
    }

    if (!entry || !entry.body) {
      const lastSummary = batch
        .slice(-3)
        .map(m => String(m.content || '').slice(0, 100))
        .join(' / ');
      entry = {
        brief_cue: `[${projectId}] 完成阶段工作收尾（${triggerReason}），共 ${batch.length} 条记录`,
        body: `阶段触发：${triggerReason}。\n关键记录摘录：${lastSummary}`,
        tags: [projectId, triggerReason, '工作阶段复盘'],
        related_ids: [],
      };
    }

    const embedSource = buildDiaryEmbeddingText(this.db, {
      briefCue: entry.brief_cue,
      body: entry.body,
      tags: Array.isArray(entry.tags) ? entry.tags : [],
      peerId: 'self',
    });
    const embedding = await this.embeddingProvider.embed(embedSource);

    const msgIds = batch.map(m => m.id).filter(Boolean);
    const diary = this.db.insertDiary({
      type: DIARY_TYPE.WORK,
      timestampStart: batch[0].created_at || now,
      timestampEnd: batch[batch.length - 1].created_at || now,
      briefCue: String(entry.brief_cue).trim(),
      body: String(entry.body).trim(),
      tags: Array.isArray(entry.tags) ? entry.tags : [projectId, '工作手记'],
      relatedIds: Array.isArray(entry.related_ids) ? entry.related_ids : [],
      temperature: this.config.timetempBase + 0.15, // 刚结束的工作手记带温和初始活跃度
      peerId: 'self',
      visibility: VISIBILITY.SELF,
      projectId,
      l3Pointer: {
        channelType: CHANNEL_TYPE.WORK,
        sessionIds: [sessionId],
        messageIds: msgIds,
      },
      embedding,
    });

    if (msgIds.length > 0) {
      // linkL3MessagesToDiary 同时置 diary_reviewed=1；不擅动未送进模型的消息，也不越权动 l1_flushed
      this.db.linkL3MessagesToDiary(msgIds, diary.id);
    }

    // 关键闭环：工作日记自带的 brief_cue 直接零成本串流至 L1！
    const streamedL1Id = this.l1Steward ? this.l1Steward.streamWorkDiaryBrief(diary) : null;

    return { diary, streamedL1Id, processedMessages: batch.length, remainingMessages };
  }

  _buildFallbackPersonalEntry(msgs, peerId) {
    const userLines = msgs
      .filter(m => m.role === 'user')
      .map(m => String(m.content || '').trim())
      .filter(Boolean);
    const first = userLines[0] || String(msgs[0]?.content || '').slice(0, 50);
    const last = userLines[userLines.length - 1] || first;
    const shortSnippet = first.slice(0, 42);
    return {
      brief_cue: `与 ${peerId} 聊到了「${shortSnippet}」`,
      body: `今天和 ${peerId} 聊了一阵，话题围绕「${first.slice(0, 120)}」展开，最后落在了「${last.slice(0, 120)}」。当时能感觉到聊得很投入，先记在私密日记里留存当时的氛围。`,
      tags: [peerId === 'user' ? '日常相处' : peerId, shortSnippet.slice(0, 10), '私密日记'],
      related_ids: [],
    };
  }
}
