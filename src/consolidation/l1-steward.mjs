/**
 * L1 单一滚动管家（Single Writer Steward）
 *
 * 严格遵循 ARCHITECTURE.md §5.4：
 * - 三槽隔离：此刻状态（纯覆写）/ 流动近况（滚动合并，满额挤出）/ 未决挂念（独立护栏，绝不被水群冲掉）
 * - 口吻分工：机器压水（User 懒刷、群聊水位、第三方私聊）严守克制中立速记口吻（0 OOC）；
 *   工作日记简讯串流与 Heartbeat/日程亲笔小记直接并入对应槽位。
 * - 彻底取消 User 私聊静默定时触发，改用消费驱动懒刷新（Lazy Flush）。
 */

import {
  CHANNEL_TYPE,
  DEFAULT_CONFIG,
  L1_SLOT,
  estimateTokens,
} from '../contracts/types.mjs';
import { BACKGROUND_PROMPTS } from '../contracts/prompts.mjs';

function safeParseJsonObject(text) {
  const raw = String(text || '').trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  const candidate = fenced ? fenced[1].trim() : raw;
  try {
    return JSON.parse(candidate);
  } catch {
    return null;
  }
}

export const MAX_L1_COMPRESS_BATCH = 40;

export class L1Steward {
  constructor(db, { llmProvider = null, config = {} } = {}) {
    this.db = db;
    this.llmProvider = llmProvider;
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * 入口 1：User 1-on-1 私聊消费驱动懒刷新（Lazy Flush）
   * 仅当新消费者（切端/开新会话/自动化）读取 L1 且发现【其他会话】存在未压缩脏数据时才触发；
   * 批处理铁律：只把实际送进模型压水的那一批 batch 标为 l1_flushed=1，超出批次留待后续处理。
   */
  async lazyFlushCrossSession({ currentSessionId = null, maxBatchSize = MAX_L1_COMPRESS_BATCH } = {}) {
    const dirty = this.db.listUnflushedL3Messages({
      channelType: CHANNEL_TYPE.USER_DM,
      excludeSessionId: currentSessionId,
    });
    if (dirty.length === 0) {
      return { flushed: false, messageCount: 0, remainingCount: 0 };
    }

    const batch = dirty.slice(0, Math.max(1, maxBatchSize));
    const remainingCount = Math.max(0, dirty.length - batch.length);

    const summary = await this._compressMessagesNeutral(batch, {
      channelLabel: '跨端/旧会话私聊',
    });

    if (summary.stateText) {
      this.db.bumpL1Version(summary.stateText);
    }
    if (summary.feedNote) {
      this.db.addL1Item({
        slot: L1_SLOT.FEED,
        content: summary.feedNote,
        sourceChannel: CHANNEL_TYPE.USER_DM,
        peerId: batch[0].peer_id || 'user',
      });
    }
    for (const loop of summary.loops || []) {
      this.db.addL1Item({
        slot: L1_SLOT.LOOP,
        content: loop,
        sourceChannel: CHANNEL_TYPE.USER_DM,
        peerId: batch[0].peer_id || 'user',
        priority: 1,
      });
    }

    this.db.markL3MessagesL1Flushed(batch.map(m => m.id));
    await this.consolidateAllSlots();
    this._enforceSlotBudgets();

    return {
      flushed: true,
      messageCount: batch.length,
      remainingCount,
      summary,
    };
  }

  /**
   * 入口 2：群聊纯水位批压缩（简单粗暴，仅进流动近况槽，绝不侵占未决挂念护栏槽）
   * 仅将实际送进模型的 batch 标为 l1_flushed=1。
   */
  async ingestGroupMessages({
    sessionId,
    peerId = 'group',
    messages = [],
    force = false,
    maxBatchSize = MAX_L1_COMPRESS_BATCH,
  }) {
    for (const msg of messages) {
      this.db.appendL3Message({
        channelType: CHANNEL_TYPE.GROUP,
        sessionId,
        peerId,
        role: msg.role || 'user',
        content: msg.sender ? `${msg.sender}: ${msg.content}` : msg.content,
        rawMeta: { sender: msg.sender || 'member', groupId: peerId },
      });
    }

    const pending = this.db.listUnflushedL3Messages({
      channelType: CHANNEL_TYPE.GROUP,
      sessionId,
    });
    const totalTokens = pending.reduce((sum, m) => sum + estimateTokens(m.content), 0);

    const hitWatermark =
      force ||
      pending.length >= this.config.groupFlushMessageWatermark ||
      totalTokens >= this.config.groupFlushTokenWatermark;

    if (!hitWatermark || pending.length === 0) {
      return {
        flushed: false,
        bufferedCount: pending.length,
        bufferedTokens: totalTokens,
      };
    }

    const batch = pending.slice(0, Math.max(1, maxBatchSize));
    const remainingCount = Math.max(0, pending.length - batch.length);

    const summary = await this._compressMessagesNeutral(batch, {
      channelLabel: `群聊(${this.db.resolvePeerDisplayName(peerId, { fallback: peerId })})`,
      allowLoops: false, // 群聊压水绝不污染未决挂念护栏槽
    });

    if (summary.feedNote) {
      this.db.addL1Item({
        slot: L1_SLOT.FEED,
        content: summary.feedNote,
        sourceChannel: CHANNEL_TYPE.GROUP,
        peerId,
      });
    }
    if (summary.stateText) {
      this.db.bumpL1Version(summary.stateText);
    }

    this.db.markL3MessagesL1Flushed(batch.map(m => m.id));
    await this.consolidateAllSlots();
    this._enforceSlotBudgets();

    return {
      flushed: true,
      compressedCount: batch.length,
      remainingCount,
      summary,
    };
  }

  /**
   * 入口 3：工作日记折叠简讯零成本直接串流至 L1 流动槽
   */
  streamWorkDiaryBrief(workDiary) {
    if (!workDiary || !workDiary.briefCue) return null;
    const id = this.db.addL1Item({
      slot: L1_SLOT.FEED,
      content: `[工作进展] ${workDiary.briefCue}`,
      sourceChannel: CHANNEL_TYPE.WORK,
      peerId: workDiary.peerId || 'self',
      priority: 1,
      sourceDiaryId: workDiary.id,
    });
    this._enforceSlotBudgets();
    return id;
  }

  /**
   * 入口 4：自主行为/主模型控制信道直落小记（日程收尾、Heartbeat 独处/关切小记、[l1_loop]）
   * 同步执行同主题去重压缩：若发现与现有同槽条目语义高度相似，优先调用轻模型合并成一句并保留最早 created_at。
   */
  async recordDirectNote({
    slot = L1_SLOT.FEED,
    content,
    sourceChannel = CHANNEL_TYPE.HEARTBEAT,
    peerId = 'user',
    priority = 1,
    stateText = undefined,
    sourceDiaryId = null,
  }) {
    if (stateText !== undefined) {
      this.db.bumpL1Version(stateText);
    }
    let id = null;
    if (content && String(content).trim()) {
      id = this.db.addL1Item({
        slot,
        content: String(content).trim(),
        sourceChannel,
        peerId,
        priority,
        sourceDiaryId,
      });
      await this.consolidateSlotItems(slot);
    }
    this._enforceSlotBudgets();
    return id;
  }

  /**
   * 多条相似 L1 滚动压缩合并机制（ARCHITECTURE.md §5.4）：
   * 把同一槽位里指向同一件事的多条零散/重复 L1，交由轻模型（l1_steward）压成一句最新最完整的速记，
   * 保留最早 created_at（确保超时升级计时不重置），将旧冗余项标为 merged。
   */
  async consolidateAllSlots() {
    const rLoop = await this.consolidateSlotItems(L1_SLOT.LOOP);
    const rFeed = await this.consolidateSlotItems(L1_SLOT.FEED);
    return { loopMerged: rLoop.mergedCount, feedMerged: rFeed.mergedCount };
  }

  async consolidateSlotItems(slot) {
    const board = this.db.getL1Board();
    const items = slot === L1_SLOT.LOOP ? board.loops : board.feed;
    if (items.length < 2) return { mergedCount: 0 };

    // 按同事件词元重叠聚类，避免无谓调用模型
    const clusters = this._clusterSimilarL1Items(items);
    const multiClusters = clusters.filter(c => c.length >= 2);
    if (multiClusters.length === 0) return { mergedCount: 0 };

    let mergedCount = 0;
    for (const cluster of multiClusters) {
      // 最旧条目保留原始 created_at，确保超时升级计时连续准确
      const sorted = [...cluster].sort((a, b) => a.created_at - b.created_at);
      const anchor = sorted[0];
      const maxPriority = Math.max(...sorted.map(x => x.priority || 0));
      const mergedText = await this._mergeClusterIntoOneLine(sorted, slot);

      // 原地更新 anchor 内容并把其余重复项标为 merged
      this.db.db
        .prepare('UPDATE l1_items SET content = ?, priority = ?, updated_at = ? WHERE id = ?')
        .run(mergedText, maxPriority, Date.now(), anchor.id);
      for (let i = 1; i < sorted.length; i++) {
        this.db.updateL1ItemStatus(sorted[i].id, 'merged');
        mergedCount++;
      }
      this.db.bumpL1Version();
    }

    return { mergedCount };
  }

  _clusterSimilarL1Items(items) {
    const bigrams = text => {
      const clean = String(text || '').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
      const set = new Set();
      for (let i = 0; i < clean.length - 1; i++) set.add(clean.slice(i, i + 2));
      return set;
    };
    const overlap = (a, b) => {
      const sa = bigrams(a);
      const sb = bigrams(b);
      if (sa.size === 0 || sb.size === 0) return 0;
      let hit = 0;
      for (const t of sa) if (sb.has(t)) hit++;
      return hit / Math.min(sa.size, sb.size);
    };

    const clusters = [];
    for (const item of items) {
      let placed = false;
      for (const cluster of clusters) {
        if (cluster.some(existing => existing.peer_id === item.peer_id && overlap(existing.content, item.content) >= 0.32)) {
          cluster.push(item);
          placed = true;
          break;
        }
      }
      if (!placed) clusters.push([item]);
    }
    return clusters;
  }

  async _mergeClusterIntoOneLine(sortedCluster, slot) {
    const lines = sortedCluster.map((x, i) => `${i + 1}. ${x.content}`).join('\n');
    if (this.llmProvider) {
      try {
        const res = await this.llmProvider.complete({
          role: 'l1_steward',
          systemPrompt: BACKGROUND_PROMPTS.l1MergeSystem,
          messages: [{ role: 'user', content: `槽位：${slot}\n待合并条目（按时间从旧到新）：\n${lines}` }],
          temperature: 0.1,
          maxTokens: 120,
        });
        const parsed = safeParseJsonObject(res.text);
        if (parsed && typeof parsed.merged === 'string' && parsed.merged.trim()) {
          return parsed.merged.trim();
        }
      } catch {
        // 回退至最新完整条目
      }
    }
    return sortedCluster[sortedCluster.length - 1].content;
  }

  /**
   * 划掉已解决的小挂念
   */
  resolveLoop(itemId) {
    this.db.updateL1ItemStatus(itemId, 'resolved');
  }

  /**
   * 三槽恒定体积守卫：
   * - 流动近况槽超容时自动滚动挤出最旧碎事（原文稳存 L3，夜间写日记不丢）
   * - 未决挂念护栏槽独立受保护，绝不被流动槽冲刷掉
   */
  _enforceSlotBudgets() {
    const board = this.db.getL1Board();
    if (board.feed.length > this.config.l1MaxFeedItems) {
      const overflow = board.feed.slice(this.config.l1MaxFeedItems);
      for (const item of overflow) {
        this.db.updateL1ItemStatus(item.id, 'evicted');
      }
    }
    if (board.loops.length > this.config.l1MaxLoopItems) {
      // 护栏槽只在自身严重超载时按最低优先级淘汰最旧项
      const overflow = board.loops.slice(this.config.l1MaxLoopItems);
      for (const item of overflow) {
        this.db.updateL1ItemStatus(item.id, 'evicted');
      }
    }
  }

  /**
   * 轻模型压水核心：严格完整处理传入的 batch（不再隐式丢弃前段）
   */
  async _compressMessagesNeutral(messages, { channelLabel = '对话', allowLoops = true } = {}) {
    const transcript = messages
      .map(m => `[${m.role}] ${String(m.content || '').slice(0, 160)}`)
      .join('\n');

    if (this.llmProvider) {
      const res = await this.llmProvider.complete({
        role: 'l1_steward',
        systemPrompt: BACKGROUND_PROMPTS.l1CompressSystem,
        messages: [{ role: 'user', content: `渠道：${channelLabel}\n对话片段：\n${transcript}` }],
        temperature: 0.2,
        maxTokens: 256,
      });
      const parsed = safeParseJsonObject(res.text);
      if (parsed && typeof parsed === 'object') {
        return {
          stateText: typeof parsed.stateText === 'string' ? parsed.stateText.trim() : '',
          feedNote: typeof parsed.feedNote === 'string' ? parsed.feedNote.trim() : '',
          loops: allowLoops && Array.isArray(parsed.loops) ? parsed.loops.filter(Boolean).slice(0, 2) : [],
        };
      }
    }

    // 确定性零依赖回退速记（保证离线/无模型时 100% 可跑）
    const lastUser = [...messages].reverse().find(m => m.role === 'user') || messages[messages.length - 1];
    const snippet = String(lastUser?.content || '').replace(/\s+/g, ' ').slice(0, 48);
    const hasUrgent = /(急诊|医院|提醒|晚点发|等会发|记得|复查|发烧|不舒服)/.test(transcript);
    const moodHit = /(开心|放松|哈哈|太爽|高兴)/.test(transcript)
      ? '近期互动氛围偏轻松愉快。'
      : /(累|困|熬夜|焦虑|压力|头疼|烦|不舒服|急诊)/.test(transcript)
        ? '近期流露出疲惫或紧张情绪。'
        : '';

    return {
      stateText: moodHit,
      feedNote: `${channelLabel}共 ${messages.length} 条互动，要点：${snippet}`,
      loops: allowLoops && hasUrgent ? [`待跟进：${snippet}`] : [],
    };
  }
}
