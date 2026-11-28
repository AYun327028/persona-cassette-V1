/**
 * 闸门一：会话级统一记忆去重账本（Session Memory Ledger）
 *
 * 按记忆 ID 追踪其在当前活跃上下文中的驻留态：
 * - none  : 不在上下文中，可被注入 brief 或 full
 * - brief : 简报驻留中，禁止重复注入 brief，允许升级为 full
 * - full  : 详版驻留中，禁止任何重复注入
 *
 * 当记忆被闸门二焚毁或随上下文压缩洗出时，自动回退状态，绝不永久失忆。
 */

import { LEDGER_STATE } from '../contracts/types.mjs';

export class SessionMemoryLedger {
  constructor(initialState = {}) {
    this.entries = {};
    for (const [id, entry] of Object.entries(initialState || {})) {
      this.entries[id] = {
        state: entry.state || LEDGER_STATE.NONE,
        injectedAtTurn: entry.injectedAtTurn ?? 0,
        lastActiveTurn: entry.lastActiveTurn ?? 0,
        briefSurvivedTurns: entry.briefSurvivedTurns ?? 0,
        fullSurvivedTurns: entry.fullSurvivedTurns ?? 0,
        offTopicTurns: entry.offTopicTurns ?? 0,
        briefText: entry.briefText || '',
        tags: Array.isArray(entry.tags) ? entry.tags : [],
      };
    }
  }

  getState(diaryId) {
    return this.entries[diaryId]?.state || LEDGER_STATE.NONE;
  }

  canInjectBrief(diaryId) {
    return this.getState(diaryId) === LEDGER_STATE.NONE;
  }

  canInjectFull(diaryId) {
    const state = this.getState(diaryId);
    return state === LEDGER_STATE.NONE || state === LEDGER_STATE.BRIEF;
  }

  markBrief(diaryId, turnIndex, { briefText = '', tags = [] } = {}) {
    const prev = this.entries[diaryId];
    this.entries[diaryId] = {
      state: prev?.state === LEDGER_STATE.FULL ? LEDGER_STATE.FULL : LEDGER_STATE.BRIEF,
      injectedAtTurn: prev?.injectedAtTurn ?? turnIndex,
      lastActiveTurn: turnIndex,
      briefSurvivedTurns: 0,
      fullSurvivedTurns: prev?.fullSurvivedTurns ?? 0,
      offTopicTurns: 0,
      briefText: briefText || prev?.briefText || '',
      tags: tags.length ? tags : prev?.tags || [],
    };
  }

  markFull(diaryId, turnIndex, { briefText = '', tags = [] } = {}) {
    const prev = this.entries[diaryId];
    this.entries[diaryId] = {
      state: LEDGER_STATE.FULL,
      injectedAtTurn: prev?.injectedAtTurn ?? turnIndex,
      lastActiveTurn: turnIndex,
      briefSurvivedTurns: prev?.briefSurvivedTurns ?? 0,
      fullSurvivedTurns: 0,
      offTopicTurns: 0,
      briefText: briefText || prev?.briefText || '',
      tags: tags.length ? tags : prev?.tags || [],
    };
  }

  touchOnTopic(diaryId, turnIndex) {
    const cur = this.entries[diaryId];
    if (!cur) return;
    cur.offTopicTurns = 0;
    cur.lastActiveTurn = turnIndex;
  }

  incrementOffTopic(diaryId) {
    const cur = this.entries[diaryId];
    if (!cur) return 0;
    cur.offTopicTurns = (cur.offTopicTurns || 0) + 1;
    return cur.offTopicTurns;
  }

  /**
   * 闸门二联动：仅焚毁详版（full -> brief），或一并焚毁（-> none）
   */
  burnFull(diaryId, { keepBrief = false } = {}) {
    const cur = this.entries[diaryId];
    if (!cur) return;
    if (keepBrief) {
      cur.state = LEDGER_STATE.BRIEF;
      cur.fullSurvivedTurns = 0;
    } else {
      delete this.entries[diaryId];
    }
  }

  burnAll(diaryId) {
    delete this.entries[diaryId];
  }

  /**
   * 推进一轮寿命统计，供对话模式闸门二判断是否超期
   */
  tickTurn() {
    for (const entry of Object.values(this.entries)) {
      if (entry.state === LEDGER_STATE.BRIEF) {
        entry.briefSurvivedTurns += 1;
      } else if (entry.state === LEDGER_STATE.FULL) {
        entry.fullSurvivedTurns += 1;
        entry.briefSurvivedTurns += 1;
      }
    }
  }

  /**
   * 上下文压缩瞬间重置全部去重状态（释放被压薄的记忆恢复可召回资格）
   */
  resetAfterCompaction() {
    this.entries = {};
  }

  listPresent() {
    return Object.entries(this.entries)
      .filter(([, e]) => e.state !== LEDGER_STATE.NONE)
      .map(([id, e]) => ({ id, ...e }));
  }

  toJSON() {
    return { ...this.entries };
  }
}
