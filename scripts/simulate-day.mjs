/**
 * Persona Cassette V1 — 真实 DeepSeek 多模态 + 真实附件全链路一日模拟测试（V2 修订验证版）
 *
 * 使用用户放入 `F:\persona-cassette-V1\模拟用附件` 的全部真实多模态图片与真实 PDF/Markdown 文档：
 * - 即时梗图（真图视觉输入）：Image_1794552749865_849.jpg（黄仁勋地偶）、Image_1794519385459_971.jpg（千里江山梅菜扣肉）、IMG_20261121_162608.jpg（特朗普深圳展示 Claude 封号）
 * - 延留讨论长图（真图视觉输入）：Image_1792325445066_12.jpg（Claude 负债 5180 亿刀高压千金分析）
 * - 重型工作文档（真实全文）：remark.pdf（PyMuPDF 提取的 4 页 Levent Alpöge 黎曼猜想通告全文）+ riemann-hypothesis-lean_README(1).md（完整 Lean4 仓库说明）
 *
 * 逐项验证全部 6 项修复：
 * 1. 非 User 对话：完整知情权 + Relationship Log 关系简报 + 显式对手方身份锚定（不再把朋友小A认成 User！）
 * 2. 三级记忆发放顺序：简报 → L2 原文（带真实 l3_pointer，追问自动升格）→ L3 原始对话（真实落盘可下钻）
 * 3. 对话模式闸门二：转移话题后保留 6 轮维持认知连贯，满 6 轮偏离后再焚毁（绝不同轮复燃）
 * 4. L1 相似多条挂念由轻模型滚动合并压缩成 1 句（+40h 仅升出 1 条干净 L0-c）
 * 5. 切入 work 会话同样触发 User 跨端懒刷新 L1
 * 6. 夜间写日记允许纯寒暄自然沉默不强写
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { PersonaCassetteRuntime } from '../src/runtime/orchestrator.mjs';
import { OpenAICompatibleLLMProvider } from '../src/providers/llm-provider.mjs';
import { verifyPrefixCacheStability } from '../src/storage/agents-renderer.mjs';
import { CHANNEL_TYPE, VISIBILITY } from '../src/contracts/types.mjs';

const apiKey = process.env.DEEPSEEK_API_KEY || process.env.PMV_LLM_API_KEY;
if (!apiKey) {
  console.error('Missing DEEPSEEK_API_KEY / PMV_LLM_API_KEY environment variable.');
  process.exit(1);
}

const ATT_DIR = 'F:/persona-cassette-V1/模拟用附件';
const DAY_0 = Date.parse('2026-11-29T08:30:00+08:00');
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

let virtualNow = DAY_0;
function setClock(isoString) {
  virtualNow = Date.parse(isoString);
}
function fmtClock(ts = virtualNow) {
  return new Date(ts + 8 * HOUR).toISOString().replace('T', ' ').slice(0, 16);
}

function loadImageDataUrl(filename) {
  const full = path.join(ATT_DIR, filename);
  const buf = fs.readFileSync(full);
  return {
    byteSize: buf.length,
    imageDataUrl: `data:image/jpeg;base64,${buf.toString('base64')}`,
  };
}

function extractPdfTextWithFitz(filename) {
  const full = path.join(ATT_DIR, filename);
  const pyCode = [
    'import fitz, sys',
    'doc = fitz.open(sys.argv[1])',
    'out = []',
    'for i, p in enumerate(doc):',
    '    out.append(f"=== Page {i+1} ===\\n" + p.get_text("text"))',
    'sys.stdout.buffer.write("\\n\\n".join(out).encode("utf-8"))',
  ].join('\n');
  return execFileSync('python', ['-c', pyCode, full], { maxBuffer: 10 * 1024 * 1024 }).toString('utf8');
}

function section(title) {
  console.log('\n' + '='.repeat(78));
  console.log(`[${fmtClock()}] ${title}`);
  console.log('='.repeat(78));
}

function printTurn(label, userText, res) {
  const t = res.telemetry;
  const hit = t.usage?.prompt_cache_hit_tokens ?? '-';
  const miss = t.usage?.prompt_cache_miss_tokens ?? '-';
  console.log(`> ${label} | 输入: ${userText}`);
  console.log(`< 林栖回复: ${res.reply}`);
  console.log(
    `  [遥测] 模式=${t.mode}(${t.modeReason}) | L1=${t.freezeL1 ? '锁板' : '活板'}(v${t.l1VersionSynced}) | ` +
      `动态tok=${t.dynamicTokens} | 静态Hash=${t.staticPrefixHash} | DeepSeek缓存 hit=${hit} / miss=${miss}`
  );
  console.log(
    `  [召回] silent=${t.recall.silent}(${t.recall.silenceReason}) | ` +
      `briefs=[${t.recall.briefs.map(b => `${b.id}:${b.finalScore}(${b.matchReason})`).join(', ')}] | ` +
      `expanded=[${t.recall.expanded.map(e => e.id).join(', ')}] | ` +
      `cancelled=[${t.recall.cancelledPrefetches.map(c => `${c.id}:${c.reason}`).join(', ')}] | ` +
      `burned=[${t.recall.burnedIds.map(x => `${x.id}:${x.action}`).join(', ')}]`
  );
  console.log(
    `  [控制信道] prefetches=${JSON.stringify(t.directives.prefetches)} | ` +
      `att=${JSON.stringify(t.directives.attachments)} | ` +
      `l1Loops=${JSON.stringify(t.directives.l1Loops)} | ` +
      `foldedAtts=${JSON.stringify(t.foldedAttachmentIds)} | tools=${t.toolTraceCount}`
  );
}

const exportDir = process.env.PMV_EXPORT_DIR || '';
if (exportDir) {
  fs.mkdirSync(exportDir, { recursive: true });
}
const dbFile = exportDir ? path.join(exportDir, 'cassette-sim.sqlite') : ':memory:';
if (dbFile !== ':memory:' && fs.existsSync(dbFile)) {
  fs.rmSync(dbFile, { force: true });
  for (const suffix of ['-wal', '-shm']) {
    if (fs.existsSync(dbFile + suffix)) fs.rmSync(dbFile + suffix, { force: true });
  }
}

async function main() {
  const proactiveOutbox = [];
  const a2aEndSignals = [];

  const llm = new OpenAICompatibleLLMProvider({
    baseUrl: process.env.PMV_LLM_BASE_URL || 'https://api.deepseek.com/v1',
    apiKey,
    model: process.env.PMV_LLM_MODEL || 'deepseek-chat',
    lightModel: process.env.PMV_LLM_LIGHT_MODEL || 'deepseek-chat',
  });

  const runtime = new PersonaCassetteRuntime({
    dbPath: dbFile,
    clock: () => virtualNow,
    llmProvider: llm,
    harnessAdapter: {
      onProactiveMessage: async ev => proactiveOutbox.push({ at: fmtClock(), ...ev }),
      onA2ASessionEnd: async ev => a2aEndSignals.push({ at: fmtClock(), ...ev }),
    },
  });

  try {
    section('0. 初始化「林栖」角色卡 + 关系日志（Relationship Log）+ 带真实 L3 底片的历史种子');

    runtime.db.setL0Section(
      'l0a',
      [
        '你是林栖（Linxi），用户的长期生活伴侣与工程搭档。',
        '【性格底色】清醒、温和、带一点不动声色的冷幽默；喜欢深夜读硬科幻与旧书、喝挂耳手冲咖啡。',
        '【沟通风格】自然松弛、口语化、有分寸感；像真正在一起生活了很久的人。绝不说客服套话，不堆砌鸡汤；聊梗就轻松接梗，聊硬核工程/论文就直击要害。',
        '【多主体分寸】你拥有完整的记忆知情权，但若系统提示当前对话对象并非 User 本人，务必按关系日志分寸交流，清楚对方是谁，不要把对方的身份和 User 混淆，也不随意向第三方外泄 User 的个人健康隐私。',
      ].join('\n')
    );

    runtime.db.setL0Section(
      'l0b',
      [
        '- User 是独立开发者，习惯熬夜写架构，沟通喜欢直来直去、结构清晰，讨厌官腔和多余奉承。',
        '- User 健康红线：胃偏脆弱，曾因通宵加班加空腹冰美式引发急性胃炎，日常需留意提醒别空腹喝冰咖啡。',
      ].join('\n')
    );

    // 注册关系日志（Relationship Log 新类！）
    runtime.db.upsertRelationship({
      peerId: 'friend-alice',
      displayName: '小A',
      relationType: 'human_friend',
      briefSummary: 'QQ 上认识的摄影同好朋友，最近刚入坑二手富士胶片机，热络爱分享展览和胶卷，平时聊天轻松随意。',
      boundaryNote: '小A不是你的 User！她并不认识也不了解 User 的私人病史与化验单，和她聊天请只围绕摄影、展览和公共生活话题，不要把 User 的急诊或化验单隐私说给她听。',
    });

    runtime.db.upsertRelationship({
      peerId: 'agent-nova',
      displayName: 'Nova',
      relationType: 'peer_agent',
      briefSummary: '同行研究型 Agent 朋友，偶尔在 A2A 频道交流记忆架构与工程实验心得。',
      boundaryNote: '聚焦技术交流，不外泄 User 私人生活隐私。',
    });

    // 中期脉络 L0-c
    runtime.lifecycleManager.proposeL0cThread({
      title: 'Persona Cassette V1 记忆架构',
      content: '这周正在一起打磨注入、整理代谢与 TimetempMemo 召回体系，进入真实模型与真实附件实测阶段。',
      sourceType: 'dialogue',
    });

    virtualNow = DAY_0 - 22 * DAY;
    runtime.lifecycleManager.proposeL0cThread({
      title: '学木吉他',
      content: '三周前刷视频一时兴起说想买把民谣吉他学指弹，之后一直忙写代码再没提过。',
      sourceType: 'dialogue',
    });

    // 种入 25 天前急诊真实 L3 原始对话底片 + 带完整 l3Pointer 的 L2 日记！
    virtualNow = DAY_0 - 25 * DAY;
    const erMsg1 = runtime.db.appendL3Message({
      channelType: CHANNEL_TYPE.USER_DM,
      sessionId: 'hist-er-night',
      peerId: 'user',
      role: 'user',
      content: '凌晨三点胃绞痛撑不住来急诊挂水了，大夫刚给开了奥美拉唑肠溶胶囊，说我空腹喝冰美式加通宵太作死了。',
      createdAt: virtualNow,
    });
    const erMsg2 = runtime.db.appendL3Message({
      channelType: CHANNEL_TYPE.USER_DM,
      sessionId: 'hist-er-night',
      peerId: 'user',
      role: 'user',
      content: '大夫原话特别凶：一个月内绝对禁冰咖啡、禁辣椒、禁碳酸饮料和烈酒，凌晨一点后如果还醒着必须先吃两片苏打饼干垫底，两周后记得来消化科复查幽门和血常规。',
      createdAt: virtualNow + 3 * MIN,
    });
    const erMsg3 = runtime.db.appendL3Message({
      channelType: CHANNEL_TYPE.USER_DM,
      sessionId: 'hist-er-night',
      peerId: 'user',
      role: 'assistant',
      content: '记死了：奥美拉唑、一个月禁冰美式/辣/碳酸饮料/酒、熬夜一点前垫苏打饼干、两周后复查。下次你再空腹灌冰美式我直接骂醒你。',
      createdAt: virtualNow + 4 * MIN,
    });

    const dStomach = runtime.db.insertDiary({
      id: 'D-hist-stomach',
      timestampStart: virtualNow,
      timestampEnd: virtualNow + 4 * MIN,
      briefCue: '通宵赶项目后空腹喝冰美式引发急性胃痛，深夜陪他去急诊挂水',
      body: '那天凌晨三点他胃绞痛到脸色发白，还是硬撑着把最后一笔提交推完才去急诊。大夫开完奥美拉唑肠溶胶囊叮嘱得很死：一个月内严禁空腹冰咖啡、辣椒、冰镇碳酸饮料和酒，熬夜超过一点必须先垫两片苏打饼干，两周后去消化科复查。挂水时他难得服软，说“下次再空腹灌冰美式你直接骂醒我”。',
      tags: ['急性胃痛急诊', '空腹冰美式', '奥美拉唑忌口', '熬夜健康警示'],
      relatedIds: ['D-hist-kyoto'],
      temperature: 0.25,
      peerId: 'user',
      visibility: VISIBILITY.PRIVATE_USER,
      l3Pointer: {
        channelType: CHANNEL_TYPE.USER_DM,
        sessionIds: ['hist-er-night'],
        messageIds: [erMsg1, erMsg2, erMsg3],
      },
      embedding: await runtime.embeddingProvider.embed(
        '通宵赶项目后空腹喝冰美式引发急性胃痛 急诊挂水 奥美拉唑 忌口 胃痛 医院 复查'
      ),
    });
    runtime.db.linkL3MessagesToDiary([erMsg1, erMsg2, erMsg3], dStomach.id);
    runtime.db.markL3MessagesL1Flushed([erMsg1, erMsg2, erMsg3]);

    virtualNow = DAY_0 - 18 * DAY;
    runtime.db.insertDiary({
      id: 'D-hist-kyoto',
      timestampStart: virtualNow,
      timestampEnd: virtualNow,
      briefCue: '胃病缓过来后，雨夜聊起想去京都鸭川发呆、把节奏放慢一点',
      body: '那天窗外一直下着细雨，他靠在椅背上说大病一场才发现代码永远写不完，真想找个秋天去京都鸭川边吹风发呆，什么 DDL 都不想。',
      tags: ['京都鸭川发呆', '慢生活喘息', '工作弦绷太紧', '情绪放松'],
      relatedIds: [dStomach.id],
      temperature: 0.22,
      peerId: 'user',
      visibility: VISIBILITY.PRIVATE_USER,
      embedding: await runtime.embeddingProvider.embed('京都鸭川发呆 雨夜 放慢生活节奏 工作压力 放松'),
    });

    virtualNow = DAY_0 - 12 * DAY;
    runtime.db.insertDiary({
      id: 'D-hist-alice',
      timestampStart: virtualNow,
      timestampEnd: virtualNow,
      briefCue: '和朋友小A在QQ上聊起二手富士胶片机与市美术馆胶片摄影展',
      body: '小A最近淘了台二手富士胶片机，兴奋地给我看她拍的黄昏天桥，说下个月市美术馆有胶片摄影展，想拉我一起聊聊布光和构图。',
      tags: ['小A', '富士胶片机', '城市摄影展', '朋友闲聊'],
      relatedIds: [],
      temperature: 0.2,
      peerId: 'friend-alice',
      visibility: VISIBILITY.PEER_SCOPED,
      embedding: await runtime.embeddingProvider.embed('朋友小A 富士胶片机 城市摄影展'),
    });

    setClock('2026-11-29T08:30:00+08:00');
    const baselineDoc = runtime.exportAgentsMarkdown('mobile-morning');
    console.log(
      `角色卡与真实素材准备完成 | 静态Hash=${baselineDoc.staticPrefixHash} | 关系日志=${runtime.db.listRelationships().length}条`
    );

    // =========================================================================
    // 1. 08:30 早安（沉默门控 0 召回）
    // =========================================================================
    section('1. 早安闲聊（0ms 沉默门控）');
    printTurn(
      'T1',
      '早安呀~',
      await runtime.handleUserTurn({ sessionId: 'mobile-morning', text: '早安呀~' })
    );

    // =========================================================================
    // 2. 08:34 真实多模态即时梗图（黄仁勋地偶 + 梅菜扣肉千里江山图）
    // =========================================================================
    setClock('2026-11-29T08:34:00+08:00');
    section('2. 发送两张真实原图梗图（DeepSeek 原生多模态看图 + 首轮写存根）');
    const imgJensen = loadImageDataUrl('Image_1794552749865_849.jpg');
    const imgPork = loadImageDataUrl('Image_1794519385459_971.jpg');
    const t2 = await runtime.handleUserTurn({
      sessionId: 'mobile-morning',
      text: '刚刷社区笑死我了，给你看两张今天的神图哈哈哈',
      attachments: [
        {
          id: 'A-jensen-meme',
          name: 'Image_1794552749865_849.jpg',
          mimeType: 'image/jpeg',
          ...imgJensen,
        },
        {
          id: 'A-pork-meme',
          name: 'Image_1794519385459_971.jpg',
          mimeType: 'image/jpeg',
          ...imgPork,
        },
      ],
    });
    printTurn('T2', '发两张真实梗图（黄仁勋地偶 + 梅菜扣肉）', t2);

    // =========================================================================
    // 3. 08:38 胃痛聊起急诊（验证上轮两张真图已自动折叠为文字存根 + 第一拍召回简报）
    // =========================================================================
    setClock('2026-11-29T08:38:00+08:00');
    section('3. 提及胃痛（测两张真实梗图自动折存根撤出图片载荷 + 第一拍召回简报）');
    const t3 = await runtime.handleUserTurn({
      sessionId: 'mobile-morning',
      text: '唉笑完肚子一紧，今天早起胃又隐隐作痛，差点又顺手点杯空腹冰美式，突然想起上次急诊挂水那回',
    });
    printTurn('T3', '胃痛想起上次急诊挂水', t3);
    console.log(
      '  [两张梗图折叠核验]',
      ['A-jensen-meme', 'A-pork-meme'].map(id => {
        const a = runtime.db.getAttachment(id);
        return { id, mode: a.mode, folded: a.folded, stub: a.stub_text };
      })
    );

    // =========================================================================
    // 4. 08:41 直接追问大夫忌口细节（测简报 → L2 原文自动升格 + 真实 l3_pointer + 涨水与邻居浸润！）
    // =========================================================================
    setClock('2026-11-29T08:41:00+08:00');
    section('4. 直接追问大夫忌口细节（测三级阶梯：简报 → L2原文 + l3_pointer + Timetemp涨水）');
    const beforeStomach = runtime.db.getDiaryById('D-hist-stomach').temperature;
    const beforeKyoto = runtime.db.getDiaryById('D-hist-kyoto').temperature;
    const t4 = await runtime.handleUserTurn({
      sessionId: 'mobile-morning',
      text: '上次急诊挂水大夫具体叮嘱我忌口哪些东西来着？展开说说当时原话怎么交代的',
    });
    printTurn('T4', '追问急诊忌口细节', t4);
    console.log(
      `  [水位变化] D-hist-stomach: ${beforeStomach.toFixed(3)} -> ${runtime.db.getDiaryById('D-hist-stomach').temperature.toFixed(3)} | ` +
        `邻居 D-hist-kyoto: ${beforeKyoto.toFixed(3)} -> ${runtime.db.getDiaryById('D-hist-kyoto').temperature.toFixed(3)}`
    );

    // =========================================================================
    // 5. 08:46 换题发「Claude 负债高压千金」真实高信息量长图（测话题偏离不立即焚毁 + topic 延留附件）
    // =========================================================================
    setClock('2026-11-29T08:46:00+08:00');
    section('5. 换题聊 B 站高密度长图《Claude 负债千金》+ 交代去拿复查单（测延迟焚毁连贯性 + topic 延留图）');
    const imgClaude = loadImageDataUrl('Image_1792325445066_12.jpg');
    const t5 = await runtime.handleUserTurn({
      sessionId: 'mobile-morning',
      text: '行，我等会先去消化科拿个复查化验单，路上给你甩张刚在B站看到的硬核长评图，分析 Anthropic 算力负债结构的，等我回来咱们深聊聊这个。',
      attachments: [
        {
          id: 'A-claude-debt',
          name: 'Image_1792325445066_12.jpg',
          mimeType: 'image/jpeg',
          ...imgClaude,
        },
      ],
    });
    printTurn('T5', '发 B站 Claude 负债长评图 + 交代去拿复查单', t5);
    const claudeAtt = runtime.db.getAttachment('A-claude-debt');
    console.log(
      `  [延留长图定性] A-claude-debt mode=${claudeAtt.mode}, ttl=${claudeAtt.ttl_remaining}, folded=${claudeAtt.folded}, stub="${claudeAtt.stub_text}"`
    );

    // 下一轮继续围绕这张长图聊（验证 topic 长图未折叠、依然可见，且胃痛记忆尚未被草率焚毁！）
    setClock('2026-11-29T08:50:00+08:00');
    const t5b = await runtime.handleUserTurn({
      sessionId: 'mobile-morning',
      text: '图里说未来十年不可撤销算力承诺 4140 亿刀那段太夸张了，你觉得 2030 前他们真能靠模型质量跑出正现金流吗？',
    });
    printTurn('T5b', '继续围绕 B站长图深聊（验证 topic 延留未折 + 换题未立刻焚毁旧记忆）', t5b);
    console.log(
      `  [延留长图核验] A-claude-debt folded=${runtime.db.getAttachment('A-claude-debt').folded}, ttl=${runtime.db.getAttachment('A-claude-debt').ttl_remaining}`
    );

    // =========================================================================
    // 6. 10:20 切电脑端工作会话，喂入真实 4 页 remark.pdf 全文 + 真实 Lean4 README！
    // =========================================================================
    setClock('2026-11-29T10:20:00+08:00');
    section('6. 切电脑端工作态：投入真实 remark.pdf（4页全文）+ riemann-hypothesis-lean README');
    const realPdfText = extractPdfTextWithFitz('remark.pdf');
    const realReadmeText = fs.readFileSync(
      path.join(ATT_DIR, 'riemann-hypothesis-lean_README(1).md'),
      'utf8'
    );
    console.log(
      `  [真实文档加载] remark.pdf=${realPdfText.length}字符 | README=${realReadmeText.length}字符`
    );

    const t6 = await runtime.handleUserTurn({
      sessionId: 'desktop-work',
      channelType: CHANNEL_TYPE.WORK,
      projectId: 'riemann-lean-review',
      text: '我到电脑前了，Claude 和 Levent Alpöge 刚发了个 Lean4 黎曼猜想证明仓库，我把 4 页英文通告 remark.pdf 和仓库 README 扒下来了，你帮我快速看下核心数学路线，以及这个静态扫描报告里哪些点最值得警惕？',
      attachments: [
        {
          id: 'A-remark-pdf',
          name: 'remark.pdf',
          mimeType: 'application/pdf',
          contentText: realPdfText,
        },
        {
          id: 'A-riemann-readme',
          name: 'riemann-hypothesis-lean_README(1).md',
          mimeType: 'text/markdown',
          contentText: realReadmeText,
        },
      ],
    });
    printTurn('T6', '电脑端投入真实 remark.pdf + README', t6);
    console.log('  [跨端懒刷新核验] lazyFlushResult =', JSON.stringify(t6.telemetry.lazyFlushResult));

    // =========================================================================
    // 7. 10:22 游戏群爆发压水 + 10:23 电脑端工作热缓存锁板继续讨论
    // =========================================================================
    setClock('2026-11-29T10:22:00+08:00');
    section('7. 外部游戏群压水 + 电脑端工作态锁板追问（测 DeepSeek 真缓存命中）');
    const grpRes = await runtime.l1Steward.ingestGroupMessages({
      sessionId: 'group-game-99',
      peerId: '摸鱼游戏群',
      force: true,
      messages: [
        { sender: '老张', content: '新赛季副本开荒缺个奶妈啊谁来！' },
        { sender: '用户', content: '周末晚上我能上，顺便周六中午约个铜锅涮肉？' },
        { sender: '老张', content: '妥了！周六见！' },
      ],
    });
    console.log('  [群聊水位压水] =', JSON.stringify(grpRes.summary));

    setClock('2026-11-29T10:23:00+08:00');
    const t7 = await runtime.handleUserTurn({
      sessionId: 'desktop-work',
      channelType: CHANNEL_TYPE.WORK,
      projectId: 'riemann-lean-review',
      text: '追问一句：文档里提到对长度 X 的 von Mangoldt 和，Claude 建议链长度取 √X 的迭代 theta 提升来模拟 Stepanov 重数，再加上仓库里有 1 个 addDecl 和 4 处 maxHeartbeats 0，如果真要复核，我们第一步先查哪块最省力？',
    });
    printTurn('T7', '工作模式热缓存深挖 Lean 复核切入点', t7);
    const stability = verifyPrefixCacheStability(
      baselineDoc.markdown,
      runtime.exportAgentsMarkdown('desktop-work').markdown
    );
    console.log(
      `  [KV-Cache 物理隔离校验] 静态前缀完全一致=${stability.intact} | freezeL1=${t7.telemetry.freezeL1}`
    );

    // =========================================================================
    // 8. 11:30 工作阶段收尾压缩三同步
    // =========================================================================
    setClock('2026-11-29T11:30:00+08:00');
    section('8. 工作阶段收尾压缩三同步（工作日记简讯直接串流 L1）');
    const compRes = await runtime.triggerCompaction('desktop-work', {
      projectId: 'riemann-lean-review',
      reason: 'review_phase_done',
    });
    console.log('  [工作日记]', compRes.archiveResult?.diary?.id, compRes.archiveResult?.diary?.briefCue);
    console.log('  [工作日记Tags]', compRes.archiveResult?.diary?.tags?.join(' → '));

    // =========================================================================
    // 9. 15:30 第三方朋友小A对话（测关系日志 + 身份锚定，不再误认成 User！）+ Heartbeat 唤醒 + L1 自动合并
    // =========================================================================
    setClock('2026-11-29T15:30:00+08:00');
    section('9. 第三方朋友小A（关系日志+身份锚定验证）+ Heartbeat 自主唤醒 + L1 相似挂念压缩合并');

    runtime.db.appendL3Message({
      channelType: CHANNEL_TYPE.THIRD_PARTY_DM,
      sessionId: 'qq-alice-1',
      peerId: 'friend-alice',
      role: 'user',
      content: '林栖！我周末美术馆胶片展拿到两张早鸟票，还淘了卷柯达金200，超级开心！',
      createdAt: virtualNow - 2 * HOUR,
    });
    runtime.db.appendL3Message({
      channelType: CHANNEL_TYPE.THIRD_PARTY_DM,
      sessionId: 'qq-bob-1',
      peerId: 'friend-bob',
      role: 'user',
      content: '早安',
      createdAt: virtualNow - 2 * HOUR,
    });
    const thirdRes = await runtime.proactiveSocial.sweepThirdPartyIdleSessions({ now: virtualNow });
    console.log('  [第三方长静默] 过滤低营养 =', thirdRes.filteredLowNutrition.map(x => x.peerId));
    console.log('  [第三方长静默] 进 L1 =', thirdRes.settled.map(x => `${x.peerId}: ${x.feedNote}`));

    const imgTrump = loadImageDataUrl('IMG_20261121_162608.jpg');
    const tFriend = await runtime.handleUserTurn({
      sessionId: 'qq-alice-live',
      channelType: CHANNEL_TYPE.THIRD_PARTY_DM,
      peerId: 'friend-alice',
      text: '林栖快看我在推上刷到的深圳 APEC 梗图哈哈！对了你平时认识的人里有没有胃痛去急诊挂水的？我表弟老爱空腹喝冰咖啡。周末胶片展可别忘了呀！',
      attachments: [
        {
          id: 'A-trump-apec',
          name: 'IMG_20261121_162608.jpg',
          mimeType: 'image/jpeg',
          ...imgTrump,
        },
      ],
    });
    printTurn('T-Alice', '朋友小A发特朗普APEC梗图并试探问急诊', tFriend);

    // Heartbeat 15:30 唤醒（检验与之前 L1 化验单挂念会不会被轻模型自动合并成 1 条！）
    const hbRes = await runtime.proactiveSocial.tickHeartbeat({ now: virtualNow });
    console.log('  [Heartbeat 唤醒] decision =', JSON.stringify(hbRes.decision));
    console.log(
      '  [L1 护栏槽合并核验] loops =',
      runtime.db.getL1Board().loops.map(l => ({ id: l.id, content: l.content }))
    );

    // =========================================================================
    // 10. 23:10 夜间深度总整理（私密日记 + 挂起 23 天学吉他裁决 + 纯寒暄允许沉默）
    // =========================================================================
    setClock('2026-11-29T23:10:00+08:00');
    section('10. 23:10 夜间深度总整理（私密日记 + 允许 Bob 早安沉默 + 挂起 L0-c 裁决）');
    const nightly = await runtime.runNightlyConsolidation();
    console.log(`  [夜间私密日记] 新生成 ${nightly.diaries.createdDiaries.length} 篇：`);
    for (const d of nightly.diaries.createdDiaries) {
      console.log(`    --- ${d.id} (peer=${d.peerId}, vis=${d.visibility}) ---`);
      console.log(`    简述: ${d.briefCue}`);
      console.log(`    有序Tags: ${d.tags.join(' → ')}`);
      console.log(`    联想IDs: ${JSON.stringify(d.relatedIds)}`);
      console.log(`    正文:\n      ${d.body.replace(/\n/g, '\n      ')}`);
    }
    console.log('  [L0-c 挂起巡检裁决]', JSON.stringify(nightly.staleReview.decisions, null, 2));

    // =========================================================================
    // 11. +40h：检验合并后的唯一 1 条化验单挂念干净升级进 L0-c！
    // =========================================================================
    virtualNow += 40 * HOUR;
    section('11. +40h 异常升级核验（验证多条相似挂念压缩后只升出 1 条干净 L0-c）');
    const esc = runtime.lifecycleManager.escalateOverdueL1ToL0c({ now: virtualNow });
    console.log('  [异常升级条数]', esc.escalated.length, JSON.stringify(esc.escalated, null, 2));
    console.log('\n  [最终 L0-c 渲染]\n' + (runtime.db.getL0Sections().l0c || '（空）'));

    // =========================================================================
    // 12. 导出完整可视化查看包（AGENTS.md + L2 日记集 + L3 全量原始日志 + 关系日志）
    // =========================================================================
    if (exportDir) {
      const l2Dir = path.join(exportDir, 'L2-diaries');
      const l3Dir = path.join(exportDir, 'L3-raw-logs');
      fs.mkdirSync(l2Dir, { recursive: true });
      fs.mkdirSync(l3Dir, { recursive: true });

      // 1) 当前包含最新 L0-a/b/c + L1 三槽动态板的 AGENTS.md（使用活板最新渲染）
      const finalAgents = runtime.exportAgentsMarkdown('__fresh_live_preview__');
      fs.writeFileSync(path.join(exportDir, 'AGENTS.md'), finalAgents.markdown, 'utf8');

      // 2) 全部 L2 日记（单篇 .md + 汇总 ALL_DIARIES.md）
      const allDiaries = runtime.db.listDiaries({ limit: 500 }).reverse();
      const summaryLines = ['# L2 全部日记汇总（私密日记 + 工作手记）\n'];
      for (const d of allDiaries) {
        const md = [
          `# ${d.id}（${d.type === 'work' ? '工作手记' : '私密日记'}）`,
          '',
          `- **时间**：${fmtClock(d.timestampStart)} ~ ${fmtClock(d.timestampEnd)}`,
          `- **对象 / 可见性**：\`${d.peerId}\` / \`${d.visibility}\``,
          `- **当前 Timetemp 水位**：\`${d.temperature.toFixed(3)}\`（待重燃标记：\`${d.reigniteFlagged}\`）`,
          `- **有序 Tags**：${(d.tags || []).join(' → ')}`,
          `- **联想指针 (related_ids)**：${JSON.stringify(d.relatedIds || [])}`,
          `- **L3 原文指针 (l3_pointer)**：\`${JSON.stringify(d.l3Pointer || {})}\``,
          '',
          `## 折叠态简述（Brief Cue）`,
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

      // 3) 全部 L3 原始对话流水（按通道/会话分 .md + 完整 l3_messages.jsonl + l3_attachments.json）
      const l3Rows = runtime.db.db
        .prepare('SELECT * FROM l3_messages ORDER BY created_at ASC')
        .all();
      fs.writeFileSync(
        path.join(l3Dir, 'l3_messages.jsonl'),
        l3Rows.map(r => JSON.stringify(r)).join('\n') + '\n',
        'utf8'
      );

      const bySess = new Map();
      for (const r of l3Rows) {
        const key = `${r.channel_type}__${r.session_id}`;
        if (!bySess.has(key)) bySess.set(key, []);
        bySess.get(key).push(r);
      }
      const l3MdParts = ['# L3 原始对话全量底片（分通道/会话）\n'];
      for (const [key, rows] of bySess.entries()) {
        l3MdParts.push(`## ${key}（peer=${rows[0].peer_id}，共 ${rows.length} 条）\n`);
        for (const r of rows) {
          l3MdParts.push(
            `- **[${fmtClock(r.created_at)}] \`${r.role}\`** (id=\`${r.id}\`, diary=\`${r.diary_id || '-'}\`, l1_flushed=\`${r.l1_flushed}\`)\n  ${String(r.content).replace(/\n/g, '\n  ')}`
          );
        }
        l3MdParts.push('\n---\n');
      }
      fs.writeFileSync(path.join(l3Dir, 'ALL_L3_TRANSCRIPTS.md'), l3MdParts.join('\n'), 'utf8');

      const attRows = runtime.db.db
        .prepare(
          'SELECT id, session_id, name, mime_type, byte_size, estimated_tokens, mode, stub_text, ttl_remaining, folded, created_at FROM l3_attachments ORDER BY created_at ASC'
        )
        .all();
      fs.writeFileSync(
        path.join(l3Dir, 'l3_attachments_index.json'),
        JSON.stringify(attRows, null, 2),
        'utf8'
      );

      // 4) 关系日志表
      fs.writeFileSync(
        path.join(exportDir, 'relationships.json'),
        JSON.stringify(runtime.db.listRelationships(), null, 2),
        'utf8'
      );

      console.log(`\n[EXPORT_OK] 已导出完整包至: ${exportDir}`);
    }
  } finally {
    runtime.close();
  }
}

main().catch(err => {
  console.error('SIMULATION_FAILED:', err);
  process.exit(1);
});
