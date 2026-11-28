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

/**
 * 第一级沉默门控（0ms 确定性快筛）
 */
export function evaluateSilenceGate(userText, { hasPendingPrefetch = false } = {}) {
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

  if (stripped.length <= 2 && !hasPendingPrefetch) {
    return { silent: true, reason: 'ultra_short_low_entropy', hasBackref: false };
  }

  return { silent: false, reason: 'passed_fast_gate', hasBackref: false };
}

/**
 * 检索意图补全（结合近 1~2 轮上下文消除省略指代，提取显性词元与双焦点文本）
 */
export function buildEnrichedQuery(userText, recentMessages = [], hasBackref = false) {
  const cleanUser = String(userText || '').trim();
  const tailTurns = (recentMessages || [])
    .filter(m => (m.role === 'user' || m.role === 'assistant') && !m.isToolProcess)
    .slice(-4);

  const recentTexts = tailTurns.map(m => String(m.content || '').slice(0, 140)).filter(Boolean);

  // 当句较短或明确带回指词时，加大近两轮语境权重；否则以本句为主、辅以最近 1 轮背景
  let enrichedText;
  if (hasBackref || cleanUser.length <= 14) {
    enrichedText = [...recentTexts.slice(-2), cleanUser, cleanUser].join(' ');
  } else if (recentTexts.length > 0) {
    enrichedText = `${recentTexts[recentTexts.length - 1].slice(0, 80)} ${cleanUser} ${cleanUser}`;
  } else {
    enrichedText = cleanUser;
  }

  const explicitTerms = [...new Set(tokenizeHybrid(enrichedText))];

  return {
    queryText: cleanUser,
    enrichedText,
    explicitTerms,
  };
}

/**
 * 多主体 Peer 隐私防火墙（SQLite 硬过滤策略）
 * - 和 User 对话：开放 private_user + self + shareable（不含第三方未授权私密）
 * - 和第三方人类朋友 / 其他 Agent 对话：严格隔离 private_user，仅开放 peer_scoped(限当前peer) + shareable + self
 */
export function resolveAllowedVisibilities(peerId = 'user') {
  if (!peerId || peerId === 'user') {
    return [VISIBILITY.PRIVATE_USER, VISIBILITY.SELF, VISIBILITY.SHAREABLE];
  }
  return [VISIBILITY.PEER_SCOPED, VISIBILITY.SHAREABLE, VISIBILITY.SELF];
}
