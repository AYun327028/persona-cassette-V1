# Persona Cassette V1 — 真实 DeepSeek 模拟测试打包导览

本目录保存了角色「**林栖（Linxi）**」在真实 DeepSeek 官方 API 下的完整模拟运行产物，便于直接检视 `AGENTS.md`、L2 日记质感、L3 无损原始对话和各阶段前后对比。

## 一、 最新续接实盘产物（Day +1：纯本地 BM25 + 动态黑话词表 + Candy 自主注册昵称）
目录：`run3-day2-candy/`（从 `run2-multimodal-tuned` 克隆续接，原档完整保留）

1. **最新 `AGENTS.md`（`${user}=阿远` + 去 `peer_id` 的 `[Candy]` L1 动态板 + 无系统隐私说教）**
   - `run3-day2-candy/AGENTS.md`
2. **最新关系日志与动态黑话词表（Candy 名字/昵称 + 圈子黑话 `lexicon.json`）**
   - `run3-day2-candy/relationships.json`
   - `run3-day2-candy/lexicon.json`
3. **L2 全部日记（含新反“他/她”提示词写出的阿远 & Candy 日记）**
   - 汇总阅读：`run3-day2-candy/L2-diaries/ALL_DIARIES.md`
   - 单篇原档：`run3-day2-candy/L2-diaries/*.md`
4. **本次完整终端实测遥测日志（含并发防丢、日程重试、纯 BM25 + 昵称/黑话跨通道召回与自动升格）**
   - `run3-day2-candy/run-transcript.txt`
5. **续接后完整 SQLite 数据库（含自动迁移后的 `diary_reviewed`、`aliases_json` 与 `lexicon_entries`）**
   - `run3-day2-candy/cassette-sim.sqlite`

## 二、 Day 1 微调终版实盘产物（多模态原图 + 真实 PDF/Lean4 文档）
目录：`run2-multimodal-tuned/`

1. **当前最新 `AGENTS.md`（含 L0-a/b/c + L1 三槽动态板 + 物理隔离边界）**
   - `run2-multimodal-tuned/AGENTS.md`
2. **她自己写的全部 L2 日记（第一人称私密日记 + 工作手记）**
   - 汇总阅读：`run2-multimodal-tuned/L2-diaries/ALL_DIARIES.md`
   - 单篇原档：`run2-multimodal-tuned/L2-diaries/*.md`（含 Timetemp 水位、有序 Tags、联想指针 `related_ids`、`l3_pointer`）
3. **L3 全量无损原始底片（分通道/会话）**
   - 可读整理版：`run2-multimodal-tuned/L3-raw-logs/ALL_L3_TRANSCRIPTS.md`
   - 原始 JSONL：`run2-multimodal-tuned/L3-raw-logs/l3_messages.jsonl`
   - 附件元数据与折叠存根清单：`run2-multimodal-tuned/L3-raw-logs/l3_attachments_index.json`
4. **关系日志（Relationship Log）**
   - `run2-multimodal-tuned/relationships.json`
5. **本次完整终端实测遥测日志（含 DeepSeek 真实 KV-Cache 命中数）**
   - `run2-multimodal-tuned/run-transcript.txt`
6. **完整持久化 SQLite 数据库（可直接用 DB Browser / SQLite 查看全部表）**
   - `run2-multimodal-tuned/cassette-sim.sqlite`

## 二、 前两次历史实测记录（便于前后对比）
* **第一次（纯文本初始版，暴露 6 项问题前）**：`run1-text-only-transcript.txt`
* **第二次（6 项修订落地后、3 项微调前）**：`run2-before-tune-transcript.txt`
