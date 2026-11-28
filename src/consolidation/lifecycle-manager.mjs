/**
 * L0-a/b/c 差异化维护与动态升降级引擎（ARCHITECTURE.md §5.1 & §5.2）
 *
 * 完整覆盖：
 * 1. L0-c 三条平等入口：对话直写 / Agent 自主内驱关注 / L1 异常超时升级 & L2 高水位旧线重燃
 * 2. L0-c -> L0-b 审慎定型晋升（凝练一句准则 + 审计日志 + 过程留 L2）
 * 3. L0-c -> L2 征询式降级冷藏（挂起巡检问询整理 Agent 裁决，绝不冰冷硬删）
 */

import {
  CHANNEL_TYPE,
  DEFAULT_CONFIG,
  DIARY_TYPE,
  L1_SLOT,
  VISIBILITY,
  nowMs,
} from '../contracts/types.mjs';
import { BACKGROUND_PROMPTS } from '../contracts/prompts.mjs';

const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;

function parseJson(text) {
  const raw = String(text || '').trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  const candidate = fenced ? fenced[1].trim() : raw;
  try {
    return JSON.parse(candidate);
  } catch {
    return null;
  }
}

export class LifecycleManager {
  constructor(db, { llmProvider = null, embeddingProvider = null, l1Steward = null, config = {} } = {}) {
    this.db = db;
    this.llmProvider = llmProvider;
    this.embeddingProvider = embeddingProvider;
    this.l1Steward = l1Steward;
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * 入口 1 & 2：对话直写 / Agent 自主内驱关注，直接立项写进 L0-c
   */
  proposeL0cThread({
    title,
    content,
    sourceType = 'dialogue', // 'dialogue' | 'agent_initiative'
    peerId = 'user',
    relatedDiaryIds = [],
  }) {
    const id = this.db.upsertL0cThread({
      title: String(title || '').trim(),
      content: String(content || '').trim(),
      sourceType,
      status: 'active',
      peerId,
      relatedDiaryIds,
    });
    return { id, activeCount: this.db.listL0cThreads('active').length };
  }

  /**
   * 升级通道 ①：L1 -> L0-c（高关切未决挂念超时未闭环，如“急诊次日仍无回复”）
   */
  escalateOverdueL1ToL0c({ now = nowMs(this.db.clock) } = {}) {
    const board = this.db.getL1Board();
    const cutoffMs = this.config.l1EscalationHours * MS_PER_HOUR;
    const escalated = [];

    for (const loop of board.loops) {
      const ageMs = now - loop.created_at;
      if (ageMs < cutoffMs) continue;

      const threadId = this.db.upsertL0cThread({
        title: `持续挂念：${loop.content.slice(0, 18)}`,
        content: `${loop.content}（已超 ${Math.round(ageMs / MS_PER_HOUR)} 小时尚未闭环，升入中期持续留意）`,
        sourceType: 'l1_escalation',
        peerId: loop.peer_id || 'user',
        relatedDiaryIds: loop.source_diary_id ? [loop.source_diary_id] : [],
      });
      this.db.updateL1ItemStatus(loop.id, 'escalated');
      escalated.push({ l1ItemId: loop.id, l0cThreadId: threadId, content: loop.content });
    }

    return { escalated };
  }

  /**
   * 升级通道 ②：L0-c -> L0-b（经事实验证的不可逆/长周期定型，凝练为长期准则 + 审计日志）
   */
  promoteL0cToL0b({ threadId, longTermRule, evidence = '' }) {
    const l0 = this.db.getL0Sections();
    const merged = [l0.l0b.trim(), `- ${longTermRule.trim()}`].filter(Boolean).join('\n');
    this.db.setL0Section('l0b', merged);
    const auditId = this.db.appendL0bAudit('promote_from_l0c', longTermRule.trim(), evidence);

    if (threadId) {
      this.db.updateL0cThreadStatus(threadId, 'promoted', `已定型晋升至 L0-b (${auditId})`);
    }
    return { auditId, l0b: merged };
  }

  /**
   * 反向激活通道 ③：L2（冷藏）-> L0-c（旧线重燃：Timetemp 突破高水位红线触发）
   */
  processReigniteCandidates() {
    const flagged = this.db.listReigniteCandidates();
    const reignited = [];

    for (const diary of flagged) {
      const threadId = this.db.upsertL0cThread({
        title: `旧线重燃：${diary.tags?.[0] || diary.briefCue.slice(0, 14)}`,
        content: `近期多次重新触及此前记忆「${diary.briefCue}」，该脉络重新活跃，纳入中期关注。`,
        sourceType: 'l2_reignite',
        peerId: diary.peerId || 'user',
        relatedDiaryIds: [diary.id, ...(diary.relatedIds || [])],
      });
      this.db.clearReigniteFlag(diary.id);
      reignited.push({ diaryId: diary.id, l0cThreadId: threadId });
    }

    return { reignited };
  }

  /**
   * 降级通道：L0-c 挂起巡检 + 问询整理 Agent 裁决（绝不冰冷硬删！）
   * 选项：keep（慢节奏再等等）| gentle_ping_l1（挂轻关切到 L1）| cool_to_l2（放回 L2 冷藏）| promote_l0b（定型晋升）
   */
  async reviewStaleL0cThreads({ now = nowMs(this.db.clock) } = {}) {
    const active = this.db.listL0cThreads('active');
    const staleMs = this.config.l0cStaleDays * MS_PER_DAY;
    const overCapacity = active.length > this.config.l0cSoftLimit;

    const candidates = active.filter((t, idx) => {
      const isStale = now - t.last_touched_at >= staleMs;
      const isCapacityTail = overCapacity && idx >= this.config.l0cSoftLimit;
      return isStale || isCapacityTail;
    });

    if (candidates.length === 0) {
      return { reviewed: [], decisions: [] };
    }

    const decisions = [];

    for (const thread of candidates) {
      const staleDays = Math.round((now - thread.last_touched_at) / MS_PER_DAY);
      let decision = null;

      if (this.llmProvider) {
        const l0 = this.db.getL0Sections();
        const res = await this.llmProvider.complete({
          role: 'consolidator',
          systemPrompt: BACKGROUND_PROMPTS.l0cStaleReviewSystem(l0.l0a),
          messages: [
            {
              role: 'user',
              content: BACKGROUND_PROMPTS.l0cStaleReviewUser({
                title: thread.title,
                content: thread.content,
                staleDays,
                activeCount: active.length,
                softLimit: this.config.l0cSoftLimit,
              }),
            },
          ],
          temperature: 0.3,
          maxTokens: 256,
        });
        decision = parseJson(res.text);
      }

      if (!decision || !decision.action) {
        // 确定性策略：含急诊/健康/关键考试默认留守或轻关切；其余长期无进展则体面冷藏进 L2
        if (/(急诊|健康|医院|复查)/.test(`${thread.title} ${thread.content}`)) {
          decision = {
            action: 'gentle_ping_l1',
            reason: '健康关切事项不宜直接冷藏，挂温和关切',
            note: `找合适时机温和问候一下「${thread.title}」近况`,
          };
        } else {
          decision = {
            action: 'cool_to_l2',
            reason: `已挂起 ${staleDays} 天暂无推进，体面冷藏释放 L0-c 槽位`,
            note: `此前中期关注「${thread.title}」：${thread.content}。因暂未继续推进，先冷藏归档进 L2，日后再提及时可自然浮现。`,
          };
        }
      }

      if (decision.action === 'cool_to_l2') {
        const body = decision.note || `${thread.title}：${thread.content}`;
        const embedding = this.embeddingProvider
          ? await this.embeddingProvider.embed(`${thread.title} ${body}`)
          : [];
        const archived = this.db.insertDiary({
          type: DIARY_TYPE.PERSONAL,
          timestampStart: thread.created_at,
          timestampEnd: now,
          briefCue: `[冷藏脉络] ${thread.title}`,
          body,
          tags: [thread.title, '冷藏脉络', '中期回顾'],
          relatedIds: thread.related_diary_ids || [],
          temperature: this.config.timetempBase,
          peerId: thread.peer_id || 'user',
          visibility:
            (thread.peer_id || 'user') === 'user' ? VISIBILITY.PRIVATE_USER : VISIBILITY.PEER_SCOPED,
          embedding,
        });
        this.db.updateL0cThreadStatus(thread.id, 'cooled', `已冷藏至 L2 (${archived.id})`);
        decisions.push({ threadId: thread.id, ...decision, archivedDiaryId: archived.id });
      } else if (decision.action === 'gentle_ping_l1') {
        this.db.touchL0cThread(thread.id);
        if (this.l1Steward) {
          await this.l1Steward.recordDirectNote({
            slot: L1_SLOT.LOOP,
            content: decision.note || `择机温和问候：${thread.title}`,
            sourceChannel: CHANNEL_TYPE.HEARTBEAT,
            peerId: thread.peer_id || 'user',
            priority: 1,
          });
        }
        decisions.push({ threadId: thread.id, ...decision });
      } else if (decision.action === 'promote_l0b') {
        const res = this.promoteL0cToL0b({
          threadId: thread.id,
          longTermRule: decision.note || `${thread.title}：${thread.content}`,
          evidence: decision.reason || 'stale_review_promotion',
        });
        decisions.push({ threadId: thread.id, ...decision, auditId: res.auditId });
      } else {
        // keep：刷新巡检时间戳继续留守
        this.db.touchL0cThread(thread.id);
        decisions.push({ threadId: thread.id, action: 'keep', reason: decision.reason || '继续留守' });
      }
    }

    return { reviewed: candidates.map(c => c.id), decisions };
  }
}
