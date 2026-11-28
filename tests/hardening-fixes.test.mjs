import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PersonaCassetteRuntime } from '../src/runtime/orchestrator.mjs';
import { createCassetteHttpServer } from '../src/server/http-server.mjs';
import { parseAndStripControlChannel } from '../src/contracts/control-channel.mjs';
import { L1Steward } from '../src/consolidation/l1-steward.mjs';
import { RiverMemoSlotBackend } from '../src/recall/rivermemo-slot.mjs';
import { NoopBM25OnlyEmbeddingProvider } from '../src/providers/embedding-provider.mjs';
import { CHANNEL_TYPE, L1_SLOT, VISIBILITY } from '../src/contracts/types.mjs';

function rawHttpRequest(port, { method = 'GET', path = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('BUG-01: 工具调用循环第 2 步异常抛出时，inToolLoop 必须复位为 false，绝不锁死后续轮次', async () => {
  let stepCount = 0;
  const flakyLLM = {
    name: 'flaky-tool-llm',
    async complete({ role }) {
      if (role !== 'main') return { model: 'mock', text: '{}' };
      stepCount += 1;
      if (stepCount === 1) {
        return {
          model: 'mock',
          text: '',
          toolCalls: [{ id: 'tc-1', name: 'read_l3_raw', arguments: { query: '测试' } }],
        };
      }
      if (stepCount === 2) {
        throw new Error('API 500');
      }
      return { model: 'mock', text: '恢复正常啦！' };
    },
  };

  const runtime = new PersonaCassetteRuntime({ dbPath: ':memory:', llmProvider: flakyLLM });
  try {
    await assert.rejects(
      () => runtime.handleUserTurn({ sessionId: 's-tool-err', text: '帮我查一下记录' }),
      /API 500/
    );
    assert.equal(
      runtime.db.getSession('s-tool-err').inToolLoop,
      false,
      '工具循环异常退出后必须把 inToolLoop 复位为 false'
    );

    // 下一轮必须恢复正常，不命中 tool_loop_frozen
    const nextRes = await runtime.handleUserTurn({ sessionId: 's-tool-err', text: '现在恢复了吗？' });
    assert.equal(nextRes.reply, '恢复正常啦！');
    assert.notEqual(nextRes.telemetry.modeReason, 'tool_loop_frozen');
  } finally {
    runtime.close();
  }
});

test('BUG-02: 紧贴正文句末输出的内联游离控制指令必须完整剥离并正确解析', () => {
  const input = '好呀我记下了！[l1_loop: 今晚九点吃药] [prefetch: D-001]';
  const parsed = parseAndStripControlChannel(input);
  assert.equal(parsed.cleanText, '好呀我记下了！');
  assert.deepEqual(parsed.directives.l1Loops, ['今晚九点吃药']);
  assert.deepEqual(parsed.directives.prefetches, ['D-001']);

  // 验证普通方括号不被误伤，同时行尾 [lex: ...] 正常剥离解析
  const input2 = '这个[参考]写得不错！[lex: 小皮鞋 = 可露丽, 脆壳回软 | 烘焙黑话]';
  const parsed2 = parseAndStripControlChannel(input2);
  assert.equal(parsed2.cleanText, '这个[参考]写得不错！');
  assert.equal(parsed2.directives.lexiconUpdates.length, 1);
  assert.equal(parsed2.directives.lexiconUpdates[0].term, '小皮鞋');
});

test('BUG-03: HTTP 超大请求体返回 413 防 OOM + 静态目录前缀穿越返回 404', async () => {
  const runtime = new PersonaCassetteRuntime({ dbPath: ':memory:' });
  const server = createCassetteHttpServer(runtime, { maxBodyBytes: 128 });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    // 1. 超过 128 字节限制应返回 413
    const hugeBody = JSON.stringify({ sessionId: 's1', text: '超长内容'.repeat(60) });
    const res413 = await rawHttpRequest(port, {
      method: 'POST',
      path: '/api/chat',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(hugeBody),
      },
      body: hugeBody,
    });
    assert.equal(res413.status, 413);

    // 2. 同级前缀穿越（/../web2/secret.js）与编码穿越（/%2e%2e/package.json）均返回 404
    const resTrav1 = await rawHttpRequest(port, { method: 'GET', path: '/../web2/secret.js' });
    assert.equal(resTrav1.status, 404);
    const resTrav2 = await rawHttpRequest(port, { method: 'GET', path: '/%2e%2e/package.json' });
    assert.equal(resTrav2.status, 404);
  } finally {
    await new Promise(resolve => server.close(resolve));
    runtime.close();
  }
});

test('BUG-04: 虚拟时钟全链路一致（L1 相似合并 updated_at === fakeNow & HTTP /api/schedules 走 runtime.clock）', async () => {
  const fakeNow = 1_700_000_000_000;
  const runtime = new PersonaCassetteRuntime({
    dbPath: ':memory:',
    clock: () => fakeNow,
  });
  const server = createCassetteHttpServer(runtime);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const steward = new L1Steward(runtime.db);
    await steward.recordDirectNote({
      slot: L1_SLOT.LOOP,
      content: '用户昨晚去了急诊科，尚未回复平安消息',
      priority: 2,
    });
    await steward.recordDirectNote({
      slot: L1_SLOT.LOOP,
      content: '已主动问候急诊科情况，尚未回复平安消息',
      priority: 2,
    });

    const loops = runtime.db.getL1Board().loops;
    assert.equal(loops.length, 1);
    assert.equal(loops[0].updated_at, fakeNow, '合并后 L1 条目的 updated_at 必须严格使用虚拟时钟 fakeNow');

    // HTTP /api/schedules 缺省 dueAt 也必须使用 runtime.clock
    const schRes = await rawHttpRequest(port, {
      method: 'POST',
      path: '/api/schedules',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ purpose: '按虚拟时钟创建提醒' }),
    });
    assert.equal(schRes.status, 200);
    const parsed = JSON.parse(schRes.body);
    assert.equal(parsed.schedule.due_at, fakeNow);
  } finally {
    await new Promise(resolve => server.close(resolve));
    runtime.close();
  }
});

test('BUG-05: 完整知情权下，同圈 peerId 共同记忆在 TimetempMemo 与 RiverMemo 均获得亲和度优先排序', async () => {
  const fakeNow = 1_760_000_000_000;
  const runtime = new PersonaCassetteRuntime({
    dbPath: ':memory:',
    clock: () => fakeNow,
    embeddingProvider: new NoopBM25OnlyEmbeddingProvider(),
  });
  try {
    // 写入两篇正文、简报、Tags、温度完全相同的日记，仅 peerId 不同
    runtime.db.insertDiary({
      id: 'D-same-user',
      briefCue: '美术馆胶片摄影展与复古相机讨论',
      body: '聊了市美术馆胶片摄影展的布光与冲印风格。',
      tags: ['胶片摄影展', '美术馆'],
      temperature: 0.3,
      peerId: 'user',
      visibility: VISIBILITY.PRIVATE_USER,
      embedding: [],
    });
    runtime.db.insertDiary({
      id: 'D-same-alice',
      briefCue: '美术馆胶片摄影展与复古相机讨论',
      body: '聊了市美术馆胶片摄影展的布光与冲印风格。',
      tags: ['胶片摄影展', '美术馆'],
      temperature: 0.3,
      peerId: 'friend-alice',
      visibility: VISIBILITY.PEER_SCOPED,
      embedding: [],
    });

    // 1. TimetempMemo (Tier 1)：在 friend-alice 会话中查询，D-same-alice 必须排第 1，且 D-same-user 依然可见（不锁库）
    const sAlice = runtime.db.getOrCreateSession('f-affinity', {
      channelType: CHANNEL_TYPE.THIRD_PARTY_DM,
      peerId: 'friend-alice',
    });
    const res1 = await runtime.recallPipeline.executeForTurn({
      session: sAlice,
      userText: '这周末美术馆胶片摄影展好期待呀',
      mode: 'chat',
      now: fakeNow,
    });
    assert.equal(res1.briefs[0].id, 'D-same-alice', '同圈 peerId 共同记忆应排在第一位');
    assert.ok(res1.briefs.some(b => b.id === 'D-same-user'), 'AI 仍保留全部记忆知情权');
    assert.ok(res1.briefs[0].finalScore > res1.briefs[1].finalScore);

    // 2. RiverMemoSlotBackend (Tier 2)：相同拓扑分下同样优先当前 peerId
    const tier2 = new RiverMemoSlotBackend(runtime.db, {
      riverSearchFn: async () => [
        { diaryId: 'D-same-user', topologyScore: 0.7 },
        { diaryId: 'D-same-alice', topologyScore: 0.7 },
      ],
    });
    const t2Hits = await tier2.search({ peerId: 'friend-alice', now: fakeNow, limit: 5 });
    assert.equal(t2Hits[0].diary.id, 'D-same-alice');
    assert.ok(t2Hits[0].finalScore > t2Hits[1].finalScore);
  } finally {
    runtime.close();
  }
});

test('BUG-06: SQLite 事务原子回滚 + BM25 内存索引按 l2IndexVersion 缓存复用（连续两轮仅构建 1 次）', async () => {
  const runtime = new PersonaCassetteRuntime({
    dbPath: ':memory:',
    embeddingProvider: new NoopBM25OnlyEmbeddingProvider(),
  });
  try {
    // 1. 验证 db.transaction 异常回滚，绝不留半截脏数据
    assert.throws(() => {
      runtime.db.transaction(() => {
        runtime.db.appendL3Message({
          id: 'msg-rollback-test',
          sessionId: 'tx-s1',
          role: 'user',
          content: '应被回滚',
        });
        throw new Error('forced_tx_abort');
      });
    }, /forced_tx_abort/);
    assert.equal(runtime.db.readL3Slice({ messageIds: ['msg-rollback-test'] }).length, 0);

    // 2. 插入一篇日记，连续跑两轮召回查询且期间无新日记/词表写入 → BM25 仅构建 1 次！
    runtime.db.insertDiary({
      id: 'D-cache-bm25',
      briefCue: '京都鸭川雨夜散步聊慢生活',
      body: '那天在鸭川边走了很久。',
      tags: ['京都鸭川', '慢生活'],
      peerId: 'user',
      embedding: [],
    });

    assert.equal(runtime.tier1Backend.bm25BuildCount, 0);
    await runtime.handleUserTurn({ sessionId: 'bm25-s1', text: '又想起京都鸭川雨夜散步了' });
    assert.equal(runtime.tier1Backend.bm25BuildCount, 1);

    // 第二轮继续追问（即便触发 Step 1b 自动升格或主召回），版本未变应 100% 复用缓存索引
    await runtime.handleUserTurn({
      sessionId: 'bm25-s1',
      text: '展开说说京都鸭川那天具体聊了什么？',
    });
    assert.equal(runtime.tier1Backend.bm25BuildCount, 1, '无新增日记/词表时 BM25 索引应直接 O(1) 复用');

    // 新增词表触发 l2IndexVersion 递增 → 下一轮自动刷新索引
    runtime.db.upsertLexiconEntry({ term: '鸭川老地方', targets: ['京都鸭川'] });
    await runtime.handleUserTurn({ sessionId: 'bm25-s2', text: '想去鸭川老地方走走' });
    assert.equal(runtime.tier1Backend.bm25BuildCount, 2, '词表更新后应自动失效并重建 1 次索引');
  } finally {
    runtime.close();
  }
});

test('BUG-07: read_l3_raw 读取 3000 字折叠附件完整返回（支持分页）+ 纯图片折叠附件重新展开而非返回空串', async () => {
  const runtime = new PersonaCassetteRuntime({ dbPath: ':memory:' });
  try {
    // 1. 3000 字长文本折叠附件：默认 maxChars=4000 应完整读回，不再 800 字硬截断
    const longText = '黎曼猜想形式化验证记录。'.repeat(250); // 3000 字
    assert.equal(longText.length, 3000);
    runtime.db.insertAttachment({
      id: 'A-long-doc',
      sessionId: 's-att',
      name: 'riemann-notes.txt',
      mimeType: 'text/plain',
      contentText: longText,
      stubText: '3000字黎曼猜想笔记',
    });
    runtime.db.updateAttachment('A-long-doc', { folded: true });

    const fullRead = await runtime.toolRegistry.execute('read_l3_raw', { attachmentId: 'A-long-doc' });
    assert.equal(fullRead.ok, true);
    assert.ok(fullRead.output.includes(longText), '3000 字附件应完整读回全文而非被 800 字截断');

    // 验证 offset + maxChars 分页提示
    const page1 = await runtime.toolRegistry.execute('read_l3_raw', {
      attachmentId: 'A-long-doc',
      offset: 0,
      maxChars: 1000,
    });
    assert.ok(page1.output.includes('offset=1000'));
    const page2 = await runtime.toolRegistry.execute('read_l3_raw', {
      attachmentId: 'A-long-doc',
      offset: 1000,
      maxChars: 2000,
    });
    assert.ok(page2.output.includes('已读完'));

    // 2. 纯图片折叠附件（contentText 为空、有 imageDataUrl）：不再返回空白，并自动重新展开供下一轮看图
    runtime.db.insertAttachment({
      id: 'A-img-only',
      sessionId: 's-att',
      name: 'meme.jpg',
      mimeType: 'image/jpeg',
      contentText: '',
      imageDataUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
      stubText: '黄仁勋地偶梗图',
    });
    runtime.db.updateAttachment('A-img-only', { folded: true, ttlRemaining: 0 });

    const imgRead = await runtime.toolRegistry.execute('read_l3_raw', { attachmentId: 'A-img-only' });
    assert.equal(imgRead.ok, true);
    assert.ok(imgRead.output.includes('黄仁勋地偶梗图'), '纯图片附件应返回含存根与展开说明的非空回执');
    assert.ok(imgRead.output.includes('重新展开'));
    assert.equal(runtime.db.getAttachment('A-img-only').folded, false, '应重新展开挂载供下一轮看原图');
  } finally {
    runtime.close();
  }
});
