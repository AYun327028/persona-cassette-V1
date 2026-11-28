/**
 * Persona Cassette V1 — 极简纯薄壳前端
 *
 * 严格红线：
 * - 前端绝不参与任何上下文拼接、Prompt 构造、工具调用编排或压缩提醒逻辑；
 * - 仅做两件事：① POST 原始用户输入与附件到后端 /api/chat；② 只读展示后端返回的干净回复与透视快照。
 */

const els = {
  providerBadge: document.getElementById('providerBadge'),
  sessionInput: document.getElementById('sessionInput'),
  channelSelect: document.getElementById('channelSelect'),
  peerInput: document.getElementById('peerInput'),
  refreshBtn: document.getElementById('refreshBtn'),
  messageList: document.getElementById('messageList'),
  chatInput: document.getElementById('chatInput'),
  sendBtn: document.getElementById('sendBtn'),
  pendingAttChips: document.getElementById('pendingAttChips'),
  modeMetrics: document.getElementById('modeMetrics'),
  l1View: document.getElementById('l1View'),
  recallView: document.getElementById('recallView'),
  attachmentView: document.getElementById('attachmentView'),
  l0cView: document.getElementById('l0cView'),
  diaryView: document.getElementById('diaryView'),
  agentsMdView: document.getElementById('agentsMdView'),
};

let pendingAttachments = [];

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function renderPendingChips() {
  els.pendingAttChips.innerHTML = pendingAttachments
    .map(a => `<span class="chip">${esc(a.name)}</span>`)
    .join('');
}

function renderSnapshot(snap) {
  els.providerBadge.textContent = `${snap.provider.llm} | Tier-${snap.provider.activeRecallTier} ${snap.provider.activeRecallBackend}`;

  // 渲染会话消息（仅展示后端权威 activeMessages，工具过程标注只读折叠感）
  const msgs = snap.session.activeMessages || [];
  els.messageList.innerHTML = msgs.length
    ? msgs
        .map(m => {
          const cls = m.role === 'user' ? 'user' : m.role === 'assistant' ? 'assistant' : 'system';
          const badge = m.isToolProcess ? ' [工作过程记录]' : '';
          return `<div class="msg ${cls}"><div class="meta">${esc(m.role)}${badge}</div>${esc(m.content)}</div>`;
        })
        .join('')
    : '<div class="msg system">当前会话尚无记录。直接发送消息开始测试全后端记忆闭环。</div>';
  els.messageList.scrollTop = els.messageList.scrollHeight;

  // 情景与 KV-Cache 指标
  const t = snap.lastTelemetry;
  els.modeMetrics.innerHTML = [
    ['当前模式', `${snap.session.mode.toUpperCase()} ${t ? `(${t.modeReason})` : ''}`],
    ['L1 策略', t ? (t.freezeL1 ? '锁板 (保护缓存)' : `活板刷新 (${t.freeWindowReason || 'chat'})`) : '待首轮'],
    ['动态 Token', `${snap.session.dynamicTokens} tok`],
    ['压缩次数', `${snap.session.compactionCount} 次`],
    ['静态前缀 Hash', `<code>${esc(snap.agentsDocMeta.staticPrefixHash)}</code>`],
    ['动态板 Hash', `<code>${esc(snap.agentsDocMeta.dynamicHash)}</code>`],
  ]
    .map(([k, v]) => `<div class="kv-item"><span>${k}：</span>${v}</div>`)
    .join('');

  // L1 三槽黑板
  const feedHtml = (snap.l1.feed || []).length
    ? snap.l1.feed.map(i => `<div class="list-item">[流动] ${esc(i.content)}</div>`).join('')
    : '<div class="hint">暂无流动近况</div>';
  const loopHtml = (snap.l1.loops || []).length
    ? snap.l1.loops.map(i => `<div class="list-item">[护栏挂念] ${esc(i.content)}</div>`).join('')
    : '<div class="hint">暂无未决挂念</div>';
  els.l1View.innerHTML = `
    <div class="list-item"><strong>此刻状态：</strong>${esc(snap.l1.stateText || '无')}</div>
    ${feedHtml}
    ${loopHtml}
  `;

  // 召回 & 去重账本
  const ledgerEntries = Object.entries(snap.session.ledger || {});
  const ledgerHtml = ledgerEntries.length
    ? ledgerEntries.map(([id, e]) => `<span class="chip">${esc(id)}:${esc(e.state)}</span>`).join(' ')
    : '<span class="hint">空</span>';
  const recallHtml = t
    ? `
      <div>沉默门控：<strong>${t.recall.silent ? '静默 (0召回)' : '放行'}</strong> (${esc(t.recall.silenceReason)})</div>
      <div>本轮简报：${t.recall.briefs.length ? t.recall.briefs.map(b => `${esc(b.id)} [${b.finalScore}] (${esc(b.matchReason)})`).join('；') : '无'}</div>
      <div>本轮异步展开详版：${t.recall.expanded.length ? t.recall.expanded.map(e => esc(e.id)).join(', ') : '无'}</div>
      <div>下轮待兑现预约：${(snap.session.pendingPrefetch || []).join(', ') || '无'}</div>
      <div>对话闸门二焚毁：${t.recall.burnedIds.length ? t.recall.burnedIds.map(x => `${esc(x.id)}(${esc(x.action)})`).join(', ') : '无'}</div>
    `
    : '<div class="hint">发出一轮消息后显示本轮召回轨迹</div>';
  els.recallView.innerHTML = `${recallHtml}<div style="margin-top:6px">闸门一在场账本：${ledgerHtml}</div>`;

  // 附件与显式 Pin
  els.attachmentView.innerHTML = (snap.attachments || []).length
    ? snap.attachments
        .map(
          a => `
          <div class="list-item">
            <div><strong>${esc(a.id)}</strong> ${esc(a.name)} | mode=<code>${esc(a.mode)}</code> | ${a.folded ? '已折叠为存根' : '活跃展开'} (${a.estimatedTokens} tok)</div>
            <div class="hint">存根：${esc(a.stubText || '待首轮定性')}</div>
            <button class="btn-mini" data-pin-id="${esc(a.id)}" data-pinned="${a.mode === 'pinned' ? '1' : '0'}">
              ${a.mode === 'pinned' ? '取消 Pin' : '显式 Pin 钉住'}
            </button>
          </div>`
        )
        .join('')
    : '<div class="hint">本会话暂无附件</div>';

  // L0-c
  const activeL0c = (snap.l0cThreads || []).filter(x => x.status === 'active');
  els.l0cView.innerHTML = activeL0c.length
    ? activeL0c
        .map(x => `<div class="list-item"><strong>${esc(x.title)}</strong> (${esc(x.source_type)})<br/>${esc(x.content)}</div>`)
        .join('')
    : '<div class="hint">暂无活跃中期脉络</div>';

  // L2 日记与 Timetemp 水位条
  els.diaryView.innerHTML = (snap.diaries || []).length
    ? snap.diaries
        .map(
          d => `
          <div class="list-item">
            <div><strong>${esc(d.id)}</strong> [${esc(d.type)} | ${esc(d.visibility)}] 温度 ${d.temperature}${d.reigniteFlagged ? ' 🔥待重燃' : ''}</div>
            <div>${esc(d.briefCue)}</div>
            <div class="hint">有序Tags：${esc((d.tags || []).join(' → '))}</div>
            <div class="temp-bar"><div style="width:${Math.round(d.temperature * 100)}%"></div></div>
          </div>`
        )
        .join('')
    : '<div class="hint">暂无 L2 日记（聊几句后点击上方「夜间写日记」生成）</div>';

  els.agentsMdView.textContent = snap.agentsDocMeta.markdown || '';
}

async function refresh() {
  const sid = els.sessionInput.value.trim() || 'main';
  const snap = await api(`/api/inspect?sessionId=${encodeURIComponent(sid)}`);
  renderSnapshot(snap);
}

async function sendChat() {
  const text = els.chatInput.value.trim();
  if (!text && pendingAttachments.length === 0) return;
  els.sendBtn.disabled = true;
  try {
    await api('/api/chat', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: els.sessionInput.value.trim() || 'main',
        channelType: els.channelSelect.value,
        peerId: els.peerInput.value.trim() || 'user',
        text,
        attachments: pendingAttachments,
      }),
    });
    els.chatInput.value = '';
    pendingAttachments = [];
    renderPendingChips();
    await refresh();
  } catch (err) {
    alert(`请求失败：${err.message}`);
  } finally {
    els.sendBtn.disabled = false;
  }
}

els.sendBtn.addEventListener('click', sendChat);
els.refreshBtn.addEventListener('click', refresh);
els.chatInput.addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    sendChat();
  }
});

// 快速挂载三类测试附件（完全交由后端判定生命周期）
document.getElementById('addMemeBtn').addEventListener('click', () => {
  pendingAttachments.push({
    name: '老黄复活节梗图.png',
    mimeType: 'image/png',
    contentText: '[图片描述：恶搞老黄被罢免一周后回归的复活节梗图]',
  });
  renderPendingChips();
});

document.getElementById('addReportBtn').addEventListener('click', () => {
  pendingAttachments.push({
    name: '年度体检报告截图.png',
    mimeType: 'image/png',
    contentText: '[体检指标：总胆固醇 5.6 mmol/L 略偏高，谷丙转氨酶正常，建议减少熬夜与高油饮食]',
  });
  renderPendingChips();
});

document.getElementById('addHeavyPdfBtn').addEventListener('click', () => {
  pendingAttachments.push({
    name: '黎曼猜想英文通告原文.pdf',
    mimeType: 'application/pdf',
    estimatedTokens: 4500,
    contentText: 'Announcement & README: Detailed proof sketch of Riemann Hypothesis zeta zeros along Re(s)=1/2...'.repeat(12),
  });
  renderPendingChips();
});

els.attachmentView.addEventListener('click', async e => {
  const btn = e.target.closest('button[data-pin-id]');
  if (!btn) return;
  const id = btn.dataset.pinId;
  const currentlyPinned = btn.dataset.pinned === '1';
  await api(`/api/attachments/${encodeURIComponent(id)}/pin`, {
    method: 'POST',
    body: JSON.stringify({ pinned: !currentlyPinned }),
  });
  await refresh();
});

document.getElementById('nightlyBtn').addEventListener('click', async () => {
  await api('/api/consolidate/nightly', { method: 'POST', body: '{}' });
  await refresh();
});

document.getElementById('workMilestoneBtn').addEventListener('click', async () => {
  await api('/api/consolidate/work', {
    method: 'POST',
    body: JSON.stringify({ sessionId: els.sessionInput.value.trim() || 'main', projectId: 'cassette-v1' }),
  });
  await refresh();
});

document.getElementById('compactBtn').addEventListener('click', async () => {
  const sid = els.sessionInput.value.trim() || 'main';
  await api(`/api/sessions/${encodeURIComponent(sid)}/compact`, { method: 'POST', body: '{}' });
  await refresh();
});

document.getElementById('groupBurstBtn').addEventListener('click', async () => {
  await api('/api/proactive/group', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: 'group-game-1',
      peerId: '游戏水群',
      force: true,
      messages: [
        { sender: '群友A', content: '新版本副本太好玩了！' },
        { sender: '用户', content: '哈哈周末一起约饭加开黑！' },
      ],
    }),
  });
  await refresh();
});

document.getElementById('heartbeatBtn').addEventListener('click', async () => {
  await api('/api/proactive/heartbeat', {
    method: 'POST',
    body: JSON.stringify({ bypassRecentWindow: true, allowSoloActivity: true }),
  });
  await refresh();
});

refresh();
