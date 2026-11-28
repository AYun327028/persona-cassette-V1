/**
 * 主模型零阻塞控制信道（Strippable Control Directives）
 *
 * 职责：
 * 1. 从主模型原始输出中解析轻量控制指令（不触发工具调用、零额外推理停顿）；
 * 2. 将控制块彻底剥离，保证交付给前端/用户的文本 100% 干净自然。
 *
 * 支持指令格式（推荐置于回复末尾的 <pmv_ctrl>...</pmv_ctrl> 块内，亦容错单行独立指令）：
 * - [prefetch: D-xxx]                                         预约下一轮展开某条 L2 详版日记
 * - [att:A1 mode=ephemeral stub="一句存根描述"]               首轮定性即时附件并给出存根
 * - [att:A2 mode=topic ttl=4 stub="一句存根描述"]             首轮定性延留讨论附件并给出存根
 * - [att:A2 keep] / [att:A2 release]                          延留附件续命 / 提前折叠释放
 * - [l1_loop: 内容]                                           主模型高优直写一条 L1 未决挂念
 * - [l0c_propose: title="标题" content="内容"]                主模型提议写入/更新一条 L0-c 脉络
 * - [session_end]                                             A2A 发起方显式宣告对话结束
 */

const CTRL_BLOCK_RE = /<pmv_ctrl>([\s\S]*?)<\/pmv_ctrl>/gi;

function parseKeyValues(raw) {
  const out = {};
  const re = /(\w+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+))/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    out[m[1]] = m[2] ?? m[3] ?? m[4] ?? '';
  }
  return out;
}

function extractDirectivesFromText(blockText, directives) {
  const tagRe = /\[([^\[\]]+)\]/g;
  let m;
  while ((m = tagRe.exec(blockText)) !== null) {
    const inner = m[1].trim();
    if (!inner) continue;

    // 1. [prefetch: D-001] 或 [prefetch: D-001, D-002]
    const prefetchMatch = /^prefetch\s*:\s*(.+)$/i.exec(inner);
    if (prefetchMatch) {
      const ids = prefetchMatch[1]
        .split(/[\s,，]+/)
        .map(s => s.trim())
        .filter(Boolean);
      for (const id of ids) {
        if (!directives.prefetches.includes(id)) {
          directives.prefetches.push(id);
        }
      }
      continue;
    }

    // 2. [att:A1 mode=ephemeral stub="..."] 或 [att:A2 keep] / [att:A2 release]
    const attMatch = /^att\s*:\s*([^\s]+)\s+(.+)$/i.exec(inner);
    if (attMatch) {
      const attId = attMatch[1].trim();
      const rest = attMatch[2].trim();
      if (/^keep$/i.test(rest)) {
        directives.attachments.push({ id: attId, action: 'keep' });
      } else if (/^release$/i.test(rest)) {
        directives.attachments.push({ id: attId, action: 'release' });
      } else {
        const kv = parseKeyValues(rest);
        directives.attachments.push({
          id: attId,
          action: 'classify',
          mode: kv.mode === 'topic' ? 'topic' : 'ephemeral',
          ttl: kv.ttl ? Number(kv.ttl) : undefined,
          stub: kv.stub || '',
        });
      }
      continue;
    }

    // 3. [l1_loop: 晚点提醒吃药]
    const loopMatch = /^l1_loop\s*:\s*(.+)$/i.exec(inner);
    if (loopMatch) {
      const text = loopMatch[1].trim();
      if (text) directives.l1Loops.push(text);
      continue;
    }

    // 4. [l0c_propose: title="..." content="..."]
    const l0cMatch = /^l0c_propose\s*:\s*(.+)$/i.exec(inner);
    if (l0cMatch) {
      const kv = parseKeyValues(l0cMatch[1]);
      if (kv.title || kv.content) {
        directives.l0cProposals.push({
          title: kv.title || kv.content.slice(0, 24),
          content: kv.content || kv.title,
        });
      }
      continue;
    }

    // 5. [session_end]
    if (/^session_end$/i.test(inner)) {
      directives.sessionEnd = true;
    }
  }
}

export function parseAndStripControlChannel(rawText) {
  const input = String(rawText ?? '');
  const directives = {
    prefetches: [],
    attachments: [],
    l1Loops: [],
    l0cProposals: [],
    sessionEnd: false,
  };
  const rawBlocks = [];

  // 1. 解析并剥离显式 <pmv_ctrl>...</pmv_ctrl> 块
  let cleaned = input.replace(CTRL_BLOCK_RE, (_, inner) => {
    rawBlocks.push(inner.trim());
    extractDirectivesFromText(inner, directives);
    return '';
  });

  // 2. 容错剥离游离在正文末尾或独立行中的已知指令标签
  const strayDirectiveLineRe =
    /^\s*(\[(?:prefetch\s*:[^\]]+|att\s*:[^\]]+|l1_loop\s*:[^\]]+|l0c_propose\s*:[^\]]+|session_end)\]\s*)+$/gim;
  cleaned = cleaned.replace(strayDirectiveLineRe, line => {
    rawBlocks.push(line.trim());
    extractDirectivesFromText(line, directives);
    return '';
  });

  return {
    cleanText: cleaned.trim(),
    directives,
    rawBlocks,
  };
}

// 注：分场景显式指令已彻底从 L0 剥离，集中迁移至 src/contracts/prompts.mjs（L1-Protocol 与当轮就地微提示）。
