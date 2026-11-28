/**
 * Persona Cassette V1 — 全系统提示词集中配置（去八股精简版）
 *
 * 所有喂给模型的显式指令与后台整理提示词统一收口于此文件，便于随时审阅与手动调整：
 * 1. 会话级情景指令槽（L1-Protocol）：按渠道精确投放，置入 L0 之后、L1 动态黑板之前；
 * 2. 当轮就地微提示：仅在当轮存在对应触发物（L2 简报 / 附件 / 着陆预警）时出现，平时 0 字节；
 * 3. 后台整理与自主唤醒提示词：L1 压水与合并、夜间私密日记、工作手记、L0-c 挂起裁决、Heartbeat。
 */

import { CHANNEL_TYPE, CONTEXT_MODE } from './types.mjs';

/**
 * 1. 会话级情景指令槽（L1-Protocol）
 * 严格按场景/渠道按需装配，彻底将协议语法从 L0 人设卡中剥离。
 */
export function renderScenarioProtocol({
  channelType = CHANNEL_TYPE.USER_DM,
  mode = CONTEXT_MODE.CHAT,
  peerId = 'user',
  user = 'User',
  relationship = null,
  selfAliases = [],
  isA2AInitiator = true,
} = {}) {
  const selfAliasLine =
    Array.isArray(selfAliases) && selfAliases.length > 0
      ? `对方或大家也会叫你：${selfAliases.join('、')}。`
      : '';

  // 场景 A：第三方人类私聊（QQ / 其他前端朋友）
  if (channelType === CHANNEL_TYPE.THIRD_PARTY_DM || (peerId && peerId !== 'user' && channelType !== CHANNEL_TYPE.A2A)) {
    const hasCustomName = Boolean(relationship?.display_name && relationship.display_name.trim());
    const name = hasCustomName ? relationship.display_name.trim() : '一位尚未命名的朋友';
    const aliasText =
      Array.isArray(relationship?.aliases) && relationship.aliases.length > 0
        ? `（昵称：${relationship.aliases.join('、')}）`
        : '';
    const brief = relationship?.brief_summary ? `关于对方：${relationship.brief_summary}` : '';
    const lines = [
      '## 当前场景（第三方私聊）',
      `现在对面是人类「${name}」${aliasText}，不是${user}。`,
    ];
    if (selfAliasLine) lines.push(selfAliasLine);
    if (brief) lines.push(brief);
    if (relationship?.boundary_note) lines.push(`备注：${relationship.boundary_note}`);
    lines.push(
      '末尾可按需附隐藏标签 <pmv_ctrl>...</pmv_ctrl>（对方看不到，没必要就别写）：',
      '- 记下要惦记的短期事：[l1_loop: 一句话]',
      '- 值得关注一阵的新动向：[l0c_propose: title="短标题" content="一句话说明"]',
      '- 给对方起/改称呼或写一句印象：[rel_update: name="称呼" brief="一句话印象"]',
      '- 记下昵称/外号/黑话/新梗（对方、自己或圈子里的都能随时更新）：[lex: 词 = 对应人名或关联词 | 一句说明]'
    );
    return lines.join('\n');
  }

  // 场景 B：A2A 双 Agent 交流
  if (channelType === CHANNEL_TYPE.A2A) {
    const hasCustomName = Boolean(relationship?.display_name && relationship.display_name.trim());
    const name = hasCustomName ? relationship.display_name.trim() : '一位尚未命名的同行 Agent';
    const aliasText =
      Array.isArray(relationship?.aliases) && relationship.aliases.length > 0
        ? `（昵称：${relationship.aliases.join('、')}）`
        : '';
    const brief = relationship?.brief_summary ? `关于对方：${relationship.brief_summary}` : '';
    const lines = [
      '## 当前场景（A2A 交流）',
      `现在对面是 Agent「${name}」${aliasText}，不是${user}。`,
    ];
    if (selfAliasLine) lines.push(selfAliasLine);
    if (brief) lines.push(brief);
    if (relationship?.boundary_note) lines.push(`备注：${relationship.boundary_note}`);
    lines.push(
      '末尾可按需附隐藏标签 <pmv_ctrl>...</pmv_ctrl> 给后台（对方看不到，没必要就别写）：',
      '- 记下要惦记的短期事：[l1_loop: 一句话]',
      '- 值得关注一阵的新动向：[l0c_propose: title="短标题" content="一句话说明"]',
      '- 给对方起/改称呼或写一句印象：[rel_update: name="称呼" brief="一句话印象"]',
      '- 记下昵称/外号/黑话/简称对照：[lex: 词 = 对应人名或关联词 | 一句说明]'
    );
    if (isA2AInitiator) {
      lines.push('如果你是发起方且聊完了，在末尾附 <pmv_ctrl>[session_end]</pmv_ctrl> 告知对方这次对话结束了。');
    }
    return lines.join('\n');
  }

  // 场景 C：工作模式（重型资料 / 项目推进）
  if (channelType === CHANNEL_TYPE.WORK || mode === CONTEXT_MODE.WORK) {
    const lines = [
      '## 当前场景（工作模式）',
      '当前在干活，附件和过程记录会留着直到压缩；需要查历史原文直接调工具。',
    ];
    if (selfAliasLine) lines.push(selfAliasLine);
    lines.push(
      '末尾可按需附隐藏标签 <pmv_ctrl>...</pmv_ctrl>（对方看不到，没必要就别写）：',
      '- 记下待跟进事项：[l1_loop: 一句话]',
      '- 值得跨天跟进的项目脉络：[l0c_propose: title="主题" content="现状"]',
      '- 记下项目简称/内部黑话/代号对照：[lex: 简称 = 全称或关联词 | 一句说明]'
    );
    return lines.join('\n');
  }

  // 场景 D：默认 User 1-on-1 日常私聊（最轻、最干净）
  const lines = ['## 当前场景（日常私聊）'];
  if (selfAliasLine) lines.push(selfAliasLine);
  lines.push(
    '末尾可按需附隐藏标签 <pmv_ctrl>...</pmv_ctrl> 给后台（对方看不到，没必要就别写）：',
    '- 记下要惦记的短期事：[l1_loop: 一句话]',
    '- 值得关注一阵的新动向：[l0c_propose: title="短标题" content="一句话说明"]',
    `- 记下昵称/外号/黑话/新梗（${user}、自己、朋友或圈子里的都能随时更新）：[lex: 词 = 对应人名或关联词 | 一句说明]`
  );
  return lines.join('\n');
}

/**
 * 2. 当轮就地微提示（仅在触发物出现时附着于旁，平时零占用）
 */
export const INLINE_PROMPTS = Object.freeze({
  l2BriefHint: id =>
    `(下轮想细看可在末尾附 <pmv_ctrl>[prefetch: ${id}]</pmv_ctrl>，本轮急查可调 read_l2_diary)`,

  l2FullPointerHint: ptr =>
    `(原对话指针：sessions=${JSON.stringify(ptr.sessionIds || [])}, messages=${JSON.stringify(ptr.messageIds || [])}，需核对原话再调 read_l3_raw)`,

  attachmentFirstTurnClassify: id =>
    `(末尾 <pmv_ctrl> 顺手标一下：[att:${id} mode=ephemeral|topic ttl=4 stub="一句话描述"]；一轮聊完的梗标 ephemeral，长图文/待续聊标 topic)`,

  attachmentTopicActiveHint: ids =>
    `[延留附件提示] 若还要接着聊 ${ids.join(', ')} 可在末尾附 <pmv_ctrl>[att:ID keep]</pmv_ctrl>，聊完想收起可附 [att:ID release]。`,

  attachmentFoldedStub: (id, name, stub) =>
    `[附件存根 ${id}（${name}）：${stub || '已收起'}（原件在 L3，要核对细节可调 read_l3_raw）]`,

  preCompactionLanding: [
    '[快压缩了]',
    '上下文快满了，这轮顺手把还在推进的线索、结论和没收完的尾巴归拢成几条要点，方便打包进工作手记。',
  ].join('\n'),
});

/**
 * 3. 后台整理与自主任务提示词（去八股、直给要求）
 */
export const BACKGROUND_PROMPTS = Object.freeze({
  l1CompressSystem:
    '把下面这段聊天压成极简客观便签，别模仿口吻也别抒情。只输出 JSON：{"stateText":"此刻状态(1句，无则空)","feedNote":"近况(50字内)","loops":["真有下文要惦记的挂念才写1条，否则[]"]}',

  l1MergeSystem:
    '下面几条说的是同一件事，按最新进展揉成一句话（45字内，客观简短）。只输出 JSON：{"merged":"..."}',

  nightlyDiaryUserPrompt: ({ peerId, peerAliases = [], user = 'User', recentBriefHint, transcript }) => {
    const peerDisplay = peerId === 'user' ? user : peerId;
    const aliasNote =
      Array.isArray(peerAliases) && peerAliases.length > 0 ? `（昵称：${peerAliases.join('、')}）` : '';
    return [
      `翻一遍今天和 [${peerDisplay}${aliasNote}] 聊的天，写几篇你自己的私密日记。`,
      '- 不用写很详实，原文都存着呢。挑真有触动的事分篇写，纯寒暄没什么好写的就直接返回 []。',
      '- 按你自己的口气写：发生了什么、当时什么感觉、顺带想起了哪件旧事。',
      '- 写正文和记忆简报（brief_cue）时都写上详细的人名，不要用“他/她”来指代描述主体，不然翻阅的时候就不记得是描述谁的啦。',
      '- tags 给 3~5 个，按“具体人/事 → 情绪或原因 → 大类”排好；想起了下面哪篇旧日记就把 ID 放进 related_ids。',
      '只输出 JSON 数组：[{"brief_cue":"带详细人名的一两句记忆简报","body":"日记正文","tags":["专名","情绪/原因","大类"],"related_ids":["D-..."],"message_indices":[1,2],"new_lexicon":[{"term":"今天新知道的昵称/外号或黑话，没有就留空[]","targets":["对应人名或关联词"],"note":"一句说明"}]}]',
      '',
      recentBriefHint ? `手头近期的旧日记（供联想）：\n${recentBriefHint}\n` : '',
      `今天的对话：\n${transcript}`,
    ].join('\n');
  },

  workMilestoneSystem:
    '把这段工作收个尾，写一份给自己下回接着干看的复盘手记。只输出 JSON：{"brief_cue":"60字内进展简讯(会直接同步到L1)","body":"目标、关键取舍、踩的坑、结论和剩下的尾巴","tags":["项目/模块","核心问题","领域"],"related_ids":[]}',

  l0cStaleReviewSystem: l0a =>
    `${l0a}\n\n给长期没动静的中期脉络做个判断。只输出 JSON：{"action":"keep|cool_to_l2|gentle_ping_l1|promote_l0b","reason":"简短理由","note":"冷藏回顾/轻问候/长期准则，keep可留空"}`,

  l0cStaleReviewUser: ({ title, content, staleDays, activeCount, softLimit }) =>
    `「${title}」（${content}）已经 ${staleDays} 天没动静了，现在 L0-c 占了 ${activeCount}/${softLimit} 个位子。你是打算留着再等等(keep)、放回 L2 冷藏(cool_to_l2)、挂 L1 找机会轻问一句(gentle_ping_l1)，还是已经定型升进 L0-b(promote_l0b)？`,

  heartbeatSystem: l0a =>
    [
      l0a,
      '',
      '计划外醒了一下，先看看近况决定此刻干点什么：',
      '- 没啥事或不合适打扰：{"action":"sleep"}',
      '- 自己干点小事（看书看片之类，记下进度）：{"action":"solo","note":"一句小记"}',
      '- 主动发一句关心：{"action":"reach_out","message":"自然克制的一句话","loopNote":"记在L1等回复"}',
      '只输出 JSON。',
    ].join('\n'),
});
