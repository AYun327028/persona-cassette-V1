/**
 * Tier 1 召回内核：TimetempMemo（轻量化白盒检索 + 跨时间温度/水位调制）
 *
 * 严格落实 ARCHITECTURE.md §6.3：
 * 1. 直达种子层：向量余弦相似度 + SQLite 有序 Tag 命中（带 IDF 枢纽惩罚 + 头部专名轻加权）
 * 2. 1 跳联想扩散：沿显式 related_ids 与低频高特异度共享 Tag 克制扩展 1 跳，路径完全白盒可解释
 * 3. Timetemp 时间温度（水位）：
 *    - 静默退水：纯懒计算指数衰减回静水基线（永不归零，零后台扣分任务）
 *    - 真唤醒涨水：仅在主模型异步展开 body（或明确引用）时大升温，防假命中马太效应
 *    - 邻居余温浸润：顺着 related_ids 传导余温，影响关联记忆连锁浮现
 *    - 温度护栏：必须先过基础相关性硬底线，温度仅作温和决胜放大器（绝不让无关热帖插队）
 *    - 高水位联动：突破红线打标记，供夜间整理评估从 L2 重燃提拔回 L0-c
 */

import { DEFAULT_CONFIG, clamp } from '../contracts/types.mjs';
import { cosineSimilarity, tokenizeHybrid } from '../providers/embedding-provider.mjs';
import { buildBM25Index } from './bm25.mjs';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * 纯懒计算当前温度（退水至静水基线 T_base）
 */
export function computeCurrentTemperature(storedTemp, lastWarmedAt, now, config = DEFAULT_CONFIG) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const base = cfg.timetempBase;
  const stored = clamp(Number(storedTemp ?? base), 0, 1);
  if (!lastWarmedAt || now <= lastWarmedAt) return stored;

  const deltaDays = (now - lastWarmedAt) / MS_PER_DAY;
  const decay = Math.exp((-Math.LN2 * deltaDays) / cfg.timetempHalfLifeDays);
  return clamp(base + (stored - base) * decay, base, 1);
}

/**
 * 计算有序 Tag 命中得分（带 IDF 枢纽惩罚 + 头部专名位置轻加权）
 */
function scoreOrderedTags(
  diaryTags,
  queryText,
  queryTermsSet,
  tagDfMap,
  totalDiaries,
  matchedEntityNames = []
) {
  if (!diaryTags || diaryTags.length === 0) return { score: 0, matchedTags: [] };
  const lowerQuery = String(queryText || '').toLowerCase();
  const lowerEntities = (matchedEntityNames || [])
    .map(n => String(n || '').trim().toLowerCase())
    .filter(n => n.length >= 2);
  const total = Math.max(1, totalDiaries);

  let weightedHits = 0;
  let maxPossible = 0;
  const matchedTags = [];

  for (let pos = 0; pos < diaryTags.length; pos++) {
    const tag = diaryTags[pos];
    const lowerTag = tag.toLowerCase();
    // IDF 枢纽惩罚：出现频率越高权重越低，压制“今天/生活/开心”等泛化枢纽
    const df = tagDfMap.get(tag) || 1;
    const idf = Math.log((total + 1) / (df + 0.5)) + 0.35;
    // 有序叙事 Tag 头部为具体事件/专名，轻微优先于尾部泛化类目
    const posWeight = 1 / (1 + pos * 0.15);
    const weight = idf * posWeight;
    maxPossible += weight;

    let hitStrength = 0;
    if (lowerTag.length >= 2 && lowerQuery.includes(lowerTag)) {
      hitStrength = 1.0;
    } else {
      const tagTokens = tokenizeHybrid(lowerTag);
      if (tagTokens.length > 0) {
        let overlap = 0;
        for (const t of tagTokens) {
          if (queryTermsSet.has(t)) overlap++;
        }
        const ratio = overlap / tagTokens.length;
        if (ratio >= 0.5) hitStrength = ratio * 0.85;
      }
      // 昵称/正式名实体桥接：若复合 Tag 包含已命中的联系人正式名或昵称（如「Candy法式烘焙」）
      if (hitStrength === 0 && lowerEntities.some(en => lowerTag.includes(en))) {
        hitStrength = 0.85;
      }
    }

    if (hitStrength > 0) {
      weightedHits += weight * hitStrength;
      matchedTags.push(tag);
    }
  }

  const normalized = maxPossible > 0 ? clamp((weightedHits / maxPossible) * 1.4, 0, 1) : 0;
  return { score: normalized, matchedTags };
}

export class TimetempMemoBackend {
  constructor(db, config = {}) {
    this.name = 'timetemp-memo-v1';
    this.tier = 1;
    this.db = db;
    this.config = { ...DEFAULT_CONFIG, ...config };
    this._indexCache = null;
    this.bm25BuildCount = 0;
  }

  /**
   * 按 db.l2IndexVersion 缓存并复用内存 BM25 索引与 Tag DF，避免每轮重复全表分词建索引
   */
  _getOrBuildIndexCache() {
    const version = this.db.l2IndexVersion ?? -1;
    if (this._indexCache && version >= 0 && this._indexCache.version === version) {
      // 仅刷新轻量的实时温度字段，避免升温后读取陈旧温度同时零重建 BM25
      if (typeof this.db.getDiaryTemperatureMap === 'function') {
        const tempMap = this.db.getDiaryTemperatureMap();
        for (const d of this._indexCache.diaries) {
          const live = tempMap.get(d.id);
          if (live) {
            d.temperature = live.temperature;
            d.lastWarmedAt = live.lastWarmedAt;
            d.reigniteFlagged = live.reigniteFlagged;
          }
        }
      }
      return this._indexCache;
    }

    const diaries = this.db.listDiaries({ limit: 1000 });
    const totalDiaries = Math.max(diaries.length, this.db.countDiaries());
    const tagDfMap = this.db.getTagDocumentFrequencies();
    const diaryMap = new Map(diaries.map(d => [d.id, d]));

    const bm25Docs = diaries.map(d => {
      const peerAliasBridge =
        typeof this.db.getPeerNameAndAliases === 'function'
          ? this.db.getPeerNameAndAliases(d.peerId).join(' ')
          : '';
      return {
        id: d.id,
        highSignalText: `${d.briefCue} ${(d.tags || []).join(' ')} ${peerAliasBridge}`,
        bodyText: d.body || '',
      };
    });
    const bm25 = buildBM25Index(bm25Docs);
    this.bm25BuildCount += 1;

    this._indexCache = { version, diaries, diaryMap, totalDiaries, tagDfMap, bm25 };
    return this._indexCache;
  }

  getCachedBM25Index() {
    return this._getOrBuildIndexCache().bm25;
  }

  /**
   * @implements RecallBackend.search
   */
  async search(queryContext) {
    const cfg = this.config;
    const {
      enrichedText,
      queryVector = [],
      explicitTerms = [],
      addedAliases = [],
      matchedEntityNames = [],
      useDenseVector = false,
      peerId = 'user',
      now = Date.now(),
      limit = 8,
    } = queryContext;

    const { diaries, diaryMap, totalDiaries, tagDfMap, bm25 } = this._getOrBuildIndexCache();
    if (diaries.length === 0) return [];

    const queryTermsSet = new Set(explicitTerms);
    const boostedTerms = new Set(tokenizeHybrid((addedAliases || []).join(' ')));
    const peerAffinityMultiplier = diary =>
      peerId && diary.peerId === peerId ? 1 + (cfg.peerAffinityBoost ?? 0.12) : 1;

    // === 1. 直达种子层：纯本地 BM25（或混合真 Embedding）+ 有序 Tag(IDF) + 词面补充 ===
    const scoredMap = new Map();

    for (const diary of diaries) {
      const bm25Res = bm25.scoreDocument(diary.id, explicitTerms, { boostedTerms });
      const hasDense =
        Boolean(useDenseVector) &&
        Array.isArray(queryVector) &&
        queryVector.length > 0 &&
        Array.isArray(diary.embedding) &&
        diary.embedding.length === queryVector.length;
      const vecSim = hasDense ? Math.max(0, cosineSimilarity(queryVector, diary.embedding)) : 0;

      // 无外部 Embedding 时纯用零碰撞 BM25；接入外部真实 Embedding 时 BM25 与向量互补融合
      const primaryScore = hasDense
        ? clamp(Math.max(vecSim, bm25Res.normalized) * 0.65 + Math.min(vecSim, bm25Res.normalized) * 0.35, 0, 1)
        : bm25Res.normalized;

      const tagRes = scoreOrderedTags(
        diary.tags,
        enrichedText,
        queryTermsSet,
        tagDfMap,
        totalDiaries,
        matchedEntityNames
      );

      // 词面文本轻补充（捕获正文、简报以及该联系人当前登记的正式名/昵称桥接）
      const peerAliasBridge =
        typeof this.db.getPeerNameAndAliases === 'function'
          ? this.db.getPeerNameAndAliases(diary.peerId).join(' ')
          : '';
      const cueLower = `${diary.briefCue} ${peerAliasBridge} ${diary.body.slice(0, 180)}`.toLowerCase();
      const cueTokens = tokenizeHybrid(cueLower);
      let lexHits = 0;
      for (const t of queryTermsSet) {
        if (cueTokens.includes(t)) lexHits++;
      }
      const lexScore =
        queryTermsSet.size > 0 ? clamp(lexHits / Math.min(queryTermsSet.size, 8), 0, 1) : 0;

      // 组合基础相关性 [0, 1]（保持既有权重结构不变）
      const baseRelevance = clamp(primaryScore * 0.50 + tagRes.score * 0.35 + lexScore * 0.15, 0, 1);
      const currentTemp = computeCurrentTemperature(diary.temperature, diary.lastWarmedAt, now, cfg);

      if (baseRelevance > 0.05) {
        const modeTag = hasDense ? 'hybrid' : 'bm25';
        scoredMap.set(diary.id, {
          diary,
          baseRelevance,
          temperature: currentTemp,
          finalScore: baseRelevance * (1 + cfg.timetempAlpha * currentTemp) * peerAffinityMultiplier(diary),
          matchReason:
            tagRes.matchedTags.length > 0
              ? `${modeTag}+tag(${tagRes.matchedTags.slice(0, 2).join(',')})`
              : `direct_${modeTag}`,
          viaDiaryId: null,
        });
      }
    }

    // === 2. 克制 1 跳联想扩散（仅从跨过硬底线的种子出发）===
    const seeds = [...scoredMap.values()]
      .filter(item => item.baseRelevance >= cfg.recallMinBaseRelevance)
      .sort((a, b) => b.finalScore - a.finalScore)
      .slice(0, 3);

    for (const seed of seeds) {
      // 2a. 沿显式 related_ids 联想网扩散 1 跳
      for (const relId of seed.diary.relatedIds || []) {
        const neighbor = diaryMap.get(relId);
        if (!neighbor) continue;
        const neighborTemp = computeCurrentTemperature(neighbor.temperature, neighbor.lastWarmedAt, now, cfg);
        // 邻居获得来自种子的 1 跳联想相关性（受自身当前温度影响：水位越高的邻居越容易连锁浮现！）
        const assocBase = clamp(seed.baseRelevance * (0.72 + 0.18 * neighborTemp), 0, 0.95);
        const existing = scoredMap.get(relId);
        if (!existing || assocBase > existing.baseRelevance) {
          scoredMap.set(relId, {
            diary: neighbor,
            baseRelevance: assocBase,
            temperature: neighborTemp,
            finalScore: assocBase * (1 + cfg.timetempAlpha * neighborTemp) * peerAffinityMultiplier(neighbor),
            matchReason: `1hop_related(${seed.diary.id})`,
            viaDiaryId: seed.diary.id,
          });
        }
      }

      // 2b. 沿低频高特异度共享 Tag（df <= 3，防止万金油标签扩散）扩展 1 跳
      const rareTags = (seed.diary.tags || []).filter(t => (tagDfMap.get(t) || 99) <= 3);
      if (rareTags.length > 0) {
        for (const candidate of diaries) {
          if (candidate.id === seed.diary.id) continue;
          const sharedRare = rareTags.find(rt => (candidate.tags || []).includes(rt));
          if (!sharedRare) continue;
          const neighborTemp = computeCurrentTemperature(
            candidate.temperature,
            candidate.lastWarmedAt,
            now,
            cfg
          );
          const assocBase = clamp(seed.baseRelevance * (0.64 + 0.16 * neighborTemp), 0, 0.9);
          const existing = scoredMap.get(candidate.id);
          if (!existing || assocBase > existing.baseRelevance) {
            scoredMap.set(candidate.id, {
              diary: candidate,
              baseRelevance: assocBase,
              temperature: neighborTemp,
              finalScore: assocBase * (1 + cfg.timetempAlpha * neighborTemp) * peerAffinityMultiplier(candidate),
              matchReason: `1hop_rare_tag(${sharedRare})`,
              viaDiaryId: seed.diary.id,
            });
          }
        }
      }
    }

    // === 3. 温度护栏与硬底线：不过基础相关性底线的绝不放行 ===
    return [...scoredMap.values()]
      .filter(item => item.baseRelevance >= cfg.recallMinBaseRelevance)
      .sort((a, b) => b.finalScore - a.finalScore)
      .slice(0, limit);
  }
}

/**
 * 温度反馈回写（唤醒涨水 + 邻居余温浸润 + 高水位触发 L0-c 旧线重燃）
 */
export function applyTimetempWarmthFeedback(
  db,
  { expandedIds = [], briefOnlyIds = [], now = Date.now(), config = DEFAULT_CONFIG }
) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const warmed = [];
  const reigniteTriggered = [];

  // 1. 仅第一拍简报浮现未展开：默认不升温（cfg.timetempBriefDelta = 0），杜绝假命中马太效应
  if (cfg.timetempBriefDelta > 0) {
    for (const id of briefOnlyIds) {
      const d = db.getDiaryById(id);
      if (!d) continue;
      const cur = computeCurrentTemperature(d.temperature, d.lastWarmedAt, now, cfg);
      const next = clamp(cur + cfg.timetempBriefDelta, cfg.timetempBase, 1);
      db.updateDiaryTemperature(id, next, now);
      warmed.push({ id, reason: 'brief', before: cur, after: next });
    }
  }

  // 2. 真唤醒（异步展开读了详版或明确引用）：大幅涨水 + 向 related_ids 邻居浸润余温
  for (const id of expandedIds) {
    const d = db.getDiaryById(id);
    if (!d) continue;
    const cur = computeCurrentTemperature(d.temperature, d.lastWarmedAt, now, cfg);
    const next = clamp(cur + cfg.timetempExpandDelta, cfg.timetempBase, 1);
    const hitReignite = next >= cfg.timetempReigniteThreshold;

    db.updateDiaryTemperature(id, next, now, hitReignite ? true : undefined);
    warmed.push({ id, reason: 'expanded', before: cur, after: next, hitReignite });
    if (hitReignite) reigniteTriggered.push(id);

    // 邻居余温浸润
    for (const relId of d.relatedIds || []) {
      const neighbor = db.getDiaryById(relId);
      if (!neighbor) continue;
      const nCur = computeCurrentTemperature(neighbor.temperature, neighbor.lastWarmedAt, now, cfg);
      const nNext = clamp(nCur + cfg.timetempNeighborDelta, cfg.timetempBase, 1);
      const nReignite = nNext >= cfg.timetempReigniteThreshold;
      db.updateDiaryTemperature(relId, nNext, now, nReignite ? true : undefined);
      warmed.push({ id: relId, reason: `neighbor_of_${id}`, before: nCur, after: nNext });
      if (nReignite) reigniteTriggered.push(relId);
    }
  }

  return { warmed, reigniteTriggered: [...new Set(reigniteTriggered)] };
}
