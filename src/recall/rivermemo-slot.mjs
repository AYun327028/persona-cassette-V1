/**
 * Tier 2 可插拔升维插槽：原版 RiverMemo + 外层 Timetemp 时间温度调制
 *
 * 严格落实 ARCHITECTURE.md §6.4（@harness-interface）：
 * - 当 L2 日记规模增长至数百~上千篇后，零数据迁移直接插入原版 RiverMemo 拓扑引擎（如 rust-vexus-lite / RiverMemoEngine）；
 * - 外层自动统一包裹：Peer 隐私二次校验 + 绝对相关性硬底线 + Timetemp 跨时间温度放大器；
 * - 提供 AdaptiveRecallRouter，可根据库容阈值或显式开关在 Tier 1 / Tier 2 间无缝切换。
 */

import { DEFAULT_CONFIG } from '../contracts/types.mjs';
import { computeCurrentTemperature } from './timetemp-memo.mjs';

/**
 * @harness-interface RiverMemoAdapterBackend
 * 传入原版 RiverMemo 查询函数 riverSearchFn(queryContext) => Promise<Array<{ diaryId, topologyScore }>>
 */
export class RiverMemoSlotBackend {
  constructor(db, { riverSearchFn = null, config = {} } = {}) {
    this.name = 'rivermemo-v5-plus-timetemp';
    this.tier = 2;
    this.db = db;
    this.riverSearchFn = riverSearchFn;
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  isReady() {
    return typeof this.riverSearchFn === 'function';
  }

  async search(queryContext) {
    if (!this.isReady()) {
      throw new Error('RiverMemo Tier-2 backend is not attached. Provide riverSearchFn or fallback to Tier-1 TimetempMemo.');
    }

    const cfg = this.config;
    const { peerId = 'user', allowedVisibilities = [], now = Date.now(), limit = 8 } = queryContext;
    const rawHits = await this.riverSearchFn(queryContext);
    const results = [];

    for (const hit of rawHits || []) {
      const diary = this.db.getDiaryById(hit.diaryId || hit.id);
      if (!diary) continue;

      // 二次强校验 Peer 隐私边界（绝不信任外部拓扑图绕过隐私隔离）
      if (peerId !== 'user') {
        const peerAllowed =
          (diary.visibility === 'peer_scoped' && diary.peerId === peerId) ||
          (allowedVisibilities.includes(diary.visibility) && diary.visibility !== 'private_user');
        if (!peerAllowed) continue;
      } else if (allowedVisibilities.length > 0 && !allowedVisibilities.includes(diary.visibility)) {
        continue;
      }

      const baseRelevance = Math.max(0, Math.min(1, Number(hit.topologyScore ?? hit.score ?? 0)));
      if (baseRelevance < cfg.recallMinBaseRelevance) continue;

      const currentTemp = computeCurrentTemperature(diary.temperature, diary.lastWarmedAt, now, cfg);
      results.push({
        diary,
        baseRelevance,
        temperature: currentTemp,
        finalScore: baseRelevance * (1 + cfg.timetempAlpha * currentTemp),
        matchReason: hit.matchReason || 'rivermemo_topology_v3',
        viaDiaryId: hit.viaDiaryId || null,
      });
    }

    return results.sort((a, b) => b.finalScore - a.finalScore).slice(0, limit);
  }
}

/**
 * 双阶自适应检索路由器：
 * - 日记数 < upgradeDiaryThreshold 或未挂载原生 RiverMemo 时，走 Tier 1 TimetempMemo；
 * - 达到大规模且已挂载原生 RiverMemo 时，平滑切换 Tier 2 RiverMemo + Timetemp。
 */
export class AdaptiveRecallRouter {
  constructor(db, { tier1Backend, tier2Backend = null, upgradeDiaryThreshold = 500, forceTier = null }) {
    this.db = db;
    this.tier1 = tier1Backend;
    this.tier2 = tier2Backend;
    this.upgradeDiaryThreshold = upgradeDiaryThreshold;
    this.forceTier = forceTier;
  }

  selectBackend() {
    if (this.forceTier === 2 && this.tier2?.isReady?.()) return this.tier2;
    if (this.forceTier === 1) return this.tier1;

    const count = this.db.countDiaries();
    if (count >= this.upgradeDiaryThreshold && this.tier2?.isReady?.()) {
      return this.tier2;
    }
    return this.tier1;
  }

  async search(queryContext) {
    const backend = this.selectBackend();
    const candidates = await backend.search(queryContext);
    return {
      backendName: backend.name,
      tier: backend.tier,
      candidates,
    };
  }
}
