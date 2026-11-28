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
  nowMs,
} from '../contracts/types.mjs';
import { BACKGROUND_PROMPTS } from '../contracts/prompts.mjs';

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

export class DiaryConsolidator {
  constructor(db, { llmProvider, embeddingProvider, l1Steward, config = {} }) {
    this.db = db;
    this.llmProvider = llmProvider;
    this.embeddingProvider = embeddingProvider;
    this.l1Steward = l1Steward;
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * 日终/固定闲置时段：通读未归档日常对话，自主切分事件写入第一人称私密日记
   */
  async runNightlyPersonalDiary({ now = nowMs(this.db.clock), sessionId = null } = {}) {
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
      return { createdDiaries: [], processedMessages: 0 };
    }

    // 按 peer_id 分组以严格保护隐私边界不混写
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

    for (const [peerId, msgs] of byPeer.entries()) {
      const transcript = msgs
        .map((m, idx) => `#${idx + 1} (${m.id}) [${m.role}]: ${m.content}`)
        .join('\n');

      const prompt = BACKGROUND_PROMPTS.nightlyDiaryUserPrompt({
        peerId,
        user: this.db.getUserName(),
        recentBriefHint,
        transcript,
      });

      let entries = null;
      if (this.llmProvider) {
        const res = await this.llmProvider.complete({
          role: 'consolidator',
          systemPrompt: `${l0.l0a}\n\n${l0.l0c ? '近期脉络：\n' + l0.l0c : ''}`.trim(),
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.4,
          maxTokens: 1200,
        });
        const parsed = parseJsonArrayOrObject(res.text);
        if (Array.isArray(parsed)) entries = parsed;
      }

      // 仅当模型不可用或解析失败（null）时走 fallback；若模型自主判断无营养寒暄返回 []，允许沉默不写！
      if (entries === null) {
        entries = [this._buildFallbackPersonalEntry(msgs, peerId)];
      }

      const visibility =
        peerId === 'user'
          ? VISIBILITY.PRIVATE_USER
          : peerId === 'self'
            ? VISIBILITY.SELF
            : VISIBILITY.PEER_SCOPED;

      for (const entry of entries) {
        if (!entry || !entry.body) continue;
        const indices = Array.isArray(entry.message_indices)
          ? entry.message_indices
              .map(i => msgs[i - 1]?.id)
              .filter(Boolean)
          : msgs.map(m => m.id);
        const linkedIds = indices.length > 0 ? indices : msgs.map(m => m.id);

        const embedSource = `${entry.brief_cue || ''} ${(entry.tags || []).join(' ')} ${entry.body}`;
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

      // 防止无营养消息反复被夜间扫描，未绑定日记的同样标记已刷 L1
      this.db.markL3MessagesL1Flushed(msgs.map(m => m.id));
    }

    return {
      createdDiaries,
      processedMessages: rawMsgs.length,
    };
  }

  /**
   * 工作态节点手记：承接压缩前着陆收尾或阶段里程碑，写完立刻把 brief_cue 零成本串流进 L1！
   */
  async writeWorkMilestoneDiary({
    sessionId,
    projectId = 'default-project',
    triggerReason = 'milestone',
    messagesOverride = null,
    now = nowMs(this.db.clock),
  }) {
    const rawMsgs =
      messagesOverride ||
      this.db.listUndiarizedL3Messages({ sessionId });

    if (!rawMsgs || rawMsgs.length === 0) {
      return { diary: null, streamedL1Id: null };
    }

    const transcript = rawMsgs
      .slice(-50)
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
      const lastSummary = rawMsgs
        .slice(-3)
        .map(m => String(m.content || '').slice(0, 100))
        .join(' / ');
      entry = {
        brief_cue: `[${projectId}] 完成阶段工作收尾（${triggerReason}），共 ${rawMsgs.length} 条记录`,
        body: `阶段触发：${triggerReason}。\n关键记录摘录：${lastSummary}`,
        tags: [projectId, triggerReason, '工作阶段复盘'],
        related_ids: [],
      };
    }

    const embedSource = `${entry.brief_cue} ${(entry.tags || []).join(' ')} ${entry.body}`;
    const embedding = await this.embeddingProvider.embed(embedSource);

    const msgIds = rawMsgs.map(m => m.id).filter(Boolean);
    const diary = this.db.insertDiary({
      type: DIARY_TYPE.WORK,
      timestampStart: rawMsgs[0].created_at || now,
      timestampEnd: rawMsgs[rawMsgs.length - 1].created_at || now,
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
      this.db.linkL3MessagesToDiary(msgIds, diary.id);
      this.db.markL3MessagesL1Flushed(msgIds);
    }

    // 关键闭环：工作日记自带的 brief_cue 直接零成本串流至 L1！
    const streamedL1Id = this.l1Steward ? this.l1Steward.streamWorkDiaryBrief(diary) : null;

    return { diary, streamedL1Id };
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
