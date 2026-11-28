/**
 * 召回阶段 1：前置防线（沉默门控 + 语境补全 + 多主体 Peer 隐私防火墙）
 * 严格遵循 ARCHITECTURE.md §6.2
 */

import { VISIBILITY } from '../contracts/types.mjs';
import { tokenizeHybrid } from '../providers/embedding-provider.mjs';

// 0ms 纯寒暄/低熵应答/局部指令快筛正则（允许自然中文语气词尾缀）
const SILENCE_GREETING_RE =
  /^(早安|早啊|早上好|午安|晚安|睡啦|睡了|拜拜|再见|好的|好哒|好滴|行|可以|嗯+|哦+|哈哈+|嘿嘿+|笑死|收到|明白|了解|知道了|ok|okay|yes|no|thx|thanks|谢谢|辛苦了|贴贴|抱抱|摸摸|去洗澡了|去吃饭了|回来了|在吗|干嘛呢)[呀啊哦啦嘛呐咯呢哒哟吧~～!！?？。.\s]*$/i;

const SILENCE_LOCAL_CMD_RE =
  /^(继续|接着来|下一步|跑一下测试|运行测试|保存|提交|重写一遍|简化一下|再看看|同意|批准|可以开工)[!！?？。.\s]*$/i;

// 历史回指/记忆唤醒信号（命中任一词即打破沉默门控，强制允许检索）
const BACKREF_SIGNAL_RE =
  /(上次|之前|以前|去年|上个月|那次|那天|老样子|老规矩|老地方|后来呢|怎么样了|记得吗|还记得|提过|说过|约好|又开始|又犯了|像之前|那家|那个|那件|那个人|医生|复查|体检|急诊)/;

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function textMentionsName(lowerText, name) {
  const clean = String(name || '').trim().toLowerCase();
  if (clean.length < 2) return false;
  if (/^[a-z0-9_]+$/.test(clean)) {
    const re = new RegExp(`(?<![a-z0-9_])${escapeRegExp(clean)}(?![a-z0-9_])`, 'i');
    return re.test(lowerText);
  }
  return lowerText.includes(clean);
}

/**
 * 联系人正式名/昵称 + 动态黑话词表（Living Lexicon）统一查询扩展：
 * 1. 联系人别名：命中正式名或任意昵称（如「糖糖」）→ 双向补全对方全部称呼（如「Candy」）；
 * 2. 动态黑话词表：命中黑话/新梗（如「高压千金」「小皮鞋」）→ 展开关联锚点词（如「Anthropic算力负债」「可露丽」），
 *    命中特定锚点词时亦支持反向关联黑话，同时赋能本地 BM25 与外部 Embedding 向量化。
 */
export function expandTextWithAliases(text, aliasGroups = [], lexiconEntries = []) {
  const raw = String(text || '');
  const lower = raw.toLowerCase();
  const addedSet = new Set();
  const matchedNameSet = new Set();
  const matchedPeerIds = new Set();
  const matchedLexiconIds = new Set();

  // 1. 联系人正式名 <-> 昵称双向桥接
  for (const group of aliasGroups || []) {
    const names = Array.isArray(group?.names) ? group.names : [];
    if (names.length === 0) continue;
    const hit = names.some(n => textMentionsName(lower, n));
    if (!hit) continue;

    if (group.peerId) matchedPeerIds.add(group.peerId);
    for (const n of names) {
      const clean = String(n || '').trim();
      if (!clean) continue;
      matchedNameSet.add(clean);
      if (!textMentionsName(lower, clean)) {
        addedSet.add(clean);
      }
    }
  }

  // 2. 统一动态词表（Living Lexicon：联系人昵称 / User 昵称 / Agent 自身昵称 + 小圈子黑话/新梗）
  const matchedEntityIds = new Set();
  for (const entry of lexiconEntries || []) {
    const term = String(entry?.term || '').trim();
    const targets = Array.isArray(entry?.targets) ? entry.targets : [];
    if (term.length < 2 || targets.length === 0) continue;

    const hitForward = textMentionsName(lower, term);
    const hitReverse = !hitForward && targets.some(t => textMentionsName(lower, t));
    if (!hitForward && !hitReverse) continue;

    if (entry.id) matchedLexiconIds.add(entry.id);
    if (entry.kind === 'alias' && entry.entity_id) {
      matchedEntityIds.add(entry.entity_id);
      matchedPeerIds.add(entry.entity_id);
    }
    matchedNameSet.add(term);

    if (hitForward) {
      for (const t of targets) {
        const cleanT = String(t || '').trim();
        if (!cleanT) continue;
        matchedNameSet.add(cleanT);
        if (!textMentionsName(lower, cleanT)) {
          addedSet.add(cleanT);
        }
      }
    } else if (hitReverse) {
      if (!textMentionsName(lower, term)) {
        addedSet.add(term);
      }
      for (const t of targets) {
        const cleanT = String(t || '').trim();
        if (cleanT) matchedNameSet.add(cleanT);
      }
    }
  }

  // 同实体兄弟昵称传递（如「糖糖」->「Candy」后自动连带「小甜豆」；「小栖」->「林栖」后自动连带「栖栖」）
  if (matchedEntityIds.size > 0) {
    for (const entry of lexiconEntries || []) {
      if (entry.kind !== 'alias' || !matchedEntityIds.has(entry.entity_id)) continue;
      const term = String(entry.term || '').trim();
      if (term.length >= 2) {
        matchedNameSet.add(term);
        if (!textMentionsName(lower, term)) addedSet.add(term);
      }
      for (const t of entry.targets || []) {
        const cleanT = String(t || '').trim();
        if (cleanT.length >= 2) {
          matchedNameSet.add(cleanT);
          if (!textMentionsName(lower, cleanT)) addedSet.add(cleanT);
        }
      }
    }
  }

  const addedAliases = [...addedSet];
  const expandedText = addedAliases.length > 0 ? `${raw} ${addedAliases.join(' ')}`.trim() : raw;
  return {
    expandedText,
    addedAliases,
    matchedEntityNames: [...matchedNameSet],
    matchedPeerIds: [...matchedPeerIds],
    matchedLexiconIds: [...matchedLexiconIds],
  };
}

/**
 * 第一级沉默门控（0ms 确定性快筛）
 */
export function evaluateSilenceGate(
  userText,
  { hasPendingPrefetch = false, aliasGroups = [], lexiconEntries = [] } = {}
) {
  const clean = String(userText || '').trim();
  if (!clean) {
    return { silent: true, reason: 'empty_input', hasBackref: false };
  }

  const hasBackref = BACKREF_SIGNAL_RE.test(clean);
  if (hasBackref) {
    return { silent: false, reason: 'explicit_backref_signal', hasBackref: true };
  }

  // 若仅为纯 emoji/标点符号
  const stripped = clean.replace(/[\s\p{P}\p{S}]+/gu, '');
  if (!stripped) {
    return { silent: true, reason: 'punctuation_or_emoji_only', hasBackref: false };
  }

  if (SILENCE_GREETING_RE.test(clean)) {
    return { silent: true, reason: 'pure_greeting_or_filler', hasBackref: false };
  }

  if (SILENCE_LOCAL_CMD_RE.test(clean) && !hasPendingPrefetch) {
    return { silent: true, reason: 'local_execution_command', hasBackref: false };
  }

  const hasKnownEntity =
    (aliasGroups.length > 0 || lexiconEntries.length > 0) &&
    expandTextWithAliases(clean, aliasGroups, lexiconEntries).matchedEntityNames.length > 0;
  if (stripped.length <= 2 && !hasPendingPrefetch && !hasKnownEntity) {
    return { silent: true, reason: 'ultra_short_low_entropy', hasBackref: false };
  }

  return { silent: false, reason: 'passed_fast_gate', hasBackref: false };
}

/**
 * 检索意图补全（结合近 1~2 轮上下文消除省略指代 + 昵称/动态黑话词表双向扩展）
 */
export function buildEnrichedQuery(
  userText,
  recentMessages = [],
  hasBackref = false,
  { aliasGroups = [], lexiconEntries = [] } = {}
) {
  const cleanUser = String(userText || '').trim();
  const tailTurns = (recentMessages || [])
    .filter(m => (m.role === 'user' || m.role === 'assistant') && !m.isToolProcess)
    .slice(-4);

  const recentTexts = tailTurns.map(m => String(m.content || '').slice(0, 140)).filter(Boolean);

  // 当句较短或明确带回指词时，加大近两轮语境权重；否则以本句为主、辅以最近 1 轮背景
  let baseEnriched;
  if (hasBackref || cleanUser.length <= 14) {
    baseEnriched = [...recentTexts.slice(-2), cleanUser, cleanUser].join(' ');
  } else if (recentTexts.length > 0) {
    baseEnriched = `${recentTexts[recentTexts.length - 1].slice(0, 80)} ${cleanUser} ${cleanUser}`;
  } else {
    baseEnriched = cleanUser;
  }

  const aliasRes = expandTextWithAliases(baseEnriched, aliasGroups, lexiconEntries);
  // 命中昵称/黑话时同步扩展进查询文本：既直推本地 BM25，又把私人黑话拉回真实 Embedding 语义空间
  const enrichedText =
    aliasRes.addedAliases.length > 0
      ? `${baseEnriched} ${aliasRes.addedAliases.join(' ')} ${aliasRes.addedAliases.join(' ')}`
      : baseEnriched;

  const explicitTerms = [...new Set(tokenizeHybrid(enrichedText))];

  return {
    queryText: cleanUser,
    enrichedText,
    explicitTerms,
    addedAliases: aliasRes.addedAliases,
    matchedEntityNames: aliasRes.matchedEntityNames,
    matchedPeerIds: aliasRes.matchedPeerIds,
    matchedLexiconIds: aliasRes.matchedLexiconIds,
  };
}

/**
 * 记忆访问权限：AI 有权知道自己的一切经历与记忆，绝不上锁。
 * 保留函数签名以兼容接口契约，返回全量可见性集合。
 */
export function resolveAllowedVisibilities() {
  return [
    VISIBILITY.PRIVATE_USER,
    VISIBILITY.PEER_SCOPED,
    VISIBILITY.SHAREABLE,
    VISIBILITY.SELF,
  ];
}
