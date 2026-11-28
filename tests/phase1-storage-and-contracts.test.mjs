import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryDatabase } from '../src/storage/database.mjs';
import {
  renderAgentsDocument,
  verifyPrefixCacheStability,
  STATIC_END_MARKER,
  DYNAMIC_BEGIN_MARKER,
} from '../src/storage/agents-renderer.mjs';
import { parseAndStripControlChannel } from '../src/contracts/control-channel.mjs';
import { L1_SLOT } from '../src/contracts/types.mjs';

test('Phase 1: AGENTS.md 物理隔离铁律 — L1 大幅变动时 L0 静态前缀 100% 字节级一致', () => {
  const db = new MemoryDatabase(':memory:');
  try {
    db.upsertL0cThread({
      title: '架构重构',
      content: '正在推进 Persona Cassette V1 记忆体系落地。',
      sourceType: 'dialogue',
    });

    const docBefore = renderAgentsDocument({
      l0: db.getL0Sections(),
      l1Board: db.getL1Board(),
    });

    // 多次大幅改写 L1 状态、流动近况、未决挂念
    db.bumpL1Version('刚忙完一轮架构设计，情绪很兴奋但有点困');
    db.addL1Item({ slot: L1_SLOT.FEED, content: '下午在游戏群热聊新版本并约了周末聚餐' });
    db.addL1Item({ slot: L1_SLOT.LOOP, content: '上午去医院取检查单尚未反馈结果', priority: 2 });

    const docAfter = renderAgentsDocument({
      l0: db.getL0Sections(),
      l1Board: db.getL1Board(),
    });

    // 校验静态前缀字节级完全一致
    const check = verifyPrefixCacheStability(docBefore.markdown, docAfter.markdown);
    assert.equal(check.intact, true);
    assert.equal(docBefore.staticPrefixHash, docAfter.staticPrefixHash);
    assert.notEqual(docBefore.dynamicHash, docAfter.dynamicHash);

    // 校验动态哈希与版本号绝对不在 STATIC_END_MARKER 之前出现，且 L0 静态区已彻底剥离 <pmv_ctrl> 等情景协议
    const staticPart = docAfter.markdown.slice(0, docAfter.markdown.indexOf(STATIC_END_MARKER));
    assert.equal(staticPart.includes('dynamic_sha256'), false);
    assert.equal(staticPart.includes('l1_v='), false);
    assert.equal(staticPart.includes('<pmv_ctrl>'), false);
    assert.equal(staticPart.includes('session_end'), false);
    assert.ok(docAfter.markdown.indexOf(STATIC_END_MARKER) < docAfter.markdown.indexOf(DYNAMIC_BEGIN_MARKER));

    // 校验 ${user} 全局变量注册、L0-b 首行「User是${user}」以及 L1-Protocol 分场景精准投放
    db.setUserName('阿远');
    const vars = db.getAllVars();

    const docUser = renderAgentsDocument({
      l0: db.getL0Sections(),
      l1Board: db.getL1Board(),
      vars,
      scenario: { channelType: 'user_dm', mode: 'chat', peerId: 'user' },
    });
    assert.ok(docUser.staticPrefix.includes('# 长期稳态（L0-b）\nUser是阿远'));
    assert.equal(docUser.staticPrefix.includes('${user}'), false);
    assert.equal(docUser.protocolSection.includes('session_end'), false);
    assert.equal(docUser.protocolSection.includes('不是阿远'), false);

    const docFriend = renderAgentsDocument({
      l0: db.getL0Sections(),
      l1Board: db.getL1Board(),
      vars,
      peerNameResolver: (id, opts) => db.resolvePeerDisplayName(id, opts),
      scenario: {
        channelType: 'third_party_dm',
        peerId: 'friend-alice',
        relationship: { display_name: '小A', brief_summary: 'QQ摄影朋友' },
      },
    });
    assert.ok(docFriend.protocolSection.includes('现在对面是人类「小A」，不是阿远。'));
    assert.equal(docFriend.protocolSection.includes('friend-alice'), false, '不应把底层 peer_id 暴露给模型');
    assert.equal(docFriend.protocolSection.includes('说漏嘴'), false, '不应替 User 说教隐私提醒');
    assert.equal(docFriend.protocolSection.includes('隐私'), false, '不应替 User 说教隐私提醒');
    assert.ok(docFriend.protocolSection.includes('[rel_update:'), '应允许她自行命名/更新关系印象');
    assert.equal(docFriend.protocolSection.includes('User'), false);
    assert.equal(docFriend.protocolSection.includes('session_end'), false);

    const docA2A = renderAgentsDocument({
      l0: db.getL0Sections(),
      l1Board: db.getL1Board(),
      vars,
      peerNameResolver: (id, opts) => db.resolvePeerDisplayName(id, opts),
      scenario: { channelType: 'a2a', peerId: 'agent-nova', isA2AInitiator: true },
    });
    assert.ok(docA2A.protocolSection.includes('现在对面是 Agent「一位尚未命名的同行 Agent」，不是阿远。'));
    assert.equal(docA2A.protocolSection.includes('agent-nova'), false, '未命名时不应直接暴露底层 peer_id');
    assert.equal(docA2A.protocolSection.includes('隐私'), false, '不应替 User 说教隐私提醒');
    assert.equal(docA2A.protocolSection.includes('User'), false);
    assert.ok(docA2A.protocolSection.includes('[session_end]'));
  } finally {
    db.close();
  }
});

test('Phase 1: 主模型零阻塞控制信道解析与彻底剥离', () => {
  const raw = [
    '哈哈看到你发的老黄梗图了，确实挺有意思！那段往事我记起来了，你接着说。',
    '<pmv_ctrl>',
    '[prefetch: D-001, D-002]',
    '[att:A1 mode=ephemeral stub="老黄复活节梗图"]',
    '[att:A2 mode=topic ttl=5 stub="体检报告关键指标"]',
    '[l1_loop: 今晚 9 点提醒吃药]',
    '[l0c_propose: title="控制作息" content="近期连续熬夜，持续留意睡眠节奏"]',
    '[peer_name: 小A]',
    '[rel_update: name="阿青" brief="爱拍胶片的朋友"]',
    '[session_end]',
    '</pmv_ctrl>',
  ].join('\n');

  const parsed = parseAndStripControlChannel(raw);
  assert.equal(parsed.cleanText.includes('<pmv_ctrl>'), false);
  assert.equal(parsed.cleanText.includes('prefetch'), false);
  assert.equal(parsed.cleanText, '哈哈看到你发的老黄梗图了，确实挺有意思！那段往事我记起来了，你接着说。');

  assert.deepEqual(parsed.directives.prefetches, ['D-001', 'D-002']);
  assert.equal(parsed.directives.attachments.length, 2);
  assert.equal(parsed.directives.attachments[0].mode, 'ephemeral');
  assert.equal(parsed.directives.attachments[1].mode, 'topic');
  assert.equal(parsed.directives.attachments[1].ttl, 5);
  assert.deepEqual(parsed.directives.l1Loops, ['今晚 9 点提醒吃药']);
  assert.equal(parsed.directives.l0cProposals[0].title, '控制作息');
  assert.equal(parsed.directives.relationshipUpdates.length, 2);
  assert.equal(parsed.directives.relationshipUpdates[0].displayName, '小A');
  assert.equal(parsed.directives.relationshipUpdates[1].displayName, '阿青');
  assert.equal(parsed.directives.relationshipUpdates[1].briefSummary, '爱拍胶片的朋友');
  assert.equal(parsed.directives.sessionEnd, true);
});
