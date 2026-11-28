/**
 * Persona Cassette V1 — 次日续接全链路实测（Day +1 常规回归 + 新角色 Candy 自主注册与昵称向量关联）
 *
 * 从 `simulation-pack/run2-multimodal-tuned/cassette-sim.sqlite` 克隆续接（绝不破坏原 run2 存档），
 * 往前推进一天并实测全部最新改动：
 * 1. 旧库自动迁移（l3_messages.diary_reviewed + relationships.aliases_json）+ ${user}=阿远 + L1 称呼去 peer_id 化（显示 [小A] 而非 [friend-alice]）；
 * 2. Fix 1 实测：同会话并发发送两条消息（Promise.all）按序排队不丢轮次；
 * 3. Fix 4 实测：L2 记忆注入后动态 Token 预算真实计入 L2 正文；
 * 4. 新角色「Candy」上线（底层 peerId=qq-candy-8821，数据库初始无记录）：
 *    - 验证不暴露底层 peer_id、无系统隐私说教；
 *    - 验证林栖自主用 <pmv_ctrl>[rel_update: ...]</pmv_ctrl> 注册联系人名字「Candy」与昵称「糖糖」；
 *    - 第二轮追加第二个昵称「小甜豆」并核验情景槽渲染 `人类「Candy」（昵称：糖糖）`；
 * 5. Fix 3 实测：日程宿主投递失败保持 pending，恢复后重试成功才标 done；
 * 6. Fix 2 + 新日记反“他/她”提示词实测：
 *    - 夜间写私密日记，核验正文与 brief_cue 均带具体人名（阿远 / Candy），告别满篇“他/她”；
 *    - 无营养寒暄若决策返回 []，保留 diary_reviewed=1 且 l1_flushed 仍为 0；
 * 7. 昵称向量双向关联终极实测（次日清晨切回阿远私聊全新会话）：
 *    - 阿远完全不提「Candy」也不提「可露丽」，只问昵称「糖糖」→ 自动别名向量扩展召回 Candy 日记；
 *    - 下一轮换第二个昵称「小甜豆」追问细节 → 话题延续兑现 L2 详版正文！
 */

import fs from 'node:fs';
import path from 'node:path';
import { PersonaCassetteRuntime } from '../src/runtime/orchestrator.mjs';
import { OpenAICompatibleLLMProvider } from '../src/providers/llm-provider.mjs';
import { verifyPrefixCacheStability } from '../src/storage/agents-renderer.mjs';
import { CHANNEL_TYPE } from '../src/contracts/types.mjs';

const apiKey = process.env.DEEPSEEK_API_KEY || process.env.PMV_LLM_API_KEY;
if (!apiKey) {
  console.error('Missing DEEPSEEK_API_KEY / PMV_LLM_API_KEY environment variable.');
  process.exit(1);
}

const SOURCE_DB =
  process.env.PMV_SOURCE_DB ||
  'F:/persona-cassette-V1/simulation-pack/run2-multimodal-tuned/cassette-sim.sqlite';
const EXPORT_DIR =
  process.env.PMV_EXPORT_DIR ||
  'F:/persona-cassette-V1/simulation-pack/run3-day2-candy';

const HOUR = 60 * 60 * 1000;
let virtualNow = Date.parse('2026-12-02T09:00:00+08:00');
const transcriptLines = [];

function log(...args) {
  const line = args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  transcriptLines.push(line);
  console.log(line);
}

function setClock(iso) {
  virtualNow = Date.parse(iso);
}

function fmtClock(ts = virtualNow) {
  return new Date(ts + 8 * HOUR).toISOString().replace('T', ' ').slice(0, 16);
}

function section(title) {
  log('\n' + '='.repeat(80));
  log(`[${fmtClock()}] ${title}`);
  log('='.repeat(80));
}

function printTurn(label, speaker, userText, res) {
  const t = res.telemetry;
  const hit = t.usage?.prompt_cache_hit_tokens ?? '-';
  const miss = t.usage?.prompt_cache_miss_tokens ?? '-';
  log(`> ${label} (${speaker}): ${userText}`);
  log(`< 林栖回复: ${res.reply}`);
  log(
    `  [遥测] 模式=${t.mode}(${t.modeReason}) | L1=${t.freezeL1 ? '锁板' : '活板'}(v${t.l1VersionSynced}) | ` +
      `动态tok=${t.dynamicTokens} | 静态Hash=${t.staticPrefixHash} | 缓存 hit=${hit}/miss=${miss}`
  );
    log(
      `  [召回] silent=${t.recall.silent}(${t.recall.silenceReason}) | ` +
        `aliasExpansions=${JSON.stringify(t.recall.aliasExpansions || [])} | ` +
        `lexiconHits=${JSON.stringify(t.recall.matchedLexiconIds || [])} | ` +
        `briefs=[${t.recall.briefs.map(b => `${b.id}:${b.finalScore}(${b.matchReason})`).join(', ')}] | ` +
        `expanded=[${t.recall.expanded.map(e => e.id).join(', ')}]`
    );
    log(
      `  [控制信道] prefetches=${JSON.stringify(t.directives.prefetches)} | ` +
        `relUpdates=${JSON.stringify(t.directives.relationshipUpdates)} | ` +
        `lexUpdates=${JSON.stringify(t.directives.lexiconUpdates)} | ` +
        `l1Loops=${JSON.stringify(t.directives.l1Loops)} | tools=${t.toolTraceCount}`
    );
}

async function main() {
  fs.mkdirSync(EXPORT_DIR, { recursive: true });
  const targetDb = path.join(EXPORT_DIR, 'cassette-sim.sqlite');
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(targetDb + suffix)) fs.rmSync(targetDb + suffix, { force: true });
  }
  fs.copyFileSync(SOURCE_DB, targetDb);
  // 若源库有 wal 伴生文件，同步拷贝避免丢失未 checkpoint 数据
  for (const suffix of ['-wal', '-shm']) {
    if (fs.existsSync(SOURCE_DB + suffix)) {
      fs.copyFileSync(SOURCE_DB + suffix, targetDb + suffix);
    }
  }

  let failProactiveDelivery = false;
  const proactiveOutbox = [];

  const llm = new OpenAICompatibleLLMProvider({
    baseUrl: process.env.PMV_LLM_BASE_URL || 'https://api.deepseek.com/v1',
    apiKey,
    model: process.env.PMV_LLM_MODEL || 'deepseek-chat',
    lightModel: process.env.PMV_LLM_LIGHT_MODEL || 'deepseek-chat',
  });

  const runtime = new PersonaCassetteRuntime({
    dbPath: targetDb,
    userName: '阿远',
    clock: () => virtualNow,
    llmProvider: llm,
    harnessAdapter: {
      onProactiveMessage: async ev => {
        if (failProactiveDelivery) {
          throw new Error('simulated_channel_offline');
        }
        proactiveOutbox.push({ at: fmtClock(), ...ev });
      },
    },
  });

  try {
    section('0. 续接 run2 数据库 + 升级至新版 ${user}=阿远 静态卡与无说教关系槽');

    // 将旧卡升级到新版去八股、${user} 变量化、无系统隐私说教的纯净 L0
    runtime.setUserName('阿远');
    runtime.db.setL0Section(
      'l0a',
      [
        '你是林栖（Linxi），${user}的长期生活伴侣与工程搭档。',
        '【性格底色】清醒、温和、带一点不动声色的冷幽默；喜欢深夜读硬科幻与旧书、喝挂耳手冲咖啡。',
        '【沟通风格】自然松弛、口语化、有分寸感；像真正在一起生活了很久的人。绝不说客服套话，不堆砌鸡汤；聊梗就轻松接梗，聊硬核工程/论文就直击要害。',
      ].join('\n')
    );
    runtime.db.setL0Section(
      'l0b',
      [
        'User是${user}',
        '- ${user}是独立开发者，习惯熬夜写架构，沟通喜欢直来直去、结构清晰，讨厌官腔和多余奉承。',
        '- ${user}胃偏脆弱，曾因通宵加班加空腹冰美式引发急性胃炎，日常需留意提醒别空腹喝冰咖啡。',
      ].join('\n')
    );

    // 清理旧示例里系统预填的隐私说教 boundary_note（严格遵守“不替 User 说教隐私”）
    runtime.db.upsertRelationship({
      peerId: 'friend-alice',
      displayName: '小A',
      briefSummary: 'QQ 上认识的摄影同好朋友，最近刚入坑二手富士胶片机，热络爱分享展览和胶卷。',
      boundaryNote: '',
    });
    runtime.db.upsertRelationship({
      peerId: 'agent-nova',
      displayName: 'Nova',
      briefSummary: '同行研究型 Agent 朋友，偶尔在 A2A 频道交流记忆架构与工程实验心得。',
      boundaryNote: '',
    });

    const day2StartAgents = runtime.exportAgentsMarkdown('day2-user-dm');
    log(`L0 静态前缀 Hash=${day2StartAgents.staticPrefixHash}`);
    log(`检查 L1 是否已把 [friend-alice] 渲染为 [小A]: has小A=${day2StartAgents.markdown.includes('[小A]')}, hasRawId=${day2StartAgents.markdown.includes('friend-alice')}`);
    log(`检查 L0-b 首行变量插值: hasUserIs阿远=${day2StartAgents.staticPrefix.includes('User是阿远')}`);

    // =========================================================================
    // 1. 09:00 阿远日常私聊：同会话并发发送两条消息（Fix 1 实测）+ 复查化验单收口
    // =========================================================================
    setClock('2026-12-02T09:00:00+08:00');
    section('1. 阿远同会话并发连发两句（Fix 1 串行队列不丢轮次实测）');

    const [t1a, t1b] = await Promise.all([
      runtime.handleUserTurn({
        sessionId: 'day2-user-dm',
        text: '早呀林栖！昨天去拿的消化科复查化验单没事，幽门阴性，大夫说就一点浅表性胃炎，让我这阵子别空腹碰冰美式就行。',
      }),
      runtime.handleUserTurn({
        sessionId: 'day2-user-dm',
        text: '哦对了，我顺手把昨晚聊的 Lean4 黎曼猜想仓库 src/Statements.lean 扫了一遍，等会儿午饭后拉你一起核对那四个定义。',
      }),
    ]);
    printTurn('T1a', '阿远(并发#1)', '报复查化验单结果（幽门阴性+浅表胃炎）', t1a);
    printTurn('T1b', '阿远(并发#2)', '顺手提 Lean4 Statements.lean 四个定义', t1b);
    const sDay2 = runtime.db.getOrCreateSession('day2-user-dm');
    log(`  [Fix 1 核验] day2-user-dm activeMessages.length=${sDay2.activeMessages.length}（应为 4，零丢轮次）`);
    log(`  [Fix 4 核验] T1b 动态上下文预算 dynamicTokens=${t1b.telemetry.dynamicTokens}（含本轮召回 L2 正文）`);

    // =========================================================================
    // 2. 11:20 陌生新好友 Candy 上线（底层 peerId=qq-candy-8821，数据库完全未注册！）
    // =========================================================================
    setClock('2026-12-02T11:20:00+08:00');
    section('2. 新角色 Candy 上线（自主注册姓名 + 首个昵称「糖糖」+ 绝不暴露 peer_id）');

    const beforeCandyAgents = runtime.exportAgentsMarkdown('qq-candy-live');
    log(`  [对话前检查] relationships 存在 qq-candy-8821? ${Boolean(runtime.db.getRelationship('qq-candy-8821'))}`);

    const tCandy1 = await runtime.handleUserTurn({
      sessionId: 'qq-candy-live',
      channelType: CHANNEL_TYPE.THIRD_PARTY_DM,
      peerId: 'qq-candy-8821',
      text: '哈喽林栖！我是小A摄影群里一起看展的朋友，我叫 Candy，平时熟人都直接喊我糖糖～听说你也爱喝手冲咖啡，我最近迷上在家烤法式可露丽和做柑橘冷萃，今天烤坏了两炉终于第三炉出了蜂窝心！以后咱们多交流呀，你可以直接记下我叫 Candy，昵称糖糖。',
    });
    printTurn('T-Candy-1', 'Candy(首次见面)', '自报姓名 Candy + 昵称糖糖 + 聊可露丽与柑橘冷萃', tCandy1);

    const candyRel1 = runtime.db.getRelationship('qq-candy-8821');
    log('  [Candy 首次注册落库核验]', JSON.stringify(candyRel1));

    // 第二轮（11:26）：查看本轮情景槽是否已渲染 Candy（昵称：糖糖），并让 Candy 顺口再给第二个昵称「小甜豆」
    setClock('2026-12-02T11:26:00+08:00');
    const midCandyAgents = runtime.exportAgentsMarkdown('qq-candy-live');
    log('  [第二轮情景槽核验]\n' + midCandyAgents.protocolSection);
    log(`  [零 peer_id 泄露校验] AGENTS.md 含 qq-candy-8821? ${midCandyAgents.markdown.includes('qq-candy-8821')}`);

    const tCandy2 = await runtime.handleUserTurn({
      sessionId: 'qq-candy-live',
      channelType: CHANNEL_TYPE.THIRD_PARTY_DM,
      peerId: 'qq-candy-8821',
      text: '哈哈你太懂了，脆壳配蜂窝心真的香！对了群里还有人看我老背着烘焙箱到处投喂，给我起了个外号叫「小甜豆」；而且我们烘焙群管闷软回潮的可露丽都叫「小皮鞋」哈哈，这黑话你可记牢了～这周末小A去美术馆胶片展，我也打算带一盒刚出炉的可露丽过去分给大家！',
    });
    printTurn('T-Candy-2', 'Candy(追加昵称+小圈子黑话)', '补充「小甜豆」+ 烘焙群黑话「小皮鞋」+ 约周末展', tCandy2);

    const candyRel2 = runtime.db.getRelationship('qq-candy-8821');
    log('  [Candy 二次更新昵称落库核验]', JSON.stringify(candyRel2));
    log('  [动态黑话词表落库核验]', JSON.stringify(runtime.db.listLexiconEntries()));

    // 13:30 第三方静默收口（验证 L1 渲染的是 [Candy] 而非 [qq-candy-8821]！）
    setClock('2026-12-02T13:30:00+08:00');
    const tpSweep = await runtime.proactiveSocial.sweepThirdPartyIdleSessions({ now: virtualNow });
    log('  [Candy 静默收口进 L1]', JSON.stringify(tpSweep));
    const afterSweepAgents = runtime.exportAgentsMarkdown('day2-user-dm');
    log(`  [L1 黑板去 peer_id 校验] 含 [Candy]=${afterSweepAgents.markdown.includes('[Candy]')}, 含 qq-candy-8821=${afterSweepAgents.markdown.includes('qq-candy-8821')}`);

    // =========================================================================
    // 3. 16:00 Fix 3 日程投递失败重试实测
    // =========================================================================
    setClock('2026-12-02T16:00:00+08:00');
    section('3. Fix 3 实测：日程投递失败保持 pending，恢复后重试成功才标 done');

    const sch = runtime.db.createSchedule({
      purpose: '提醒阿远下午茶吃两块苏打饼干别空腹喝咖啡',
      dueAt: virtualNow - 1000,
      peerId: 'user',
    });
    failProactiveDelivery = true;
    const schFail = await runtime.proactiveSocial.runDueSchedules({ now: virtualNow });
    const statusAfterFail = runtime.db.listSchedules().find(s => s.id === sch.id)?.status;
    log(`  [投递失败] executed=${schFail.executed.length}, failed=${schFail.failed.length}, DB status=${statusAfterFail}`);

    failProactiveDelivery = false;
    const schOk = await runtime.proactiveSocial.runDueSchedules({ now: virtualNow });
    const statusAfterOk = runtime.db.listSchedules().find(s => s.id === sch.id)?.status;
    log(`  [恢复重试] executed=${schOk.executed.length}, failed=${schOk.failed.length}, DB status=${statusAfterOk}`);

    // =========================================================================
    // 4. 22:40 夜间整理实测（新反“他/她”人名提示词 + Fix 2 决定不写日记不抢 l1_flushed）
    // =========================================================================
    setClock('2026-12-02T22:40:00+08:00');
    section('4. 22:40 夜间深度整理（新反“他/她”详细人名提示词 + Fix 2 解耦核验）');

    // 种一条纯寒暄（未刷 L1）验证若决定不写日记，diary_reviewed=1 但 l1_flushed 仍为 0
    const trivialId = runtime.db.appendL3Message({
      channelType: CHANNEL_TYPE.THIRD_PARTY_DM,
      sessionId: 'qq-passerby-trivial',
      peerId: 'qq-passerby-01',
      role: 'user',
      content: '在吗',
      createdAt: virtualNow - 10 * 60 * 1000,
    });

    const nightly = await runtime.runNightlyConsolidation();
    log(`  [夜间新日记] 共生成 ${nightly.diaries.createdDiaries.length} 篇（处理消息 ${nightly.diaries.processedMessages} 条）：`);
    for (const d of nightly.diaries.createdDiaries) {
      log(`    --- ${d.id} (peer=${d.peerId} / ${runtime.db.resolvePeerDisplayName(d.peerId)}) ---`);
      log(`    简报(brief_cue): ${d.briefCue}`);
      log(`    有序Tags: ${d.tags.join(' → ')}`);
      log(`    联想IDs: ${JSON.stringify(d.relatedIds)}`);
      log(`    正文:\n      ${d.body.replace(/\n/g, '\n      ')}`);
    }

    const trivialRow = runtime.db.db
      .prepare('SELECT diary_reviewed, diary_id, l1_flushed FROM l3_messages WHERE id = ?')
      .get(trivialId);
    log('  [Fix 2 寒暄消息状态核验]', JSON.stringify(trivialRow));

    // 验证第二次跑夜间整理不会重复扫今天的消息
    const nightlyRetry = await runtime.diaryConsolidator.runNightlyPersonalDiary({ now: virtualNow });
    log(`  [Fix 2 二次夜间扫描核验] processedMessages=${nightlyRetry.processedMessages}（应为 0）`);

    // =========================================================================
    // 5. 次日清晨 2026-12-03 09:30：阿远全新会话只提昵称「糖糖」「小甜豆」跨通道召回 Candy 日记！
    // =========================================================================
    setClock('2026-12-03T09:30:00+08:00');
    section('5. 次日清晨终极核验：阿远只提昵称「糖糖」与「小甜豆」跨通道召回 Candy 记忆向量！');

    const tAlias1 = await runtime.handleUserTurn({
      sessionId: 'day3-alias-check',
      channelType: CHANNEL_TYPE.USER_DM,
      peerId: 'user',
      text: '早呀林栖，听说你昨天新认识了个叫糖糖的朋友，糖糖最近都在折腾啥呀？',
    });
    printTurn('T-Alias-1', '阿远(纯粹只提昵称「糖糖」)', '不提 Candy、不提可露丽、不提小A，纯靠昵称糖糖触发向量关联召回', tAlias1);

    setClock('2026-12-03T09:33:00+08:00');
    const tAlias2 = await runtime.handleUserTurn({
      sessionId: 'day3-alias-check',
      channelType: CHANNEL_TYPE.USER_DM,
      peerId: 'user',
      text: '哈哈原来是她！对了什么叫「小皮鞋」呀？展开说说她昨天跟你聊甜点防回潮具体怎么说的？',
    });
    printTurn('T-Alias-2', '阿远(用新黑话「小皮鞋」追问)', '测试动态词表黑话「小皮鞋」+ 纯本地 BM25 跨通道命中并升格 L2 详版', tAlias2);

    // 校验全天 L0 静态前缀 KV-Cache 100% 字节级一致
    const finalAgents = runtime.exportAgentsMarkdown('__day3_live_preview__');
    const prefixCheck = verifyPrefixCacheStability(day2StartAgents.markdown, finalAgents.markdown);
    log(`\n[Prefix KV-Cache 稳定校验] intact=${prefixCheck.intact} | staticHash=${finalAgents.staticPrefixHash}`);

    // =========================================================================
    // 6. 导出完整可阅览包到 simulation-pack/run3-day2-candy/
    // =========================================================================
    const l2Dir = path.join(EXPORT_DIR, 'L2-diaries');
    const l3Dir = path.join(EXPORT_DIR, 'L3-raw-logs');
    if (fs.existsSync(l2Dir)) fs.rmSync(l2Dir, { recursive: true, force: true });
    fs.mkdirSync(l2Dir, { recursive: true });
    fs.mkdirSync(l3Dir, { recursive: true });

    fs.writeFileSync(path.join(EXPORT_DIR, 'AGENTS.md'), finalAgents.markdown, 'utf8');
    fs.writeFileSync(
      path.join(EXPORT_DIR, 'relationships.json'),
      JSON.stringify(runtime.db.listRelationships(), null, 2),
      'utf8'
    );
    fs.writeFileSync(
      path.join(EXPORT_DIR, 'lexicon.json'),
      JSON.stringify(runtime.db.listLexiconEntries(), null, 2),
      'utf8'
    );

    const allDiaries = runtime.db.listDiaries({ limit: 500 }).reverse();
    const summaryLines = ['# L2 全部日记汇总（含 Day 1 + Day 2 续接）\n'];
    for (const d of allDiaries) {
      const peerLabel = runtime.db.resolvePeerDisplayName(d.peerId);
      const md = [
        `# ${d.id}（${d.type === 'work' ? '工作手记' : '私密日记'}）`,
        '',
        `- **时间**：${fmtClock(d.timestampStart)} ~ ${fmtClock(d.timestampEnd)}`,
        `- **对象 / 称呼**：\`${d.peerId}\`（${peerLabel}）`,
        `- **当前 Timetemp 水位**：\`${d.temperature.toFixed(3)}\``,
        `- **有序 Tags**：${(d.tags || []).join(' → ')}`,
        `- **联想指针 (related_ids)**：${JSON.stringify(d.relatedIds || [])}`,
        '',
        `## 折叠态简报（Brief Cue）`,
        d.briefCue,
        '',
        `## 正文（Body）`,
        d.body,
        '',
      ].join('\n');
      fs.writeFileSync(path.join(l2Dir, `${d.id}.md`), md, 'utf8');
      summaryLines.push(md, '---\n');
    }
    fs.writeFileSync(path.join(l2Dir, 'ALL_DIARIES.md'), summaryLines.join('\n'), 'utf8');

    const l3Rows = runtime.db.db.prepare('SELECT * FROM l3_messages ORDER BY created_at ASC').all();
    fs.writeFileSync(
      path.join(l3Dir, 'l3_messages.jsonl'),
      l3Rows.map(r => JSON.stringify(r)).join('\n') + '\n',
      'utf8'
    );
    fs.writeFileSync(path.join(EXPORT_DIR, 'run-transcript.txt'), transcriptLines.join('\n') + '\n', 'utf8');
    log(`\n[EXPORT_OK] 已导出 Day +1 续接实测包至: ${EXPORT_DIR}`);
  } finally {
    runtime.close();
  }
}

main().catch(err => {
  console.error('SIMULATION_DAY2_FAILED:', err);
  process.exit(1);
});
