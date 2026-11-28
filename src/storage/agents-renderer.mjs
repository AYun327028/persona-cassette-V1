/**
 * AGENTS.md 物理隔离渲染器（Prefix KV-Cache 绝对保护）
 *
 * 铁律（ARCHITECTURE.md §2）：
 * - L0 静态前缀（L0-a -> L0-b -> L0-c）严禁包含任何会随 L1 动态区变化而改动的字节
 *   （例如动态区哈希、动态版本号、更新时间等）。
 * - 所有动态校验元数据必须严格下沉至 DYNAMIC_BEGIN 边界之后或文档最尾部。
 */

import crypto from 'node:crypto';
import { renderScenarioProtocol } from '../contracts/prompts.mjs';
import { interpolateVars } from '../contracts/types.mjs';

export const STATIC_BEGIN_MARKER = '<!-- PMV:STATIC_PREFIX_BEGIN -->';
export const STATIC_END_MARKER = '<!-- PMV:STATIC_PREFIX_END -->';
export const PROTOCOL_BEGIN_MARKER = '<!-- PMV:SCENARIO_PROTOCOL_BEGIN -->';
export const PROTOCOL_END_MARKER = '<!-- PMV:SCENARIO_PROTOCOL_END -->';
export const DYNAMIC_BEGIN_MARKER = '<!-- PMV:DYNAMIC_BOARD_BEGIN -->';
export const DYNAMIC_END_PREFIX = '<!-- PMV:DYNAMIC_BOARD_END';

function sha256Short(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, 16);
}

/**
 * 渲染纯文本 L1 三槽黑板（无任何后台机器调试字段）
 */
export function renderL1BoardMarkdown(l1Board, { peerNameResolver = null } = {}) {
  const lines = ['## 即时动态板（L1）'];

  const stateText = (l1Board?.stateText || '').trim();
  lines.push(`- **此刻状态**：${stateText || '暂无特别状态更新。'}`);

  const feed = Array.isArray(l1Board?.feed) ? l1Board.feed : [];
  if (feed.length > 0) {
    lines.push('- **今日近况**：');
    for (const item of feed) {
      let peerHint = '';
      if (item.peer_id && item.peer_id !== 'user' && item.peer_id !== 'self') {
        const fallback = item.source_channel === 'group' ? item.peer_id : '未命名联系人';
        const display =
          typeof peerNameResolver === 'function'
            ? peerNameResolver(item.peer_id, { fallback })
            : fallback;
        peerHint = `[${display}] `;
      }
      lines.push(`  - ${peerHint}${item.content}`);
    }
  } else {
    lines.push('- **今日近况**：暂无新增跨端流动动态。');
  }

  const loops = Array.isArray(l1Board?.loops) ? l1Board.loops : [];
  if (loops.length > 0) {
    lines.push('- **未决挂念**：');
    for (const item of loops) {
      lines.push(`  - ${item.content}`);
    }
  } else {
    lines.push('- **未决挂念**：当前无悬而未决的小挂念。');
  }

  return lines.join('\n');
}

/**
 * 渲染完整的物理隔离 AGENTS.md 系统提示词
 *
 * 严格三区单调排布（按变化频率递增）：
 * 1. L0 静态纯净底座（L0-a 纯人设 -> L0-b 长期稳态 -> L0-c 中期脉络；0 协议语法、0 动态字节）
 * 2. L1-Protocol 会话级情景指令槽（整场会话渠道不变，按情景精准投放，紧贴 L0 之后吃满缓存）
 * 3. L1-Board 跨端即时动态黑板（三槽隔离，尾部附动态校验标记）
 */
export function renderAgentsDocument({
  l0,
  l1Board = null,
  lockedL1Text = null,
  l1Version = 1,
  scenario = null, // { channelType, mode, peerId, relationship, isA2AInitiator }
  vars = { user: 'User' },
  peerNameResolver = null,
  includeProtocol = true,
}) {
  const effectiveVars = { user: 'User', ...(vars || {}) };
  const userLabel = effectiveVars.user;

  // === 1. 严格纯净的 L0 静态前缀：L0-a -> L0-b -> L0-c（支持 ${user} 等全局变量插值）===
  const l0aText = interpolateVars((l0?.l0a || '').trim(), effectiveVars);
  const rawL0b = interpolateVars((l0?.l0b || '').trim(), effectiveVars);
  const l0bHeaderLine = `User是${userLabel}`;
  // 保证 L0-b 第一行始终明确声明 "User是${user}"，避免重复写入
  const l0bText = rawL0b
    ? /^User\s*是/.test(rawL0b)
      ? rawL0b
      : `${l0bHeaderLine}\n${rawL0b}`
    : l0bHeaderLine;
  const l0cText = interpolateVars((l0?.l0c || '').trim(), effectiveVars);

  const staticParts = [
    STATIC_BEGIN_MARKER,
    '# 核心底座（L0-a）',
    l0aText,
    '',
    '# 长期稳态（L0-b）',
    l0bText,
  ];

  if (l0cText) {
    staticParts.push('', '# 近期脉络（L0-c）', l0cText);
  }

  staticParts.push(STATIC_END_MARKER);
  const staticPrefix = staticParts.join('\n');
  const staticPrefixHash = sha256Short(staticPrefix);

  // === 2. 会话级情景指令槽（L1-Protocol，位于 L0 与 L1-Board 之间）===
  let protocolSection = '';
  let protocolHash = '';
  if (includeProtocol) {
    const protocolBody = interpolateVars(
      renderScenarioProtocol({ ...(scenario || {}), user: userLabel }),
      effectiveVars
    );
    protocolHash = sha256Short(protocolBody);
    protocolSection = [PROTOCOL_BEGIN_MARKER, protocolBody, PROTOCOL_END_MARKER].join('\n');
  }

  // === 3. 物理隔离线之后的动态信息板：L1-Board ===
  const dynamicBody =
    lockedL1Text !== null && lockedL1Text !== undefined && lockedL1Text !== ''
      ? lockedL1Text
      : renderL1BoardMarkdown(l1Board, { peerNameResolver });
  const dynamicHash = sha256Short(dynamicBody);
  const effectiveVersion = l1Version ?? l1Board?.version ?? 1;

  const dynamicSection = [
    DYNAMIC_BEGIN_MARKER,
    dynamicBody,
    `${DYNAMIC_END_PREFIX} l1_v="${effectiveVersion}" dynamic_sha256="${dynamicHash}" -->`,
  ].join('\n');

  const blocks = [staticPrefix];
  if (protocolSection) blocks.push(protocolSection);
  blocks.push(dynamicSection);
  const markdown = `${blocks.join('\n\n')}\n`;

  return {
    markdown,
    staticPrefix,
    protocolSection,
    dynamicBody,
    dynamicSection,
    staticPrefixHash,
    protocolHash,
    dynamicHash,
    l1Version: effectiveVersion,
    staticByteLength: Buffer.byteLength(staticPrefix, 'utf8'),
  };
}

/**
 * 校验两次渲染的 AGENTS.md 是否严格保持静态前缀字节级一致（KV-Cache 安全校验）
 */
export function verifyPrefixCacheStability(docA, docB) {
  const splitA = String(docA).indexOf(STATIC_END_MARKER);
  const splitB = String(docB).indexOf(STATIC_END_MARKER);
  if (splitA < 0 || splitB < 0) {
    return { intact: false, reason: 'missing_static_end_marker' };
  }
  const prefixA = String(docA).slice(0, splitA + STATIC_END_MARKER.length);
  const prefixB = String(docB).slice(0, splitB + STATIC_END_MARKER.length);
  return {
    intact: prefixA === prefixB,
    prefixBytesA: Buffer.byteLength(prefixA, 'utf8'),
    prefixBytesB: Buffer.byteLength(prefixB, 'utf8'),
  };
}
