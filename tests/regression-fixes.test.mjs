import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PersonaCassetteRuntime } from '../src/runtime/orchestrator.mjs';
import { MemoryDatabase } from '../src/storage/database.mjs';
import {
  LocalDeterministicEmbeddingProvider,
  NoopBM25OnlyEmbeddingProvider,
} from '../src/providers/embedding-provider.mjs';
import { computeDynamicContextTokens, evaluateContextMode } from '../src/injection/mode-engine.mjs';
import { ContextManager } from '../src/injection/context-manager.mjs';
import { L1Steward } from '../src/consolidation/l1-steward.mjs';
import { DiaryConsolidator } from '../src/consolidation/diary-consolidator.mjs';
import { ProactiveAndSocialEngine } from '../src/consolidation/proactive-social.mjs';
import { CHANNEL_TYPE, CONTEXT_MODE, L1_SLOT, VISIBILITY } from '../src/contracts/types.mjs';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

test('Fix 1: 同一会话并发按序提交不丢轮次，不同会话真正并行互不等待', async () => {
  const seenPrompts = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const mockLLM = {
    name: 'async-mock-llm',
    async complete({ role, messages }) {
      if (role !== 'main') {
        return { model: 'async-mock-llm', text: '{}' };
      }
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      seenPrompts.push(messages.map(m => ({ role: m.role, content: m.content })));
      await delay(40);
      inFlight -= 1;
      const last = messages[messages.length - 1]?.content || '';
      return { model: 'async-mock-llm', text: `已收到：${last}` };
    },
  };

  const runtime = new PersonaCassetteRuntime({ dbPath: ':memory:', llmProvider: mockLLM });
  try {
    // 1. 同一 sessionId 并发发出两轮请求
    const [r1, r2] = await Promise.all([
      runtime.handleUserTurn({ sessionId: 'same-sess', text: '第一句话' }),
      runtime.handleUserTurn({ sessionId: 'same-sess', text: '第二句话' }),
    ]);

    assert.equal(r1.reply, '已收到：第一句话');
    assert.equal(r2.reply, '已收到：第二句话');

    // 第二轮进模型时必须能看到第一轮的 user + assistant 历史
    assert.equal(seenPrompts.length, 2);
    assert.equal(seenPrompts[0].length, 1);
    assert.equal(seenPrompts[1].length, 3);
    assert.ok(seenPrompts[1][0].content.includes('第一句话'));
    assert.ok(seenPrompts[1][1].content.includes('已收到：第一句话'));
    assert.ok(seenPrompts[1][2].content.includes('第二句话'));

    // 活跃历史必须完整保留两轮共 4 条，绝不丢轮次
    const sess = runtime.db.getOrCreateSession('same-sess');
    assert.equal(sess.activeMessages.length, 4);

    // 2. 不同 sessionId 并发发出请求：必须并行执行，互不阻塞
    maxInFlight = 0;
    await Promise.all([
      runtime.handleUserTurn({ sessionId: 'sess-alpha', text: '来自会话A' }),
      runtime.handleUserTurn({ sessionId: 'sess-beta', text: '来自会话B' }),
    ]);
    assert.equal(maxInFlight, 2, '不同会话应并行执行，不应互相串行排队');
  } finally {
    runtime.close();
  }
});

test('Fix 2: 夜间整理决定不写日记([])持久化 diary_reviewed 且绝不剥夺 L1 正常刷新', async () => {
  const db = new MemoryDatabase(':memory:');
  const embedder = new LocalDeterministicEmbeddingProvider();
  let nightlyCalls = 0;
  let l1Calls = 0;

  const mockLLM = {
    name: 'nightly-empty-mock',
    async complete({ role }) {
      if (role === 'consolidator') {
        nightlyCalls += 1;
        return { model: 'mock', text: '[]' }; // 明确决定：这段话没什么好写进日记的
      }
      if (role === 'l1_steward') {
        l1Calls += 1;
        return {
          model: 'mock',
          text: JSON.stringify({ stateText: '', feedNote: '旧会话刚聊了几句日常', loops: [] }),
        };
      }
      return { model: 'mock', text: '好' };
    },
  };

  try {
    const l1Steward = new L1Steward(db, { llmProvider: mockLLM });
    const consolidator = new DiaryConsolidator(db, {
      llmProvider: mockLLM,
      embeddingProvider: embedder,
      l1Steward,
    });

    db.appendL3Message({
      channelType: CHANNEL_TYPE.USER_DM,
      sessionId: 'mobile-old',
      role: 'user',
      content: '在干嘛呢',
    });
    db.appendL3Message({
      channelType: CHANNEL_TYPE.USER_DM,
      sessionId: 'mobile-old',
      role: 'assistant',
      content: '刚喝完水准备看会儿书',
    });

    // 第一晚：审阅后返回 []，不写日记，但应标记 diary_reviewed=1 且保持 l1_flushed=0
    const night1 = await consolidator.runNightlyPersonalDiary();
    assert.equal(night1.createdDiaries.length, 0);
    assert.equal(night1.processedMessages, 2);
    assert.equal(nightlyCalls, 1);

    // 验证 l1_flushed 仍为 0（绝没被夜间整理越权标掉）
    const stillUnflushed = db.listUnflushedL3Messages({ channelType: CHANNEL_TYPE.USER_DM });
    assert.equal(stillUnflushed.length, 2, '夜间扫描绝不能替 L1 标 l1_flushed=1');

    // 第二晚重跑：同一批话不会再被重复扫描
    const night2 = await consolidator.runNightlyPersonalDiary();
    assert.equal(night2.processedMessages, 0);
    assert.equal(nightlyCalls, 1, '已决定不写日记的消息不应每晚重扫');

    // 白天切换会话触发懒刷新：仍能正常刷进 L1！
    const flushRes = await l1Steward.lazyFlushCrossSession({ currentSessionId: 'desktop-new' });
    assert.equal(flushRes.flushed, true);
    assert.equal(flushRes.messageCount, 2);
    assert.equal(l1Calls, 1);
  } finally {
    db.close();
  }
});

test('Fix 3: 日程投递失败保持 pending 且不落完成小记；恢复后投递成功才标 done', async () => {
  let fakeNow = 1_760_000_000_000;
  const db = new MemoryDatabase(':memory:', { clock: () => fakeNow });
  let shouldFail = true;
  const delivered = [];

  try {
    const l1Steward = new L1Steward(db);
    const engine = new ProactiveAndSocialEngine(db, {
      l1Steward,
      harnessAdapter: {
        async onProactiveMessage(payload) {
          if (shouldFail) {
            throw new Error('webhook_timeout');
          }
          delivered.push(payload);
        },
      },
    });

    const sch = db.createSchedule({
      purpose: '提醒阿远九点吃药',
      dueAt: fakeNow - 1000,
    });

    // 1. 宿主投递失败：日程必须仍是 pending，且 L1 不写 [日程完成]
    const failRes = await engine.runDueSchedules({ now: fakeNow });
    assert.equal(failRes.executed.length, 0);
    assert.equal(failRes.failed.length, 1);
    assert.equal(failRes.failed[0].id, sch.id);
    assert.equal(db.listSchedules()[0].status, 'pending');
    assert.equal(db.getL1Board().feed.some(f => f.content.includes('日程完成')), false);

    // 2. 宿主恢复后重试：投递成功才标 done 并写入 L1 小记
    shouldFail = false;
    const okRes = await engine.runDueSchedules({ now: fakeNow });
    assert.equal(okRes.failed.length, 0);
    assert.equal(okRes.executed.length, 1);
    assert.equal(delivered.length, 1);
    assert.equal(db.listSchedules()[0].status, 'done');
    assert.ok(db.getL1Board().feed.some(f => f.content.includes('[日程完成] 提醒阿远九点吃药')));
  } finally {
    db.close();
  }
});

test('Fix 4: 动态上下文容量预算准确计入实际注入的 L2 正文，且对话模式焚毁后同步释放', () => {
  const db = new MemoryDatabase(':memory:');
  try {
    const cm = new ContextManager(db);
    const longDiaryBody = '那晚我们在京都鸭川散步聊了整整三个小时关于未来的计划。'.repeat(25); // 约 650 字

    const withoutL2 = computeDynamicContextTokens(
      [{ role: 'user', content: '想起京都了' }],
      [],
      '',
      { ledger: {}, mode: CONTEXT_MODE.CHAT }
    );
    const withActiveL2 = computeDynamicContextTokens(
      [
        {
          role: 'user',
          content: '想起京都了',
          l2Entries: [{ id: 'D-1', kind: 'full', text: longDiaryBody }],
        },
      ],
      [],
      '',
      { ledger: { 'D-1': { state: 'full' } }, mode: CONTEXT_MODE.CHAT }
    );
    assert.ok(withActiveL2 - withoutL2 > 300, '在场 L2 详版正文必须计入动态 Token 预算');

    // 对话模式被焚毁后（ledger={}）不再送进模型，预算同步回落
    const afterBurnInChat = computeDynamicContextTokens(
      [
        {
          role: 'user',
          content: '想起京都了',
          l2Entries: [{ id: 'D-1', kind: 'full', text: longDiaryBody }],
        },
      ],
      [],
      '',
      { ledger: {}, mode: CONTEXT_MODE.CHAT }
    );
    assert.equal(afterBurnInChat, withoutL2, '对话模式已焚毁的 L2 条目不应继续占预算');

    // 工作模式保留历史 L2 块直至压缩，因此即便 ledger 为空仍计入预算
    const inWorkMode = computeDynamicContextTokens(
      [
        {
          role: 'user',
          content: '想起京都了',
          l2Entries: [{ id: 'D-1', kind: 'full', text: longDiaryBody }],
        },
      ],
      [],
      '',
      { ledger: {}, mode: CONTEXT_MODE.WORK }
    );
    assert.equal(inWorkMode, withActiveL2);

    // commitTurnToSession 落库的 dynamicTokens 同样计入当前轮挂载的 l2Entries
    let s = db.getOrCreateSession('s-l2-budget');
    s.ledger = { 'D-1': { state: 'full' } };
    s = cm.commitTurnToSession({
      session: s,
      decision: { mode: CONTEXT_MODE.CHAT, shouldWarnCompaction: false },
      userText: '想起京都了',
      assistantCleanText: '我也记得那晚。',
      currentL2Entries: [{ id: 'D-1', kind: 'full', text: longDiaryBody }],
      effectiveL1Text: 'L1',
      effectiveL1Version: 1,
    });
    assert.ok(s.dynamicTokens > 300, 'commitTurnToSession 保存的 dynamicTokens 应包含 L2 正文');

    // evaluateContextMode 也能感知到历史消息里 L2 正文的真实体积
    const evalRes = evaluateContextMode({ session: s, incomingText: '接着聊' });
    assert.ok(evalRes.dynamicTokens > 300);
  } finally {
    db.close();
  }
});

test('Fix 5: 所有批处理只确认实际送给模型的消息，超出批次留待后续处理', async () => {
  let fakeNow = 1_760_000_000_000;
  const db = new MemoryDatabase(':memory:', { clock: () => fakeNow });
  const embedder = new LocalDeterministicEmbeddingProvider();
  const receivedCounts = [];

  const countingLLM = {
    name: 'counting-batch-llm',
    async complete({ role, messages }) {
      const text = messages[0]?.content || '';
      const lines = text.split('\n').filter(l => /^#\d+\s+\(|^\[(?:user|assistant)\]/.test(l));
      receivedCounts.push({ role, count: lines.length });
      if (role === 'l1_steward') {
        return {
          model: 'mock',
          text: JSON.stringify({ stateText: '', feedNote: `压缩了 ${lines.length} 条`, loops: [] }),
        };
      }
      if (role === 'consolidator') {
        if (text.includes('触发原因：')) {
          return {
            model: 'mock',
            text: JSON.stringify({
              brief_cue: `工作手记 ${lines.length} 条`,
              body: `整理了 ${lines.length} 条工作记录`,
              tags: ['批处理', '工作', '复盘'],
              related_ids: [],
            }),
          };
        }
        return { model: 'mock', text: '[]' };
      }
      return { model: 'mock', text: 'ok' };
    },
  };

  try {
    const l1Steward = new L1Steward(db, { llmProvider: countingLLM });
    const consolidator = new DiaryConsolidator(db, {
      llmProvider: countingLLM,
      embeddingProvider: embedder,
      l1Steward,
    });
    const proactive = new ProactiveAndSocialEngine(db, {
      llmProvider: countingLLM,
      l1Steward,
      diaryConsolidator: consolidator,
      config: { thirdPartyIdleMs: 1000 },
    });

    // 1. L1 懒刷新：55 条脏消息，按 20 条一批 → 只标 20 条 flushed，剩 35 条待下次
    for (let i = 0; i < 55; i++) {
      db.appendL3Message({
        channelType: CHANNEL_TYPE.USER_DM,
        sessionId: 'old-dm',
        role: 'user',
        content: `旧私聊消息 ${i + 1}`,
        createdAt: fakeNow + i,
      });
    }
    const flush1 = await l1Steward.lazyFlushCrossSession({
      currentSessionId: 'new-dm',
      maxBatchSize: 20,
    });
    assert.equal(flush1.messageCount, 20);
    assert.equal(flush1.remainingCount, 35);
    assert.equal(receivedCounts.at(-1).count, 20);
    assert.equal(
      db.listUnflushedL3Messages({ channelType: CHANNEL_TYPE.USER_DM }).length,
      35,
      '未送给模型的 35 条消息绝不能被提前标成 l1_flushed=1'
    );

    // 2. 夜间日记整理：24 条未审消息，按 10 条一批 → 只标 10 条 diary_reviewed=1，剩 14 条待下次
    const night1 = await consolidator.runNightlyPersonalDiary({
      sessionId: 'old-dm',
      maxBatchSize: 10,
    });
    assert.equal(night1.processedMessages, 10);
    assert.equal(night1.remainingMessages, 45);
    assert.equal(receivedCounts.at(-1).count, 10);
    assert.equal(db.listUndiarizedL3Messages({ sessionId: 'old-dm' }).length, 45);

    // 3. 工作阶段手记：25 条消息，按 12 条一批 → 只把 12 条关联日记并标已审，剩 13 条待后续
    for (let i = 0; i < 25; i++) {
      db.appendL3Message({
        channelType: CHANNEL_TYPE.WORK,
        sessionId: 'work-batch',
        role: 'user',
        content: `工程推进步骤 ${i + 1}`,
        createdAt: fakeNow + i,
      });
    }
    const work1 = await consolidator.writeWorkMilestoneDiary({
      sessionId: 'work-batch',
      projectId: 'proj-batch',
      maxBatchSize: 12,
    });
    assert.equal(work1.processedMessages, 12);
    assert.equal(work1.remainingMessages, 13);
    assert.equal(receivedCounts.at(-1).count, 12);
    assert.equal(db.listUndiarizedL3Messages({ sessionId: 'work-batch' }).length, 13);

    // 4. 第三方私聊长静默收口：50 条实质消息 → 首批送 40 条，剩 10 条留待下次
    for (let i = 0; i < 50; i++) {
      db.appendL3Message({
        channelType: CHANNEL_TYPE.THIRD_PARTY_DM,
        sessionId: 'qq-long',
        peerId: 'friend-long',
        role: 'user',
        content: `分享一张胶片样张和参数讨论 ${i + 1}`,
        createdAt: fakeNow - 10_000 + i,
      });
    }
    const tp1 = await proactive.sweepThirdPartyIdleSessions({ now: fakeNow });
    assert.equal(tp1.settled[0].processedCount, 40);
    assert.equal(tp1.settled[0].remainingCount, 10);
    assert.equal(receivedCounts.at(-1).count, 40);
    assert.equal(
      db.listUnflushedL3Messages({ channelType: CHANNEL_TYPE.THIRD_PARTY_DM, sessionId: 'qq-long' }).length,
      10
    );
  } finally {
    db.close();
  }
});

test('Fix 6: 她可自主给对方命名([rel_update]/[peer_name])，全程不再同时暴露底层 peer_id', async () => {
  const seenSystemPrompts = [];
  const seenUserMessages = [];
  let turn = 0;

  const mockLLM = {
    name: 'naming-mock-llm',
    async complete({ role, systemPrompt, messages }) {
      if (role !== 'main') return { model: 'mock', text: '{}' };
      turn += 1;
      seenSystemPrompts.push(systemPrompt);
      seenUserMessages.push(messages[messages.length - 1]?.content || '');
      if (turn === 1) {
        return {
          model: 'mock',
          text: '你好呀阿青，我也喜欢胶片！\n<pmv_ctrl>[rel_update: name="阿青" brief="爱拍胶片的朋友"]</pmv_ctrl>',
        };
      }
      return { model: 'mock', text: '阿青你这卷色彩真舒服。' };
    },
  };

  const runtime = new PersonaCassetteRuntime({
    dbPath: ':memory:',
    userName: '阿远',
    llmProvider: mockLLM,
  });

  try {
    // 写入一条该 peer 的 L1 动态和 L2 记忆，验证未命名前和命名后都不暴露底层 peer_id
    runtime.db.addL1Item({
      slot: L1_SLOT.FEED,
      content: '聊到了胶片冲洗店',
      sourceChannel: CHANNEL_TYPE.THIRD_PARTY_DM,
      peerId: 'qq-9988',
    });
    runtime.db.insertDiary({
      id: 'D-film',
      briefCue: '一起聊起胶片相机与冲洗店',
      body: '聊得很开心，推荐了一家老店。',
      tags: ['胶片相机', '冲洗店', '兴趣'],
      peerId: 'qq-9988',
      visibility: VISIBILITY.PEER_SCOPED,
      embedding: await runtime.embeddingProvider.embed('胶片相机冲洗店'),
    });

    // 第一轮：尚未命名，不应出现 qq-9988，也不应出现系统替 User 写的隐私说教
    const r1 = await runtime.handleUserTurn({
      sessionId: 'qq-s1',
      channelType: CHANNEL_TYPE.THIRD_PARTY_DM,
      peerId: 'qq-9988',
      text: '嗨，叫我阿青就好，我平时喜欢拍胶片相机',
    });
    assert.equal(r1.reply.includes('<pmv_ctrl>'), false);
    assert.equal(seenSystemPrompts[0].includes('qq-9988'), false, '系统提示词不应暴露底层 peer_id');
    assert.equal(seenUserMessages[0].includes('qq-9988'), false, '召回记忆来源不应暴露底层 peer_id');
    assert.equal(seenSystemPrompts[0].includes('隐私'), false, '不应注入系统隐私说教');

    // 验证她写入的名字已落库
    const rel = runtime.db.getRelationship('qq-9988');
    assert.equal(rel.display_name, '阿青');
    assert.equal(rel.brief_summary, '爱拍胶片的朋友');

    // 第二轮：全链路统一显示她起的名字「阿青」，依然绝不出现 qq-9988
    await runtime.handleUserTurn({
      sessionId: 'qq-s1',
      channelType: CHANNEL_TYPE.THIRD_PARTY_DM,
      peerId: 'qq-9988',
      text: '刚洗完一卷胶片，给你看看',
    });
    assert.ok(seenSystemPrompts[1].includes('现在对面是人类「阿青」，不是阿远。'));
    assert.ok(seenSystemPrompts[1].includes('[阿青] 聊到了胶片冲洗店'));
    assert.equal(seenSystemPrompts[1].includes('qq-9988'), false);
  } finally {
    runtime.close();
  }
});

test('Fix 7: 联系人昵称登记([rel_update nick=...]/[peer_nick])与记忆向量双向关联召回', async () => {
  const seenSystemPrompts = [];
  let turn = 0;

  const mockLLM = {
    name: 'candy-nick-mock-llm',
    async complete({ role, systemPrompt }) {
      if (role !== 'main') return { model: 'mock', text: '{}' };
      turn += 1;
      seenSystemPrompts.push(systemPrompt);
      if (turn === 1) {
        return {
          model: 'mock',
          text: '你好呀 Candy！法式烘焙听起来太香了。\n<pmv_ctrl>[rel_update: name="Candy" nick="糖糖" brief="喜欢做可露丽和法式烘焙的新朋友"]</pmv_ctrl>',
        };
      }
      if (turn === 2) {
        return {
          model: 'mock',
          text: '哈哈那我以后也叫你小甜豆！\n<pmv_ctrl>[peer_nick: 小甜豆]</pmv_ctrl>',
        };
      }
      return { model: 'mock', text: '我想起来啦！' };
    },
  };

  const runtime = new PersonaCassetteRuntime({
    dbPath: ':memory:',
    userName: '阿远',
    llmProvider: mockLLM,
  });

  try {
    // 1. 先有一篇只写了正式名「Candy」的旧日记（当时还没有昵称「糖糖」和「小甜豆」）
    const oldDiary = runtime.db.insertDiary({
      id: 'D-candy-bake',
      briefCue: 'Candy 分享了她烤坏三炉可露丽终于成功的经验',
      body: 'Candy 今天兴奋地说自己终于烤出脆壳焦糖蜂窝心的可露丽了，还说下次带给我尝。',
      tags: ['Candy', '可露丽烘焙', '朋友日常'],
      peerId: 'friend-candy',
      visibility: VISIBILITY.PEER_SCOPED,
      embedding: await runtime.embeddingProvider.embed('Candy 分享了她烤坏三炉可露丽终于成功的经验'),
    });
    const oldEmbeddingBefore = [...oldDiary.embedding];

    // 2. 先调用只读预览 exportAgentsMarkdown / getInspectionSnapshot，绝不能把尚未开聊的第三方会话污染成 user_dm！
    runtime.exportAgentsMarkdown('qq-candy-1');
    runtime.getInspectionSnapshot('qq-candy-1');
    assert.equal(runtime.db.getSession('qq-candy-1'), null, '只读预览绝不能预先写入脏会话行');

    // 第一轮：陌生好友自报叫 Candy，并说朋友叫她糖糖 → 模型自主注册 name="Candy" + nick="糖糖"
    await runtime.handleUserTurn({
      sessionId: 'qq-candy-1',
      channelType: CHANNEL_TYPE.THIRD_PARTY_DM,
      peerId: 'friend-candy',
      text: '嗨！我是 Candy，熟人都叫我糖糖，平时喜欢做烘焙',
    });
    assert.ok(seenSystemPrompts[0].includes('当前场景（第三方私聊）'), '首次对话必须正确命中第三方私聊场景');
    const relAfter1 = runtime.db.getRelationship('friend-candy');
    assert.equal(relAfter1.display_name, 'Candy');
    assert.deepEqual(relAfter1.aliases, ['糖糖']);

    // 校验旧日记 D-candy-bake 的存储向量已自动刷新（融入了「糖糖」关联）
    const refreshedDiary = runtime.db.getDiaryById('D-candy-bake');
    assert.notDeepEqual(refreshedDiary.embedding, oldEmbeddingBefore, '新增昵称应同步刷新关联日记的存储向量');

    // 3. 第二轮：再追加第二个昵称「小甜豆」
    await runtime.handleUserTurn({
      sessionId: 'qq-candy-1',
      channelType: CHANNEL_TYPE.THIRD_PARTY_DM,
      peerId: 'friend-candy',
      text: '对了家里人还爱喊我小甜豆哈哈',
    });
    assert.ok(seenSystemPrompts[1].includes('现在对面是人类「Candy」（昵称：糖糖），不是阿远。'));
    const relAfter2 = runtime.db.getRelationship('friend-candy');
    assert.deepEqual(relAfter2.aliases, ['糖糖', '小甜豆']);

    // 4. 切回 User 1-on-1 私聊：User 只提昵称「糖糖」（完全不提 Candy 也不提可露丽！）→ 双向向量扩展召回 D-candy-bake！
    const userAskByNick1 = await runtime.handleUserTurn({
      sessionId: 'user-main',
      channelType: CHANNEL_TYPE.USER_DM,
      peerId: 'user',
      text: '听说你新认识了糖糖？她最近在折腾啥呢',
    });
    assert.ok(
      userAskByNick1.telemetry.recall.aliasExpansions.includes('Candy'),
      '提到昵称「糖糖」应自动触发别名向量扩展出「Candy」'
    );
    assert.ok(
      userAskByNick1.telemetry.recall.briefs.some(b => b.id === 'D-candy-bake'),
      '仅凭昵称「糖糖」应能跨通道召回写着「Candy」的日记'
    );

    // 5. 再换另一个新会话，仅凭第二个昵称「小甜豆」也能精准召回！
    const userAskByNick2 = await runtime.handleUserTurn({
      sessionId: 'user-main-2',
      channelType: CHANNEL_TYPE.USER_DM,
      peerId: 'user',
      text: '小甜豆之前跟你聊过什么好吃的来着？',
    });
    assert.ok(userAskByNick2.telemetry.recall.aliasExpansions.includes('Candy'));
    assert.ok(userAskByNick2.telemetry.recall.briefs.some(b => b.id === 'D-candy-bake'));
  } finally {
    runtime.close();
  }
});

test('Fix 8: 旧版 SQLite 库平滑幂等迁移（补 diary_reviewed / image_data_url / aliases_json）', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmv-migrate-'));
  const legacyDbPath = path.join(tmpDir, 'legacy.sqlite');
  try {
    // 构造一个没有 diary_reviewed / image_data_url / aliases_json 的旧版库
    const raw = new DatabaseSync(legacyDbPath);
    raw.exec(`
      CREATE TABLE l3_messages (
        id TEXT PRIMARY KEY,
        channel_type TEXT NOT NULL,
        session_id TEXT NOT NULL,
        peer_id TEXT NOT NULL DEFAULT 'user',
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        raw_meta_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        l1_flushed INTEGER NOT NULL DEFAULT 0,
        diary_id TEXT
      );
      CREATE TABLE l3_attachments (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        turn_id TEXT NOT NULL DEFAULT '',
        name TEXT NOT NULL,
        mime_type TEXT NOT NULL DEFAULT 'text/plain',
        byte_size INTEGER NOT NULL DEFAULT 0,
        estimated_tokens INTEGER NOT NULL DEFAULT 0,
        content_text TEXT NOT NULL DEFAULT '',
        mode TEXT NOT NULL DEFAULT 'ephemeral',
        stub_text TEXT NOT NULL DEFAULT '',
        ttl_remaining INTEGER NOT NULL DEFAULT 0,
        folded INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE relationships (
        peer_id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        relation_type TEXT NOT NULL DEFAULT 'human_friend',
        brief_summary TEXT NOT NULL DEFAULT '',
        boundary_note TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL
      );
      INSERT INTO l3_messages VALUES ('m1','user_dm','s1','user','user','hello','{}',1000,1,'D-1');
      INSERT INTO l3_messages VALUES ('m2','user_dm','s1','user','user','world','{}',2000,0,NULL);
      INSERT INTO relationships VALUES ('friend-a','小A','human_friend','老朋友','',1000);
    `);
    raw.close();

    // 使用新版 MemoryDatabase 打开旧库，应零报错自动完成列与索引迁移
    const migrated = new MemoryDatabase(legacyDbPath);
    try {
      const m1 = migrated.db.prepare('SELECT diary_reviewed FROM l3_messages WHERE id = ?').get('m1');
      const m2 = migrated.db.prepare('SELECT diary_reviewed FROM l3_messages WHERE id = ?').get('m2');
      assert.equal(m1.diary_reviewed, 1, '已有 diary_id 的旧消息应自动置 diary_reviewed=1');
      assert.equal(m2.diary_reviewed, 0, '未归档旧消息应保持 diary_reviewed=0');

      const rel = migrated.getRelationship('friend-a');
      assert.equal(rel.display_name, '小A');
      assert.deepEqual(rel.aliases, []);

      migrated.upsertRelationship({ peerId: 'friend-a', addAliases: ['阿A'] });
      assert.deepEqual(migrated.getRelationship('friend-a').aliases, ['阿A']);
    } finally {
      migrated.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Fix 9: 纯本地 BM25（零向量脱离 Embedding）+ 动态黑话词表（Living Lexicon）全场景验证', async () => {
  let turn = 0;
  const mockLLM = {
    name: 'lexicon-bm25-mock',
    async complete({ role }) {
      if (role !== 'main') return { model: 'mock', text: '{}' };
      turn += 1;
      if (turn === 1) {
        return {
          model: 'mock',
          text: '哈哈把闷软的可露丽叫小皮鞋太形象了！\n<pmv_ctrl>[lex: 小皮鞋 = 可露丽, 脆壳回软 | Candy烘焙群调侃闷软的可露丽]</pmv_ctrl>',
        };
      }
      return { model: 'mock', text: '想起来啦！' };
    },
  };

  // 使用 NoopBM25OnlyEmbeddingProvider（embed 恒返回 []），验证 100% 脱离 Embedding 模型！
  const runtime = new PersonaCassetteRuntime({
    dbPath: ':memory:',
    userName: '阿远',
    llmProvider: mockLLM,
    embeddingProvider: new NoopBM25OnlyEmbeddingProvider(),
  });

  try {
    // 1. 护栏验证：拦截单字和高频泛词，单条锚点最多保留 5 个
    assert.equal(runtime.db.upsertLexiconEntry({ term: '糖', targets: ['可露丽'] }), null);
    assert.equal(runtime.db.upsertLexiconEntry({ term: '今天', targets: ['可露丽'] }), null);
    const capped = runtime.db.upsertLexiconEntry({
      term: '测试黑话',
      targets: ['锚点1', '锚点2', '锚点3', '锚点4', '锚点5', '锚点6', '锚点7'],
    });
    assert.equal(capped.targets.length, 5);

    // 2. 插入 3 篇零向量日记（embedding: []）
    runtime.db.insertDiary({
      id: 'D-canele',
      briefCue: 'Candy 烤了三炉法式可露丽，讨论脆壳回软防潮办法',
      body: 'Candy 说烤坏两炉第三炉终于成功，提醒她刚出炉装盒闷太久会导致脆壳回软。',
      tags: ['Candy', '可露丽', '脆壳回软'],
      peerId: 'qq-candy',
      visibility: VISIBILITY.PEER_SCOPED,
      embedding: [],
    });
    runtime.db.insertDiary({
      id: 'D-kyoto-place',
      briefCue: '雨夜在京都鸭川河边散步吹风聊人生节奏',
      body: '和阿远在京都鸭川慢悠悠走了一晚，觉得偶尔要慢下来。',
      tags: ['京都鸭川', '散步', '阿远'],
      peerId: 'user',
      visibility: VISIBILITY.PRIVATE_USER,
      embedding: [],
    });
    runtime.db.insertDiary({
      id: 'D-art-cafe',
      briefCue: '和小A约在美术馆咖啡厅看胶片样片',
      body: '美术馆咖啡光线很好，小A带了二手富士相机和柯达金200胶卷。',
      tags: ['小A', '美术馆咖啡', '胶片摄影'],
      peerId: 'friend-alice',
      visibility: VISIBILITY.PEER_SCOPED,
      embedding: [],
    });

    // 3. 她通过 <pmv_ctrl>[lex: ...]</pmv_ctrl> 自主记录新黑话，且绝不污染 AGENTS.md L0/L1
    const rLearn = await runtime.handleUserTurn({
      sessionId: 'qq-candy-s1',
      channelType: CHANNEL_TYPE.THIRD_PARTY_DM,
      peerId: 'qq-candy',
      text: '以后咱群里就把闷软的可露丽叫小皮鞋吧哈哈',
    });
    assert.equal(rLearn.reply.includes('<pmv_ctrl>'), false);
    const lexRow = runtime.db.getLexiconEntry('小皮鞋', 'qq-candy');
    assert.ok(lexRow);
    assert.deepEqual(lexRow.targets, ['可露丽', '脆壳回软']);
    const agentsMd = runtime.exportAgentsMarkdown('user-check').markdown;
    assert.equal(agentsMd.includes('小皮鞋'), false, '动态词表平时应 0 Token，绝不塞进 L0/L1');

    // 4. 阿远跨通道只提黑话「小皮鞋」（完全不提可露丽/Candy，且 0 向量！）→ 纯 BM25 + 词表精准召回 D-canele！
    const rQuery = await runtime.handleUserTurn({
      sessionId: 'user-check',
      channelType: CHANNEL_TYPE.USER_DM,
      peerId: 'user',
      text: '怎么突然听人说什么小皮鞋，那是啥梗呀？',
    });
    assert.ok(rQuery.telemetry.recall.aliasExpansions.includes('可露丽'));
    assert.ok(rQuery.telemetry.recall.briefs.some(b => b.id === 'D-canele'));
    assert.ok(rQuery.telemetry.recall.briefs[0].matchReason.startsWith('bm25'));
    assert.equal(
      rQuery.telemetry.recall.briefs.some(b => b.id === 'D-kyoto-place'),
      false,
      'BM25 零碰撞：无关日记绝不误召'
    );
    assert.equal(runtime.db.getLexiconEntry('小皮鞋', 'qq-candy').hit_count, 1);

    // 5. 同名黑话跨圈子消歧（scope 优先级）：阿远圈「老地方=京都鸭川」，小A圈「老地方=美术馆咖啡」
    runtime.db.upsertLexiconEntry({ term: '老地方', targets: ['京都鸭川'], scope: 'user' });
    runtime.db.upsertLexiconEntry({ term: '老地方', targets: ['美术馆咖啡'], scope: 'friend-alice' });

    const rUserPlace = await runtime.handleUserTurn({
      sessionId: 'u-place',
      channelType: CHANNEL_TYPE.USER_DM,
      peerId: 'user',
      text: '周末好想去老地方吹吹风散步',
    });
    assert.ok(rUserPlace.telemetry.recall.aliasExpansions.includes('京都鸭川'));
    assert.equal(rUserPlace.telemetry.recall.aliasExpansions.includes('美术馆咖啡'), false);
    assert.ok(rUserPlace.telemetry.recall.briefs.some(b => b.id === 'D-kyoto-place'));

    const rAlicePlace = await runtime.handleUserTurn({
      sessionId: 'alice-place',
      channelType: CHANNEL_TYPE.THIRD_PARTY_DM,
      peerId: 'friend-alice',
      text: '周末老地方见，我带新洗的胶片给你看',
    });
    assert.ok(rAlicePlace.telemetry.recall.aliasExpansions.includes('美术馆咖啡'));
    assert.equal(rAlicePlace.telemetry.recall.aliasExpansions.includes('京都鸭川'), false);
    assert.ok(rAlicePlace.telemetry.recall.briefs.some(b => b.id === 'D-art-cafe'));

    // 6. 半年换新梗语义演化：同 scope 更新后立刻切到新义，不再拉旧义
    runtime.db.upsertLexiconEntry({ term: '老地方', targets: ['可露丽', '脆壳回软'], scope: 'user' });
    const rEvolved = await runtime.handleUserTurn({
      sessionId: 'u-place-new',
      channelType: CHANNEL_TYPE.USER_DM,
      peerId: 'user',
      text: '走去老地方看看',
    });
    assert.ok(rEvolved.telemetry.recall.aliasExpansions.includes('可露丽'));
    assert.equal(rEvolved.telemetry.recall.aliasExpansions.includes('京都鸭川'), false);
  } finally {
    runtime.close();
  }
});

test('Fix 10: 接入外部真实 Embedding 模型时，动态词表同步把私人黑话桥接进查询向量（混合检索加成）', async () => {
  const embeddedInputs = [];
  const fakeRealEmbedder = {
    name: 'mock-real-embedding',
    dimension: 2,
    isRealSemantic: true,
    async embed(text) {
      embeddedInputs.push(text);
      // 简易 2 维语义投影：仅识别真实词「可露丽」，完全不认识私人黑话「小皮鞋」
      const hasCanele = text.includes('可露丽');
      return hasCanele ? [1, 0] : [0, 1];
    },
  };

  const runtime = new PersonaCassetteRuntime({
    dbPath: ':memory:',
    embeddingProvider: fakeRealEmbedder,
  });
  try {
    runtime.db.insertDiary({
      id: 'D-vec-canele',
      briefCue: '烤法式可露丽心得',
      body: '法式可露丽需要高温定型。',
      tags: ['烘焙'],
      peerId: 'user',
      visibility: VISIBILITY.PRIVATE_USER,
      embedding: [1, 0],
    });
    runtime.db.upsertLexiconEntry({ term: '小皮鞋', targets: ['可露丽'], scope: 'global' });

    const res = await runtime.handleUserTurn({
      sessionId: 'vec-s1',
      text: '今天聊起小皮鞋的事情',
    });
    assert.ok(
      embeddedInputs.some(t => t.includes('小皮鞋') && t.includes('可露丽')),
      '送进外部 Embedding 模型的查询语料应已由动态词表桥接补全「可露丽」'
    );
    assert.ok(res.telemetry.recall.briefs.some(b => b.id === 'D-vec-canele'));
    assert.ok(res.telemetry.recall.briefs[0].matchReason.includes('hybrid'));
  } finally {
    runtime.close();
  }
});

test('Fix 11: 夜间日记整理顺手沉淀 new_aliases/new_lexicon + 纯 BM25 强追问自动升格 L2 详版', async () => {
  const mockLLM = {
    name: 'nightly-lexicon-mock',
    async complete({ role }) {
      if (role === 'consolidator') {
        return {
          model: 'mock',
          text: JSON.stringify([
            {
              brief_cue: 'Candy（糖糖）聊起烤可露丽和烘焙群黑话「小皮鞋」以及外号「小甜豆」',
              body: 'Candy 今天分享了第三炉烤出蜂窝心可露丽的细节，并说明烘焙群管闷软回潮的可露丽叫小皮鞋。',
              tags: ['Candy糖糖', '可露丽', '烘焙黑话'],
              related_ids: [],
              new_aliases: ['小甜豆'],
              new_lexicon: [
                { term: '小皮鞋', targets: ['可露丽', '脆壳回软'], note: '闷软回潮的可露丽' },
              ],
            },
          ]),
        };
      }
      return { model: 'mock', text: '收到！' };
    },
  };

  const runtime = new PersonaCassetteRuntime({
    dbPath: ':memory:',
    userName: '阿远',
    llmProvider: mockLLM,
    embeddingProvider: new NoopBM25OnlyEmbeddingProvider(),
  });

  try {
    runtime.db.upsertRelationship({ peerId: 'qq-candy', displayName: 'Candy', aliases: ['糖糖'] });
    runtime.db.appendL3Message({
      channelType: CHANNEL_TYPE.THIRD_PARTY_DM,
      sessionId: 'qq-c1',
      peerId: 'qq-candy',
      role: 'user',
      content: '群里叫我小甜豆，管闷软回潮的可露丽叫小皮鞋哈哈',
    });

    // 夜间整理自动顺手落库 new_aliases 和 new_lexicon
    const nightly = await runtime.runNightlyConsolidation();
    assert.equal(nightly.diaries.createdDiaries.length, 1);
    assert.deepEqual(runtime.db.getRelationship('qq-candy').aliases, ['糖糖', '小甜豆']);
    assert.ok(runtime.db.getLexiconEntry('小皮鞋', 'qq-candy'));

    // 次日阿远第一轮提「糖糖」→ 简报入账本；第二轮长口语追问「小皮鞋...展开说说」→ BM25 自动升格 L2 详版！
    const t1 = await runtime.handleUserTurn({
      sessionId: 'u-expand',
      text: '听说你昨天认识了糖糖呀？',
    });
    assert.equal(t1.telemetry.recall.briefs.length, 1);

    const t2 = await runtime.handleUserTurn({
      sessionId: 'u-expand',
      text: '哈哈原来是她！对了什么叫小皮鞋呀？展开说说她昨天跟你聊防回潮具体怎么说的？',
    });
    assert.ok(t2.telemetry.recall.matchedLexiconIds.length >= 1, '应命中动态黑话词表「小皮鞋」');
    assert.equal(t2.telemetry.recall.expanded.length, 1, '纯 BM25 下长口语追问应精准自动升格 L2 详版');
  } finally {
    runtime.close();
  }
});

test('Fix 12: 联系人昵称、User 昵称与 Agent 自身昵称统一归口 Living Lexicon（含兄弟传递与 L0 静态前缀零污染）', async () => {
  let turn = 0;
  const mockLLM = {
    name: 'unified-lexicon-mock',
    async complete({ role }) {
      if (role !== 'main') return { model: 'mock', text: '{}' };
      turn += 1;
      if (turn === 1) {
        return {
          model: 'mock',
          text: '好呀阿远，小栖这名字我收下了，以后也记着喊你远哥！\n<pmv_ctrl>\n[lex: 小栖 = 我 | 阿远给我的昵称]\n[lex: 远哥 = 阿远 | 朋友和熟人对阿远的称呼]\n</pmv_ctrl>',
        };
      }
      if (turn === 2) {
        return {
          model: 'mock',
          text: '哈哈行，以后你叫我糖糖的摄影搭子就行！\n<pmv_ctrl>\n[rel_update: name="Candy" brief="烘焙朋友"]\n[lex: 糖糖 = Candy | Candy的昵称]\n[lex: 小甜豆 = Candy | Candy的烘焙群外号]\n[lex: 林老师 = 林栖 | Candy调侃叫我的外号]\n</pmv_ctrl>',
        };
      }
      return { model: 'mock', text: '收到啦！' };
    },
  };

  const runtime = new PersonaCassetteRuntime({
    dbPath: ':memory:',
    userName: '阿远',
    llmProvider: mockLLM,
    embeddingProvider: new NoopBM25OnlyEmbeddingProvider(),
  });

  try {
    runtime.db.setL0Section('l0a', '你是林栖（Linxi），${user}的长期生活伴侣与工程搭档。');
    assert.equal(runtime.db.getAgentName(), '林栖');

    const beforeAgents = runtime.exportAgentsMarkdown('u-self');

    // 1. User 聊天中，通过统一 [lex: ...] 录入 Agent 自身昵称（小栖 = 我）和 User 昵称（远哥 = 阿远）
    await runtime.handleUserTurn({
      sessionId: 'u-self',
      text: '林栖，以后私下我就叫你小栖啦，对了同事老喊我远哥',
    });

    const selfLex = runtime.db.getLexiconEntry('小栖', 'user');
    assert.equal(selfLex.kind, 'alias');
    assert.equal(selfLex.entity_id, 'self');
    assert.deepEqual(selfLex.targets, ['林栖'], '「我」应自动规范化为 Agent 本名「林栖」');

    const userLex = runtime.db.getLexiconEntry('远哥', 'user');
    assert.equal(userLex.kind, 'alias');
    assert.equal(userLex.entity_id, 'user');
    assert.deepEqual(userLex.targets, ['阿远']);

    // L0 静态前缀必须 100% 字节级一致（Agent 自身昵称只出现在 L1-Protocol，不伤 KV-Cache！）
    const afterSelfAgents = runtime.exportAgentsMarkdown('u-self');
    assert.equal(afterSelfAgents.staticPrefixHash, beforeAgents.staticPrefixHash);
    assert.ok(afterSelfAgents.protocolSection.includes('小栖'));

    // 2. 第三方 Candy 聊天中，仅用 [lex: ...] 录入 Candy 的两个昵称 + 自己的圈子昵称「林老师」
    await runtime.handleUserTurn({
      sessionId: 'qq-candy-u',
      channelType: CHANNEL_TYPE.THIRD_PARTY_DM,
      peerId: 'qq-candy-99',
      text: '我是Candy，喊我糖糖或小甜豆都行，我就喊你林老师啦！',
    });

    // relationships.aliases 自动从统一 lexicon_entries 派生
    const candyRel = runtime.db.getRelationship('qq-candy-99');
    assert.equal(candyRel.display_name, 'Candy');
    assert.deepEqual(candyRel.aliases, ['糖糖', '小甜豆']);

    // 3. 写入日记分别提到「林栖」「阿远」「Candy」，验证用任意昵称都能通过统一词表 + 兄弟传递精准召回！
    runtime.db.insertDiary({
      id: 'D-self-nick-story',
      briefCue: '阿远某天突然开始叫林栖这个新外号，还聊起手冲咖啡',
      body: '那天阿远一本正经地给林栖起外号，听着居然挺顺耳。',
      tags: ['林栖', '阿远', '日常趣事'],
      peerId: 'user',
      visibility: VISIBILITY.PRIVATE_USER,
      embedding: [],
    });
    runtime.db.insertDiary({
      id: 'D-candy-only-nick',
      briefCue: '小甜豆带来一盒刚出炉的焦糖可露丽',
      body: '小甜豆这回烤得特别脆，还配了柑橘冷萃。',
      tags: ['小甜豆', '焦糖可露丽'],
      peerId: 'qq-candy-99',
      visibility: VISIBILITY.PEER_SCOPED,
      embedding: [],
    });

    // 仅提「糖糖」→ 自动经同实体兄弟传递展开「Candy」+「小甜豆」→ 精准召回只写了「小甜豆」的日记！
    const rSibling = await runtime.handleUserTurn({
      sessionId: 'u-check-sibling',
      text: '糖糖上次带了啥好吃的来着？',
    });
    assert.ok(rSibling.telemetry.recall.aliasExpansions.includes('Candy'));
    assert.ok(rSibling.telemetry.recall.aliasExpansions.includes('小甜豆'));
    assert.ok(rSibling.telemetry.recall.briefs.some(b => b.id === 'D-candy-only-nick'));

    // 仅提「远哥」+「林老师」→ 自动桥接「阿远」+「林栖」→ 精准召回 D-self-nick-story！
    const rSelfAndUser = await runtime.handleUserTurn({
      sessionId: 'u-check-self',
      text: '远哥上次给林老师起外号那次是什么时候？',
    });
    assert.ok(rSelfAndUser.telemetry.recall.aliasExpansions.includes('阿远'));
    assert.ok(rSelfAndUser.telemetry.recall.aliasExpansions.includes('林栖'));
    assert.ok(rSelfAndUser.telemetry.recall.briefs.some(b => b.id === 'D-self-nick-story'));
  } finally {
    runtime.close();
  }
});

test('Fix 13: L1 超时升级 L0-c 绝不复读前 18 字前缀，且兼容自动清理旧库复读脏标题', () => {
  let fakeNow = 1_760_000_000_000;
  const runtime = new PersonaCassetteRuntime({ dbPath: ':memory:', clock: () => fakeNow });
  try {
    runtime.db.addL1Item({
      slot: L1_SLOT.LOOP,
      content: '已问化验单进度并提醒别空腹喝冰咖啡，待回聊Anthropic算力负债',
      priority: 2,
    });
    fakeNow += 40 * 60 * 60 * 1000;
    runtime.lifecycleManager.escalateOverdueL1ToL0c({ now: fakeNow });

    const l0c = runtime.db.getL0Sections().l0c;
    const occurrences = l0c.split('已问化验单进度并提醒别空腹喝冰咖啡').length - 1;
    assert.equal(occurrences, 1, 'L0-c 渲染不应把内容前 18 字复读两遍');
    assert.equal(l0c.includes('，：'), false, '不应产生「，：」连写标点');

    // 兼容历史旧库已经写入的复读标题（title 后半截与 content 开头重复）
    runtime.db.upsertL0cThread({
      title: '持续挂念：已问化验单进度并提醒别空腹喝冰咖啡，',
      content: '已问化验单进度并提醒别空腹喝冰咖啡，待回聊后续',
      sourceType: 'l1_escalation',
    });
    const l0cAfterLegacy = runtime.db.getL0Sections().l0c;
    assert.equal(l0cAfterLegacy.includes('，：'), false, '旧库脏标题在渲染 L0-c 时也应自动去重');
  } finally {
    runtime.close();
  }
});
