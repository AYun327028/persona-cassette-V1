import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryDatabase } from '../src/storage/database.mjs';
import { LocalDeterministicEmbeddingProvider } from '../src/providers/embedding-provider.mjs';
import {
  TimetempMemoBackend,
  computeCurrentTemperature,
} from '../src/recall/timetemp-memo.mjs';
import { AdaptiveRecallRouter, RiverMemoSlotBackend } from '../src/recall/rivermemo-slot.mjs';
import { RecallPipeline } from '../src/recall/recall-pipeline.mjs';
import { CONTEXT_MODE, VISIBILITY } from '../src/contracts/types.mjs';

test('Phase 3: TimetempMemo 完整验证 — 沉默门控 / 中文1跳联想 / 涨水退水护栏 / 换题撤销 / 隐私隔离 / 闸门二', async () => {
  let fakeNow = 1_750_000_000_000;
  const db = new MemoryDatabase(':memory:', { clock: () => fakeNow });
  const embedder = new LocalDeterministicEmbeddingProvider();

  try {
    // 准备 4 篇测试日记：
    // D-kyoto（京都鸭川淋雨） <-> related_ids 关联 D-burnout（职业倦怠反思）
    // D-unrelated（灌满 1.0 高温的完全无关记忆，测温度护栏绝不插队）
    // D-user-secret（User 私密日记，测第三方 Peer 隐私防火墙）
    const dBurnout = db.insertDiary({
      id: 'D-burnout',
      briefCue: '深夜谈到长期加班带来的职业倦怠与失眠',
      body: '那晚你声音很轻，说连续加班三个月觉得自己像被掏空了一样，直到说完那句才稍微松了口气。',
      tags: ['职业倦怠', '失眠疲惫', '工作压力'],
      relatedIds: ['D-kyoto'],
      temperature: 0.45,
      peerId: 'user',
      visibility: VISIBILITY.PRIVATE_USER,
      embedding: await embedder.embed('深夜谈到长期加班带来的职业倦怠与失眠 工作压力'),
    });

    const dKyoto = db.insertDiary({
      id: 'D-kyoto',
      briefCue: '十月京都鸭川傍晚淋雨散步聊起人生节奏',
      body: '那天在京都鸭川下着小雨，我们聊着聊着突然就提起了换个活法、慢下来喘口气这件事。',
      tags: ['京都鸭川', '雨夜散步', '慢生活思考'],
      relatedIds: [dBurnout.id],
      temperature: 0.25,
      peerId: 'user',
      visibility: VISIBILITY.PRIVATE_USER,
      embedding: await embedder.embed('十月京都鸭川傍晚淋雨散步聊起人生节奏 雨夜散步'),
    });

    db.insertDiary({
      id: 'D-hot-unrelated',
      briefCue: '上周修好了汽车轮胎漏气与四轮定位',
      body: '去汽修店补胎顺便做了四轮定位。',
      tags: ['汽车补胎', '四轮定位', '日常杂事'],
      temperature: 1.0, // 极高温
      peerId: 'user',
      visibility: VISIBILITY.PRIVATE_USER,
      embedding: await embedder.embed('汽车轮胎漏气补胎四轮定位汽修店'),
    });

    db.insertDiary({
      id: 'D-friend-shared',
      briefCue: '和朋友小A一起聊起京都抹茶甜品店',
      body: '小A推荐了一家抹茶店。',
      tags: ['小A', '京都抹茶', '甜品推荐'],
      temperature: 0.3,
      peerId: 'friend-alice',
      visibility: VISIBILITY.PEER_SCOPED,
      embedding: await embedder.embed('和朋友小A一起聊起京都抹茶甜品店'),
    });

    const tier1 = new TimetempMemoBackend(db);
    const router = new AdaptiveRecallRouter(db, { tier1Backend: tier1 });
    const pipeline = new RecallPipeline(db, { recallRouter: router, embeddingProvider: embedder });

    // 1. 沉默门控：纯寒暄 0 召回
    const sUser = db.getOrCreateSession('u1', { peerId: 'user' });
    const silentRes = await pipeline.executeForTurn({
      session: sUser,
      userText: '早安呀~',
      mode: CONTEXT_MODE.CHAT,
      now: fakeNow,
    });
    assert.equal(silentRes.silent, true);
    assert.equal(silentRes.briefs.length, 0);

    // 2. 中文自然句触发直达 D-kyoto + 1跳连锁浮现 D-burnout；且 1.0 高温无关日记绝不插队！
    const hitRes = await pipeline.executeForTurn({
      session: sUser,
      userText: '今天又下雨了，突然想起京都鸭川那次散步',
      mode: CONTEXT_MODE.CHAT,
      now: fakeNow,
    });
    const briefIds = hitRes.briefs.map(b => b.id);
    assert.ok(briefIds.includes('D-kyoto'));
    assert.ok(briefIds.includes('D-burnout'), '应通过 related_ids 1跳联想连锁浮现 D-burnout');
    assert.equal(briefIds.includes('D-hot-unrelated'), false, '极高温无关记忆绝不能越过硬底线插队');

    // 验证仅简报浮现不升温（防假命中马太效应）
    assert.equal(db.getDiaryById('D-kyoto').temperature, 0.25);

    // 3. 模拟主模型预约 D-kyoto，下一轮用户继续追问 → 兑现详版 + 大幅涨水 + 邻居 D-burnout 浸润余温！
    sUser.pendingPrefetch = ['D-kyoto'];
    const expRes = await pipeline.executeForTurn({
      session: sUser,
      userText: '对，那天京都鸭川淋雨具体聊了什么来着？',
      mode: CONTEXT_MODE.CHAT,
      now: fakeNow,
    });
    assert.equal(expRes.expanded.length, 1);
    assert.equal(expRes.expanded[0].id, 'D-kyoto');
    assert.ok(db.getDiaryById('D-kyoto').temperature >= 0.64, '真唤醒展开应显著涨水');
    assert.ok(db.getDiaryById('D-burnout').temperature >= 0.59, '邻居应获得余温浸润');

    // 4. 下一轮用户换题 → 新预约被话题安检静默撤销；但旧记忆保留连贯（不立即焚毁），持续偏离满 6 轮后才焚毁！
    sUser.pendingPrefetch = ['D-burnout'];
    const shiftRes = await pipeline.executeForTurn({
      session: sUser,
      userText: '算了不聊这个，晚上吃火锅还是烧烤？',
      mode: CONTEXT_MODE.CHAT,
      now: fakeNow,
    });
    assert.equal(shiftRes.expanded.length, 0);
    assert.equal(shiftRes.cancelledPrefetches[0].reason, 'topic_shifted_cancelled');
    assert.equal(
      shiftRes.burnedIds.some(x => x.id === 'D-kyoto' && x.action.startsWith('burn_after')),
      false,
      '刚换题 1 轮应保持认知连贯，不立即焚毁'
    );

    // 连续再偏离 5 轮（共 6 轮偏离）→ 触发延迟焚毁释放注意力
    let finalOffRes = shiftRes;
    for (let k = 0; k < 5; k++) {
      finalOffRes = await pipeline.executeForTurn({
        session: sUser,
        userText: `继续聊晚饭吃牛肉还是羊肉第${k}句`,
        mode: CONTEXT_MODE.CHAT,
        now: fakeNow,
      });
    }
    assert.ok(
      finalOffRes.burnedIds.some(x => x.id === 'D-kyoto' && x.action.includes('offtopic')),
      '话题持续偏离 6 轮后应正式焚毁'
    );

    // 5. 静默 20 天后，懒计算退水回落但永不归零
    const laterTemp = computeCurrentTemperature(
      db.getDiaryById('D-kyoto').temperature,
      fakeNow,
      fakeNow + 20 * 24 * 60 * 60 * 1000
    );
    assert.ok(laterTemp < db.getDiaryById('D-kyoto').temperature);
    assert.ok(laterTemp >= 0.15);

    // 6. 多主体 Peer 隐私防火墙：与朋友 friend-alice 聊京都，绝不泄露 User 的 D-kyoto 私密日记！
    const sFriend = db.getOrCreateSession('f1', { channelType: 'third_party_dm', peerId: 'friend-alice' });
    const friendRes = await pipeline.executeForTurn({
      session: sFriend,
      userText: '听说京都鸭川和抹茶甜品店都很好玩',
      mode: CONTEXT_MODE.CHAT,
      now: fakeNow,
    });
    const friendIds = friendRes.briefs.map(b => b.id);
    assert.equal(friendIds.includes('D-kyoto'), false, '绝不能向第三方泄露 User 私密日记');
    assert.ok(friendIds.includes('D-friend-shared'));

    // 7. Tier 2 RiverMemo + Timetemp 可插拔升维插槽验证
    const tier2 = new RiverMemoSlotBackend(db, {
      riverSearchFn: async () => [
        { diaryId: 'D-kyoto', topologyScore: 0.8 },
        { diaryId: 'D-burnout', topologyScore: 0.7 },
      ],
    });
    const upgradedRouter = new AdaptiveRecallRouter(db, {
      tier1Backend: tier1,
      tier2Backend: tier2,
      upgradeDiaryThreshold: 2, // 触发自动升维至 Tier 2
    });
    assert.equal(upgradedRouter.selectBackend().tier, 2);
    const t2Res = await upgradedRouter.search({
      peerId: 'user',
      allowedVisibilities: [VISIBILITY.PRIVATE_USER],
      now: fakeNow,
      limit: 5,
    });
    assert.equal(t2Res.tier, 2);
    assert.equal(t2Res.candidates[0].diary.id, 'D-kyoto');
    assert.ok(t2Res.candidates[0].finalScore > t2Res.candidates[0].baseRelevance);
  } finally {
    db.close();
  }
});
