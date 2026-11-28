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
    this._txDepth = 0;
    this.l2IndexVersion = 0;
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

  /**
   * 原子事务包装器（支持可重入，避免嵌套 BEGIN 报错）
   */
  transaction(fn) {
    if (this._txDepth > 0) {
      return fn();
    }
    this.db.exec('BEGIN IMMEDIATE');
    this._txDepth += 1;
    try {
      const res = fn();
      this.db.exec('COMMIT');
      return res;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    } finally {
      this._txDepth -= 1;
    }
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
        diary_reviewed INTEGER NOT NULL DEFAULT 0,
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
        aliases_json TEXT NOT NULL DEFAULT '[]',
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

      CREATE TABLE IF NOT EXISTS lexicon_entries (
        id TEXT PRIMARY KEY,
        term TEXT NOT NULL,
        term_lower TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'slang',
        entity_id TEXT NOT NULL DEFAULT '',
        targets_json TEXT NOT NULL DEFAULT '[]',
        scope TEXT NOT NULL DEFAULT 'global',
        note TEXT NOT NULL DEFAULT '',
        hit_count INTEGER NOT NULL DEFAULT 0,
        last_used_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(term_lower, scope)
      );

      CREATE INDEX IF NOT EXISTS idx_lexicon_scope ON lexicon_entries(scope, updated_at);
    `);

    // 幂等迁移：兼容已有旧库缺少 diary_reviewed / image_data_url / aliases_json / lexicon kind,entity_id 列
    const l3Cols = this.db.prepare('PRAGMA table_info(l3_messages)').all().map(c => c.name);
    if (!l3Cols.includes('diary_reviewed')) {
      this.db.exec('ALTER TABLE l3_messages ADD COLUMN diary_reviewed INTEGER NOT NULL DEFAULT 0;');
      this.db.exec('UPDATE l3_messages SET diary_reviewed = 1 WHERE diary_id IS NOT NULL;');
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_l3_diary_reviewed ON l3_messages(diary_reviewed, created_at);');
    const attCols = this.db.prepare('PRAGMA table_info(l3_attachments)').all().map(c => c.name);
    if (!attCols.includes('image_data_url')) {
      this.db.exec("ALTER TABLE l3_attachments ADD COLUMN image_data_url TEXT NOT NULL DEFAULT '';");
    }
    const relCols = this.db.prepare('PRAGMA table_info(relationships)').all().map(c => c.name);
    if (!relCols.includes('aliases_json')) {
      this.db.exec("ALTER TABLE relationships ADD COLUMN aliases_json TEXT NOT NULL DEFAULT '[]';");
    }
    const lexCols = this.db.prepare('PRAGMA table_info(lexicon_entries)').all().map(c => c.name);
    if (!lexCols.includes('kind')) {
      this.db.exec("ALTER TABLE lexicon_entries ADD COLUMN kind TEXT NOT NULL DEFAULT 'slang';");
    }
    if (!lexCols.includes('entity_id')) {
      this.db.exec("ALTER TABLE lexicon_entries ADD COLUMN entity_id TEXT NOT NULL DEFAULT '';");
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_lexicon_entity ON lexicon_entries(kind, entity_id);');
    this._migrateLegacyAliasesToLexicon();
  }

  _migrateLegacyAliasesToLexicon() {
    const rels = this.db.prepare('SELECT peer_id, display_name, aliases_json FROM relationships').all();
    if (rels.length === 0) return;
    this.transaction(() => {
      for (const rel of rels) {
        const legacyAliases = safeJsonParse(rel.aliases_json, []);
        if (!Array.isArray(legacyAliases) || legacyAliases.length === 0) continue;
        const canonical = rel.peer_id === 'user' ? this.getUserName() : rel.display_name || '';
        if (!canonical) continue;
        for (const nick of legacyAliases) {
          this.upsertLexiconEntry({
            term: nick,
            targets: [canonical],
            kind: 'alias',
            entityId: rel.peer_id,
            scope: rel.peer_id || 'global',
            note: `${canonical}的昵称`,
          });
        }
      }
    });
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
    this.l2IndexVersion += 1;
    return clean;
  }

  /**
   * 获取 Agent 自身称呼：优先读 runtime_vars['self']，否则自动从 L0-a 的「你是XX」中提取
   */
  getAgentName() {
    const explicit = this.getVar('self', '').trim();
    if (explicit) return explicit;
    const row = this.db.prepare("SELECT content FROM l0_sections WHERE section_key = 'l0a'").get();
    const m = /你是\s*([^\s（(，。,.!！?？:：]+)/.exec(row?.content || '');
    return m ? m[1].trim() : '';
  }

  setAgentName(name) {
    const clean = String(name || '').trim();
    if (clean) {
      this.setVar('self', clean);
      this.l2IndexVersion += 1;
    }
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
   * 后台元数据与呈现分离：渲染进 L0-c 给主模型看时，绝不输出时间戳、ID 或机器状态字段；
   * 若历史旧数据中 title 后半截与 content 开头重复（如「持续挂念：XXX：XXX...」），自动去重前缀。
   */
  _syncRenderedL0c() {
    const active = this.listL0cThreads('active');
    const rendered = active
      .map(item => {
        let title = String(item.title || '').trim();
        const content = String(item.content || '').trim();
        const colonIdx = title.search(/[：:]/);
        if (colonIdx > 0) {
          const prefixLabel = title.slice(0, colonIdx).trim();
          const tailSnippet = title.slice(colonIdx + 1).trim();
          if (tailSnippet && content.startsWith(tailSnippet)) {
            title = prefixLabel;
          }
        }
        if (!title || content.startsWith(`${title}：`) || content.startsWith(`${title}:`)) {
          return `- ${content}`;
        }
        return `- ${title}：${content}`;
      })
      .join('\n');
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

  updateL1ItemContent(id, { content, priority = undefined } = {}) {
    const t = nowMs(this.clock);
    if (priority !== undefined) {
      this.db
        .prepare('UPDATE l1_items SET content = ?, priority = ?, updated_at = ? WHERE id = ?')
        .run(String(content ?? ''), priority, t, id);
    } else {
      this.db
        .prepare('UPDATE l1_items SET content = ?, updated_at = ? WHERE id = ?')
        .run(String(content ?? ''), t, id);
    }
    this.bumpL1Version();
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

    this.transaction(() => {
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
    });

    this.l2IndexVersion += 1;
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

  /**
   * 查询 L2 日记库：AI 有权知道自己的一切记忆与经历，绝不在数据库层对记忆上锁。
   */
  listDiaries({ limit = 500 } = {}) {
    const sql = `SELECT * FROM l2_diaries ORDER BY created_at DESC LIMIT ?`;
    return this.db.prepare(sql).all(limit).map(r => this._hydrateDiary(r));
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

  updateDiaryEmbedding(id, embedding = []) {
    this.db
      .prepare('UPDATE l2_diaries SET embedding_json = ? WHERE id = ?')
      .run(JSON.stringify(Array.isArray(embedding) ? embedding : []), id);
    this.l2IndexVersion += 1;
  }

  getDiaryTemperatureMap() {
    const rows = this.db
      .prepare('SELECT id, temperature, last_warmed_at, reignite_flagged FROM l2_diaries')
      .all();
    const map = new Map();
    for (const r of rows) {
      map.set(r.id, {
        temperature: r.temperature,
        lastWarmedAt: r.last_warmed_at,
        reigniteFlagged: Boolean(r.reignite_flagged),
      });
    }
    return map;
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
    this.transaction(() => {
      const stmt = this.db.prepare('UPDATE l3_messages SET l1_flushed = 1 WHERE id = ?');
      for (const id of ids) stmt.run(id);
    });
  }

  listUndiarizedL3Messages({ channelTypes = null, sessionId = null } = {}) {
    const where = ['diary_reviewed = 0', 'diary_id IS NULL'];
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

  markL3MessagesDiaryReviewed(messageIds) {
    if (!messageIds || messageIds.length === 0) return;
    this.transaction(() => {
      const stmt = this.db.prepare('UPDATE l3_messages SET diary_reviewed = 1 WHERE id = ?');
      for (const id of messageIds) stmt.run(id);
    });
  }

  linkL3MessagesToDiary(messageIds, diaryId) {
    if (!messageIds || messageIds.length === 0) return;
    this.transaction(() => {
      const stmt = this.db.prepare('UPDATE l3_messages SET diary_id = ?, diary_reviewed = 1 WHERE id = ?');
      for (const id of messageIds) stmt.run(diaryId, id);
    });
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

  // ==================== 关系日志（Relationship Log + 昵称别名）操作 ====================

  _normalizeAliases(input, excludeName = '') {
    const rawList = Array.isArray(input)
      ? input
      : typeof input === 'string'
        ? input.split(/[,，、/|；;]+/)
        : [];
    const excludeLower = String(excludeName || '').trim().toLowerCase();
    const seen = new Set();
    const out = [];
    for (const item of rawList) {
      const clean = String(item || '').trim().replace(/^["'「」『』]+|["'「」『』]+$/g, '');
      if (!clean) continue;
      const lower = clean.toLowerCase();
      if (excludeLower && lower === excludeLower) continue;
      if (seen.has(lower)) continue;
      seen.add(lower);
      out.push(clean);
    }
    return out;
  }

  _hydrateRelationship(row) {
    if (!row) return null;
    // 统一权威源：从 lexicon_entries(kind='alias', entity_id=peer_id) 读取全部昵称，并兼容旧 aliases_json
    const lexAliases = this.db
      .prepare(
        "SELECT term FROM lexicon_entries WHERE kind = 'alias' AND entity_id = ? ORDER BY updated_at ASC"
      )
      .all(row.peer_id)
      .map(r => r.term);
    const legacyAliases = safeJsonParse(row.aliases_json, []);
    const aliases = this._normalizeAliases([...lexAliases, ...legacyAliases], row.display_name);
    return {
      ...row,
      aliases,
    };
  }

  upsertRelationship({
    peerId,
    displayName = undefined,
    aliases = undefined,
    addAliases = undefined,
    removeAliases = undefined,
    relationType = undefined,
    briefSummary = undefined,
    boundaryNote = undefined,
  }) {
    const t = nowMs(this.clock);
    const existing = this.getRelationship(peerId);
    const finalName =
      displayName !== undefined ? String(displayName ?? '').trim() : existing?.display_name || '';
    const finalType = relationType ?? existing?.relation_type ?? 'human_friend';
    const finalBrief = briefSummary !== undefined ? String(briefSummary ?? '') : existing?.brief_summary || '';
    const finalBoundary =
      boundaryNote !== undefined ? String(boundaryNote ?? '') : existing?.boundary_note || '';

    let nextAliases = existing?.aliases ? [...existing.aliases] : [];
    const replacedAliases = aliases !== undefined;
    if (replacedAliases) {
      nextAliases = this._normalizeAliases(aliases, finalName);
    }
    if (addAliases !== undefined) {
      const additions = this._normalizeAliases(addAliases, finalName);
      nextAliases = this._normalizeAliases([...nextAliases, ...additions], finalName);
    }
    if (removeAliases !== undefined) {
      const toRemove = new Set(this._normalizeAliases(removeAliases).map(x => x.toLowerCase()));
      nextAliases = nextAliases.filter(a => !toRemove.has(a.toLowerCase()));
    } else {
      nextAliases = this._normalizeAliases(nextAliases, finalName);
    }

    this.db
      .prepare(
        `INSERT INTO relationships (peer_id, display_name, aliases_json, relation_type, brief_summary, boundary_note, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(peer_id) DO UPDATE SET
           display_name = excluded.display_name,
           aliases_json = excluded.aliases_json,
           relation_type = excluded.relation_type,
           brief_summary = excluded.brief_summary,
           boundary_note = excluded.boundary_note,
           updated_at = excluded.updated_at`
      )
      .run(peerId, finalName, JSON.stringify(nextAliases), finalType, finalBrief, finalBoundary, t);

    // 统一收口：将联系人/User 昵称同步写入 Living Lexicon（kind='alias', entity_id=peerId）
    const canonicalTarget = peerId === 'user' ? this.getUserName() : finalName;
    if (replacedAliases || removeAliases !== undefined) {
      const keepLower = new Set(nextAliases.map(a => a.toLowerCase()));
      const curLex = this.db
        .prepare("SELECT id, term_lower FROM lexicon_entries WHERE kind = 'alias' AND entity_id = ?")
        .all(peerId);
      for (const row of curLex) {
        if (!keepLower.has(row.term_lower)) {
          this.db.prepare('DELETE FROM lexicon_entries WHERE id = ?').run(row.id);
        }
      }
    }
    if (canonicalTarget && nextAliases.length > 0) {
      for (const nick of nextAliases) {
        this.upsertLexiconEntry({
          term: nick,
          targets: [canonicalTarget],
          kind: 'alias',
          entityId: peerId,
          scope: peerId || 'global',
          note: `${canonicalTarget}的昵称`,
        });
      }
    }

    this.l2IndexVersion += 1;
    return this.getRelationship(peerId);
  }

  getRelationship(peerId) {
    if (!peerId) return null;
    const row = this.db.prepare('SELECT * FROM relationships WHERE peer_id = ?').get(peerId);
    return this._hydrateRelationship(row);
  }

  listRelationships() {
    return this.db
      .prepare('SELECT * FROM relationships ORDER BY updated_at DESC')
      .all()
      .map(r => this._hydrateRelationship(r));
  }

  findRelationshipByNameOrAlias(name) {
    const target = String(name || '').trim().toLowerCase();
    if (!target) return null;
    for (const rel of this.listRelationships()) {
      if (rel.display_name && rel.display_name.trim().toLowerCase() === target) return rel;
      if ((rel.aliases || []).some(a => a.toLowerCase() === target)) return rel;
    }
    return null;
  }

  /**
   * 获取 Agent 自身在当前圈子（或全局）已登记的全部昵称（来自统一词表 kind='alias', entity_id='self'）
   */
  getSelfAliases({ currentScope = null } = {}) {
    const entries = this.getEffectiveLexiconEntries({ currentScope });
    const selfName = this.getAgentName().toLowerCase();
    return entries
      .filter(e => e.kind === 'alias' && e.entity_id === 'self' && e.term_lower !== selfName)
      .map(e => e.term);
  }

  /**
   * 返回某位联系人（或 User）的全部已知称呼：[正式名, ...昵称]，统一从 Living Lexicon 汇总，绝不含底层 peer_id
   */
  getPeerNameAndAliases(peerId) {
    if (!peerId || peerId === 'self') return [];
    const lexAliases = this.db
      .prepare("SELECT term FROM lexicon_entries WHERE kind = 'alias' AND entity_id = ? ORDER BY updated_at ASC")
      .all(peerId)
      .map(r => r.term);
    if (peerId === 'user') {
      const userName = this.getUserName();
      const userRel = this.getRelationship('user');
      return this._normalizeAliases([userName, ...lexAliases, ...(userRel?.aliases || [])]);
    }
    const rel = this.getRelationship(peerId);
    if (!rel && lexAliases.length === 0) return [];
    return this._normalizeAliases([rel?.display_name || '', ...lexAliases, ...(rel?.aliases || [])]);
  }

  /**
   * 返回全库所有实体的「正式名 + 昵称」关联组（含 User、联系人与 Agent 自身昵称），统一由 Living Lexicon 派生
   */
  getAllEntityAliasGroups() {
    const groups = [];
    const seenEntityIds = new Set();

    const userNames = this.getPeerNameAndAliases('user');
    if (userNames.length >= 2) {
      seenEntityIds.add('user');
      groups.push({
        peerId: 'user',
        displayName: userNames[0],
        aliases: userNames.slice(1),
        names: userNames,
      });
    }

    const selfName = this.getAgentName();
    const selfAliases = this.getSelfAliases();
    if (selfName && selfAliases.length > 0) {
      seenEntityIds.add('self');
      groups.push({
        peerId: 'self',
        displayName: selfName,
        aliases: selfAliases,
        names: this._normalizeAliases([selfName, ...selfAliases]),
      });
    }

    for (const rel of this.listRelationships()) {
      if (rel.peer_id === 'user' || seenEntityIds.has(rel.peer_id)) continue;
      const names = this._normalizeAliases([rel.display_name, ...(rel.aliases || [])]);
      if (names.length > 0) {
        seenEntityIds.add(rel.peer_id);
        groups.push({
          peerId: rel.peer_id,
          displayName: rel.display_name || names[0],
          aliases: rel.aliases || [],
          names,
        });
      }
    }
    return groups;
  }

  /**
   * 统一解析面向模型呈现的人物称呼，避免把底层 peer_id（如 friend-alice）与她起的名字同时暴露给她：
   * - 'user' -> 当前注册的 ${user} 昵称
   * - 'self' -> '自己'
   * - 其他 peer -> 优先使用 relationships.display_name（可由她自己填写），未命名时返回中性称呼而非原始 peer_id
   */
  resolvePeerDisplayName(peerId, { fallback = '未命名联系人' } = {}) {
    if (!peerId || peerId === 'user') return this.getUserName();
    if (peerId === 'self') return '自己';
    const rel = this.getRelationship(peerId);
    if (rel && rel.display_name && rel.display_name.trim()) {
      return rel.display_name.trim();
    }
    return fallback;
  }

  // ==================== 动态语义词表 / 小圈子黑话本（Living Lexicon） ====================

  static LEXICON_STOPWORDS = new Set([
    '今天', '明天', '昨天', '刚才', '现在', '以前', '以后', '最近',
    '不错', '厉害', '可以', '好的', '好哒', '谢谢', '哈哈', '哈哈哈',
    '什么', '怎么', '为什么', '那个', '这个', '这里', '那里', '一下',
    '我们', '你们', '他们', '她们', '自己', '东西', '事情', '问题',
    '时间', '时候', '喜欢', '开心', '难过', '感觉', '觉得', '然后',
    '但是', '因为', '所以', '如果', '就是', '不是', '没有', '已经',
    'ok', 'yes', 'no', 'hi', 'hello', 'good', 'nice',
  ]);

  _hydrateLexiconRow(row) {
    if (!row) return null;
    return {
      ...row,
      targets: safeJsonParse(row.targets_json, []),
    };
  }

  /**
   * 自动识别词条是否属于人物昵称（联系人 / User / Agent 自身），归入统一词表：
   * - 命中 Agent 自身名或「我/自己」 -> kind='alias', entity_id='self'（并把「我/自己」规范化为 Agent 本名）
   * - 命中 User 昵称 -> kind='alias', entity_id='user'
   * - 命中已有联系人正式名或既有别名 -> kind='alias', entity_id=rel.peer_id
   * - 其余黑话/新梗/专名简称 -> kind='slang', entity_id=''
   */
  _inferLexiconKindAndEntity({ targets, kind = '', entityId = '' }) {
    const agentName = this.getAgentName();
    const userName = this.getUserName();
    const normalizedTargets = [];
    let inferredKind = kind || '';
    let inferredEntity = entityId || '';

    for (const rawT of targets || []) {
      const clean = String(rawT || '').trim();
      if (!clean) continue;
      const lower = clean.toLowerCase();

      if (clean === '我' || clean === '自己' || clean === '本人' || (agentName && lower === agentName.toLowerCase())) {
        if (!inferredKind) inferredKind = 'alias';
        if (!inferredEntity) inferredEntity = 'self';
        if (agentName) normalizedTargets.push(agentName);
        continue;
      }
      if (userName && lower === userName.toLowerCase()) {
        if (!inferredKind) inferredKind = 'alias';
        if (!inferredEntity) inferredEntity = 'user';
        normalizedTargets.push(userName);
        continue;
      }
      const matchedRel = this.findRelationshipByNameOrAlias(clean);
      if (matchedRel && matchedRel.peer_id !== 'user') {
        if (!inferredKind) inferredKind = 'alias';
        if (!inferredEntity) inferredEntity = matchedRel.peer_id;
        normalizedTargets.push(matchedRel.display_name || clean);
        continue;
      }
      normalizedTargets.push(clean);
    }

    return {
      kind: inferredKind || 'slang',
      entityId: inferredEntity || '',
      targets: normalizedTargets,
    };
  }

  /**
   * 写入或演化一条动态语义词表/昵称/小圈子黑话（平时 0 Token，不进 L0/L1）：
   * - 人物昵称（联系人、User、Agent 自己）与黑话/新梗统一收口至本表；
   * - 自动拦截单字与高频泛词（防词表爆炸污染检索）；
   * - 同 (term, scope) 再次写入直接更新释义与 updated_at（解决半年换新梗的语义漂移）；
   * - 单条关联锚点词最多保留 5 个精炼词元，兼顾 BM25 命中与 Embedding 语义聚焦。
   */
  upsertLexiconEntry({
    term,
    targets = undefined,
    addTargets = undefined,
    kind = undefined,
    entityId = undefined,
    scope = 'global',
    note = undefined,
  }) {
    const cleanTerm = String(term || '').trim().replace(/^["'「」『』]+|["'「」『』]+$/g, '');
    const lowerTerm = cleanTerm.toLowerCase();
    if (cleanTerm.length < 2 || MemoryDatabase.LEXICON_STOPWORDS.has(lowerTerm)) {
      return null;
    }

    const cleanScope = String(scope || 'global').trim() || 'global';
    const existing = this.getLexiconEntry(cleanTerm, cleanScope);
    const t = nowMs(this.clock);

    const rawCandidates = [];
    if (targets !== undefined) {
      rawCandidates.push(...this._normalizeAliases(targets, cleanTerm));
    } else if (existing?.targets) {
      rawCandidates.push(...existing.targets);
    }
    if (addTargets !== undefined) {
      rawCandidates.push(...this._normalizeAliases(addTargets, cleanTerm));
    }

    const inferred = this._inferLexiconKindAndEntity({
      targets: rawCandidates,
      kind: kind ?? existing?.kind ?? '',
      entityId: entityId ?? existing?.entity_id ?? '',
    });

    const nextTargets = this._normalizeAliases(inferred.targets, cleanTerm)
      .filter(x => x.length >= 2 && !MemoryDatabase.LEXICON_STOPWORDS.has(x.toLowerCase()))
      .slice(0, 5);
    if (nextTargets.length === 0) return null;

    const finalKind = inferred.kind;
    const finalEntityId = inferred.entityId;
    const finalNote = note !== undefined ? String(note ?? '').trim() : existing?.note || '';
    const finalId = existing?.id || generateId('lex');

    this.db
      .prepare(
        `INSERT INTO lexicon_entries
          (id, term, term_lower, kind, entity_id, targets_json, scope, note, hit_count, last_used_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
         ON CONFLICT(term_lower, scope) DO UPDATE SET
           term = excluded.term,
           kind = excluded.kind,
           entity_id = excluded.entity_id,
           targets_json = excluded.targets_json,
           note = excluded.note,
           updated_at = excluded.updated_at`
      )
      .run(
        finalId,
        cleanTerm,
        lowerTerm,
        finalKind,
        finalEntityId,
        JSON.stringify(nextTargets),
        cleanScope,
        finalNote,
        t,
        t
      );

    this.l2IndexVersion += 1;
    return this.getLexiconEntry(cleanTerm, cleanScope);
  }

  getLexiconEntry(term, scope = 'global') {
    const lower = String(term || '').trim().toLowerCase();
    if (!lower) return null;
    const row = this.db
      .prepare('SELECT * FROM lexicon_entries WHERE term_lower = ? AND scope = ?')
      .get(lower, String(scope || 'global').trim() || 'global');
    return this._hydrateLexiconRow(row);
  }

  listLexiconEntries({ scope = null } = {}) {
    const rows = scope
      ? this.db
          .prepare('SELECT * FROM lexicon_entries WHERE scope = ? ORDER BY updated_at DESC')
          .all(String(scope))
      : this.db.prepare('SELECT * FROM lexicon_entries ORDER BY updated_at DESC').all();
    return rows.map(r => this._hydrateLexiconRow(r));
  }

  deleteLexiconEntry(term, scope = 'global') {
    const lower = String(term || '').trim().toLowerCase();
    this.db
      .prepare('DELETE FROM lexicon_entries WHERE term_lower = ? AND scope = ?')
      .run(lower, String(scope || 'global').trim() || 'global');
    this.l2IndexVersion += 1;
  }

  touchLexiconEntries(ids = []) {
    if (!Array.isArray(ids) || ids.length === 0) return;
    const t = nowMs(this.clock);
    this.transaction(() => {
      const stmt = this.db.prepare(
        'UPDATE lexicon_entries SET hit_count = hit_count + 1, last_used_at = ? WHERE id = ?'
      );
      for (const id of ids) stmt.run(t, id);
    });
  }

  /**
   * 汇总当前会话可用的动态黑话词条（按圈子优先级去重消歧）：
   * 优先级：当前圈子 scope > global > 其他圈子最新演化词条
   * 既避免 A/B 两个圈子同名黑话串台，又允许无冲突的新梗跨通道互通！
   */
  getEffectiveLexiconEntries({ currentScope = null } = {}) {
    const all = this.listLexiconEntries();
    if (all.length === 0) return [];

    const byTerm = new Map();
    const rankOf = entry => {
      if (currentScope && entry.scope === currentScope) return 3;
      if (entry.scope === 'global') return 2;
      return 1;
    };

    for (const entry of all) {
      const prev = byTerm.get(entry.term_lower);
      if (!prev) {
        byTerm.set(entry.term_lower, entry);
        continue;
      }
      const rCur = rankOf(entry);
      const rPrev = rankOf(prev);
      if (rCur > rPrev || (rCur === rPrev && entry.updated_at > prev.updated_at)) {
        byTerm.set(entry.term_lower, entry);
      }
    }

    return [...byTerm.values()];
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

  getSession(sessionId) {
    const row = this.db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId);
    return this._hydrateSession(row);
  }

  getOrCreateSession(sessionId, { channelType = null, peerId = null } = {}) {
    let row = this.db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId);
    if (!row) {
      const t = nowMs(this.clock);
      const effChannel = channelType || CHANNEL_TYPE.USER_DM;
      const effPeer = peerId || 'user';
      this.db
        .prepare(
          `INSERT INTO sessions
            (session_id, channel_type, peer_id, mode, last_inference_at, l1_version_synced,
             l1_snapshot_text, dynamic_tokens, in_tool_loop, pending_prefetch_json,
             ledger_json, active_messages_json, compaction_count, compaction_warning_sent, status, updated_at)
           VALUES (?, ?, ?, ?, 0, 0, '', 0, 0, '[]', '{}', '[]', 0, 0, 'open', ?)`
        )
        .run(sessionId, effChannel, effPeer, CONTEXT_MODE.CHAT, t);
      row = this.db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId);
    } else if (
      row.last_inference_at === 0 &&
      row.active_messages_json === '[]' &&
      ((channelType && row.channel_type !== channelType) || (peerId && row.peer_id !== peerId))
    ) {
      const nextChannel = channelType || row.channel_type;
      const nextPeer = peerId || row.peer_id;
      this.db
        .prepare('UPDATE sessions SET channel_type = ?, peer_id = ?, updated_at = ? WHERE session_id = ?')
        .run(nextChannel, nextPeer, nowMs(this.clock), sessionId);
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
