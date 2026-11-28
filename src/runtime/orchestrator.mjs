/**
 * Persona Cassette V1 — 后端总控编排器（PersonaCassetteRuntime）
 *
 * 绝对红线：
 * - 上下文组装、L0/L1/L2 挂载、双闸门、工具调用循环、压缩着陆提醒、控制信道解析/剥离、
 *   附件折叠与记忆代谢 100% 由本后端完成；
 * - 前端或任何外部聊天入口只负责提交原始用户输入并展示后端返回的干净回复。
 */

import {
  CHANNEL_TYPE,
  CONTEXT_MODE,
  DEFAULT_CONFIG,
  L1_SLOT,
  nowMs,
} from '../contracts/types.mjs';
import {
  assertEmbeddingProvider,
  assertLLMProvider,
  assertToolRegistry,
} from '../contracts/interfaces.mjs';
import { parseAndStripControlChannel } from '../contracts/control-channel.mjs';
import { MemoryDatabase } from '../storage/database.mjs';
import { renderAgentsDocument } from '../storage/agents-renderer.mjs';
import { ContextManager } from '../injection/context-manager.mjs';
import {
  applyAttachmentDirectives,
  ingestAttachments,
  setAttachmentPinned,
} from '../injection/attachment-manager.mjs';
import { evaluateContextMode } from '../injection/mode-engine.mjs';
import { TimetempMemoBackend, applyTimetempWarmthFeedback } from '../recall/timetemp-memo.mjs';
import { AdaptiveRecallRouter, RiverMemoSlotBackend } from '../recall/rivermemo-slot.mjs';
import { RecallPipeline } from '../recall/recall-pipeline.mjs';
import { L1Steward } from '../consolidation/l1-steward.mjs';
import { DiaryConsolidator, buildDiaryEmbeddingText } from '../consolidation/diary-consolidator.mjs';
import { LifecycleManager } from '../consolidation/lifecycle-manager.mjs';
import { ProactiveAndSocialEngine } from '../consolidation/proactive-social.mjs';
import { LocalDeterministicEmbeddingProvider } from '../providers/embedding-provider.mjs';
import { HeuristicDemoLLMProvider } from '../providers/llm-provider.mjs';

/**
 * 内置默认受控工具注册表：
 * 严格遵循三级记忆下钻顺序：简报(Brief) → L2 原文(read_l2_diary，带 l3_pointer) → L3 原文(read_l3_raw)
 */
export class DefaultToolRegistry {
  constructor(db, { clock = () => Date.now(), config = DEFAULT_CONFIG } = {}) {
    this.db = db;
    this.clock = clock;
    this.config = config;
    this.customTools = new Map();
  }

  register(def, handler) {
    this.customTools.set(def.name, { def, handler });
  }

  listDefinitions() {
    const builtins = [
      {
        name: 'read_l2_diary',
        description:
          '第一步下钻：根据 L2 记忆简报的 diaryId（或关键词）读取完整的 L2 详版日记原文（body）及其指向 L3 原始对话的 l3_pointer 指针。',
        parameters: {
          type: 'object',
          properties: {
            diaryId: { type: 'string', description: 'L2 日记 ID，例如 D-hist-stomach' },
            query: { type: 'string', description: '可选：未记住 ID 时按关键词查找对应 L2 日记' },
          },
        },
      },
      {
        name: 'read_l3_raw',
        description:
          '第二步下钻：仅在 L2 详版仍不足以核对逐字细节时，凭 L2 返回的 l3_pointer（sessionId / messageIds）或附件 ID 读取硬盘上无损的 L3 原始对话记录或附件原件。',
        parameters: {
          type: 'object',
          properties: {
            sessionId: { type: 'string', description: '来自 l3_pointer 的历史会话 ID' },
            messageIds: {
              type: 'array',
              items: { type: 'string' },
              description: '来自 l3_pointer 的精确消息 ID 列表',
            },
            attachmentId: { type: 'string', description: '可选：按附件 ID 调回已折叠附件原件' },
            offset: { type: 'integer', description: '可选：长文本附件分页起始字符偏移（默认 0）' },
            maxChars: { type: 'integer', description: '可选：单次读取最大字符数（默认 4000，上限 12000）' },
            query: { type: 'string', description: '可选：跨全库 L3 关键词精确查证' },
          },
        },
      },
    ];
    for (const { def } of this.customTools.values()) builtins.push(def);
    return builtins;
  }

  async execute(name, args = {}, context = {}) {
    if (this.customTools.has(name)) {
      return this.customTools.get(name).handler(args, context);
    }

    if (name === 'read_l2_diary') {
      let diary = args.diaryId ? this.db.getDiaryById(String(args.diaryId).trim()) : null;
      if (!diary && args.query) {
        const q = String(args.query).trim();
        const all = this.db.listDiaries({ limit: 200 });
        diary =
          all.find(d => d.briefCue.includes(q) || d.body.includes(q) || d.tags.some(t => t.includes(q))) ||
          null;
      }
      if (!diary) {
        return { ok: false, output: `未找到对应的 L2 日记（diaryId=${args.diaryId || ''}, query=${args.query || ''}）。` };
      }
      // 主动翻阅 L2 详版视为真唤醒涨水；若本轮召回升格已对其加过温则跳过防同轮叠温
      const alreadyWarmed = context.alreadyWarmedIds instanceof Set ? context.alreadyWarmedIds : new Set();
      if (!alreadyWarmed.has(diary.id)) {
        applyTimetempWarmthFeedback(this.db, {
          expandedIds: [diary.id],
          now: nowMs(this.clock),
          config: this.config,
        });
        alreadyWarmed.add(diary.id);
      }
      const ptrText = JSON.stringify(diary.l3Pointer || {});
      return {
        ok: true,
        output: `[L2详版 ${diary.id} | Tags: ${diary.tags.join(' → ')}]\n${diary.body}\n[l3_pointer]: ${ptrText}`,
        data: diary,
      };
    }

    if (name === 'read_l3_raw' || name === 'lookup_l3_archive') {
      if (args.attachmentId) {
        const att = this.db.getAttachment(args.attachmentId);
        if (!att) return { ok: false, output: `未找到附件 ${args.attachmentId}` };

        const offset = Math.max(0, Number.isFinite(Number(args.offset)) ? Math.floor(Number(args.offset)) : 0);
        const maxChars = Math.max(
          200,
          Math.min(12000, Number.isFinite(Number(args.maxChars)) ? Math.floor(Number(args.maxChars)) : 4000)
        );
        const contentText = String(att.content_text || '');

        if (contentText.length > 0) {
          const total = contentText.length;
          const slice = contentText.slice(offset, offset + maxChars);
          const end = offset + slice.length;
          const pageNote =
            end < total
              ? `\n(共 ${total} 字，当前显示 ${offset}~${end}，可传 offset=${end} 继续翻阅)`
              : offset > 0
                ? `\n(共 ${total} 字，当前显示 ${offset}~${end}，已读完)`
                : '';
          return {
            ok: true,
            output: `附件原件 ${att.id}（${att.name}）：\n${slice}${pageNote}`,
            data: { ...att, offset, end, total },
          };
        }

        if (att.image_data_url) {
          const updatedAtt = this.db.updateAttachment(att.id, {
            folded: false,
            mode: att.mode === 'pinned' ? 'pinned' : 'topic',
            ttlRemaining: Math.max(1, att.ttl_remaining || 1),
          });
          return {
            ok: true,
            output: `该附件为图片 ${att.id}（${att.name}，类型：${att.mime_type || 'image/*'}，存根：${att.stub_text || '无'}），已为你重新展开挂载，下一轮对话可直接查看原图细节。`,
            data: updatedAtt,
          };
        }

        return {
          ok: true,
          output: `附件 ${att.id}（${att.name}，类型：${att.mime_type || 'unknown'}）暂无文本正文内容，存根：${att.stub_text || '无'}。`,
          data: att,
        };
      }
      let picked = [];
      if (Array.isArray(args.messageIds) && args.messageIds.length > 0) {
        picked = this.db.readL3Slice({ messageIds: args.messageIds });
      } else if (args.sessionId) {
        picked = this.db.readL3Slice({ sessionId: args.sessionId, limit: 30 });
      } else if (args.query) {
        picked = this.db.searchL3Messages({ query: String(args.query).trim(), limit: 10 }).reverse();
      } else {
        picked = this.db.readL3Slice({ sessionId: context.sessionId, limit: 10 });
      }
      if (picked.length === 0) {
        return { ok: true, output: 'L3 原始档案中未找到匹配的历史对话记录。' };
      }
      const text = picked
        .map(r => `[${r.session_id} | ${r.role}] ${String(r.content).slice(0, 220)}`)
        .join('\n');
      return { ok: true, output: `L3 原始对话命中（共 ${picked.length} 条）：\n${text}`, data: picked };
    }

    return { ok: false, output: `未知工具：${name}` };
  }
}

export class PersonaCassetteRuntime {
  constructor({
    dbPath = ':memory:',
    userName = null,
    clock = () => Date.now(),
    llmProvider = null,
    embeddingProvider = null,
    riverSearchFn = null,
    toolRegistry = null,
    harnessAdapter = null,
    config = {},
  } = {}) {
    this.clock = clock;
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.db = new MemoryDatabase(dbPath, {
      clock,
      userName: userName || this.config.userName,
    });
    if (userName) {
      this.db.setUserName(userName);
    }
    this.harnessAdapter = harnessAdapter;

    this.llmProvider = assertLLMProvider(llmProvider || new HeuristicDemoLLMProvider());
    this.embeddingProvider = assertEmbeddingProvider(
      embeddingProvider || new LocalDeterministicEmbeddingProvider()
    );
    this.toolRegistry = assertToolRegistry(
      toolRegistry || new DefaultToolRegistry(this.db, { clock, config: this.config })
    );

    // Phase 2: 注入与上下文管理器
    this.contextManager = new ContextManager(this.db, this.config);

    // Phase 3: 可插拔召回引擎（Tier 1 TimetempMemo + Tier 2 RiverMemo 插槽）
    this.tier1Backend = new TimetempMemoBackend(this.db, this.config);
    this.tier2Backend = new RiverMemoSlotBackend(this.db, {
      riverSearchFn,
      config: this.config,
    });
    this.recallRouter = new AdaptiveRecallRouter(this.db, {
      tier1Backend: this.tier1Backend,
      tier2Backend: this.tier2Backend,
      upgradeDiaryThreshold: this.config.riverUpgradeThreshold ?? 500,
    });
    this.recallPipeline = new RecallPipeline(this.db, {
      recallRouter: this.recallRouter,
      embeddingProvider: this.embeddingProvider,
      config: this.config,
    });

    // Phase 4 & 5: 整理、昼夜代谢与自主/多主体社交
    this.l1Steward = new L1Steward(this.db, {
      llmProvider: this.llmProvider,
      config: this.config,
    });
    this.diaryConsolidator = new DiaryConsolidator(this.db, {
      llmProvider: this.llmProvider,
      embeddingProvider: this.embeddingProvider,
      l1Steward: this.l1Steward,
      config: this.config,
    });
    this.lifecycleManager = new LifecycleManager(this.db, {
      llmProvider: this.llmProvider,
      embeddingProvider: this.embeddingProvider,
      l1Steward: this.l1Steward,
      config: this.config,
    });
    this.proactiveSocial = new ProactiveAndSocialEngine(this.db, {
      llmProvider: this.llmProvider,
      l1Steward: this.l1Steward,
      diaryConsolidator: this.diaryConsolidator,
      lifecycleManager: this.lifecycleManager,
      harnessAdapter: this.harnessAdapter,
      config: this.config,
    });

    // 保存最近一次轮次的完整只读遥测，供极简前端调试面板展示
    this.lastTelemetryBySession = new Map();
    // 按 sessionId 串行队列锁：保证同一会话并发请求严格按序提交不丢轮次，不同会话完全并发互不等待
    this._sessionQueues = new Map();
  }

  close() {
    this.db.close();
  }

  async _withSessionLock(sessionId, fn) {
    const key = String(sessionId || 'main');
    const prev = this._sessionQueues.get(key) || Promise.resolve();
    let release;
    const gate = new Promise(resolve => {
      release = resolve;
    });
    const tail = prev.catch(() => {}).then(() => gate);
    this._sessionQueues.set(key, tail);

    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this._sessionQueues.get(key) === tail) {
        this._sessionQueues.delete(key);
      }
    }
  }

  /**
   * @harness-interface 核心对话入口（前端/外部宿主只需传入原始输入，零逻辑参与）
   * 同一 sessionId 并发调用自动按序排队，不同 sessionId 互不阻塞。
   */
  async handleUserTurn(params) {
    const sessionId = params?.sessionId || 'main';
    return this._withSessionLock(sessionId, () => this._handleUserTurnUnlocked(params));
  }

  async _handleUserTurnUnlocked({
    sessionId = 'main',
    channelType = CHANNEL_TYPE.USER_DM,
    peerId = 'user',
    text = '',
    attachments = [],
    projectId = null,
    maxToolSteps = 4,
  }) {
    const now = nowMs(this.clock);
    let session = this.db.getOrCreateSession(sessionId, { channelType, peerId });

    // 1. 消费驱动懒刷新 L1：User 切端/开新私聊或切入工作会话时，若旧会话存在脏缓冲即顺手刷入 L1（静默不空转）
    let lazyFlushResult = { flushed: false, messageCount: 0 };
    if (channelType === CHANNEL_TYPE.USER_DM || channelType === CHANNEL_TYPE.WORK) {
      lazyFlushResult = await this.l1Steward.lazyFlushCrossSession({
        currentSessionId: sessionId,
      });
    }

    // 2. 原始用户话与附件无损落盘 L3 冷底片
    const userMsgId = this.db.appendL3Message({
      channelType,
      sessionId,
      peerId,
      role: 'user',
      content: text,
      createdAt: now,
    });
    const ingestedAttachments = ingestAttachments(
      this.db,
      sessionId,
      userMsgId,
      attachments,
      this.config
    );

    // 3. 预检是否命中高性价比压缩窗口（黄金 TTL 免费窗口或软红线）
    const existingAtts = this.db.listSessionAttachments(sessionId);
    const preCheck = evaluateContextMode({
      session,
      activeAttachments: existingAtts,
      incomingText: text,
      incomingAttachments: [],
      now,
      config: this.config,
    });

    let autoCompaction = null;
    let justCompacted = false;
    if (preCheck.shouldCompact && (session.activeMessages || []).length > 2) {
      autoCompaction = await this._triggerCompactionUnlocked(sessionId, {
        projectId: projectId || sessionId,
        reason: preCheck.compactionReason,
      });
      session = this.db.getOrCreateSession(sessionId);
      justCompacted = true;
    }

    // 4. 先基于最新会话确定当前轮次情景模式，供召回双闸门决策
    const modePreview = evaluateContextMode({
      session,
      activeAttachments: this.db.listSessionAttachments(sessionId),
      incomingText: text,
      incomingAttachments: [],
      justCompacted,
      now,
      config: this.config,
    });

    // 5. 阶段 1~3 召回工程（前置沉默门控 + TimetempMemo/RiverMemo + 两拍预约核验 + 对话闸门二）
    const recallReport = await this.recallPipeline.executeForTurn({
      session,
      userText: text,
      mode: modePreview.mode,
      now,
    });

    // 6. 注入工程组装完整上下文（物理隔离 AGENTS.md + 锁板/活板 + 附件存根 + 着陆提醒）
    const assembled = this.contextManager.assembleTurn({
      session,
      userText: text,
      newAttachments: ingestedAttachments,
      recallBundle: {
        briefs: recallReport.briefs,
        expanded: recallReport.expanded,
        burnedIds: recallReport.burnedIds,
      },
      justCompacted,
      now,
    });

    // 7. 主模型推理与后端受控工具循环（工具循环中强制冻结 L1 与 L2！）
    const workingMessages = [...assembled.messages];
    const toolTrace = [];
    const toolDefs = this.toolRegistry.listDefinitions();
    let finalRawText = '';
    let modelName = this.llmProvider.name;
    let lastUsage = null;

    try {
      for (let step = 0; step <= maxToolSteps; step++) {
        const llmRes = await this.llmProvider.complete({
          role: 'main',
          systemPrompt: assembled.agentsDoc.markdown,
          messages: workingMessages,
          tools: toolDefs,
        });
        modelName = llmRes.model || modelName;
        lastUsage = llmRes.usage || lastUsage;

        if (!llmRes.toolCalls || llmRes.toolCalls.length === 0 || step === maxToolSteps) {
          finalRawText = llmRes.text || '';
          break;
        }

        // 进入工具调用循环：立刻标记 inToolLoop = true，确保期间冻结 L1 & L2，稳吃调用前前缀缓存
        session.inToolLoop = true;
        this.db.saveSession(session);

        workingMessages.push({
          role: 'assistant',
          content: llmRes.text || '',
          toolCalls: llmRes.toolCalls,
        });

        const alreadyWarmedIds = new Set((recallReport.expanded || []).map(e => e.id));
        for (const tc of llmRes.toolCalls) {
          const execRes = await this.toolRegistry.execute(tc.name, tc.arguments, {
            sessionId,
            peerId,
            channelType,
            alreadyWarmedIds,
          });
          toolTrace.push({
            callId: tc.id,
            name: tc.name,
            arguments: tc.arguments,
            output: execRes.output,
            ok: execRes.ok,
          });
          workingMessages.push({
            role: 'tool',
            name: tc.name,
            toolCallId: tc.id,
            content: String(execRes.output ?? ''),
          });
        }
      }
    } catch (err) {
      if (session.inToolLoop) {
        session.inToolLoop = false;
        this.db.saveSession(session);
      }
      throw err;
    }

    // 8. 后端解析并彻底剥离主模型零阻塞控制信道（前端永不可见！）
    const parsed = parseAndStripControlChannel(finalRawText);
    const { cleanText, directives } = parsed;

    // 9. 执行控制信道指令
    if (directives.prefetches.length > 0) {
      session.pendingPrefetch = [...new Set(directives.prefetches)];
    }
    if (directives.attachments.length > 0) {
      applyAttachmentDirectives(this.db, directives.attachments, this.config);
    }
    for (const loopText of directives.l1Loops) {
      await this.l1Steward.recordDirectNote({
        slot: L1_SLOT.LOOP,
        content: loopText,
        sourceChannel: channelType,
        peerId,
        priority: 2,
      });
    }
    for (const prop of directives.l0cProposals) {
      this.lifecycleManager.proposeL0cThread({
        title: prop.title,
        content: prop.content,
        sourceType: 'dialogue',
        peerId,
      });
    }
    // 允许她通过 [peer_name] / [peer_nick] / [rel_update] 自主给联系人起名、添加昵称与写印象；
    // 当称呼或昵称发生变化时，同步刷新相关 L2 日记的存储向量，建立「正式名 <-> 昵称」向量关联
    if (Array.isArray(directives.relationshipUpdates) && directives.relationshipUpdates.length > 0) {
      const peersToRefresh = new Set();
      for (const relUp of directives.relationshipUpdates) {
        let targetPeerId = peerId;
        if (relUp.target) {
          const found = this.db.findRelationshipByNameOrAlias(relUp.target);
          if (found) targetPeerId = found.peer_id;
        }
        if (!targetPeerId) continue;

        const existing = this.db.getRelationship(targetPeerId);
        const prevKey = JSON.stringify([existing?.display_name || '', existing?.aliases || []]);

        const isUserTarget = targetPeerId === 'user';
        const updated = this.db.upsertRelationship({
          peerId: targetPeerId,
          displayName: isUserTarget
            ? existing?.display_name || this.db.getUserName()
            : relUp.displayName || existing?.display_name || '',
          ...(relUp.aliases !== undefined ? { aliases: relUp.aliases } : {}),
          ...(relUp.addAliases !== undefined ? { addAliases: relUp.addAliases } : {}),
          relationType:
            existing?.relation_type ||
            (isUserTarget
              ? 'primary_user'
              : channelType === CHANNEL_TYPE.A2A
                ? 'peer_agent'
                : 'human_friend'),
          briefSummary: relUp.briefSummary || existing?.brief_summary || '',
          boundaryNote: existing?.boundary_note || '',
        });

        const nextKey = JSON.stringify([updated?.display_name || '', updated?.aliases || []]);
        if (nextKey !== prevKey) {
          peersToRefresh.add(targetPeerId);
        }
      }

      for (const pid of peersToRefresh) {
        await this.refreshPeerDiaryEmbeddings(pid);
      }
    }

    // 允许她通过 [lex: 词 = 对应人名或关联词 | 说明] 随时沉淀/演化昵称（对方/User/自己）与小圈子黑话
    if (Array.isArray(directives.lexiconUpdates) && directives.lexiconUpdates.length > 0) {
      for (const lexUp of directives.lexiconUpdates) {
        const effScope =
          lexUp.scope === 'global'
            ? 'global'
            : lexUp.scope === 'local' || lexUp.scope === 'circle'
              ? peerId || 'user'
              : lexUp.scope || peerId || 'global';
        const savedLex = this.db.upsertLexiconEntry({
          term: lexUp.term,
          targets: lexUp.targets,
          scope: effScope,
          note: lexUp.note,
        });
        if (savedLex) {
          if (savedLex.kind === 'alias' && savedLex.entity_id && savedLex.entity_id !== 'self') {
            await this.refreshPeerDiaryEmbeddings(savedLex.entity_id);
          } else if (this.embeddingProvider?.isRealSemantic) {
            await this.refreshLexiconDiaryEmbeddings(savedLex.term, savedLex.targets);
          }
        }
      }
    }

    // 10. 干净回复无损写入 L3，并提交会话上下文（对话模式剥离 toolTrace，工作模式保留）
    this.db.appendL3Message({
      channelType,
      sessionId,
      peerId,
      role: 'assistant',
      content: cleanText,
      rawMeta: { model: modelName, toolCount: toolTrace.length },
      createdAt: nowMs(this.clock),
    });

    session = this.contextManager.commitTurnToSession({
      session,
      decision: assembled.decision,
      userText: text,
      assistantCleanText: cleanText,
      newAttachmentIds: ingestedAttachments.map(a => a.id),
      currentL2Entries: assembled.currentL2Entries,
      toolTrace,
      effectiveL1Text: assembled.effectiveL1Text,
      effectiveL1Version: assembled.effectiveL1Version,
      now: nowMs(this.clock),
    });

    // 若 A2A 发起方发出 [session_end]，自动执行发起方终结义务协议（显式传递虚拟时钟）
    let a2aSettlement = null;
    if (channelType === CHANNEL_TYPE.A2A && directives.sessionEnd) {
      a2aSettlement = await this.proactiveSocial.finalizeA2ASession({
        sessionId,
        peerId,
        isInitiator: true,
        reason: 'initiator_control_directive',
        now: nowMs(this.clock),
      });
    }

    // 11. 通知外部 Harness 适配器（如 Antigravity AGENTS.md 同步）
    if (this.harnessAdapter?.onAgentsDocumentUpdated) {
      await this.harnessAdapter.onAgentsDocumentUpdated({
        markdown: assembled.agentsDoc.markdown,
        staticPrefixHash: assembled.agentsDoc.staticPrefixHash,
        dynamicHash: assembled.agentsDoc.dynamicHash,
        l1Version: assembled.effectiveL1Version,
      });
    }

    const telemetry = {
      timestamp: now,
      model: modelName,
      usage: lastUsage,
      mode: assembled.decision.mode,
      modeReason: assembled.decision.reason,
      freezeL1: assembled.decision.freezeL1,
      refreshL1: assembled.decision.refreshL1,
      freeWindowReason: assembled.decision.freeWindowReason,
      dynamicTokens: session.dynamicTokens,
      staticPrefixHash: assembled.agentsDoc.staticPrefixHash,
      dynamicHash: assembled.agentsDoc.dynamicHash,
      l1VersionSynced: assembled.effectiveL1Version,
      shouldWarnCompaction: assembled.decision.shouldWarnCompaction,
      autoCompaction: autoCompaction ? { count: autoCompaction.compactedMessageCount } : null,
      lazyFlushResult,
      recall: {
        silent: recallReport.silent,
        silenceReason: recallReport.silenceReason,
        backend: recallReport.backend,
        aliasExpansions: recallReport.aliasExpansions || [],
        matchedLexiconIds: recallReport.matchedLexiconIds || [],
        briefs: recallReport.briefs.map(b => ({
          id: b.id,
          briefCue: b.briefCue,
          baseRelevance: Number(b.baseRelevance?.toFixed(3) || 0),
          temperature: Number(b.temperature?.toFixed(3) || 0),
          finalScore: Number(b.finalScore?.toFixed(3) || 0),
          matchReason: b.matchReason,
        })),
        expanded: recallReport.expanded.map(e => ({ id: e.id, briefCue: e.briefCue })),
        cancelledPrefetches: recallReport.cancelledPrefetches,
        burnedIds: recallReport.burnedIds,
        warmthReport: recallReport.warmthReport,
      },
      toolTraceCount: toolTrace.length,
      toolTraceRetainedInContext: assembled.decision.mode === CONTEXT_MODE.WORK && toolTrace.length > 0,
      foldedAttachmentIds: assembled.foldedAttachmentIds,
      directives,
      pendingPrefetchNextTurn: session.pendingPrefetch,
      a2aSettlement,
    };
    this.lastTelemetryBySession.set(sessionId, telemetry);

    return {
      sessionId,
      reply: cleanText,
      attachments: ingestedAttachments,
      telemetry,
    };
  }

  /**
   * 显式压缩与瞬间三同步（压缩前归档 + 重置去重账本 + 顺风车刷新 L1）
   */
  async triggerCompaction(sessionId, options = {}) {
    return this._withSessionLock(sessionId, () => this._triggerCompactionUnlocked(sessionId, options));
  }

  async _triggerCompactionUnlocked(sessionId, { projectId = null, reason = 'manual' } = {}) {
    const session = this.db.getOrCreateSession(sessionId);
    const now = nowMs(this.clock);

    return this.contextManager.compactSession({
      session,
      now,
      onArchiveBeforeCompact: async ({ session: s }) => {
        if (s.mode === CONTEXT_MODE.WORK || s.channelType === CHANNEL_TYPE.WORK) {
          return this.diaryConsolidator.writeWorkMilestoneDiary({
            sessionId: s.sessionId,
            projectId: projectId || s.sessionId,
            triggerReason: `compaction_${reason}`,
            now,
          });
        }
        // 日常模式压缩：原文稳存 L3，只需保鲜 L1 当前状态，不打断白天节奏硬写半成品日记
        return this.l1Steward.lazyFlushCrossSession({ currentSessionId: null });
      },
    });
  }

  /**
   * 夜间深度总整理闭环：写 L2 私密日记 + L1 超时升级 L0-c + L2 旧线重燃 + L0-c 挂起巡检
   */
  async runNightlyConsolidation() {
    const now = nowMs(this.clock);
    const diaries = await this.diaryConsolidator.runNightlyPersonalDiary({ now });
    const escalated = this.lifecycleManager.escalateOverdueL1ToL0c({ now });
    const reignited = this.lifecycleManager.processReigniteCandidates();
    const staleReview = await this.lifecycleManager.reviewStaleL0cThreads({ now });
    return { diaries, escalated, reignited, staleReview };
  }

  pinAttachment(attachmentId, pinned) {
    return setAttachmentPinned(this.db, attachmentId, pinned);
  }

  setUserName(name) {
    return this.db.setUserName(name);
  }

  getUserName() {
    return this.db.getUserName();
  }

  /**
   * 当联系人新增/更新昵称或改名时，同步刷新关联 L2 日记的存储向量（embedding_json），
   * 确保旧日记也能通过新昵称高分召回。
   */
  async refreshPeerDiaryEmbeddings(peerId) {
    const names = this.db.getPeerNameAndAliases(peerId).map(n => n.toLowerCase()).filter(n => n.length >= 2);
    const diaries = this.db.listDiaries({ limit: 500 });
    let refreshed = 0;

    for (const d of diaries) {
      const hay = `${d.briefCue} ${(d.tags || []).join(' ')} ${d.body}`.toLowerCase();
      const related = d.peerId === peerId || names.some(n => hay.includes(n));
      if (!related) continue;

      const embedSource = buildDiaryEmbeddingText(this.db, {
        briefCue: d.briefCue,
        body: d.body,
        tags: d.tags,
        peerId: d.peerId,
      });
      const embedding = await this.embeddingProvider.embed(embedSource);
      this.db.updateDiaryEmbedding(d.id, embedding);
      refreshed += 1;
    }
    return { peerId, refreshed };
  }

  /**
   * 接入真实外部 Embedding 时，词表新增/演化黑话后同步刷新关联日记存储向量
   */
  async refreshLexiconDiaryEmbeddings(term, targets = []) {
    const probes = [term, ...(targets || [])]
      .map(x => String(x || '').trim().toLowerCase())
      .filter(x => x.length >= 2);
    if (probes.length === 0) return { refreshed: 0 };

    const diaries = this.db.listDiaries({ limit: 500 });
    let refreshed = 0;
    for (const d of diaries) {
      const hay = `${d.briefCue} ${(d.tags || []).join(' ')} ${d.body}`.toLowerCase();
      if (!probes.some(p => hay.includes(p))) continue;
      const embedSource = buildDiaryEmbeddingText(this.db, {
        briefCue: d.briefCue,
        body: d.body,
        tags: d.tags,
        peerId: d.peerId,
      });
      const embedding = await this.embeddingProvider.embed(embedSource);
      this.db.updateDiaryEmbedding(d.id, embedding);
      refreshed += 1;
    }
    return { refreshed };
  }

  _getReadOnlySessionView(sessionId = 'main', { channelType = CHANNEL_TYPE.USER_DM, peerId = 'user' } = {}) {
    return (
      this.db.getSession(sessionId) || {
        sessionId,
        channelType,
        peerId,
        mode: CONTEXT_MODE.CHAT,
        lastInferenceAt: 0,
        l1VersionSynced: 0,
        l1SnapshotText: '',
        dynamicTokens: 0,
        inToolLoop: false,
        pendingPrefetch: [],
        ledger: {},
        activeMessages: [],
        compactionCount: 0,
        compactionWarningSent: false,
        status: 'open',
      }
    );
  }

  exportAgentsMarkdown(sessionId = 'main', previewOverrides = {}) {
    const session = this._getReadOnlySessionView(sessionId, previewOverrides);
    const l0 = this.db.getL0Sections();
    const l1Board = this.db.getL1Board();
    const relationship =
      session.peerId && session.peerId !== 'user'
        ? this.db.getRelationship(session.peerId)
        : null;
    const selfAliases = this.db.getSelfAliases({ currentScope: session.peerId || 'user' });
    return renderAgentsDocument({
      l0,
      l1Board,
      lockedL1Text: session.l1SnapshotText || null,
      l1Version: session.l1VersionSynced || l1Board.version,
      vars: this.db.getAllVars(),
      peerNameResolver: (id, opts) => this.db.resolvePeerDisplayName(id, opts),
      scenario: {
        channelType: session.channelType,
        mode: session.mode,
        peerId: session.peerId,
        relationship,
        selfAliases,
      },
    });
  }

  /**
   * 供极简前端调试抽屉只读展示的完整后端状态快照（绝不因只读预览创建脏会话行）
   */
  getInspectionSnapshot(sessionId = 'main') {
    const session = this._getReadOnlySessionView(sessionId);
    const l0 = this.db.getL0Sections();
    const l1 = this.db.getL1Board();
    const l0cThreads = this.db.listL0cThreads();
    const diaries = this.db.listDiaries({ limit: 30 }).map(d => ({
      id: d.id,
      type: d.type,
      briefCue: d.briefCue,
      body: d.body,
      tags: d.tags,
      relatedIds: d.relatedIds,
      temperature: Number(d.temperature.toFixed(3)),
      peerId: d.peerId,
      visibility: d.visibility,
      reigniteFlagged: d.reigniteFlagged,
      timestampStart: d.timestampStart,
    }));
    const attachments = this.db.listSessionAttachments(sessionId).map(a => ({
      id: a.id,
      name: a.name,
      mode: a.mode,
      folded: a.folded,
      stubText: a.stub_text,
      ttlRemaining: a.ttl_remaining,
      estimatedTokens: a.estimated_tokens,
    }));
    const agentsDoc = this.exportAgentsMarkdown(sessionId);

    return {
      vars: this.db.getAllVars(),
      provider: {
        llm: this.llmProvider.name,
        embedding: this.embeddingProvider.name,
        recallMode: this.embeddingProvider?.isRealSemantic
          ? 'hybrid-bm25+embedding+living-lexicon'
          : 'bm25+living-lexicon',
        activeRecallBackend: this.recallRouter.selectBackend().name,
        activeRecallTier: this.recallRouter.selectBackend().tier,
      },
      session: {
        sessionId: session.sessionId,
        channelType: session.channelType,
        peerId: session.peerId,
        mode: session.mode,
        dynamicTokens: session.dynamicTokens,
        compactionCount: session.compactionCount,
        compactionWarningSent: session.compactionWarningSent,
        l1VersionSynced: session.l1VersionSynced,
        pendingPrefetch: session.pendingPrefetch,
        ledger: session.ledger,
        activeMessageCount: (session.activeMessages || []).length,
        activeMessages: (session.activeMessages || []).map(m => ({
          role: m.role,
          content: m.content,
          isToolProcess: Boolean(m.isToolProcess),
          attachmentIds: m.attachmentIds || [],
          l2Count: (m.l2Entries || []).length,
        })),
      },
      l0,
      l0cThreads,
      l1,
      diaries,
      relationships: this.db.listRelationships(),
      lexicon: this.db.listLexiconEntries(),
      attachments,
      schedules: this.db.listSchedules(),
      lastHeartbeat: this.db.getLastHeartbeat(),
      sessions: this.db.listSessions().map(s => ({
        sessionId: s.sessionId,
        channelType: s.channelType,
        peerId: s.peerId,
        mode: s.mode,
        dynamicTokens: s.dynamicTokens,
      })),
      agentsDocMeta: {
        staticPrefixHash: agentsDoc.staticPrefixHash,
        dynamicHash: agentsDoc.dynamicHash,
        staticByteLength: agentsDoc.staticByteLength,
        markdown: agentsDoc.markdown,
      },
      lastTelemetry: this.lastTelemetryBySession.get(sessionId) || null,
    };
  }
}
