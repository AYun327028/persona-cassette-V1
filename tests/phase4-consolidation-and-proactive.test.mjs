import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryDatabase } from '../src/storage/database.mjs';
import { LocalDeterministicEmbeddingProvider } from '../src/providers/embedding-provider.mjs';
import { HeuristicDemoLLMProvider } from '../src/providers/llm-provider.mjs';
import { L1Steward } from '../src/consolidation/l1-steward.mjs';
import { DiaryConsolidator } from '../src/consolidation/diary-consolidator.mjs';
import { LifecycleManager } from '../src/consolidation/lifecycle-manager.mjs';
import { ProactiveAndSocialEngine } from '../src/consolidation/proactive-social.mjs';
import { CHANNEL_TYPE, L1_SLOT } from '../src/contracts/types.mjs';

test('Phase 4 & 5: L1 三槽护栏防群聊冲刷 + 懒刷新 + 升降级裁决 + Heartbeat 0-Token门禁 + 第三方静默 & A2A终结/孤儿兜底', async () => {
  let fakeNow = 1_760_000_000_000;
  const db = new MemoryDatabase(':memory:', { clock: () => fakeNow });
  const embedder = new LocalDeterministicEmbeddingProvider();
  const llm = new HeuristicDemoLLMProvider();

  const harnessEvents = { proactive: [], a2aEnd: [] };
  const harnessAdapter = {
    onProactiveMessage: async ev => harnessEvents.proactive.push(ev),
    onA2ASessionEnd: async ev => harnessEvents.a2aEnd.push(ev),
  };

  try {
    const l1Steward = new L1Steward(db, {
      llmProvider: llm,
      config: { l1MaxFeedItems: 3, groupFlushMessageWatermark: 3 },
    });
    const consolidator = new DiaryConsolidator(db, {
      llmProvider: llm,
      embeddingProvider: embedder,
      l1Steward,
    });
    const lifecycle = new LifecycleManager(db, {
      llmProvider: llm,
      embeddingProvider: embedder,
      l1Steward,
      config: { l1EscalationHours: 24, l0cStaleDays: 14 },
    });
    const proactive = new ProactiveAndSocialEngine(db, {
      llmProvider: llm,
      l1Steward,
      diaryConsolidator: consolidator,
      lifecycleManager: lifecycle,
      harnessAdapter,
      config: { thirdPartyIdleMs: 60 * 60 * 1000, a2aOrphanTimeoutMs: 60 * 60 * 1000 },
    });

    // 1. 护栏挂念（去急诊）放入 L1 护栏槽，接着投入两条相似的急诊挂念验证自动语义合并成 1 条，
    // 再狂灌 5 轮群聊水位压水 → 护栏槽纹丝不动绝不被冲掉！
    await l1Steward.recordDirectNote({
      slot: L1_SLOT.LOOP,
      content: '用户昨晚去了急诊科，尚未回复平安消息',
      priority: 2,
    });
    await l1Steward.recordDirectNote({
      slot: L1_SLOT.LOOP,
      content: '已主动问候急诊科情况，尚未回复平安消息',
      priority: 2,
    });
    assert.equal(db.getL1Board().loops.length, 1, '多条相似 L1 挂念应自动合并压成 1 条');

    for (let g = 0; g < 5; g++) {
      await l1Steward.ingestGroupMessages({
        sessionId: `grp-${g}`,
        peerId: `水群${g}`,
        messages: [
          { sender: '路人1', content: `水群消息 ${g}-1` },
          { sender: '路人2', content: `水群消息 ${g}-2` },
          { sender: '路人3', content: `水群消息 ${g}-3` },
        ],
      });
    }
    const board = db.getL1Board();
    assert.ok(board.feed.length <= 3, '流动槽应受恒定体积上限约束滚动挤出');
    assert.equal(board.loops.length, 1, '护栏槽绝不能被群聊流水冲刷掉');
    assert.ok(board.loops[0].content.includes('急诊'));

    // 2. 消费驱动懒刷新：旧会话有脏数据，新会话切入才刷新
    db.appendL3Message({
      channelType: CHANNEL_TYPE.USER_DM,
      sessionId: 'mobile-1',
      role: 'user',
      content: '我在手机上刚定好明天出差机票，晚点把行程发你',
    });
    const sameSessionFlush = await l1Steward.lazyFlushCrossSession({ currentSessionId: 'mobile-1' });
    assert.equal(sameSessionFlush.flushed, false, '本会话不因自己读自己空转刷新');
    const switchSessionFlush = await l1Steward.lazyFlushCrossSession({ currentSessionId: 'desktop-2' });
    assert.equal(switchSessionFlush.flushed, true, '切去电脑端时应懒刷新手机端脏缓冲');

    // 3. 工作阶段手记产出后，brief_cue 零成本串流至 L1
    db.appendL3Message({
      channelType: CHANNEL_TYPE.WORK,
      sessionId: 'work-s1',
      role: 'user',
      content: '完成了核心存储层与注入引擎对接',
    });
    const workRes = await consolidator.writeWorkMilestoneDiary({
      sessionId: 'work-s1',
      projectId: 'cassette-v1',
      triggerReason: 'milestone',
    });
    assert.ok(workRes.diary);
    assert.ok(workRes.streamedL1Id);
    assert.ok(db.getL1Board().feed.some(f => f.source_diary_id === workRes.diary.id));

    // 4. 时间推进 36 小时 → 急诊挂念从 L1 升级进 L0-c；同时测试 L0-c -> L0-b 定型晋升与挂起冷藏
    fakeNow += 36 * 60 * 60 * 1000;
    const escRes = lifecycle.escalateOverdueL1ToL0c({ now: fakeNow });
    assert.ok(escRes.escalated.some(e => e.content.includes('急诊')));
    assert.ok(db.getL0Sections().l0c.includes('急诊'));

    const guitarId = lifecycle.proposeL0cThread({
      title: '学吉他',
      content: '一时兴起说想学木吉他',
      sourceType: 'dialogue',
    }).id;

    // 推进 25 天后运行挂起问询裁决：学吉他体面冷藏回 L2（绝不硬删）
    fakeNow += 25 * 24 * 60 * 60 * 1000;
    const reviewRes = await lifecycle.reviewStaleL0cThreads({ now: fakeNow });
    const guitarDecision = reviewRes.decisions.find(d => d.threadId === guitarId);
    assert.equal(guitarDecision.action, 'cool_to_l2');
    assert.ok(db.getDiaryById(guitarDecision.archivedDiaryId));

    // 确诊长期健康管理 → 晋升 L0-b 并落审计日志
    const promo = lifecycle.promoteL0cToL0b({
      threadId: escRes.escalated[0].l0cThreadId,
      longTermRule: '需长期严控低盐饮食并按季度复查',
      evidence: '医生诊断结论',
    });
    assert.ok(promo.l0b.includes('低盐饮食'));

    // 5. Heartbeat 一级纯代码 0-Token 硬门禁验证
    const activeUserSess = db.getOrCreateSession('u-active', { channelType: CHANNEL_TYPE.USER_DM });
    activeUserSess.lastInferenceAt = fakeNow - 2 * 60 * 1000; // 2分钟前刚热聊过
    db.saveSession(activeUserSess);
    const hbBlocked = await proactive.tickHeartbeat({ now: fakeNow });
    assert.equal(hbBlocked.woken, false);
    assert.equal(hbBlocked.llmCalled, false, '刚热聊过必须 0 Token 拦截不唤醒');

    // 2 小时后放行唤醒 → 写独处或关切小记进 L1
    fakeNow += 2 * 60 * 60 * 1000;
    const hbWoken = await proactive.tickHeartbeat({ now: fakeNow, allowSoloActivity: true });
    assert.equal(hbWoken.woken, true);

    // 6. 第三方人类私聊长静默：纯早安过滤不进 L1，实质内容轻压进 L1
    db.appendL3Message({
      channelType: CHANNEL_TYPE.THIRD_PARTY_DM,
      sessionId: 'qq-trivial',
      peerId: 'friend-bob',
      role: 'user',
      content: '早安',
      createdAt: fakeNow - 2 * 60 * 60 * 1000,
    });
    db.appendL3Message({
      channelType: CHANNEL_TYPE.THIRD_PARTY_DM,
      sessionId: 'qq-real',
      peerId: 'friend-alice',
      role: 'user',
      content: '周末摄影展我拿到两张票啦，特别开心想分享给你',
      createdAt: fakeNow - 2 * 60 * 60 * 1000,
    });
    const thirdPartyRes = await proactive.sweepThirdPartyIdleSessions({ now: fakeNow });
    assert.equal(thirdPartyRes.filteredLowNutrition.length, 1);
    assert.equal(thirdPartyRes.filteredLowNutrition[0].peerId, 'friend-bob');
    assert.equal(thirdPartyRes.settled.length, 1);
    assert.equal(thirdPartyRes.settled[0].peerId, 'friend-alice');

    // 7. A2A 发起方终结协议 + 孤儿会话指针巡检兜底
    db.appendL3Message({
      channelType: CHANNEL_TYPE.A2A,
      sessionId: 'a2a-clean',
      peerId: 'agent-nova',
      role: 'user',
      content: '交流了各自整理记忆的新心得，约定下次再分享实验结果',
      createdAt: fakeNow,
    });
    const a2aEndRes = await proactive.finalizeA2ASession({
      sessionId: 'a2a-clean',
      peerId: 'agent-nova',
      isInitiator: true,
      now: fakeNow,
    });
    assert.equal(a2aEndRes.notifiedPeer, true);
    assert.equal(harnessEvents.a2aEnd.length, 1);
    assert.ok(a2aEndRes.diary);

    // 模拟一条掉线忘记发 session_end 的孤儿 A2A 会话（已静默 2 小时且无 diary_id）
    db.appendL3Message({
      channelType: CHANNEL_TYPE.A2A,
      sessionId: 'a2a-orphan',
      peerId: 'agent-echo',
      role: 'user',
      content: '探讨了跨端日程同步的冲突避免策略',
      createdAt: fakeNow - 2 * 60 * 60 * 1000,
    });
    const orphanRes = await proactive.sweepOrphanA2ASessions({ now: fakeNow });
    assert.equal(orphanRes.rescued.length, 1);
    assert.equal(orphanRes.rescued[0].sessionId, 'a2a-orphan');
    assert.ok(orphanRes.rescued[0].diaryId);
  } finally {
    db.close();
  }
});
