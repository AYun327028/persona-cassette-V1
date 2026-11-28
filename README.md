# Persona: Cassette V1（角色卡带 V1）

一个**零第三方依赖、内核与前端彻底解耦、面向 Prefix KV-Cache 与人性化记忆代谢重构**的 Agent 长期记忆与上下文工程架构（Node.js ≥ 22 + 原生 `node:sqlite`）。

> 本仓库为 `persona-cassette` 架构重构后的 **V1 独立版本**（原 `persona-cassette-starter` 保留备份）。所有上下文组装、L0/L1/L2 挂载与双闸门、工具调用循环、控制信道剥离与记忆代谢均由后端完成，前端与外部 Harness 仅作纯薄壳接入。

---

## 核心设计三支柱

1. **注入工程与上下文生命周期（Injection）**
   * **四区单调排布（KV-Cache 友好）**：`L0 纯净底座 (L0-a / L0-b / L0-c)` → `L1-Protocol 会话级情景指令槽` → `L1-Board 跨端三槽动态黑板` → `对话历史 & 当轮就地微提示`。静态前缀绝不含动态哈希或跨场景协议噪音，L0-b 首行统一声明 `User是${user}`。
   * **三维情景引擎（弃用对话轮数）**：依据**执行阶段门禁（工具循环冻结 L1/L2）+ 缓存 TTL 免费窗口 + 动态上下文实际 Token 体量**自动切换**对话模式（轻量态，保信噪比）**与**工作模式（重量态，热缓存锁板保细节）**。
   * **工具与附件代谢**：对话模式工具调用后回合收口剥离过程垃圾（不伤旧前缀缓存）；工作模式保留过程判据并在容量快满前发出着陆提醒（Pre-Compaction Warning）后执行压缩三同步；中小附件（支持原生多模态图片）由主模型首轮零重读定性为 `ephemeral / topic` 并生成存根，次轮自动撤图折叠，同时支持用户显式 `Pin` 覆写。
2. **整理工程与全通道代谢（Consolidation）**
   * **L0 ~ L3 四层模型 + 动态升降级**：L3 硬盘 Append-Only 存无损原文与附件底片；L2 彻底摆脱“新闻通稿”，写**第一人称私密日记**（夜间通读自主切分）与**工作阶段手记**（节点触发，简讯零成本串流至 L1）；支持 `L1 → L0-c → L0-b` 异常/定型晋升、`L0-c → L2` 挂起问询 Agent 裁决冷藏，以及 `L2 → L0-c` 旧线重燃。
   * **L1 单一滚动管家与三槽隔离**：`此刻状态（覆写）` / `流动近况（滚动合并挤出）` / `未决挂念（独立护栏，防群聊冲刷 + 轻模型相似合并）`。取消 User 私聊空转静默刷新，改用跨端**消费驱动懒刷新**。
   * **多主体社交与自主生活**：内置**关系日志（Relationship Log）**与对手方身份锚定（AI 对自身全部记忆保持完整知情权，清晰区分对话对象非 `${user}`，不再泄露底层 `peer_id`）；联系人正式称呼与印象通过 `[rel_update]` 自主登记，而**联系人昵称、User 昵称、Agent 自身昵称统一归口至动态词表（Living Lexicon）**管理；内置自主日程（投递成功才确认完成）、Heartbeat 两级 0-Token 门禁、第三方私聊长静默营养过滤，以及 A2A 发起方终结协议与孤儿会话指针兜底。
3. **召回工程：纯本地 BM25 + 统一动态词表（黑话 & 昵称合一）+ TimetempMemo + 可插拔 RiverMemo 升维（Recall）**
   * **零 Embedding 即可高质量运行（纯本地 Okapi BM25 + Living Lexicon）**：默认使用零碰撞分域 **Okapi BM25** 取代易碰撞的 192 维特征哈希，配合**统一动态词表（Living Lexicon）**将**小圈子黑话/新梗、联系人昵称、User 昵称与 Agent 自身昵称**合并为同一套检索扩展与兄弟传递机制（平时 0 Token，不进 L0/L1，聊天时 `[lex: 词 = 对应人名或关联词 | 说明]` 或夜间整理自动沉淀，按圈子 `scope` 消歧并支持半年换新梗覆盖演化）；若额外接入外部真实语义 Embedding API，词表同步把私人黑话与昵称桥接进查询向量，自动升级为 **BM25 + Dense Vector 混合检索**。
   * **固定外框 + 双阶可插拔内核**：前置两级沉默门控（0ms 寒暄快筛 + 绝对相关性硬底线）与语境补全；中小规模走白盒可控的 **Tier 1 `TimetempMemo`**（BM25 / 混合向量 + SQLite 有序 Tag+IDF 枢纽惩罚 + 1 跳联想 + 跨时间温度/水位：懒计算退水、真唤醒涨水、邻居余温浸润、高水位重燃 L0-c）；日记积累至大规模后零迁移切换 **Tier 2 原版 `RiverMemo` + 外层 `Timetemp`**。
   * **三级记忆下钻与延迟焚毁**：严格按 **`L2 简报 → L2 原文 (带 l3_pointer) → L3 原始对话`** 递进发放（支持主模型异步 `[prefetch: ID]` 预约、BM25 追问自动升格与受控下钻工具）；对话模式闸门二在话题偏离后留存 6 轮维持认知连贯，满窗口后再静默焚毁。

---

## 仓库分层结构

```text
persona-cassette-V1/
├── ARCHITECTURE.md                  # 完整架构设计总纲（顶层模型 / 注入 / 整理 / TimetempMemo 召回）
├── HARNESS_INTERFACES.md            # 全部外部 @harness-interface 接入契约总表（含 Post-MCP 待办）
├── package.json                     # Node.js >= 22 ESM，零第三方依赖
├── .env.example                     # 环境变量模板（模型 / 向量 / ${user} 昵称）
├── src/
│   ├── contracts/                   # 核心枚举、变量插值、集中去八股提示词 prompts.mjs、控制信道解析
│   ├── storage/                     # SQLite (node:sqlite WAL) 数据底盘 + AGENTS.md 物理隔离渲染器
│   ├── injection/                   # 三维情景引擎、闸门一去重账本、多模态附件管理、上下文总控
│   ├── recall/                      # 沉默门控、纯本地 BM25、TimetempMemo (Tier 1)、RiverMemo 插槽 (Tier 2)、三段总控
│   ├── consolidation/               # L1 三槽管家、双轨日记生产、升降级裁决、Heartbeat/日程/多主体社交
│   ├── providers/                   # 零 Key 内置演示 Provider + OpenAI-Compatible 多模态 LLM / 可选 Embedding
│   ├── runtime/                     # 后端总控 Orchestrator（按会话串行并发锁，全后端包办，前端零逻辑参与）
│   └── server/                      # 零依赖 Node HTTP 服务（含 /api/lexicon）与静态薄壳前端托管
├── web/                             # 极简纯薄壳调试前端（只做消息提交与后端状态透视）
├── scripts/
│   ├── simulate-day.mjs             # Day 1：虚拟时钟加速一日全链路真实模型多模态模拟脚本
│   └── simulate-day2.mjs            # Day +1：续接回归 + Candy 自主注册昵称 + 动态黑话词表 + 纯 BM25 实测
├── tests/                           # Node 内置 node:test 全套 20 项单元测试、回归与 HTTP E2E 测试
├── 模拟用附件/                        # 真实多模态测试素材（社区梗图 / 长评截图 / remark.pdf / Lean4 README）
└── simulation-pack/                 # 多轮真实 DeepSeek 官方 API 模拟完整留档（含 Day 1 + Day 2 续接包）
```

---

## 环境要求

* **Node.js ≥ 22.5**（使用内置 `node:sqlite` 与 `node:test`，零 `npm install` 依赖）
* **Python ≥ 3.10 + PyMuPDF（可选）**：仅在运行 `scripts/simulate-day.mjs` 提取真实 `remark.pdf` 全文时需要

---

## 快速上手

### 1. 运行全套自动化测试（零 API Key）

```bash
npm test
```

### 2. 启动后端服务与极简薄壳前端

```bash
# 默认零 API Key 直接以内置演示 Provider 启动，浏览器打开 http://127.0.0.1:3456
npm start
```

如需接入真实 OpenAI-Compatible 模型（如 DeepSeek / OpenAI / 本地 Ollama 等），参考 [`.env.example`](./.env.example) 在启动前配置环境变量：

```powershell
$env:PMV_USER_NAME = "你的昵称"
$env:PMV_LLM_BASE_URL = "https://api.deepseek.com/v1"
$env:PMV_LLM_API_KEY = "sk-your-key"
$env:PMV_LLM_MODEL = "deepseek-chat"
$env:PMV_LLM_LIGHT_MODEL = "deepseek-chat"
# 可选：配置外部真实语义 Embedding（不配则默认使用零碰撞纯本地 Okapi BM25 + 动态黑话词表，无需任何向量模型）
# $env:PMV_EMBED_BASE_URL = "https://api.openai.com/v1"
# $env:PMV_EMBED_API_KEY = "sk-your-embed-key"
# $env:PMV_EMBED_MODEL = "text-embedding-3-small"
npm start
```

### 3. 查看真实模型多日模拟测试留档

仓库已完整保留角色「林栖（Linxi）」在 DeepSeek 官方 API 下的真实多日加速模拟结果（涵盖多模态原图看图折叠、20KB 真实 PDF 工作态锁板抗群聊、新角色 Candy 自主注册与昵称、动态黑话词表 + 纯本地 BM25 跨通道召回、并发防丢、日程失败重试与第一人称私密日记），入口见：
* 导览索引：[`simulation-pack/INDEX.md`](./simulation-pack/INDEX.md)
* 最新 Day +1 续接包（BM25 + 昵称 + 黑话词表）：[`simulation-pack/run3-day2-candy/run-transcript.txt`](./simulation-pack/run3-day2-candy/run-transcript.txt)
* Day 1 多模态原图与 PDF 微调版 `AGENTS.md`：[`simulation-pack/run2-multimodal-tuned/AGENTS.md`](./simulation-pack/run2-multimodal-tuned/AGENTS.md)
* 她写的全部 L2 日记（Day 1 + Day 2）：[`simulation-pack/run3-day2-candy/L2-diaries/ALL_DIARIES.md`](./simulation-pack/run3-day2-candy/L2-diaries/ALL_DIARIES.md)

如需自行重跑模拟（不硬编码任何 Key）：

```powershell
$env:DEEPSEEK_API_KEY = "sk-your-key"
$env:PMV_EXPORT_DIR = "./simulation-pack/my-run"
node scripts/simulate-day.mjs
```

---

## 提示词自定义与后续路线

* **提示词集中编辑**：所有情景指令槽（`L1-Protocol`）、当轮就地微提示与后台整理提示词均收口于 [`src/contracts/prompts.mjs`](./src/contracts/prompts.mjs)，支持全局 `${user}` 变量自动插值。
* **外部 Harness 接入**：完整接口定义与出站钩子见 [`HARNESS_INTERFACES.md`](./HARNESS_INTERFACES.md)（下一步重点：标准 MCP Server 与各宿主 Harness 桥接）。
* **Post-MCP 待办（TODO）**：将高频刷屏群聊抽离为**独立群聊工具 + 群聊桥接器（Group Bridge）**，在桥接器侧专项优化群聊面向 Agent 的信息显示与降噪。

---

## 许可证

本项目采用 **CC BY-NC-SA 4.0（署名 - 非商业性使用 - 相同方式共享 4.0 国际）** 许可协议，与上游参考项目 [VCPToolBox](https://github.com/lioensky/VCPToolBox) 保持协议对齐。完整条款见 [`LICENSE`](./LICENSE)。

> **用户数据归属说明**：用户基于本项目自行创作与积累的个人角色卡、关系日志、L2 私密日记、L3 对话记录及 SQLite 数据库均归用户本人所有，不受本仓库协议的传染性限制。

---

## 致谢

* **[VCPToolBox](https://github.com/lioensky/VCPToolBox)**（作者：**莱恩 (Ryan) · lioensky**，官网：[vcptoolbox.com](https://www.vcptoolbox.com)）：本项目在有序叙事 Tag 写入协议与可选大规模升维槽（Tier 2 `RiverMemo`）中参考并致敬了 VCPToolBox 的 **RiverMemo / TagMemo** 记忆架构与理念，特此致谢并遵循其 **CC BY-NC-SA 4.0** 协议。
* 作者：**AYun327028**。
