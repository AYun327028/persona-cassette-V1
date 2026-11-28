# Persona Cassette V1 — 外部 Harness 接入接口总表

本项目的核心工程约束是**前后完全解耦**：
* **后端核心（`PersonaCassetteRuntime`）** 包办一切：上下文组装、L0/L1 物理隔离与锁放、L2 双闸门与去重账本、工具调用循环冻结与收口修剪、控制信道解析剥离、附件生命周期与压缩着陆提醒、TimetempMemo 召回与整理代谢；
* **外部前端 / Harness** 只负责投递原始事件与消费后端输出，绝不拼接上下文或越权干预提醒与工具流。

所有可插拔接口均定义于 [interfaces.mjs](file:///F:/persona-cassette-V1/src/contracts/interfaces.mjs)，按接入方向分为 6 类插槽：

---

## 1. 大模型推理插槽：`LLMProvider`
* **源码契约**：`src/contracts/interfaces.mjs#assertLLMProvider`
* **参考实现**：[llm-provider.mjs](file:///F:/persona-cassette-V1/src/providers/llm-provider.mjs)（`HeuristicDemoLLMProvider` / `OpenAICompatibleLLMProvider`）
* **方法签名**：`complete({ role, systemPrompt, messages, tools, temperature, maxTokens }) => Promise<{ text, toolCalls?, usage?, model? }>`
* **按 `role` 路由建议**：
  * `main`：主对话模型（完整人设，高情商/强推理）；
  * `l1_steward`：极速廉价轻模型（专职中立速记压水，0 OOC）；
  * `consolidator`：带完整人设的深度模型（夜间 L2 私密日记、工作手记、L0-c 挂起裁决）；
  * `heartbeat`：轻量唤醒决策模型。

## 2. 语义向量插槽：`EmbeddingProvider`
* **源码契约**：`src/contracts/interfaces.mjs#assertEmbeddingProvider`
* **参考实现**：[embedding-provider.mjs](file:///F:/persona-cassette-V1/src/providers/embedding-provider.mjs)（零依赖 `LocalDeterministicEmbeddingProvider` / `OpenAICompatibleEmbeddingProvider`）
* **方法签名**：`embed(text: string) => Promise<number[]>` + `dimension: number`

## 3. 可插拔检索内核插槽：`RecallBackend`（Tier 1 → Tier 2 无痛升维）
* **源码契约**：`src/contracts/interfaces.mjs#assertRecallBackend`
* **Tier 1 默认实现**：[timetemp-memo.mjs](file:///F:/persona-cassette-V1/src/recall/timetemp-memo.mjs)（`TimetempMemoBackend`）
* **Tier 2 升维插槽**：[rivermemo-slot.mjs](file:///F:/persona-cassette-V1/src/recall/rivermemo-slot.mjs)（`RiverMemoSlotBackend` + `AdaptiveRecallRouter`）
* **接入原版 `RiverMemo` 只需一步**：向 `PersonaCassetteRuntime({ riverSearchFn })` 传入一个查询函数：
  ```js
  riverSearchFn: async (queryContext) => [{ diaryId: 'D-001', topologyScore: 0.88, matchReason: 'rivermemo_v5' }]
  ```
  外层自动统一包裹：完整记忆知情权 + 当前 Peer 亲和度优先加权 + 绝对相关性底线 + `Timetemp` 跨时间温度调制 + 沉默门控与两拍异步展开。

## 4. 受控工具执行插槽：`ToolRegistry`
* **源码契约**：`src/contracts/interfaces.mjs#assertToolRegistry`
* **默认实现**：`DefaultToolRegistry`（[orchestrator.mjs](file:///F:/persona-cassette-V1/src/runtime/orchestrator.mjs)）
* **如何扩展**：调用 `runtime.toolRegistry.register(def, async (args, ctx) => ({ ok, output }))`；工具调用循环期间后端自动冻结 L1 & L2，并在对话模式回合收口时自动剥离过程记录。

## 5. 外部宿主出站适配器：`HarnessAdapter`（对接 Antigravity / QQ Bot / A2A）
* **源码契约**：`src/contracts/interfaces.mjs#HARNESS_HOOK_NAMES`
* **注入方式**：`new PersonaCassetteRuntime({ harnessAdapter })`
* **可选回调钩子**：
  1. `onAgentsDocumentUpdated({ markdown, staticPrefixHash, dynamicHash, l1Version })`
     * **对接 Antigravity / IDE 规则文件**：直接将物理隔离渲染好的 `markdown` 写入宿主的 `AGENTS.md`，保证 L0 静态前缀永不被动态哈希破坏。
  2. `onProactiveMessage({ channelType, peerId, sessionId, text, reason })`
     * **对接 QQ / Telegram / 桌面通知**：承接 Heartbeat 主动关切或自主日程提醒的出站投递。
  3. `onA2ASessionEnd({ sessionId, fromAgentId, toAgentId, reason })`
     * **对接多 Agent 通信总线**：实现 A2A 发起方终结义务协议，显式告知对方 Agent 对话结束可各自写日记。

## 6. 极简前端 / 外部客户端 HTTP 契约
* **入口文件**：[http-server.mjs](file:///F:/persona-cassette-V1/src/server/http-server.mjs)
* **核心端点**：
  * `POST /api/chat`：提交 `{ sessionId, channelType, peerId, text, attachments? }`，返回 `{ sessionId, reply, attachments, telemetry }`；
  * `GET /api/inspect?sessionId=...`：只读后端状态透视；
  * `GET /api/agents-md?sessionId=...`：获取当前物理隔离渲染的 `AGENTS.md`（L0 纯净底座 + `L1-Protocol` 情景指令槽 + `L1-Board` 三槽黑板）；
  * `POST /api/attachments/:id/pin`：用户显式 Pin 覆写；
  * `POST /api/sessions/:id/compact`：触发压缩与三同步；
  * `POST /api/consolidate/nightly` & `POST /api/consolidate/work`：触发夜间写日记/巡检与工作节点手记；
  * `GET / POST / DELETE /api/lexicon`：查询与维护统一动态词表（Living Lexicon：黑话、新梗及联系人/User/自身昵称）；
  * `POST /api/proactive/group` / `POST /api/proactive/heartbeat` / `POST /api/schedules`：接入群聊水位、心跳唤醒与自主日程。

---

## 7. 集中式提示词配置与后续待办（TODO）

* **提示词集中收口**：全部情景指令槽（`L1-Protocol`）、当轮就地微提示及后台整理提示词均位于 [prompts.mjs](file:///F:/persona-cassette-V1/src/contracts/prompts.mjs)，可直接按需编辑。
* **TODO（Post-MCP 待办）— 群聊独立工具与桥接器显示优化**：群聊高频刷屏场景不在核心记忆主链硬塞复杂逻辑；待 MCP 接入完成后，将群聊实现为独立工具与专用群聊桥接器（Group Bridge），在桥接器侧完成群消息面向 Agent 的信息显示与降噪优化。
