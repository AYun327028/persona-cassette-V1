import test from 'node:test';
import assert from 'node:assert/strict';
import { PersonaCassetteRuntime } from '../src/runtime/orchestrator.mjs';
import { createCassetteHttpServer } from '../src/server/http-server.mjs';
import { verifyPrefixCacheStability } from '../src/storage/agents-renderer.mjs';
import { VISIBILITY } from '../src/contracts/types.mjs';

test('E2E: 后端 Orchestrator + HTTP API + 纯薄壳前端静态资源全链路闭环', async () => {
  const runtime = new PersonaCassetteRuntime({ dbPath: ':memory:' });
  const server = createCassetteHttpServer(runtime);

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. 静态极简前端页面与脚本正常提供
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    assert.ok((await htmlRes.text()).includes('Persona Cassette V1'));

    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.recallTier, 1);

    // 预置一篇历史 L2 私密日记供两拍异步召回演练
    const emb = await runtime.embeddingProvider.embed('京都鸭川淋雨散步与缓一口气');
    runtime.db.insertDiary({
      id: 'D-e2e-kyoto',
      briefCue: '去年秋天在京都鸭川淋雨散步时决定放慢生活节奏',
      body: '那天傍晚雨下得很细，我们在鸭川边走了很久，聊到工作累了就应该停下来喘口气。',
      tags: ['京都鸭川', '放慢节奏', '情绪舒缓'],
      peerId: 'user',
      visibility: VISIBILITY.PRIVATE_USER,
      embedding: emb,
    });

    // 记录初始 AGENTS.md 静态前缀
    const doc1 = await (await fetch(`${base}/api/agents-md?sessionId=main`)).json();

    // 2. 第一句发“早安” → 沉默门控 0 召回，干净回复无控制块泄露
    const r1 = await (
      await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: 'main', text: '早安' }),
      })
    ).json();
    assert.equal(r1.telemetry.recall.silent, true);
    assert.equal(r1.reply.includes('<pmv_ctrl>'), false);

    // 3. 第二句触及京都鸭川 → 第一拍推简报 + 主模型异步下发 [prefetch: D-e2e-kyoto]
    const r2 = await (
      await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: 'main', text: '外面下雨了，又想起京都鸭川散步那次' }),
      })
    ).json();
    assert.ok(r2.telemetry.recall.briefs.some(b => b.id === 'D-e2e-kyoto'));
    assert.ok(r2.telemetry.pendingPrefetchNextTurn.includes('D-e2e-kyoto'));
    assert.equal(r2.reply.includes('[prefetch'), false, '前端收到的回复绝不能残留控制指令');

    // 4. 第三句继续追问 → 第二拍兑现详版 body + Timetemp 升温
    const r3 = await (
      await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: 'main', text: '展开说说那天在京都鸭川的具体细节吧' }),
      })
    ).json();
    assert.ok(r3.telemetry.recall.expanded.some(e => e.id === 'D-e2e-kyoto'));

    // 5. 发一张即时梗图附件 → 首轮定性 ephemeral 并写存根，下一轮自动折叠
    const r4 = await (
      await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: 'main',
          text: '快看这张老黄复活节梗图',
          attachments: [
            { id: 'A-e2e-meme', name: '老黄复活节梗图.png', contentText: '老黄梗图描述' },
          ],
        }),
      })
    ).json();
    assert.equal(r4.telemetry.directives.attachments[0].mode, 'ephemeral');

    // 6. 触发一次后端硬查证工具调用 → 对话模式回合收口自动剥离工具过程，且上一轮梗图自动折叠！
    const r5 = await (
      await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: 'main', text: '帮我查一下原文记录' }),
      })
    ).json();
    assert.equal(r5.telemetry.toolTraceCount, 1);
    assert.equal(r5.telemetry.toolTraceRetainedInContext, false);
    assert.ok(r5.telemetry.foldedAttachmentIds.includes('A-e2e-meme'));

    // 7. 模拟群聊压水更新 L1，再检查 AGENTS.md 静态前缀 100% 未被破坏
    await fetch(`${base}/api/proactive/group`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        force: true,
        messages: [{ sender: '群友', content: '周末一起吃拉面开黑' }],
      }),
    });
    const doc2 = await (await fetch(`${base}/api/agents-md?sessionId=main`)).json();
    assert.equal(verifyPrefixCacheStability(doc1.markdown, doc2.markdown).intact, true);

    // 8. 触发夜间写私密日记与只读透视接口
    const nightly = await (
      await fetch(`${base}/api/consolidate/nightly`, { method: 'POST', body: '{}' })
    ).json();
    assert.equal(nightly.ok, true);
    assert.ok(nightly.diaries.createdDiaries.length >= 1);

    const inspect = await (await fetch(`${base}/api/inspect?sessionId=main`)).json();
    assert.ok(inspect.diaries.length >= 2);
    assert.equal(inspect.session.activeMessages.some(m => m.isToolProcess), false);
  } finally {
    await new Promise(resolve => server.close(resolve));
    runtime.close();
  }
});
