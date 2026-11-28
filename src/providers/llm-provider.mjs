/**
 * LLM 适配器层（@harness-interface LLMProvider）
 *
 * 1. HeuristicDemoLLMProvider：零 API Key 内置演示与沙盒测试驱动，完整模拟：
 *    - 看到 L2 简报且用户有延续意愿时，通过 <pmv_ctrl>[prefetch: ID]</pmv_ctrl> 异步预约详版
 *    - 首轮看到中小附件时，通过 <pmv_ctrl>[att:ID mode=ephemeral|topic stub="..."]</pmv_ctrl> 零重读定性
 *    - 遇到明确查证需求时触发后端受控工具调用（供测试工具冻结与回合收口）
 *    - 完整支持 l1_steward / consolidator / heartbeat 四种角色，零 Key 跑通全部闭环
 * 2. OpenAICompatibleLLMProvider：标准 OpenAI-compatible HTTP 接口，填 Key 立刻切真模型
 */

export class HeuristicDemoLLMProvider {
  constructor(name = 'heuristic-demo-llm') {
    this.name = name;
  }

  async complete({ role = 'main', systemPrompt = '', messages = [], tools = [] }) {
    const lastMsg = messages[messages.length - 1] || { role: 'user', content: '' };
    const text = String(lastMsg.content || '');

    if (role === 'l1_steward') {
      return this._handleL1Steward(text);
    }
    if (role === 'consolidator') {
      return this._handleConsolidator(text, systemPrompt);
    }
    if (role === 'heartbeat') {
      return this._handleHeartbeat(text);
    }
    return this._handleMainChat({ systemPrompt, messages, tools, lastMsg, text });
  }

  _handleL1Steward(text) {
    if (text.includes('待合并条目')) {
      const items = text
        .split('\n')
        .filter(l => /^\d+\.\s+/.test(l))
        .map(l => l.replace(/^\d+\.\s+/, '').trim());
      return {
        model: this.name,
        text: JSON.stringify({ merged: items[items.length - 1] || '已合并近况' }),
      };
    }
    const lines = text.split('\n').filter(l => l.startsWith('['));
    const lastLine = (lines[lines.length - 1] || text).replace(/^\[[^\]]+\]\s*/, '').slice(0, 48);
    const hasLoop = /(急诊|医院|提醒|晚点发|记得|复查|取药)/.test(text);
    const mood = /(开心|放松|哈哈|太棒|不错)/.test(text)
      ? '情绪较轻松。'
      : /(累|熬夜|急诊|焦虑|头疼|烦)/.test(text)
        ? '流露出疲惫或担忧状态。'
        : '';

    return {
      model: this.name,
      text: JSON.stringify({
        stateText: mood,
        feedNote: `近期交流要点：${lastLine}`,
        loops: hasLoop ? [`待跟进：${lastLine}`] : [],
      }),
    };
  }

  _handleConsolidator(text, systemPrompt) {
    // 1. L0-c 挂起巡检裁决
    if ((text.includes('挂起') || text.includes('没动静')) && text.includes('冷藏')) {
      const keepUrgent = /(急诊|健康|医院|复查)/.test(text);
      return {
        model: this.name,
        text: JSON.stringify(
          keepUrgent
            ? {
                action: 'gentle_ping_l1',
                reason: '涉及健康挂念，不宜静默冷藏，留 L1 轻问候。',
                note: '找个合适机会温和关心一下近期健康恢复情况。',
              }
            : {
                action: 'cool_to_l2',
                reason: '已静默多日暂无新进展，先体面冷藏回 L2 释放顶部注意力。',
                note: '此前推进过一段时间，近期自然搁置，先归档冷藏，日后若再提起可随时浮现。',
              }
        ),
      };
    }

    // 2. 工作阶段手记
    if (systemPrompt.includes('工程搭档') || text.includes('触发原因：')) {
      const projMatch = /项目：([^\s|]+)/.exec(text);
      const proj = projMatch ? projMatch[1] : '工程项目';
      return {
        model: this.name,
        text: JSON.stringify({
          brief_cue: `${proj} 完成阶段收尾，已沉淀核心决策与后续衔接口。`,
          body: `本阶段围绕 ${proj} 完成收敛：\n- 核心决策：保留关键工作记录并按着陆提醒整理为可压缩形态；\n- 落地结论：阶段上下文已安全归档至 L3 与工作手记，可轻装进入下一阶段。`,
          tags: [proj, '阶段收尾', '工程复盘'],
          related_ids: [],
        }),
      };
    }

    // 3. 夜间私密日记（自主切分 + 有序叙事 Tag 链）
    const userLines = text
      .split('\n')
      .filter(l => /^#\d+\s*\([^)]+\)\s*\[(?!我\]|assistant\])[^\]]+\]:/i.test(l))
      .map(l => l.replace(/^#\d+\s*\([^)]+\)\s*\[[^\]]+\]:\s*/i, '').trim())
      .filter(Boolean);
    const topic = (userLines[0] || '日常交流').slice(0, 36);
    const detail = userLines.slice(0, 3).join('；').slice(0, 120);
    const firstTag = topic.replace(/[，。！？、\s]/g, '').slice(0, 8) || '日常片段';

    return {
      model: this.name,
      text: JSON.stringify([
        {
          brief_cue: `聊起「${topic}」时的心境与片段`,
          body: `今晚回味了一下白天的对话，对方提到了「${detail}」。字里行间能感受到当时的真实情绪与节奏，这段互动让我对彼此近况多了一层具体的体悟。`,
          tags: [firstTag, '情绪交流', '日常私密日记'],
          related_ids: [],
        },
      ]),
    };
  }

  _handleHeartbeat(text) {
    if (text.includes('L1 挂念：') && !text.includes('L1 挂念：无')) {
      const loopLine = (/L1 挂念：([^\n]+)/.exec(text)?.[1] || '').trim();
      return {
        model: this.name,
        text: JSON.stringify({
          action: 'reach_out',
          message: `忽然想起你之前提到的「${loopLine.slice(0, 28)}」，现在还好吗？`,
          loopNote: `已主动轻问候「${loopLine.slice(0, 24)}」，等待反馈`,
        }),
      };
    }
    return {
      model: this.name,
      text: JSON.stringify({
        action: 'solo',
        note: '计划外醒来翻了两章硬盘里存着的小说，气氛很安静，记住进度下次接着看。',
      }),
    };
  }

  _handleMainChat({ messages, tools, lastMsg, text }) {
    // 如果刚刚拿到工具回执，直接给出最终总结回复（演示工具收口）
    if (lastMsg.role === 'tool') {
      return {
        model: this.name,
        text: `已为你查证完毕：${lastMsg.content}。如果还需要核对更早的原话或细节，随时告诉我。`,
      };
    }

    // 如果用户明确要求硬查证且存在可用工具，触发一次后端工具调用
    const hasLookupTool = tools.some(t => t.name === 'read_l3_raw' || t.name === 'lookup_l3_archive');
    if (hasLookupTool && /(帮我查一下原文|查原档|查证原文|翻一下原记录)/.test(text)) {
      const toolName = tools.some(t => t.name === 'read_l3_raw') ? 'read_l3_raw' : 'lookup_l3_archive';
      return {
        model: this.name,
        text: '',
        toolCalls: [
          {
            id: `call_${Date.now().toString(36)}`,
            name: toolName,
            arguments: { query: text.slice(0, 40) },
          },
        ],
      };
    }

    const ctrlTags = [];
    const replyParts = [];

    // 1. 检测是否有中小附件需要首轮定性与写存根（零重读成本！）
    const attRe = /\[附件 (A[^\s|]+) \| ([^|]+) \| ([^|]+) \| mode=(\w+)\]/g;
    let am;
    while ((am = attRe.exec(text)) !== null) {
      const [, attId, attName, , curMode] = am;
      if (curMode !== 'heavy' && curMode !== 'pinned') {
        const userTail = text.split('\n').pop() || '';
        const isTopic = /(报告|体检|日程|表格|清单|方案|README|论文|分析)/.test(`${attName} ${userTail}`);
        if (isTopic) {
          ctrlTags.push(`[att:${attId} mode=topic ttl=4 stub="围绕讨论资料：${attName.trim()}"]`);
          replyParts.push(`我仔细看了你发来的「${attName.trim()}」，内容信息量不小，先留着方便我们连着聊几轮。`);
        } else {
          ctrlTags.push(`[att:${attId} mode=ephemeral stub="即时分享附件：${attName.trim()}"]`);
          replyParts.push(`哈哈看到你发的「${attName.trim()}」了，确实挺有意思！`);
        }
      }
    }

    // 2. 检测本轮是否收到了 L2 详版或 L2 简报
    const fullMatch = /\[(?:L2)?详版(?:记忆|原文) ([^\s|]+)[^\]]*\]\n([\s\S]*?)(?=\n\[|<\/recalled_memory>)/.exec(text);
    const briefMatch = /\[(?:L2)?记忆简报 ([^\s|]+)[^\]]*\]\s*([^\n]+)/.exec(text);

    if (fullMatch) {
      replyParts.push(`我想起来那次具体的情形了（${fullMatch[1]}）：${fullMatch[2].slice(0, 90)}……`);
    } else if (briefMatch) {
      const diaryId = briefMatch[1];
      const cue = briefMatch[2];
      // 第一拍先用简报自然回复，并异步预约下一轮展开详版！
      ctrlTags.push(`[prefetch: ${diaryId}]`);
      replyParts.push(`说起这个，我脑海里刚闪过那段记忆——「${cue}」。你接着说说看，我顺手把当时的细节再回味一下。`);
    }

    // 3. 检测压缩着陆提醒
    if (text.includes('[快压缩了]') || text.includes('[系统着陆提醒]')) {
      replyParts.push('收到着陆提醒，我先把当前阶段推进中的要点与待办收束成结构化简报，方便安全压缩归档。');
    }

    // 4. 检测紧急挂念（如去急诊/提醒）自动落一条 L1 护栏挂念
    if (/(去急诊|去医院|提醒我)/.test(text)) {
      const cleanUser = text.split('\n').pop().slice(0, 36);
      ctrlTags.push(`[l1_loop: ${cleanUser}]`);
      replyParts.push('先照顾好自己，我把这件事挂在心上了，后面记得跟我报个平安。');
    }

    if (replyParts.length === 0) {
      const cleanUser = text.split('\n').pop().trim();
      if (/^(早安|早上好|晚安)/.test(cleanUser)) {
        replyParts.push(`${cleanUser.slice(0, 2)}呀，今天状态怎么样？`);
      } else {
        replyParts.push(`收到你说的内容了（“${cleanUser.slice(0, 48)}”）。我们在当前上下文里直接顺着聊就行。`);
      }
    }

    const ctrlSuffix = ctrlTags.length > 0 ? `\n<pmv_ctrl>\n${ctrlTags.join('\n')}\n</pmv_ctrl>` : '';
    return {
      model: this.name,
      text: `${replyParts.join(' ')}${ctrlSuffix}`,
    };
  }
}

/**
 * @harness-interface OpenAI-Compatible LLM Provider
 * 配置 PMV_LLM_API_KEY / PMV_LLM_BASE_URL / PMV_LLM_MODEL 即可无缝切换真模型。
 */
export class OpenAICompatibleLLMProvider {
  constructor({ baseUrl, apiKey, model = 'gpt-4o-mini', lightModel = null }) {
    this.name = `openai-compatible:${model}`;
    this.baseUrl = String(baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
    this.apiKey = apiKey;
    this.model = model;
    this.lightModel = lightModel || model;
  }

  async complete({ role = 'main', systemPrompt = '', messages = [], tools = [], temperature = 0.6, maxTokens = 3072 }) {
    const selectedModel = role === 'l1_steward' ? this.lightModel : this.model;
    const apiMessages = [];
    if (systemPrompt) {
      apiMessages.push({ role: 'system', content: systemPrompt });
    }
    for (const m of messages) {
      if (m.role === 'tool') {
        apiMessages.push({
          role: 'tool',
          tool_call_id: m.toolCallId || 'call_0',
          content: String(m.content || ''),
        });
      } else if (m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.length > 0) {
        apiMessages.push({
          role: 'assistant',
          content: m.content || null,
          tool_calls: m.toolCalls.map(tc => ({
            id: tc.id,
            type: 'function',
            function: {
              name: tc.name,
              arguments:
                typeof tc.arguments === 'string'
                  ? tc.arguments
                  : JSON.stringify(tc.arguments || {}),
            },
          })),
        });
      } else if (m.role === 'user' && Array.isArray(m.images) && m.images.length > 0) {
        const contentParts = [{ type: 'text', text: String(m.content || '') }];
        for (const img of m.images) {
          if (img?.dataUrl) {
            contentParts.push({
              type: 'image_url',
              image_url: { url: img.dataUrl },
            });
          }
        }
        apiMessages.push({ role: 'user', content: contentParts });
      } else {
        apiMessages.push({ role: m.role, content: String(m.content || '') });
      }
    }

    const body = {
      model: selectedModel,
      messages: apiMessages,
      temperature,
      max_tokens: maxTokens,
    };
    if (tools && tools.length > 0 && role === 'main') {
      body.tools = tools.map(t => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters || { type: 'object', properties: {} },
        },
      }));
    }

    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`LLM API failed (${res.status}): ${await res.text()}`);
    }
    const json = await res.json();
    const msg = json?.choices?.[0]?.message || {};
    const toolCalls = Array.isArray(msg.tool_calls)
      ? msg.tool_calls.map(tc => ({
          id: tc.id,
          name: tc.function?.name,
          arguments: (() => {
            try {
              return JSON.parse(tc.function?.arguments || '{}');
            } catch {
              return {};
            }
          })(),
        }))
      : undefined;

    return {
      model: json.model || selectedModel,
      text: msg.content || '',
      toolCalls: toolCalls && toolCalls.length > 0 ? toolCalls : undefined,
      usage: json.usage,
    };
  }
}
