/**
 * Persona Cassette V1 — 全部外部可插拔接口契约（@harness-interface）
 *
 * 原则：
 * 1. 核心后端完全包办上下文组装、双闸门、工具调用循环、控制指令剥离与记忆代谢。
 * 2. 外部前端（Web/QQ/CLI）或外部 Harness（Antigravity Hooks / MCP / 群聊机器人）
 *    只需对接下方明确标记的契约方法，绝不自行拼装上下文或解析内部提示词。
 */

/**
 * @harness-interface LLMProvider
 * 接入任意大模型后端（OpenAI Compatible / Anthropic / Gemini / 本地 Ollama / Mock）。
 *
 * 必须实现：
 * - name: string
 * - complete(request): Promise<LLMResponse>
 *   request = {
 *     role: 'main' | 'l1_steward' | 'consolidator' | 'heartbeat',
 *     systemPrompt: string,        // 已由后端渲染好的完整 L0 + L1（物理隔离前缀）
 *     messages: Array<{ role: 'user'|'assistant'|'tool'|'system', content: string, toolCallId?: string, name?: string }>,
 *     tools?: Array<{ name: string, description: string, parameters: object }>,
 *     temperature?: number,
 *     maxTokens?: number,
 *   }
 *   response = {
 *     text: string,                // 原始输出（可含 <pmv_ctrl> 零阻塞控制指令，由后端剥离）
 *     toolCalls?: Array<{ id: string, name: string, arguments: object }>,
 *     usage?: { promptTokens?: number, completionTokens?: number, cachedTokens?: number },
 *     model?: string,
 *   }
 */
export function assertLLMProvider(provider) {
  if (!provider || typeof provider.complete !== 'function') {
    throw new TypeError('Invalid LLMProvider: missing complete(request) method');
  }
  return provider;
}

/**
 * @harness-interface EmbeddingProvider
 * 接入任意向量模型（本地确定性零依赖哈希向量 / OpenAI text-embedding / BGE / Ollama）。
 *
 * 必须实现：
 * - name: string
 * - dimension: number
 * - embed(text: string): Promise<number[]>
 */
export function assertEmbeddingProvider(provider) {
  if (!provider || typeof provider.embed !== 'function' || !Number.isInteger(provider.dimension)) {
    throw new TypeError('Invalid EmbeddingProvider: missing embed(text) or integer dimension');
  }
  return provider;
}

/**
 * @harness-interface RecallBackend
 * 可插拔检索内核槽（Tier 1: TimetempMemo | Tier 2: RiverMemo + Timetemp）。
 *
 * 必须实现：
 * - name: string
 * - tier: 1 | 2
 * - search(queryContext): Promise<Array<ScoredCandidate>>
 *   queryContext = {
 *     queryText: string,
 *     enrichedText: string,
 *     queryVector: number[],
 *     explicitTerms: string[],
 *     peerId: string,
 *     channelType: string,
 *     allowedVisibilities: string[],
 *     now: number,
 *     limit: number,
 *   }
 *   ScoredCandidate = {
 *     diary: object,              // 完整 L2 记录
 *     baseRelevance: number,      // [0, 1] 纯相关性（必须先过硬底线）
 *     temperature: number,        // [0, 1] 懒计算后的当前时间温度
 *     finalScore: number,         // baseRelevance * (1 + alpha * temperature)
 *     matchReason: string,        // 白盒可解释召回路径（direct / tag / 1hop_related / 1hop_tag / rivermemo）
 *     viaDiaryId?: string,        // 若为 1 跳联想命中，记录源种子 ID
 *   }
 */
export function assertRecallBackend(backend) {
  if (!backend || typeof backend.search !== 'function') {
    throw new TypeError('Invalid RecallBackend: missing search(queryContext) method');
  }
  return backend;
}

/**
 * @harness-interface ToolRegistry
 * 后端受控的工具执行器注册表（前端不碰工具调用；所有工具循环内强制冻结 L1/L2）。
 *
 * 必须实现：
 * - listDefinitions(): Array<{ name, description, parameters }>
 * - execute(name, args, context): Promise<{ ok: boolean, output: string, data?: any }>
 */
export function assertToolRegistry(registry) {
  if (
    !registry ||
    typeof registry.listDefinitions !== 'function' ||
    typeof registry.execute !== 'function'
  ) {
    throw new TypeError('Invalid ToolRegistry: missing listDefinitions() or execute()');
  }
  return registry;
}

/**
 * @harness-interface HarnessAdapter (面向 Antigravity / QQ Bot / CLI / A2A 的出站契约)
 *
 * 当未来接入外部 Harness 时，实现以下任意子集即可：
 * - onAgentsDocumentUpdated({ markdown, staticPrefixHash, dynamicHash, l1Version }): Promise<void>
 *     用于 Antigravity / IDE 将物理隔离后的 AGENTS.md 同步到宿主规则文件。
 * - onProactiveMessage({ channelType, peerId, sessionId, text, reason }): Promise<void>
 *     用于 Heartbeat / 日程主动给 User 或其他 Peer 发送消息。
 * - onA2ASessionEnd({ sessionId, fromAgentId, toAgentId, reason }): Promise<void>
 *     用于 A2A 发起方终结协议，显式通知对方 Agent 会话已结束可各自写日记。
 */
export const HARNESS_HOOK_NAMES = Object.freeze([
  'onAgentsDocumentUpdated',
  'onProactiveMessage',
  'onA2ASessionEnd',
]);
