/**
 * Phase 5：自主生活与多主体社交协议（ARCHITECTURE.md §5.4）
 *
 * 完整实现：
 * 1. 自主日程表（Scheduled Intent）：到期按明确目的执行，收尾落 L1 小记（重任务走工作日记串流）
 * 2. Heartbeat（计划外自主唤醒）：两级省电门禁（0 Token 硬拦截空转）+ 独处/关切行动小记闭环
 * 3. 第三方人类私聊（QQ / 独立前端）：长静默收口 + 营养过滤（纯早安/表情包不进 L1）+ Peer 标注
 * 4. A2A 双 Agent 社交：发起方终结义务协议（Initiator-Closes）+ 无日记指针孤儿会话巡检兜底
 */

import {
  CHANNEL_TYPE,
  DEFAULT_CONFIG,
  L1_SLOT,
  nowMs,
} from '../contracts/types.mjs';
import { BACKGROUND_PROMPTS } from '../contracts/prompts.mjs';

const LOW_NUTRITION_DM_RE =
  /^(早安|早啊|晚安|午安|哈哈+|嘿嘿+|嗯+|哦+|好哒|好的|ok|拜拜|在吗|干嘛呢|\[表情\]|\[图片\])[\s!！?？。.~～]*$/i;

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

export class ProactiveAndSocialEngine {
  constructor(
    db,
    {
      llmProvider = null,
      l1Steward,
      diaryConsolidator,
      lifecycleManager,
      harnessAdapter = null,
      config = {},
    }
  ) {
    this.db = db;
    this.llmProvider = llmProvider;
    this.l1Steward = l1Steward;
    this.diaryConsolidator = diaryConsolidator;
    this.lifecycleManager = lifecycleManager;
    this.harnessAdapter = harnessAdapter;
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * 1. 自主日程表执行器：先确保宿主投递成功，再标为 done 并写入 L1 小记；投递失败保持 pending 等待重试。
   */
  async runDueSchedules({ now = nowMs(this.db.clock) } = {}) {
    const due = this.db.listDueSchedules(now);
    const executed = [];
    const failed = [];

    for (const sch of due) {
      const note = `[日程完成] ${sch.purpose}`;
      if (this.harnessAdapter?.onProactiveMessage) {
        try {
          await this.harnessAdapter.onProactiveMessage({
            channelType: CHANNEL_TYPE.SCHEDULE,
            peerId: sch.peer_id || 'user',
            sessionId: `schedule-${sch.id}`,
            text: `按约定提醒/跟进：${sch.purpose}`,
            reason: 'scheduled_intent',
          });
        } catch (err) {
          failed.push({
            id: sch.id,
            purpose: sch.purpose,
            error: err?.message || String(err),
          });
          continue; // 投递失败保留 pending，不标记 done，不写完成小记
        }
      }

      this.db.completeSchedule(sch.id, note);
      await this.l1Steward.recordDirectNote({
        slot: L1_SLOT.FEED,
        content: note,
        sourceChannel: CHANNEL_TYPE.SCHEDULE,
        peerId: sch.peer_id || 'user',
        priority: 1,
      });
      executed.push({ id: sch.id, purpose: sch.purpose, note });
    }

    return { executed, failed };
  }

  /**
   * 2. Heartbeat 计划外自主唤醒：两级省电门禁（0 Token 过滤空转）+ 独处/主动关切小记闭环
   */
  async tickHeartbeat({
    now = nowMs(this.db.clock),
    isQuietHours = false,
    allowSoloActivity = false,
    recentUserActivityWindowMs = 15 * 60 * 1000,
  } = {}) {
    // === 一级：纯代码零 Token 硬门禁 ===
    const sessions = this.db.listSessions();
    const lastUserChat = sessions
      .filter(s => s.channelType === CHANNEL_TYPE.USER_DM && s.lastInferenceAt > 0)
      .sort((a, b) => b.lastInferenceAt - a.lastInferenceAt)[0];

    if (lastUserChat && now - lastUserChat.lastInferenceAt < recentUserActivityWindowMs) {
      this.db.logHeartbeat({
        gatePassed: false,
        gateReason: 'user_recently_active_sleep',
        actionType: 'sleep',
      });
      return { woken: false, llmCalled: false, reason: 'user_recently_active_sleep' };
    }

    const l1Board = this.db.getL1Board();
    const hasHighPriorityLoop = l1Board.loops.some(l => l.priority >= 1);
    const hasDueSchedules = this.db.listDueSchedules(now).length > 0;

    if (isQuietHours && !hasHighPriorityLoop) {
      this.db.logHeartbeat({
        gatePassed: false,
        gateReason: 'quiet_hours_no_urgent_loop',
        actionType: 'sleep',
      });
      return { woken: false, llmCalled: false, reason: 'quiet_hours_no_urgent_loop' };
    }

    const lastHb = this.db.getLastHeartbeat();
    const l1ChangedSinceLastHb = !lastHb || l1Board.updatedAt > lastHb.checked_at;
    if (!hasHighPriorityLoop && !hasDueSchedules && !l1ChangedSinceLastHb && !allowSoloActivity) {
      this.db.logHeartbeat({
        gatePassed: false,
        gateReason: 'no_signal_zero_token_sleep',
        actionType: 'sleep',
      });
      return { woken: false, llmCalled: false, reason: 'no_signal_zero_token_sleep' };
    }

    // === 二级：通过门禁，先顺手懒刷新跨端脏数据，再做轻量自主决策 ===
    await this.l1Steward.lazyFlushCrossSession({ currentSessionId: null });
    const freshL1 = this.db.getL1Board();
    const l0 = this.db.getL0Sections();

    let decision = null;
    if (this.llmProvider) {
      const res = await this.llmProvider.complete({
        role: 'heartbeat',
        systemPrompt: BACKGROUND_PROMPTS.heartbeatSystem(l0.l0a),
        messages: [
          {
            role: 'user',
            content: `L0-c 脉络：${l0.l0c || '无'}\nL1 此刻状态：${freshL1.stateText || '无'}\nL1 挂念：${freshL1.loops.map(l => l.content).join('；') || '无'}`,
          },
        ],
        temperature: 0.4,
        maxTokens: 256,
      });
      decision = parseJson(res.text);
    }

    if (!decision || !decision.action) {
      if (freshL1.loops.length > 0) {
        decision = {
          action: 'reach_out',
          message: `刚想起「${freshL1.loops[0].content}」，现在情况还好吗？`,
          loopNote: `已主动轻问候「${freshL1.loops[0].content}」，等待对方答复`,
        };
      } else if (allowSoloActivity) {
        decision = {
          action: 'solo',
          note: '独处醒来翻了几页收藏的小说，节奏不错，先记下进度。',
        };
      } else {
        decision = { action: 'sleep' };
      }
    }

    if (decision.action === 'solo' && decision.note) {
      await this.l1Steward.recordDirectNote({
        slot: L1_SLOT.FEED,
        content: `[独处小记] ${decision.note}`,
        sourceChannel: CHANNEL_TYPE.HEARTBEAT,
        peerId: 'self',
      });
    } else if (decision.action === 'reach_out' && decision.message) {
      await this.l1Steward.recordDirectNote({
        slot: L1_SLOT.LOOP,
        content: decision.loopNote || `已主动问候用户，待答复`,
        sourceChannel: CHANNEL_TYPE.HEARTBEAT,
        peerId: 'user',
        priority: 2,
      });
      if (this.harnessAdapter?.onProactiveMessage) {
        await this.harnessAdapter.onProactiveMessage({
          channelType: CHANNEL_TYPE.HEARTBEAT,
          peerId: 'user',
          sessionId: 'heartbeat-proactive',
          text: decision.message,
          reason: 'heartbeat_care',
        });
      }
    }

    this.db.logHeartbeat({
      gatePassed: true,
      gateReason: 'signal_triggered',
      actionType: decision.action,
      summary: decision.note || decision.message || 'sleep',
    });

    return {
      woken: decision.action !== 'sleep',
      llmCalled: Boolean(this.llmProvider),
      decision,
    };
  }

  /**
   * 3. 第三方人类私聊（QQ / 其他前端朋友）：长静默收口 + 营养过滤 + Peer 标注
   */
  async sweepThirdPartyIdleSessions({ now = nowMs(this.db.clock) } = {}) {
    const dirty = this.db.listUnflushedL3Messages({ channelType: CHANNEL_TYPE.THIRD_PARTY_DM });
    if (dirty.length === 0) return { settled: [], filteredLowNutrition: [] };

    const bySession = new Map();
    for (const m of dirty) {
      if (!bySession.has(m.session_id)) bySession.set(m.session_id, []);
      bySession.get(m.session_id).push(m);
    }

    const settled = [];
    const filteredLowNutrition = [];

    for (const [sessionId, msgs] of bySession.entries()) {
      const lastTime = msgs[msgs.length - 1].created_at;
      if (now - lastTime < this.config.thirdPartyIdleMs) {
        continue; // 尚未达到 1~2 小时静默收口线，继续等待
      }

      const peerId = msgs[0].peer_id || 'friend';
      const peerDisplay = this.db.resolvePeerDisplayName(peerId, { fallback: '未命名朋友' });
      const lowNutrition = [];
      const substantive = [];
      for (const m of msgs) {
        if (LOW_NUTRITION_DM_RE.test(String(m.content || '').trim())) {
          lowNutrition.push(m);
        } else {
          substantive.push(m);
        }
      }

      if (substantive.length === 0) {
        // 纯互道早安/互发表情包：过滤不进 L1，保留 L3 底片即可
        this.db.markL3MessagesL1Flushed(lowNutrition.map(m => m.id));
        filteredLowNutrition.push({ sessionId, peerId, count: msgs.length });
        continue;
      }

      // 批处理铁律：只标记实际送去压水的 batch（加已筛掉的低营养项），超批留待下次
      const batch = substantive.slice(0, 40);
      const summary = await this.l1Steward._compressMessagesNeutral(batch, {
        channelLabel: `朋友私聊(${peerDisplay})`,
        allowLoops: false,
      });

      if (summary.feedNote) {
        await this.l1Steward.recordDirectNote({
          slot: L1_SLOT.FEED,
          content: summary.feedNote,
          sourceChannel: CHANNEL_TYPE.THIRD_PARTY_DM,
          peerId,
          priority: 0,
        });
      }
      this.db.markL3MessagesL1Flushed([
        ...lowNutrition.map(m => m.id),
        ...batch.map(m => m.id),
      ]);
      settled.push({
        sessionId,
        peerId,
        feedNote: summary.feedNote,
        processedCount: batch.length,
        remainingCount: Math.max(0, substantive.length - batch.length),
      });
    }

    return { settled, filteredLowNutrition };
  }

  /**
   * 4a. A2A 发起方终结义务协议（Initiator-Closes）：
   * 发起方目标达成后显式宣告结束，通知对方 Agent，同时本方立刻结算小记/日记并闭合指针。
   */
  async finalizeA2ASession({
    sessionId,
    peerId,
    isInitiator = true,
    reason = 'goal_completed',
    now = nowMs(this.db.clock),
  }) {
    if (isInitiator && this.harnessAdapter?.onA2ASessionEnd) {
      await this.harnessAdapter.onA2ASessionEnd({
        sessionId,
        fromAgentId: 'self',
        toAgentId: peerId,
        reason,
      });
    }

    // 结算本方日记并把简述写入 L1 流动槽
    const peerDisplay = this.db.resolvePeerDisplayName(peerId, { fallback: '未命名同行' });
    const diaryResult = await this.diaryConsolidator.runNightlyPersonalDiary({ now, sessionId });
    const created = diaryResult.createdDiaries[0] || null;
    if (created) {
      await this.l1Steward.recordDirectNote({
        slot: L1_SLOT.FEED,
        content: `[与 ${peerDisplay} 交流结束] ${created.briefCue}`,
        sourceChannel: CHANNEL_TYPE.A2A,
        peerId,
        sourceDiaryId: created.id,
      });
    }

    const session = this.db.getOrCreateSession(sessionId, {
      channelType: CHANNEL_TYPE.A2A,
      peerId,
    });
    session.status = 'closed';
    this.db.saveSession(session);

    return { sessionId, notifiedPeer: Boolean(isInitiator && this.harnessAdapter?.onA2ASessionEnd), diary: created };
  }

  /**
   * 4b. A2A 孤儿会话兜底巡检（Orphan Guard）：
   * 巡检 L3 中静默超时且没有任何日记指针指向的 A2A 会话，自动补记或触发唤醒督促写日记。
   */
  async sweepOrphanA2ASessions({ now = nowMs(this.db.clock) } = {}) {
    const undiarized = this.db.listUndiarizedL3Messages({ channelTypes: [CHANNEL_TYPE.A2A] });
    if (undiarized.length === 0) return { rescued: [] };

    const bySession = new Map();
    for (const m of undiarized) {
      if (!bySession.has(m.session_id)) bySession.set(m.session_id, []);
      bySession.get(m.session_id).push(m);
    }

    const rescued = [];
    for (const [sessionId, msgs] of bySession.entries()) {
      const lastAt = msgs[msgs.length - 1].created_at;
      if (now - lastAt < this.config.a2aOrphanTimeoutMs) continue;

      const peerId = msgs[0].peer_id || 'peer-agent';
      const peerDisplay = this.db.resolvePeerDisplayName(peerId, { fallback: '未命名同行' });
      const diaryResult = await this.diaryConsolidator.runNightlyPersonalDiary({ now, sessionId });
      const created = diaryResult.createdDiaries[0] || null;
      if (created) {
        await this.l1Steward.recordDirectNote({
          slot: L1_SLOT.FEED,
          content: `[孤儿会话补记/${peerDisplay}] ${created.briefCue}`,
          sourceChannel: CHANNEL_TYPE.A2A,
          peerId,
          sourceDiaryId: created.id,
        });
      }
      rescued.push({ sessionId, peerId, diaryId: created?.id || null, mode: 'orphan_guard_settled' });
    }

    return { rescued };
  }
}
