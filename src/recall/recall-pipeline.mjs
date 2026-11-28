/**
 * 召回工程三段式总控（ARCHITECTURE.md §6）
 *
 * 完整执行流：
 * 0. 对话模式闸门二代谢（上一轮展开详版 1 轮即焚；旧简报换题或满 2 轮焚毁）
 * 1. 两拍异步预约核验（上一轮 [prefetch:ID]：话题延续 → 兑现 body + 真唤醒升温；换题 → 静默作废）
 * 2. 阶段 1 前置防线（沉默门控 + 近轮语境补全 + Peer 隐私视野）
 * 3. 阶段 2 可插拔内核检索（Tier 1 TimetempMemo / Tier 2 RiverMemo+Timetemp）
 * 4. 阶段 3 后置收口（硬底线 + 闸门一去重账本 + L0-c/L1 防撞车过滤）→ 输出 1~3 条极简 brief_cue
 */

import { CONTEXT_MODE, DEFAULT_CONFIG } from '../contracts/types.mjs';
import { SessionMemoryLedger } from '../injection/memory-ledger.mjs';
import { cosineSimilarity, tokenizeHybrid } from '../providers/embedding-provider.mjs';
import {
  buildEnrichedQuery,
  evaluateSilenceGate,
  expandTextWithAliases,
  resolveAllowedVisibilities,
} from './silence-gate.mjs';
import { applyTimetempWarmthFeedback } from './timetemp-memo.mjs';
import { buildBM25Index } from './bm25.mjs';

function computeTextOverlapScore(textA, textB) {
  const tokA = new Set(tokenizeHybrid(textA));
  const tokB = new Set(tokenizeHybrid(textB));
  if (tokA.size === 0 || tokB.size === 0) return 0;
  let common = 0;
  for (const t of tokA) {
    if (tokB.has(t)) common++;
  }
  return common / Math.min(tokA.size, tokB.size);
}

export class RecallPipeline {
  constructor(db, { recallRouter, embeddingProvider, config = {} }) {
    this.db = db;
    this.recallRouter = recallRouter;
    this.embeddingProvider = embeddingProvider;
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * 为新到来的人类输入执行全套召回与双闸门代谢
   */
  async executeForTurn({ session, userText, mode, now = Date.now() }) {
    const cfg = this.config;
    const ledger = new SessionMemoryLedger(session.ledger);
    const turnIndex = (session.activeMessages || []).length;
    const burnedIds = [];
    const cancelledPrefetches = [];
    const expanded = [];
    const briefs = [];

    // 1. 准备统一动态词表（Living Lexicon：联系人昵称 + User/自身昵称 + 小圈子黑话，按当前圈子优先消歧）
    const cleanInput = String(userText || '').trim();
    const lexiconEntries =
      typeof this.db.getEffectiveLexiconEntries === 'function'
        ? this.db.getEffectiveLexiconEntries({ currentScope: session.peerId || 'user' })
        : [];
    // 若底层自定义 DB 未实现 lexicon，平滑回退旧版 aliasGroups
    const aliasGroups =
      typeof this.db.getEffectiveLexiconEntries !== 'function' &&
      typeof this.db.getAllEntityAliasGroups === 'function'
        ? this.db.getAllEntityAliasGroups()
        : [];
    const expandedInput = cleanInput
      ? expandTextWithAliases(cleanInput, aliasGroups, lexiconEntries).expandedText
      : '';
    const useDenseVector = Boolean(this.embeddingProvider?.isRealSemantic);
    const rawInputVector =
      expandedInput && useDenseVector ? await this.embeddingProvider.embed(expandedInput) : [];

    // === 步骤 0：对话模式闸门二（延迟焚毁：话题离开 5~10 轮后才焚毁，保留认知连贯）===
    // 工作模式保留所有已准入的简报与详版作判据，不触发焚毁
    ledger.tickTurn();
    const justBurnedThisTurn = new Set();
    if (mode === CONTEXT_MODE.CHAT) {
      const offTopicLimit = cfg.chatBriefOffTopicBurnTurns ?? 6;
      const fullDowngradeLimit = cfg.chatFullDowngradeTurns ?? 2;

      for (const item of ledger.listPresent()) {
        const diary = this.db.getDiaryById(item.id);
        const stillOnTopic = diary
          ? this._isTopicContinuing(expandedInput || cleanInput, rawInputVector, diary)
          : false;

        if (stillOnTopic) {
          ledger.touchOnTopic(item.id, turnIndex);
        } else {
          ledger.incrementOffTopic(item.id);
        }

        const offTurns = ledger.entries[item.id]?.offTopicTurns || 0;

        // 话题持续偏离超过冷存窗口（默认 6 轮）→ 彻底焚毁释放注意力
        if (offTurns >= offTopicLimit) {
          ledger.burnAll(item.id);
          justBurnedThisTurn.add(item.id);
          burnedIds.push({ id: item.id, action: `burn_after_${offTurns}_offtopic_turns` });
          continue;
        }

        // 详版 body：展开后存活超过 fullDowngradeLimit 轮（默认 2 轮）且未继续深挖时，先折叠回简报态保持连贯
        if (item.state === 'full' && item.fullSurvivedTurns >= fullDowngradeLimit) {
          ledger.burnFull(item.id, { keepBrief: true });
          burnedIds.push({ id: item.id, action: 'downgrade_full_to_brief' });
        }
      }
    }

    // === 步骤 1：两拍异步预约核验 + 当轮追问自动升格（简报 -> L2 原文 -> L3 原文阶梯）===
    const pendingPrefetches = Array.isArray(session.pendingPrefetch)
      ? [...session.pendingPrefetch]
      : [];
    const expandedIds = [];

    // 1a. 响应上一轮主模型预约的 [prefetch: ID]
    for (const diaryId of pendingPrefetches) {
      const diary = this.db.getDiaryById(diaryId);
      if (!diary) {
        cancelledPrefetches.push({ id: diaryId, reason: 'not_found' });
        continue;
      }
      if (!ledger.canInjectFull(diaryId)) {
        cancelledPrefetches.push({ id: diaryId, reason: 'already_full_in_context' });
        continue;
      }
      const continuing = this._isTopicContinuing(expandedInput || cleanInput, rawInputVector, diary, {
        recentMessages: session.activeMessages,
      });
      if (!continuing) {
        cancelledPrefetches.push({ id: diaryId, reason: 'topic_shifted_cancelled' });
        continue;
      }

      expanded.push(diary);
      expandedIds.push(diary.id);
      ledger.markFull(diary.id, turnIndex, { briefText: diary.briefCue, tags: diary.tags });
    }

    // 1b. 当轮强追问自动升格：如果用户本句明确追问细节（如“具体叮嘱什么/展开说说”），
    // 且账本中已有高度匹配的 brief 尚未升格为 full，直接本轮升格递上 L2 原文（含 L3 指针），零工具停顿！
    const hasExplicitDetailAsk =
      /(展开说说|具体怎么|详细说说|具体叮嘱|怎么交代|哪几项|细节是|当时说的|原话是什么)/.test(cleanInput);
    if (hasExplicitDetailAsk) {
      const probeText = expandedInput || cleanInput;
      const briefItems = ledger
        .listPresent()
        .filter(item => item.state === 'brief' && !expandedIds.includes(item.id));
      const candidateDiaries = briefItems
        .map(item => this.db.getDiaryById(item.id))
        .filter(Boolean);

      if (candidateDiaries.length > 0) {
        // 优先复用 TimetempMemoBackend 已按 l2IndexVersion 缓存的 BM25 索引，零重复全表构建
        const bm25Idx =
          typeof this.recallRouter?.tier1?.getCachedBM25Index === 'function'
            ? this.recallRouter.tier1.getCachedBM25Index()
            : buildBM25Index(
                this.db.listDiaries({ limit: 500 }).map(d => {
                  const bridge =
                    typeof this.db.getPeerNameAndAliases === 'function'
                      ? this.db.getPeerNameAndAliases(d.peerId).join(' ')
                      : '';
                  return {
                    id: d.id,
                    highSignalText: `${d.briefCue} ${(d.tags || []).join(' ')} ${bridge}`,
                    bodyText: d.body || '',
                  };
                })
              );
        const probeTerms = [...new Set(tokenizeHybrid(probeText))];

        let bestDiary = null;
        let bestScore = 0;
        for (const diary of candidateDiaries) {
          const peerBridge =
            typeof this.db.getPeerNameAndAliases === 'function'
              ? this.db.getPeerNameAndAliases(diary.peerId).join(' ')
              : '';
          const lexOverlap = computeTextOverlapScore(
            probeText,
            `${diary.briefCue} ${peerBridge} ${(diary.tags || []).join(' ')} ${diary.body.slice(0, 120)}`
          );
          const bm25Score = bm25Idx.scoreDocument(diary.id, probeTerms).normalized;
          const vecSim =
            useDenseVector && diary.embedding && diary.embedding.length === rawInputVector.length
              ? Math.max(0, cosineSimilarity(rawInputVector, diary.embedding))
              : 0;

          if (lexOverlap >= 0.14 || bm25Score >= 0.25 || vecSim >= 0.25) {
            const combined = Math.max(bm25Score, vecSim, lexOverlap);
            if (combined > bestScore) {
              bestScore = combined;
              bestDiary = diary;
            }
          }
        }
        if (bestDiary) {
          expanded.push(bestDiary);
          expandedIds.push(bestDiary.id);
          ledger.markFull(bestDiary.id, turnIndex, {
            briefText: bestDiary.briefCue,
            tags: bestDiary.tags,
          });
        }
      }
    }

    // 清空已消费的待预约队列
    session.pendingPrefetch = [];

    // === 步骤 2：阶段 1 前置防线（沉默门控 + 语境补全 + 昵称/动态黑话词表扩展）===
    const gate = evaluateSilenceGate(cleanInput, {
      hasPendingPrefetch: pendingPrefetches.length > 0,
      aliasGroups,
      lexiconEntries,
    });
    let backendInfo = { backendName: 'skipped', tier: 0 };
    let rawCandidatesCount = 0;
    let aliasExpansions = [];
    let matchedLexiconIds = [];

    if (!gate.silent) {
      const enriched = buildEnrichedQuery(cleanInput, session.activeMessages || [], gate.hasBackref, {
        aliasGroups,
        lexiconEntries,
      });
      aliasExpansions = enriched.addedAliases || [];
      matchedLexiconIds = enriched.matchedLexiconIds || [];
      if (matchedLexiconIds.length > 0 && typeof this.db.touchLexiconEntries === 'function') {
        this.db.touchLexiconEntries(matchedLexiconIds);
      }

      const queryVector = useDenseVector ? await this.embeddingProvider.embed(enriched.enrichedText) : [];
      const allowedVisibilities = resolveAllowedVisibilities(session.peerId);

      // === 步骤 3：阶段 2 可插拔检索内核（默认纯本地 BM25；接真 Embedding API 自动混合）===
      const routeResult = await this.recallRouter.search({
        queryText: enriched.queryText,
        enrichedText: enriched.enrichedText,
        queryVector,
        explicitTerms: enriched.explicitTerms,
        addedAliases: enriched.addedAliases,
        matchedEntityNames: enriched.matchedEntityNames,
        matchedPeerIds: enriched.matchedPeerIds,
        useDenseVector,
        peerId: session.peerId,
        channelType: session.channelType,
        allowedVisibilities,
        now,
        limit: 10,
      });
      backendInfo = { backendName: routeResult.backendName, tier: routeResult.tier };
      rawCandidatesCount = routeResult.candidates.length;

      // === 步骤 4：阶段 3 后置收口（闸门一去重 + L0-c/L1 防撞车过滤）===
      const l1CoveredDiaryIds = this._collectTopLayerCoveredDiaryIds();
      const l1CombinedText = this._getTopLayerSummaryText();

      for (const cand of routeResult.candidates) {
        if (briefs.length >= cfg.recallMaxBriefs) break;
        const diary = cand.diary;

        // 防止同轮刚被焚毁的同一条记忆当场复燃
        if (justBurnedThisTurn.has(diary.id)) continue;

        // 闸门一去重：已在上下文中（brief 或 full）绝不重注
        if (!ledger.canInjectBrief(diary.id)) continue;

        // L0-c / L1 防撞车：已被 L1 直接串流覆盖或与今日 L1 高度重叠则跳过
        if (l1CoveredDiaryIds.has(diary.id)) continue;
        const overlapWithTop = computeTextOverlapScore(diary.briefCue, l1CombinedText);
        if (overlapWithTop >= 0.72) continue;

        briefs.push({
          ...diary,
          baseRelevance: cand.baseRelevance,
          temperature: cand.temperature,
          finalScore: cand.finalScore,
          matchReason: cand.matchReason,
          viaDiaryId: cand.viaDiaryId,
        });
        ledger.markBrief(diary.id, turnIndex, { briefText: diary.briefCue, tags: diary.tags });
      }
    }

    // === 步骤 5：温度反馈回写（仅真唤醒展开大升温 + 邻居浸润，简报浮现不升温）===
    const warmthReport = applyTimetempWarmthFeedback(this.db, {
      expandedIds,
      briefOnlyIds: briefs.map(b => b.id),
      now,
      config: cfg,
    });

    session.ledger = ledger.toJSON();

    return {
      silent: gate.silent && expanded.length === 0,
      silenceReason: gate.reason,
      backend: backendInfo,
      rawCandidatesCount,
      aliasExpansions,
      matchedLexiconIds,
      briefs,
      expanded,
      cancelledPrefetches,
      burnedIds,
      warmthReport,
      ledgerSnapshot: ledger.listPresent(),
    };
  }

  _isTopicContinuing(userText, userVector, diary, { recentMessages = [] } = {}) {
    if (!userText) return false;
    const trimmed = String(userText).trim();
    // 明确换题信号：直接判定话题已切换，立即撤销旧预约/开始偏离计数
    if (/(算了不聊|不聊这个|换个话题|不说这个|先不管这个|扯远了|不提这个)/.test(trimmed)) {
      return false;
    }
    // 纯短追问句（整句不带新实体，纯粹催促接着讲刚才的事）才无条件视为延续，避免长句里出现“继续/说说”误判
    if (/^(继续|接着说|展开|展开说说|详细说说|具体说说|然后呢|后来呢|具体呢|怎么说的|说说看)[!！?？。.\s]*$/.test(trimmed)) {
      return true;
    }
    const vecSim =
      userVector && userVector.length > 0 && diary.embedding && diary.embedding.length === userVector.length
        ? Math.max(0, cosineSimilarity(userVector, diary.embedding))
        : 0;
    const peerBridge =
      typeof this.db.getPeerNameAndAliases === 'function'
        ? this.db.getPeerNameAndAliases(diary.peerId).join(' ')
        : '';
    const diaryLex = `${diary.briefCue} ${peerBridge} ${(diary.tags || []).join(' ')}`;
    const lexOverlap = computeTextOverlapScore(trimmed, diaryLex);

    // 若本句极短（如“嗯对，就是那个”），结合上一轮助手刚刚回复的语境做轻量辅助
    let contextAssist = 0;
    if (trimmed.length <= 10 && recentMessages.length > 0) {
      const lastMsg = recentMessages[recentMessages.length - 1];
      contextAssist = computeTextOverlapScore(lastMsg?.content || '', diaryLex) * 0.45;
    }

    if (lexOverlap >= 0.2) return true;
    const combined =
      vecSim > 0
        ? Math.max(vecSim, vecSim * 0.65 + lexOverlap * 0.35 + contextAssist)
        : lexOverlap + contextAssist;
    return combined >= this.config.topicContinuationMinScore;
  }

  _collectTopLayerCoveredDiaryIds() {
    const ids = new Set();
    const l1 = this.db.getL1Board();
    for (const item of [...l1.feed, ...l1.loops]) {
      if (item.source_diary_id) ids.add(item.source_diary_id);
    }
    return ids;
  }

  _getTopLayerSummaryText() {
    const l1 = this.db.getL1Board();
    const l0 = this.db.getL0Sections();
    return [
      l1.stateText,
      ...l1.feed.map(i => i.content),
      ...l1.loops.map(i => i.content),
      l0.l0c,
    ]
      .filter(Boolean)
      .join(' ');
  }
}
