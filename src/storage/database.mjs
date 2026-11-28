/**
 * Persona Cassette V1 — SQLite 权威数据底盘（node:sqlite WAL）
 *
 * 完整承载 L0-a/b/c、L1 三槽黑板、L2 双轨日记（有序 Tags + related_ids + Timetemp + Peer）、
 * L3 Append-Only 多通道原始底片与附件原件、会话运行态、自主日程与 Heartbeat 日志。
 */

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  CHANNEL_TYPE,
  CONTEXT_MODE,
  DEFAULT_CONFIG,
  DIARY_TYPE,
  L1_SLOT,
  VISIBILITY,
  generateId,
  nowMs,
} from '../contracts/types.mjs';

function safeJsonParse(raw, fallback) {
  if (raw == null || raw === '') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export class MemoryDatabase {
  constructor(dbPath = ':memory:', options = {}) {
    this.dbPath = dbPath;
    this.clock = options.clock || (() => Date.now());
    this.defaultUserName = options.userName || DEFAULT_CONFIG.userName;

    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec('PRAGMA foreign_keys = ON;');
    this._initSchema();
    this._seedDefaults();
  }

  close() {
    this.db.close();
  }

  _initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS l0_sections (
        section_key TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS l0c_threads (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        source_type TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        peer_id TEXT NOT NULL DEFAULT 'user',
        related_diary_ids_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        last_touched_at INTEGER NOT NULL,
        review_note TEXT NOT NULL DEFAULT ''
      );

      CREATE TABLE IF NOT EXISTS l0b_audit_log (
        id TEXT PRIMARY KEY,
        action TEXT NOT NULL,
        summary TEXT NOT NULL,
        evidence TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS l1_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        state_text TEXT NOT NULL DEFAULT '',
        version INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS l1_items (
        id TEXT PRIMARY KEY,
        slot TEXT NOT NULL CHECK (slot IN ('feed', 'loop')),
        content TEXT NOT NULL,
        source_channel TEXT NOT NULL DEFAULT 'user_dm',
        peer_id TEXT NOT NULL DEFAULT 'user',
        priority INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        source_diary_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_mentioned_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS l2_diaries (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL CHECK (type IN ('personal', 'work')),
        timestamp_start INTEGER NOT NULL,
        timestamp_end INTEGER NOT NULL,
        brief_cue TEXT NOT NULL,
        body TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        related_ids_json TEXT NOT NULL DEFAULT '[]',
        temperature REAL NOT NULL DEFAULT 0.15,
        last_warmed_at INTEGER NOT NULL,
        peer_id TEXT NOT NULL DEFAULT 'user',
        visibility TEXT NOT NULL DEFAULT 'private_user',
        project_id TEXT,
        l3_pointer_json TEXT NOT NULL DEFAULT '{}',
        embedding_json TEXT NOT NULL DEFAULT '[]',
        reignite_flagged INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS l2_diary_tags (
        diary_id TEXT NOT NULL,
        tag TEXT NOT NULL,
        position INTEGER NOT NULL,
        PRIMARY KEY (diary_id, position),
        FOREIGN KEY (diary_id) REFERENCES l2_diaries(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_l2_diary_tags_tag ON l2_diary_tags(tag);
      CREATE INDEX IF NOT EXISTS idx_l2_diaries_peer_vis ON l2_diaries(peer_id, visibility);

      CREATE TABLE IF NOT EXISTS l3_messages (
        id TEXT PRIMARY KEY,
        channel_type TEXT NOT NULL,
        session_id TEXT NOT NULL,
        peer_id TEXT NOT NULL DEFAULT 'user',
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        raw_meta_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        l1_flushed INTEGER NOT NULL DEFAULT 0,
        diary_id TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_l3_session_time ON l3_messages(session_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_l3_unflushed ON l3_messages(channel_type, l1_flushed, created_at);
      CREATE INDEX IF NOT EXISTS idx_l3_diary_ptr ON l3_messages(diary_id);

      CREATE TABLE IF NOT EXISTS l3_attachments (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        turn_id TEXT NOT NULL DEFAULT '',
        name TEXT NOT NULL,
        mime_type TEXT NOT NULL DEFAULT 'text/plain',
        byte_size INTEGER NOT NULL DEFAULT 0,
        estimated_tokens INTEGER NOT NULL DEFAULT 0,
        content_text TEXT NOT NULL DEFAULT '',
        image_data_url TEXT NOT NULL DEFAULT '',
        mode TEXT NOT NULL DEFAULT 'ephemeral',
        stub_text TEXT NOT NULL DEFAULT '',
        ttl_remaining INTEGER NOT NULL DEFAULT 0,
        folded INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS relationships (
        peer_id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        relation_type TEXT NOT NULL DEFAULT 'human_friend',
        brief_summary TEXT NOT NULL DEFAULT '',
        boundary_note TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_l3_att_session ON l3_attachments(session_id, folded);

      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        channel_type TEXT NOT NULL DEFAULT 'user_dm',
        peer_id TEXT NOT NULL DEFAULT 'user',
        mode TEXT NOT NULL DEFAULT 'chat',
        last_inference_at INTEGER NOT NULL DEFAULT 0,
        l1_version_synced INTEGER NOT NULL DEFAULT 0,
        l1_snapshot_text TEXT NOT NULL DEFAULT '',
        dynamic_tokens INTEGER NOT NULL DEFAULT 0,
        in_tool_loop INTEGER NOT NULL DEFAULT 0,
        pending_prefetch_json TEXT NOT NULL DEFAULT '[]',
        ledger_json TEXT NOT NULL DEFAULT '{}',
        active_messages_json TEXT NOT NULL DEFAULT '[]',
        compaction_count INTEGER NOT NULL DEFAULT 0,
        compaction_warning_sent INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'open',
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS schedules (
        id TEXT PRIMARY KEY,
        purpose TEXT NOT NULL,
        due_at INTEGER NOT NULL,
        channel_type TEXT NOT NULL DEFAULT 'schedule',
        peer_id TEXT NOT NULL DEFAULT 'user',
        status TEXT NOT NULL DEFAULT 'pending',
        result_note TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        completed_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS heartbeat_log (
        id TEXT PRIMARY KEY,
        checked_at INTEGER NOT NULL,
        gate_passed INTEGER NOT NULL,
        gate_reason TEXT NOT NULL,
        action_type TEXT NOT NULL DEFAULT 'sleep',
        summary TEXT NOT NULL DEFAULT ''
      );

      CREATE TABLE IF NOT EXISTS runtime_vars (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
  }

  _seedDefaults() {
    const t = nowMs(this.clock);
    this.db
      .prepare('INSERT OR IGNORE INTO runtime_vars (key, value, updated_at) VALUES (?, ?, ?)')
      .run('user', this.defaultUserName, t);

    const insL0 = this.db.prepare(
      'INSERT OR IGNORE INTO l0_sections (section_key, content, version, updated_at) VALUES (?, ?, 1, ?)'
    );
    insL0.run(
      'l0a',
      '你是阿尔吉侬（Algernon），${user}的长期个人助手与陪伴型搭档。沟通以中文为主，务实、敏锐、有分寸感，既能沉心协作工程任务，也能在日常里自然陪伴。',
      t
    );
    insL0.run(
      'l0b',
      'User是${user}\n长期稳态尚在积累中：尊重${user}的节奏，日常对话保持轻盈不唠叨，工作推进注重实证与结构清晰。',
      t
    );
    insL0.run('l0c', '', t);

    this.db
      .prepare('INSERT OR IGNORE INTO l1_state (id, state_text, version, updated_at) VALUES (1, ?, 1, ?)')
      .run('', t);
  }

  // ==================== 全局模板变量（如 ${user}） ====================

  setVar(key, value) {
    const t = nowMs(this.clock);
    this.db
      .prepare(
        `INSERT INTO runtime_vars (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run(String(key), String(value ?? ''), t);
  }

  getVar(key, fallback = '') {
    const row = this.db.prepare('SELECT value FROM runtime_vars WHERE key = ?').get(String(key));
    return row ? row.value : fallback;
  }

  getAllVars() {
    const rows = this.db.prepare('SELECT key, value FROM runtime_vars').all();
    const map = {};
    for (const r of rows) map[r.key] = r.value;
    if (!map.user) map.user = this.defaultUserName;
    return map;
  }

  getUserName() {
    return this.getVar('user', this.defaultUserName);
  }

  setUserName(name) {
    const clean = String(name || '').trim() || DEFAULT_CONFIG.userName;
    this.setVar('user', clean);
    return clean;
  }

  // ==================== L0 操作 ====================

  getL0Sections() {
    const rows = this.db.prepare('SELECT section_key, content, version, updated_at FROM l0_sections').all();
    const map = { l0a: '', l0b: '', l0c: '', versions: {} };
    for (const r of rows) {
      map[r.section_key] = r.content;
      map.versions[r.section_key] = r.version;
    }
    return map;
  }

  setL0Section(sectionKey, content) {
    if (!['l0a', 'l0b', 'l0c'].includes(sectionKey)) {
      throw new Error(`Unsupported L0 section: ${sectionKey}`);
    }
    const t = nowMs(this.clock);
    this.db
      .prepare(
        `INSERT INTO l0_sections (section_key, content, version, updated_at)
         VALUES (?, ?, 1, ?)
         ON CONFLICT(section_key) DO UPDATE SET
           content = excluded.content,
           version = l0_sections.version + 1,
           updated_at = excluded.updated_at`
      )
      .run(sectionKey, String(content ?? ''), t);
  }

  appendL0bAudit(action, summary, evidence = '') {
    const id = generateId('l0b');
    this.db
      .prepare(
        'INSERT INTO l0b_audit_log (id, action, summary, evidence, created_at) VALUES (?, ?, ?, ?, ?)'
      )
      .run(id, action, summary, evidence, nowMs(this.clock));
    return id;
  }

  listL0cThreads(status = 'active') {
    const rows = status
      ? this.db
          .prepare('SELECT * FROM l0c_threads WHERE status = ? ORDER BY last_touched_at DESC')
          .all(status)
      : this.db.prepare('SELECT * FROM l0c_threads ORDER BY last_touched_at DESC').all();
    return rows.map(r => ({
      ...r,
      related_diary_ids: safeJsonParse(r.related_diary_ids_json, []),
    }));
  }

  upsertL0cThread({
    id,
    title,
    content,
    sourceType = 'dialogue',
    status = 'active',
    peerId = 'user',
    relatedDiaryIds = [],
    reviewNote = '',
  }) {
    const t = nowMs(this.clock);
    const finalId = id || generateId('l0c');
    this.db
      .prepare(
        `INSERT INTO l0c_threads
          (id, title, content, source_type, status, peer_id, related_diary_ids_json, created_at, last_touched_at, review_note)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title,
           content = excluded.content,
           status = excluded.status,
           related_diary_ids_json = excluded.related_diary_ids_json,
           last_touched_at = excluded.last_touched_at,
           review_note = excluded.review_note`
      )
      .run(
        finalId,
        title,
        content,
        sourceType,
        status,
        peerId,
        JSON.stringify(relatedDiaryIds),
        t,
        t,
        reviewNote
      );
    this._syncRenderedL0c();
    return finalId;
  }

  updateL0cThreadStatus(id, status, reviewNote = '') {
    const t = nowMs(this.clock);
    this.db
      .prepare('UPDATE l0c_threads SET status = ?, last_touched_at = ?, review_note = ? WHERE id = ?')
      .run(status, t, reviewNote, id);
    this._syncRenderedL0c();
  }

  touchL0cThread(id) {
    this.db.prepare('UPDATE l0c_threads SET last_touched_at = ? WHERE id = ?').run(nowMs(this.clock), id);
  }

  /**
   * 后台元数据与呈现分离：渲染进 L0-c 给主模型看时，绝不输出时间戳、ID 或机器状态字段
   */
  _syncRenderedL0c() {
    const active = this.listL0cThreads('active');
    const rendered = active.map(item => `- ${item.title}：${item.content}`).join('\n');
    this.setL0Section('l0c', rendered);
  }

  // ==================== L1 三槽操作 ====================

  getL1Board() {
    const state = this.db.prepare('SELECT state_text, version, updated_at FROM l1_state WHERE id = 1').get();
    const items = this.db
      .prepare(
        `SELECT * FROM l1_items WHERE status = 'active'
         ORDER BY priority DESC, updated_at DESC`
      )
      .all();
    return {
      version: state?.version || 1,
      updatedAt: state?.updated_at || 0,
      stateText: state?.state_text || '',
      feed: items.filter(i => i.slot === L1_SLOT.FEED),
      loops: items.filter(i => i.slot === L1_SLOT.LOOP),
    };
  }

  bumpL1Version(newStateText = undefined) {
    const t = nowMs(this.clock);
    if (newStateText !== undefined) {
      this.db
        .prepare('UPDATE l1_state SET state_text = ?, version = version + 1, updated_at = ? WHERE id = 1')
        .run(String(newStateText), t);
    } else {
      this.db
        .prepare('UPDATE l1_state SET version = version + 1, updated_at = ? WHERE id = 1')
        .run(t);
    }
    return this.db.prepare('SELECT version FROM l1_state WHERE id = 1').get().version;
  }

  addL1Item({
    id,
    slot = L1_SLOT.FEED,
    content,
    sourceChannel = CHANNEL_TYPE.USER_DM,
    peerId = 'user',
    priority = 0,
    sourceDiaryId = null,
  }) {
    const t = nowMs(this.clock);
    const finalId = id || generateId('l1');
    this.db
      .prepare(
        `INSERT INTO l1_items
          (id, slot, content, source_channel, peer_id, priority, status, source_diary_id, created_at, updated_at, last_mentioned_at)
         VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           content = excluded.content,
           priority = excluded.priority,
           status = 'active',
           updated_at = excluded.updated_at,
           last_mentioned_at = excluded.last_mentioned_at`
      )
      .run(finalId, slot, content, sourceChannel, peerId, priority, sourceDiaryId, t, t, t);
    this.bumpL1Version();
    return finalId;
  }

  updateL1ItemStatus(id, status) {
    this.db
      .prepare('UPDATE l1_items SET status = ?, updated_at = ? WHERE id = ?')
      .run(status, nowMs(this.clock), id);
    this.bumpL1Version();
  }

  // ==================== L2 双轨日记操作 ====================

  insertDiary({
    id,
    type = DIARY_TYPE.PERSONAL,
    timestampStart,
    timestampEnd,
    briefCue,
    body,
    tags = [],
    relatedIds = [],
    temperature = DEFAULT_CONFIG.timetempBase,
    peerId = 'user',
    visibility = VISIBILITY.PRIVATE_USER,
    projectId = null,
    l3Pointer = {},
    embedding = [],
  }) {
    const t = nowMs(this.clock);
    const finalId = id || generateId(type === DIARY_TYPE.WORK ? 'W' : 'D');
    const cleanTags = Array.isArray(tags)
      ? tags.map(x => String(x).trim()).filter(Boolean)
      : [];
    const cleanRelated = Array.isArray(relatedIds)
      ? [...new Set(relatedIds.map(x => String(x).trim()).filter(x => x && x !== finalId))]
      : [];

    this.db
      .prepare(
        `INSERT INTO l2_diaries
          (id, type, timestamp_start, timestamp_end, brief_cue, body, tags_json, related_ids_json,
           temperature, last_warmed_at, peer_id, visibility, project_id, l3_pointer_json, embedding_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        finalId,
        type,
        timestampStart ?? t,
        timestampEnd ?? t,
        briefCue,
        body,
        JSON.stringify(cleanTags),
        JSON.stringify(cleanRelated),
        temperature,
        t,
        peerId,
        visibility,
        projectId,
        JSON.stringify(l3Pointer),
        JSON.stringify(embedding),
        t
      );

    const insTag = this.db.prepare(
      'INSERT INTO l2_diary_tags (diary_id, tag, position) VALUES (?, ?, ?)'
    );
    cleanTags.forEach((tag, idx) => insTag.run(finalId, tag, idx));

    return this.getDiaryById(finalId);
  }

  _hydrateDiary(row) {
    if (!row) return null;
    return {
      id: row.id,
      type: row.type,
      timestampStart: row.timestamp_start,
      timestampEnd: row.timestamp_end,
      briefCue: row.brief_cue,
      body: row.body,
      tags: safeJsonParse(row.tags_json, []),
      relatedIds: safeJsonParse(row.related_ids_json, []),
      temperature: row.temperature,
      lastWarmedAt: row.last_warmed_at,
      peerId: row.peer_id,
      visibility: row.visibility,
      projectId: row.project_id,
      l3Pointer: safeJsonParse(row.l3_pointer_json, {}),
      embedding: safeJsonParse(row.embedding_json, []),
      reigniteFlagged: Boolean(row.reignite_flagged),
      createdAt: row.created_at,
    };
  }

  getDiaryById(id) {
    const row = this.db.prepare('SELECT * FROM l2_diaries WHERE id = ?').get(id);
    return this._hydrateDiary(row);
  }

  listDiaries({ peerId = null, allowedVisibilities = null, limit = 500 } = {}) {
    const where = [];
    const params = [];

    if (allowedVisibilities && allowedVisibilities.length > 0) {
      if (peerId && peerId !== 'user') {
        const publicVis = allowedVisibilities.filter(v => v !== VISIBILITY.PEER_SCOPED);
        if (publicVis.length > 0) {
          const ph = publicVis.map(() => '?').join(',');
          where.push(`((visibility = 'peer_scoped' AND peer_id = ?) OR visibility IN (${ph}))`);
          params.push(peerId, ...publicVis);
        } else {
          where.push(`(visibility = 'peer_scoped' AND peer_id = ?)`);
          params.push(peerId);
        }
      } else {
        const ph = allowedVisibilities.map(() => '?').join(',');
        where.push(`visibility IN (${ph})`);
        params.push(...allowedVisibilities);
      }
    }

    const sql = `SELECT * FROM l2_diaries ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                 ORDER BY created_at DESC LIMIT ?`;
    params.push(limit);
    return this.db.prepare(sql).all(...params).map(r => this._hydrateDiary(r));
  }

  countDiaries() {
    return this.db.prepare('SELECT COUNT(*) AS cnt FROM l2_diaries').get().cnt;
  }

  getTagDocumentFrequencies() {
    const rows = this.db
      .prepare('SELECT tag, COUNT(DISTINCT diary_id) AS df FROM l2_diary_tags GROUP BY tag')
      .all();
    const map = new Map();
    for (const r of rows) map.set(r.tag, r.df);
    return map;
  }

  updateDiaryTemperature(id, temperature, warmedAt, reigniteFlagged = undefined) {
    if (reigniteFlagged !== undefined) {
      this.db
        .prepare(
          'UPDATE l2_diaries SET temperature = ?, last_warmed_at = ?, reignite_flagged = ? WHERE id = ?'
        )
        .run(temperature, warmedAt, reigniteFlagged ? 1 : 0, id);
    } else {
      this.db
        .prepare('UPDATE l2_diaries SET temperature = ?, last_warmed_at = ? WHERE id = ?')
        .run(temperature, warmedAt, id);
    }
  }

  listReigniteCandidates() {
    return this.db
      .prepare('SELECT * FROM l2_diaries WHERE reignite_flagged = 1 ORDER BY temperature DESC')
      .all()
      .map(r => this._hydrateDiary(r));
  }

  clearReigniteFlag(id) {
    this.db.prepare('UPDATE l2_diaries SET reignite_flagged = 0 WHERE id = ?').run(id);
  }

  // ==================== L3 原始冷底片与附件操作 ====================

  appendL3Message({
    id,
    channelType = CHANNEL_TYPE.USER_DM,
    sessionId,
    peerId = 'user',
    role,
    content,
    rawMeta = {},
    createdAt,
  }) {
    const finalId = id || generateId('msg');
    const t = createdAt ?? nowMs(this.clock);
    this.db
      .prepare(
        `INSERT INTO l3_messages
          (id, channel_type, session_id, peer_id, role, content, raw_meta_json, created_at, l1_flushed)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`
      )
      .run(finalId, channelType, sessionId, peerId, role, String(content ?? ''), JSON.stringify(rawMeta), t);
    return finalId;
  }

  listUnflushedL3Messages({ channelType = null, excludeSessionId = null, sessionId = null } = {}) {
    const where = ['l1_flushed = 0'];
    const params = [];
    if (channelType) {
      where.push('channel_type = ?');
      params.push(channelType);
    }
    if (excludeSessionId) {
      where.push('session_id != ?');
      params.push(excludeSessionId);
    }
    if (sessionId) {
      where.push('session_id = ?');
      params.push(sessionId);
    }
    return this.db
      .prepare(`SELECT * FROM l3_messages WHERE ${where.join(' AND ')} ORDER BY created_at ASC`)
      .all(...params)
      .map(r => ({ ...r, rawMeta: safeJsonParse(r.raw_meta_json, {}) }));
  }

  markL3MessagesL1Flushed(ids) {
    if (!ids || ids.length === 0) return;
    const stmt = this.db.prepare('UPDATE l3_messages SET l1_flushed = 1 WHERE id = ?');
    for (const id of ids) stmt.run(id);
  }

  listUndiarizedL3Messages({ channelTypes = null, sessionId = null } = {}) {
    const where = ['diary_id IS NULL'];
    const params = [];
    if (channelTypes && channelTypes.length > 0) {
      where.push(`channel_type IN (${channelTypes.map(() => '?').join(',')})`);
      params.push(...channelTypes);
    }
    if (sessionId) {
      where.push('session_id = ?');
      params.push(sessionId);
    }
    return this.db
      .prepare(`SELECT * FROM l3_messages WHERE ${where.join(' AND ')} ORDER BY created_at ASC`)
      .all(...params)
      .map(r => ({ ...r, rawMeta: safeJsonParse(r.raw_meta_json, {}) }));
  }

  linkL3MessagesToDiary(messageIds, diaryId) {
    if (!messageIds || messageIds.length === 0) return;
    const stmt = this.db.prepare('UPDATE l3_messages SET diary_id = ? WHERE id = ?');
    for (const id of messageIds) stmt.run(diaryId, id);
  }

  readL3Slice({ sessionId, messageIds = null, limit = 50 }) {
    if (messageIds && messageIds.length > 0) {
      const ph = messageIds.map(() => '?').join(',');
      return this.db
        .prepare(`SELECT * FROM l3_messages WHERE id IN (${ph}) ORDER BY created_at ASC`)
        .all(...messageIds);
    }
    return this.db
      .prepare('SELECT * FROM l3_messages WHERE session_id = ? ORDER BY created_at ASC LIMIT ?')
      .all(sessionId, limit);
  }

  // --- 附件原件 ---

  insertAttachment({
    id,
    sessionId,
    turnId = '',
    name,
    mimeType = 'text/plain',
    byteSize = 0,
    estimatedTokens = 0,
    contentText = '',
    imageDataUrl = '',
    mode = 'ephemeral',
    stubText = '',
    ttlRemaining = 0,
  }) {
    const t = nowMs(this.clock);
    const finalId = id || generateId('A');
    this.db
      .prepare(
        `INSERT INTO l3_attachments
          (id, session_id, turn_id, name, mime_type, byte_size, estimated_tokens, content_text,
           image_data_url, mode, stub_text, ttl_remaining, folded, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
      )
      .run(
        finalId,
        sessionId,
        turnId,
        name,
        mimeType,
        byteSize,
        estimatedTokens,
        contentText,
        imageDataUrl,
        mode,
        stubText,
        ttlRemaining,
        t,
        t
      );
    return this.getAttachment(finalId);
  }

  // ==================== 关系日志（Relationship Log）操作 ====================

  upsertRelationship({
    peerId,
    displayName,
    relationType = 'human_friend',
    briefSummary = '',
    boundaryNote = '',
  }) {
    const t = nowMs(this.clock);
    this.db
      .prepare(
        `INSERT INTO relationships (peer_id, display_name, relation_type, brief_summary, boundary_note, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(peer_id) DO UPDATE SET
           display_name = excluded.display_name,
           relation_type = excluded.relation_type,
           brief_summary = excluded.brief_summary,
           boundary_note = excluded.boundary_note,
           updated_at = excluded.updated_at`
      )
      .run(peerId, displayName || peerId, relationType, briefSummary, boundaryNote, t);
    return this.getRelationship(peerId);
  }

  getRelationship(peerId) {
    if (!peerId) return null;
    return this.db.prepare('SELECT * FROM relationships WHERE peer_id = ?').get(peerId) || null;
  }

  listRelationships() {
    return this.db.prepare('SELECT * FROM relationships ORDER BY updated_at DESC').all();
  }

  /**
   * 跨全库 L3 关键词检索（供 read_l3_raw 精准查证）
   */
  searchL3Messages({ query = '', sessionId = null, limit = 12 } = {}) {
    const where = [];
    const params = [];
    if (sessionId) {
      where.push('session_id = ?');
      params.push(sessionId);
    }
    if (query && String(query).trim()) {
      where.push('content LIKE ?');
      params.push(`%${String(query).trim()}%`);
    }
    const sql = `SELECT * FROM l3_messages ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                 ORDER BY created_at DESC LIMIT ?`;
    params.push(limit);
    return this.db.prepare(sql).all(...params);
  }

  getAttachment(id) {
    const row = this.db.prepare('SELECT * FROM l3_attachments WHERE id = ?').get(id);
    if (!row) return null;
    return { ...row, folded: Boolean(row.folded) };
  }

  listSessionAttachments(sessionId) {
    return this.db
      .prepare('SELECT * FROM l3_attachments WHERE session_id = ? ORDER BY created_at ASC')
      .all(sessionId)
      .map(r => ({ ...r, folded: Boolean(r.folded) }));
  }

  updateAttachment(id, patch = {}) {
    const cur = this.getAttachment(id);
    if (!cur) return null;
    const t = nowMs(this.clock);
    const next = {
      mode: patch.mode ?? cur.mode,
      stub_text: patch.stubText ?? patch.stub_text ?? cur.stub_text,
      ttl_remaining: patch.ttlRemaining ?? patch.ttl_remaining ?? cur.ttl_remaining,
      folded: patch.folded !== undefined ? (patch.folded ? 1 : 0) : cur.folded ? 1 : 0,
    };
    this.db
      .prepare(
        `UPDATE l3_attachments
         SET mode = ?, stub_text = ?, ttl_remaining = ?, folded = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(next.mode, next.stub_text, next.ttl_remaining, next.folded, t, id);
    return this.getAttachment(id);
  }

  // ==================== 会话运行态 ====================

  getOrCreateSession(sessionId, { channelType = CHANNEL_TYPE.USER_DM, peerId = 'user' } = {}) {
    let row = this.db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId);
    if (!row) {
      const t = nowMs(this.clock);
      this.db
        .prepare(
          `INSERT INTO sessions
            (session_id, channel_type, peer_id, mode, last_inference_at, l1_version_synced,
             l1_snapshot_text, dynamic_tokens, in_tool_loop, pending_prefetch_json,
             ledger_json, active_messages_json, compaction_count, compaction_warning_sent, status, updated_at)
           VALUES (?, ?, ?, ?, 0, 0, '', 0, 0, '[]', '{}', '[]', 0, 0, 'open', ?)`
        )
        .run(sessionId, channelType, peerId, CONTEXT_MODE.CHAT, t);
      row = this.db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId);
    }
    return this._hydrateSession(row);
  }

  _hydrateSession(row) {
    if (!row) return null;
    return {
      sessionId: row.session_id,
      channelType: row.channel_type,
      peerId: row.peer_id,
      mode: row.mode,
      lastInferenceAt: row.last_inference_at,
      l1VersionSynced: row.l1_version_synced,
      l1SnapshotText: row.l1_snapshot_text,
      dynamicTokens: row.dynamic_tokens,
      inToolLoop: Boolean(row.in_tool_loop),
      pendingPrefetch: safeJsonParse(row.pending_prefetch_json, []),
      ledger: safeJsonParse(row.ledger_json, {}),
      activeMessages: safeJsonParse(row.active_messages_json, []),
      compactionCount: row.compaction_count,
      compactionWarningSent: Boolean(row.compaction_warning_sent),
      status: row.status,
      updatedAt: row.updated_at,
    };
  }

  saveSession(session) {
    const t = nowMs(this.clock);
    this.db
      .prepare(
        `UPDATE sessions SET
           channel_type = ?,
           peer_id = ?,
           mode = ?,
           last_inference_at = ?,
           l1_version_synced = ?,
           l1_snapshot_text = ?,
           dynamic_tokens = ?,
           in_tool_loop = ?,
           pending_prefetch_json = ?,
           ledger_json = ?,
           active_messages_json = ?,
           compaction_count = ?,
           compaction_warning_sent = ?,
           status = ?,
           updated_at = ?
         WHERE session_id = ?`
      )
      .run(
        session.channelType,
        session.peerId,
        session.mode,
        session.lastInferenceAt,
        session.l1VersionSynced,
        session.l1SnapshotText || '',
        session.dynamicTokens,
        session.inToolLoop ? 1 : 0,
        JSON.stringify(session.pendingPrefetch || []),
        JSON.stringify(session.ledger || {}),
        JSON.stringify(session.activeMessages || []),
        session.compactionCount || 0,
        session.compactionWarningSent ? 1 : 0,
        session.status || 'open',
        t,
        session.sessionId
      );
    return this.getOrCreateSession(session.sessionId);
  }

  listSessions() {
    return this.db
      .prepare('SELECT * FROM sessions ORDER BY updated_at DESC')
      .all()
      .map(r => this._hydrateSession(r));
  }

  // ==================== 日程与 Heartbeat ====================

  createSchedule({ id, purpose, dueAt, channelType = CHANNEL_TYPE.SCHEDULE, peerId = 'user' }) {
    const finalId = id || generateId('sch');
    this.db
      .prepare(
        `INSERT INTO schedules (id, purpose, due_at, channel_type, peer_id, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?)`
      )
      .run(finalId, purpose, dueAt, channelType, peerId, nowMs(this.clock));
    return this.db.prepare('SELECT * FROM schedules WHERE id = ?').get(finalId);
  }

  listDueSchedules(now = nowMs(this.clock)) {
    return this.db
      .prepare(`SELECT * FROM schedules WHERE status = 'pending' AND due_at <= ? ORDER BY due_at ASC`)
      .all(now);
  }

  listSchedules() {
    return this.db.prepare('SELECT * FROM schedules ORDER BY due_at ASC').all();
  }

  completeSchedule(id, resultNote) {
    this.db
      .prepare(`UPDATE schedules SET status = 'done', result_note = ?, completed_at = ? WHERE id = ?`)
      .run(resultNote, nowMs(this.clock), id);
  }

  logHeartbeat({ gatePassed, gateReason, actionType = 'sleep', summary = '' }) {
    const id = generateId('hb');
    const t = nowMs(this.clock);
    this.db
      .prepare(
        `INSERT INTO heartbeat_log (id, checked_at, gate_passed, gate_reason, action_type, summary)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(id, t, gatePassed ? 1 : 0, gateReason, actionType, summary);
    return id;
  }

  getLastHeartbeat() {
    return this.db.prepare('SELECT * FROM heartbeat_log ORDER BY checked_at DESC LIMIT 1').get() || null;
  }
}
