import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryDatabase } from '../src/storage/database.mjs';
import { evaluateContextMode } from '../src/injection/mode-engine.mjs';
import { SessionMemoryLedger } from '../src/injection/memory-ledger.mjs';
import {
  ingestAttachments,
  applyAttachmentDirectives,
  advanceAttachmentLifecycle,
  setAttachmentPinned,
} from '../src/injection/attachment-manager.mjs';
import { ContextManager, PRE_COMPACTION_LANDING_NOTICE } from '../src/injection/context-manager.mjs';
import { CONTEXT_MODE, L1_SLOT } from '../src/contracts/types.mjs';

test('Phase 2: 三维情景判定引擎 — 弃用轮数，按工具门禁 / Cache TTL / 动态体量切换', () => {
  const baseTime = 1_700_000_000_000;

  // 1. 40 轮超短闲聊依然保持 chat 活板模式（总 Token 很低）
  const shortMessages = [];
  for (let i = 0; i < 40; i++) {
    shortMessages.push({ role: 'user', content: '嗯嗯好' });
    shortMessages.push({ role: 'assistant', content: '收到啦' });
  }
  const chatSession = {
    channelType: 'user_dm',
    mode: CONTEXT_MODE.CHAT,
    lastInferenceAt: baseTime - 30_000, // 30秒前，缓存尚热
    l1SnapshotText: 'old',
    dynamicTokens: 500,
    inToolLoop: false,
    activeMessages: shortMessages,
  };
  const chatDecision = evaluateContextMode({
    session: chatSession,
    incomingText: '哈哈真的吗',
    now: baseTime,
  });
  assert.equal(chatDecision.mode, CONTEXT_MODE.CHAT);
  assert.equal(chatDecision.refreshL1, true);
  assert.equal(chatDecision.freezeL1, false);

  // 2. 第 1 轮附带大部头 PDF（4500 token）直接切入 work 并锁板（缓存尚热）
  const heavyDecision = evaluateContextMode({
    session: { ...chatSession, activeMessages: [], mode: CONTEXT_MODE.WORK },
    incomingText: '看看这篇黎曼猜想通告',
    incomingAttachments: [{ id: 'A-pdf', mode: 'heavy', estimated_tokens: 4500, folded: false }],
    now: baseTime,
  });
  assert.equal(heavyDecision.mode, CONTEXT_MODE.WORK);
  assert.equal(heavyDecision.freezeL1, true);
  assert.equal(heavyDecision.refreshL1, false);

  // 3. 超过 Prompt Cache TTL（6 分钟后），即使处于 work 模式也免费解锁刷新 L1
  const ttlDecision = evaluateContextMode({
    session: { ...chatSession, mode: CONTEXT_MODE.WORK, lastInferenceAt: baseTime - 6 * 60 * 1000 },
    incomingText: '继续干活',
    incomingAttachments: [{ id: 'A-pdf', mode: 'heavy', estimated_tokens: 4500, folded: false }],
    now: baseTime,
  });
  assert.equal(ttlDecision.freeWindow, true);
  assert.equal(ttlDecision.freeWindowReason, 'cache_ttl_expired');
  assert.equal(ttlDecision.refreshL1, true);

  // 4. 工具调用循环内无条件冻结 L1 与 L2
  const toolDecision = evaluateContextMode({
    session: { ...chatSession, inToolLoop: true },
    incomingText: '',
    now: baseTime,
  });
  assert.equal(toolDecision.freezeL1, true);
  assert.equal(toolDecision.freezeL2, true);
  assert.equal(toolDecision.reason, 'tool_loop_frozen');
});

test('Phase 2: 附件生命周期 — 即时梗图下轮折存根、延留滑窗到期折存根、显式 Pin 永不折', () => {
  const db = new MemoryDatabase(':memory:');
  try {
    const ingested = ingestAttachments(db, 's1', 't1', [
      { id: 'A-meme', name: '老黄梗图.png', contentText: '老黄复活节梗图' },
      { id: 'A-rep', name: '体检报告.png', contentText: '血脂偏高指标列表' },
      { id: 'A-pin', name: '常用规范.md', contentText: '核心接口约定', pinned: true },
    ]);
    assert.equal(ingested.length, 3);

    // 模拟主模型首轮零重读定性
    applyAttachmentDirectives(db, [
      { id: 'A-meme', action: 'classify', mode: 'ephemeral', stub: '老黄复活节梗图' },
      { id: 'A-rep', action: 'classify', mode: 'topic', ttl: 2, stub: '用户体检报告截图' },
    ]);

    // 进入第 2 轮（对话模式）：梗图立刻折叠，体检报告 ttl 2 -> 1 保持展开，Pin 保持展开
    const r1 = advanceAttachmentLifecycle(db, 's1', CONTEXT_MODE.CHAT);
    assert.deepEqual(r1.foldedIds, ['A-meme']);
    assert.equal(db.getAttachment('A-meme').folded, true);
    assert.equal(db.getAttachment('A-meme').stub_text, '老黄复活节梗图');
    assert.equal(db.getAttachment('A-rep').folded, false);
    assert.equal(db.getAttachment('A-rep').ttl_remaining, 1);

    // 第 3 轮：体检报告倒计时归零自动折叠；Pin 依然展开
    const r2 = advanceAttachmentLifecycle(db, 's1', CONTEXT_MODE.CHAT);
    assert.deepEqual(r2.foldedIds, ['A-rep']);
    assert.equal(db.getAttachment('A-rep').folded, true);
    assert.equal(db.getAttachment('A-pin').folded, false);

    // 用户显式 Pin 体检报告后立刻恢复展开
    setAttachmentPinned(db, 'A-rep', true);
    assert.equal(db.getAttachment('A-rep').mode, 'pinned');
    assert.equal(db.getAttachment('A-rep').folded, false);
  } finally {
    db.close();
  }
});

test('Phase 2: 工具过程收口分情景 + 着陆提醒 + 压缩瞬间三同步', async () => {
  const db = new MemoryDatabase(':memory:');
  try {
    const cm = new ContextManager(db, {
      workModeTokenThreshold: 200,
      compactionSoftTokenLimit: 400,
      compactionWarningRatio: 0.75,
    });

    // 对话模式：工具过程在回合收口时剥离
    let chatS = db.getOrCreateSession('chat-1');
    const chatAssembled = cm.assembleTurn({ session: chatS, userText: '查一下上次那个记录' });
    chatS = cm.commitTurnToSession({
      session: chatS,
      decision: chatAssembled.decision,
      userText: '查一下上次那个记录',
      assistantCleanText: '查到了，是上周五的记录。',
      toolTrace: [{ callId: 'c1', name: 'lookup_l3_archive', arguments: {}, output: '大段原始日志' }],
      effectiveL1Text: chatAssembled.effectiveL1Text,
      effectiveL1Version: chatAssembled.effectiveL1Version,
    });
    assert.equal(chatS.activeMessages.some(m => m.isToolProcess), false);
    assert.equal(chatS.activeMessages.length, 2);

    // 工作模式：工具过程完整保留，接近软红线（300~400 tok 着陆预警带）发出着陆提醒
    let workS = db.getOrCreateSession('work-1', { channelType: 'work' });
    workS.activeMessages = [{ role: 'user', content: '设计文档'.repeat(60) }];
    workS.ledger = new SessionMemoryLedger({ 'D-1': { state: 'full' } }).toJSON();
    db.saveSession(workS);

    const workAssembled = cm.assembleTurn({ session: workS, userText: '继续推进实现' });
    assert.equal(workAssembled.decision.shouldWarnCompaction, true);
    assert.ok(
      workAssembled.messages[workAssembled.messages.length - 1].content.includes(
        PRE_COMPACTION_LANDING_NOTICE
      )
    );

    workS = cm.commitTurnToSession({
      session: workS,
      decision: workAssembled.decision,
      userText: '继续推进实现',
      assistantCleanText: '已收束阶段结论。',
      toolTrace: [{ callId: 'c2', name: 'run_check', arguments: {}, output: '详细报错栈' }],
      effectiveL1Text: workAssembled.effectiveL1Text,
      effectiveL1Version: workAssembled.effectiveL1Version,
    });
    assert.equal(workS.activeMessages.some(m => m.isToolProcess), true);

    // 压缩瞬间三同步：归档回调触发 + 去重账本清空 + 刷新最新 L1
    db.addL1Item({ slot: L1_SLOT.FEED, content: '锁板期间新增的跨端动态' });
    let archiveCalled = false;
    const compactRes = await cm.compactSession({
      session: workS,
      onArchiveBeforeCompact: async () => {
        archiveCalled = true;
      },
    });
    assert.equal(archiveCalled, true);
    assert.deepEqual(compactRes.session.ledger, {});
    assert.ok(compactRes.session.l1SnapshotText.includes('锁板期间新增的跨端动态'));
  } finally {
    db.close();
  }
});
