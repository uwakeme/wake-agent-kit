const state = {
  hosts: [],
  settings: { guardrail: 'high_risk' },
  runs: new Map(),
  terminals: new Map(),
  selectedHostId: null,
  activeTab: 'console',
  terminalId: null,
  terminalText: '',
  agent: { sessionId: undefined, requestId: undefined, busy: false, pending: undefined, newSession: false },
};

const el = (id) => document.getElementById(id);

const STATUS_LABEL = {
  created: '准备中',
  running: '执行中',
  pending_approval: '等待确认',
  approved: '已放行',
  succeeded: '成功',
  failed: '失败',
  timeout: '超时',
  denied: '已拒绝',
  interrupted: '已中断',
  abandoned: '已放弃',
};

const SOURCE_LABEL = { agent: 'AI', human: '手动' };

function newId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `id-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function formatTime(ms) {
  if (!ms) return '';
  const date = new Date(ms);
  const pad = (value) => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function formatDuration(ms) {
  if (ms === null || ms === undefined) return '';
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60000)}m${Math.round((ms % 60000) / 1000)}s`;
}

function setConnection(kind, label) {
  const node = el('conn-status');
  node.textContent = label;
  node.className = 'status-pill';
  if (kind === 'live') node.classList.add('status-pill-live');
  else if (kind === 'warn') node.classList.add('status-pill-warn');
  else if (kind === 'error') node.classList.add('status-pill-error');
  else node.classList.add('status-pill-muted');
}

// ------------------------------------------------------------- transport

async function api(path, options = {}) {
  const response = await fetch(path, {
    method: options.method ?? 'GET',
    headers: options.body ? { 'content-type': 'application/json' } : undefined,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  let payload = {};
  try {
    payload = await response.json();
  } catch {
    payload = {};
  }
  if (!response.ok) {
    throw new Error(payload.message || payload.error || `HTTP ${response.status}`);
  }
  return payload;
}

let pollTimer = null;
let streamToken = 0;

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function startPolling() {
  if (pollTimer) return;
  pollTimer = setInterval(async () => {
    try {
      applySnapshot(await api('/api/state'));
    } catch {
      // The service may be restarting; the next tick tries again.
    }
  }, 2000);
}

async function startStream() {
  const token = ++streamToken;
  stopPolling();
  try {
    const response = await fetch('/api/events', { headers: { accept: 'text/event-stream' } });
    if (!response.ok || !response.body) throw new Error('stream refused');
    if (token !== streamToken) return;
    setConnection('live', '实时连接');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (token !== streamToken) return;
      buffer += decoder.decode(value, { stream: true });
      let index;
      while ((index = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        handleFrame(frame);
      }
    }
    throw new Error('stream closed');
  } catch {
    if (token !== streamToken) return;
    setConnection('warn', '轮询更新');
    startPolling();
    setTimeout(() => {
      if (token === streamToken) void startStream();
    }, 4000);
  }
}

function handleFrame(frame) {
  let event = 'message';
  let data = '';
  for (const line of frame.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data += line.slice(5).trim();
  }
  if (!data) return;
  let payload;
  try {
    payload = JSON.parse(data);
  } catch {
    return;
  }
  handleEvent(event, payload);
}

function handleEvent(event, payload) {
  switch (event) {
    case 'snapshot':
      applySnapshot(payload);
      break;
    case 'hosts.changed':
      state.hosts = payload.hosts ?? [];
      renderHosts();
      break;
    case 'settings.changed':
      state.settings = payload.settings ?? state.settings;
      renderGuardrail();
      break;
    case 'run.updated':
    case 'run.finished':
      upsertRun(payload.run);
      break;
    case 'run.output':
      appendRunOutput(payload.runId, payload.text, payload.stream === 'stderr');
      break;
    case 'approval.requested':
      upsertRun(payload.run);
      break;
    case 'approval.resolved':
      break;
    case 'terminal.opened':
      state.terminals.set(payload.terminal.id, payload.terminal);
      state.terminalId = payload.terminal.id;
      state.terminalText = payload.terminal.output ?? '';
      renderTerminal();
      break;
    case 'terminal.output':
      state.terminalText += payload.text ?? '';
      state.terminalText = state.terminalText.slice(-65536);
      appendTerminalOutput(payload.text ?? '');
      break;
    case 'terminal.closed':
      state.terminals.delete(payload.terminalId);
      if (state.terminalId === payload.terminalId) state.terminalId = null;
      renderTerminal();
      break;
    default:
      break;
  }
}

function applySnapshot(snapshot) {
  state.hosts = snapshot.hosts ?? [];
  state.settings = snapshot.settings ?? state.settings;
  for (const run of snapshot.runs ?? []) upsertRun(run);
  for (const terminal of snapshot.terminals ?? []) {
    state.terminals.set(terminal.id, terminal);
    if (!state.terminalId) {
      state.terminalId = terminal.id;
      state.terminalText = terminal.output ?? '';
    }
  }
  renderHosts();
  renderGuardrail();
  renderTerminal();
  renderHistory();
}

// -------------------------------------------------------------- rendering

function renderHosts() {
  const list = el('host-list');
  list.textContent = '';
  el('host-empty').hidden = state.hosts.length > 0;

  for (const host of state.hosts) {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'host-item';
    button.dataset.hostId = host.id;
    if (host.id === state.selectedHostId) button.classList.add('is-active');
    button.setAttribute('aria-current', host.id === state.selectedHostId ? 'true' : 'false');

    const name = document.createElement('span');
    name.className = 'host-item-name';
    const dot = document.createElement('span');
    dot.className = 'dot';
    const label = document.createElement('span');
    label.textContent = host.name;
    name.append(dot, label);

    const meta = document.createElement('span');
    meta.className = 'host-item-meta';
    meta.textContent = `${host.username}@${host.hostname}:${host.port}`;

    button.append(name, meta);
    button.addEventListener('click', () => {
      state.selectedHostId = host.id;
      renderHosts();
      el('quick-command').focus();
    });
    item.append(button);
    list.append(item);
  }

  const select = el('terminal-host');
  const previous = select.value;
  select.textContent = '';
  for (const host of state.hosts) {
    const option = document.createElement('option');
    option.value = host.id;
    option.textContent = `${host.name} (${host.username}@${host.hostname})`;
    select.append(option);
  }
  if (previous && state.hosts.some((host) => host.id === previous)) select.value = previous;
  else if (state.selectedHostId) select.value = state.selectedHostId;
}

function renderGuardrail() {
  el('guardrail').value = state.settings.guardrail ?? 'high_risk';
}

function upsertRun(run) {
  if (!run || !run.id) return;
  const previous = state.runs.get(run.id);
  state.runs.set(run.id, { ...previous, ...run });
  renderRun(state.runs.get(run.id));
  renderHistory();
}

const runElements = new Map();

function renderRun(run) {
  let node = runElements.get(run.id);
  if (!node) {
    node = document.createElement('article');
    node.className = 'run';
    node.innerHTML = [
      '<div class="run-head">',
      '<span class="run-host"></span>',
      '<span class="run-badge run-source"></span>',
      '<span class="run-badge run-risk"></span>',
      '<span class="run-status"><span class="run-status-text"></span></span>',
      '<span class="run-meta run-meta-time"></span>',
      '<span class="run-meta run-meta-duration"></span>',
      '</div>',
      '<pre class="run-command"></pre>',
      '<pre class="run-output"></pre>',
      '<pre class="run-error"></pre>',
      '<div class="approval-slot"></div>',
    ].join('');
    el('run-list').prepend(node);
    runElements.set(run.id, node);
  }

  node.querySelector('.run-host').textContent = run.hostLabel ?? run.hostId ?? '';
  const source = node.querySelector('.run-source');
  source.textContent = SOURCE_LABEL[run.source] ?? run.source ?? '';
  source.className = `run-badge run-source${run.source === 'agent' ? ' run-badge-agent' : ''}`;

  const risk = node.querySelector('.run-risk');
  risk.textContent = run.risk === 'dangerous' ? '高危' : '';
  risk.hidden = run.risk !== 'dangerous';

  const status = node.querySelector('.run-status');
  const statusText = node.querySelector('.run-status-text');
  statusText.textContent = STATUS_LABEL[run.status] ?? run.status;
  status.className = `run-status run-status-${run.status}`;

  node.querySelector('.run-meta-time').textContent = formatTime(run.createdAt);
  const duration = formatDuration(run.durationMs);
  node.querySelector('.run-meta-duration').textContent =
    run.exitCode === null || run.exitCode === undefined ? duration : `exit ${run.exitCode}${duration ? ` · ${duration}` : ''}`;

  node.querySelector('.run-command').textContent = run.command ?? '';

  const output = node.querySelector('.run-output');
  if (output.textContent !== (run.output ?? '')) output.textContent = run.output ?? '';
  const errorOutput = node.querySelector('.run-error');
  errorOutput.textContent = run.errorOutput ?? '';
  errorOutput.className = `run-output run-error${run.errorOutput ? '' : ''}`;

  const slot = node.querySelector('.approval-slot');
  slot.textContent = '';
  if (run.status === 'pending_approval') {
    slot.append(buildApprovalCard(run));
  }
}

function buildApprovalCard(run) {
  const card = document.createElement('div');
  card.className = 'approval';

  const title = document.createElement('p');
  title.className = 'approval-title';
  title.textContent = '高危命令等待确认';

  const reasons = document.createElement('ul');
  reasons.className = 'approval-reasons';
  for (const reason of run.approval?.reasons ?? []) {
    const item = document.createElement('li');
    item.textContent = reason;
    reasons.append(item);
  }

  const actions = document.createElement('div');
  actions.className = 'approval-actions';
  const approve = document.createElement('button');
  approve.type = 'button';
  approve.className = 'btn btn-primary btn-sm';
  approve.textContent = '允许执行';
  const deny = document.createElement('button');
  deny.type = 'button';
  deny.className = 'btn btn-secondary btn-sm';
  deny.textContent = '拒绝';
  approve.addEventListener('click', () => void resolveApproval(run.id, 'approve'));
  deny.addEventListener('click', () => void resolveApproval(run.id, 'deny'));
  actions.append(approve, deny);

  card.append(title, reasons, actions);
  return card;
}

function appendRunOutput(runId, text, isError) {
  const node = runElements.get(runId);
  if (!node || !text) return;
  const target = isError ? node.querySelector('.run-error') : node.querySelector('.run-output');
  target.textContent += text;
  target.scrollTop = target.scrollHeight;
  const run = state.runs.get(runId);
  if (run) {
    if (isError) run.errorOutput = (run.errorOutput ?? '') + text;
    else run.output = (run.output ?? '') + text;
  }
}

async function resolveApproval(runId, decision) {
  try {
    await api('/api/approvals', { method: 'POST', body: { runId, decision } });
  } catch (error) {
    setConnection('error', `操作失败：${error.message}`);
  }
}

function renderHistory() {
  const body = el('history-body');
  const runs = [...state.runs.values()].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)).slice(0, 100);
  body.textContent = '';
  el('history-empty').hidden = runs.length > 0;
  for (const run of runs) {
    const row = document.createElement('tr');
    const cells = [
      ['history-cell-time', formatTime(run.createdAt)],
      ['', run.hostLabel ?? ''],
      ['', SOURCE_LABEL[run.source] ?? run.source ?? ''],
      ['history-cell-command', run.command ?? ''],
      [`run-status-${run.status}`, STATUS_LABEL[run.status] ?? run.status],
      ['', run.exitCode === null || run.exitCode === undefined ? '—' : String(run.exitCode)],
      ['', formatDuration(run.durationMs) || '—'],
    ];
    for (const [className, value] of cells) {
      const cell = document.createElement('td');
      if (className) cell.className = className;
      cell.textContent = value;
      row.append(cell);
    }
    body.append(row);
  }
}

function appendTerminalOutput(text) {
  const output = el('terminal-output');
  output.textContent = state.terminalText;
  output.scrollTop = output.scrollHeight;
}

function renderTerminal() {
  const open = Boolean(state.terminalId);
  el('terminal-input').disabled = !open;
  el('terminal-close').disabled = !open;
  el('terminal-open').disabled = open;
  appendTerminalOutput('');
}

// ------------------------------------------------------------------ agent

function agentApi() {
  return globalThis.window?.mcode?.miniapp?.agent;
}

function setAgentStatus(text) {
  el('ai-status').textContent = text;
}

function updateAgentControls() {
  const busy = state.agent.busy;
  el('ai-send').disabled = busy;
  el('ai-new').disabled = busy;
  el('ai-continue').disabled = busy || !state.agent.sessionId;
  el('ai-cancel').disabled = !busy;
}

function appendAgentLog(node) {
  const log = el('ai-log');
  log.append(node);
  log.scrollTop = log.scrollHeight;
}

let agentTextNode = null;

function agentMessage(text, role) {
  const node = document.createElement('div');
  node.className = `ai-message ai-message-${role}`;
  node.textContent = text;
  appendAgentLog(node);
  return node;
}

function agentToolChip(name, ok) {
  const node = document.createElement('span');
  node.className = `ai-tool${ok === undefined ? '' : ok ? ' ai-tool-ok' : ' ai-tool-fail'}`;
  node.textContent = ok === undefined ? `调用 ${name}` : `${name} ${ok ? '完成' : '失败'}`;
  appendAgentLog(node);
  return node;
}

function handleAgentEvent(event) {
  switch (event.type) {
    case 'turn.started':
      state.agent.sessionId = event.sessionId;
      agentTextNode = null;
      setAgentStatus('AI 正在处理…');
      updateAgentControls();
      break;
    case 'text.delta':
      if (!agentTextNode) agentTextNode = agentMessage('', 'agent');
      agentTextNode.textContent += event.text ?? '';
      break;
    case 'message.committed':
      if (!agentTextNode) agentTextNode = agentMessage(event.text ?? '', 'agent');
      else agentTextNode.textContent = event.text ?? agentTextNode.textContent;
      agentTextNode = null;
      break;
    case 'tool.started':
      agentToolChip(event.name, undefined);
      break;
    case 'tool.finished':
      agentToolChip(event.name, event.ok !== false);
      break;
    case 'permission.requested':
      renderAgentAsk({
        title: 'AI 请求授权',
        text: `工具 ${event.toolName} 请求执行权限。${event.reason ?? ''}`,
        actions: [
          { label: '允许一次', onClick: () => agentApi().reply({ sessionId: event.sessionId, requestId: event.requestId, decision: 'allowOnce' }) },
          { label: '拒绝', onClick: () => agentApi().reply({ sessionId: event.sessionId, requestId: event.requestId, decision: 'deny' }) },
        ],
      });
      break;
    case 'question.requested':
      renderAgentQuestion(event);
      break;
    case 'turn.finished':
      setAgentStatus(event.status === 'finished' ? 'AI 已完成这一轮' : `AI 回合结束：${event.status}`);
      break;
    default:
      break;
  }
}

function renderAgentAsk({ title, text, actions }) {
  const box = document.createElement('div');
  box.className = 'ai-ask';
  const heading = document.createElement('p');
  heading.className = 'ai-ask-title';
  heading.textContent = title;
  const body = document.createElement('p');
  body.className = 'ai-ask-text';
  body.textContent = text;
  const row = document.createElement('div');
  row.className = 'ai-ask-actions';
  for (const action of actions) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `btn btn-sm ${action.label === '拒绝' ? 'btn-secondary' : 'btn-primary'}`;
    button.textContent = action.label;
    button.addEventListener('click', () => {
      box.remove();
      void action.onClick();
    });
    row.append(button);
  }
  box.append(heading, body, row);
  appendAgentLog(box);
}

function renderAgentQuestion(event) {
  const request = event.request;
  const step = request?.steps?.[0];
  const box = document.createElement('div');
  box.className = 'ai-ask';
  const heading = document.createElement('p');
  heading.className = 'ai-ask-title';
  heading.textContent = step?.question ?? 'AI 需要你的确认';
  box.append(heading);
  const row = document.createElement('div');
  row.className = 'ai-ask-actions';
  for (const option of step?.options ?? []) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-secondary btn-sm';
    button.textContent = option.label;
    button.addEventListener('click', () => {
      box.remove();
      void agentApi().answer({
        sessionId: event.sessionId,
        questionId: event.requestId,
        answers: [
          {
            stepId: step.id,
            selectedOptionIds: [option.id],
            selectedOther: false,
          },
        ],
      });
    });
    row.append(button);
  }
  box.append(row);
  appendAgentLog(box);
}

async function sendAgent(text) {
  const apiRef = agentApi();
  if (!apiRef) {
    setAgentStatus('当前 Host 不支持页面内 Agent 调用，请在聊天窗口中指挥 Agent。');
    return;
  }
  if (state.agent.busy) return;

  agentMessage(text, 'user');
  const requestId = newId();
  const startNew = !state.agent.sessionId || state.agent.newSession;
  state.agent.newSession = false;
  state.agent.busy = true;
  state.agent.requestId = requestId;
  updateAgentControls();
  setAgentStatus(startNew ? 'AI 正在思考…' : 'AI 继续处理…');

  const onEvent = (event) => handleAgentEvent(event);
  try {
    const result = startNew
      ? await apiRef.run({ text, requestId }, { onEvent })
      : await apiRef.run({ text, sessionId: state.agent.sessionId, requestId }, { onEvent });
    state.agent.sessionId = result.sessionId ?? state.agent.sessionId;
    state.agent.pending = result.pendingQuestion;
    if (result.error) {
      setAgentStatus(
        result.text
          ? `AI 已回复，但 Host 报告异常：${result.error.message}`
          : `AI 出错：${result.error.message}`,
      );
    } else if (result.status === 'finished') {
      setAgentStatus('AI 已完成这一轮');
    } else {
      setAgentStatus(`AI 回合结束：${result.status}`);
    }
  } catch (error) {
    setAgentStatus(`调用失败：${error?.message ?? error}`);
  } finally {
    state.agent.busy = false;
    state.agent.requestId = undefined;
    updateAgentControls();
  }
}

// ------------------------------------------------------------ host dialog

const dialog = el('host-dialog');
let editingHostId = null;

function openHostDialog(host) {
  editingHostId = host?.id ?? null;
  el('host-dialog-title').textContent = host ? '编辑主机' : '添加主机';
  el('host-name').value = host?.name ?? '';
  el('host-hostname').value = host?.hostname ?? '';
  el('host-username').value = host?.username ?? '';
  el('host-port').value = host?.port ?? 22;
  el('host-identity').value = host?.identityFile ?? '';
  el('host-jump').value = host?.jumpHost ?? '';
  el('host-key-policy').value = host?.hostKeyPolicy ?? 'accept-new';
  el('host-error').textContent = '';
  el('host-probe-result').textContent = '';
  if (!dialog.open) dialog.showModal();
}

function collectHostForm() {
  return {
    id: editingHostId ?? undefined,
    name: el('host-name').value.trim(),
    hostname: el('host-hostname').value.trim(),
    username: el('host-username').value.trim(),
    port: Number(el('host-port').value) || 22,
    identityFile: el('host-identity').value.trim(),
    jumpHost: el('host-jump').value.trim(),
    hostKeyPolicy: el('host-key-policy').value,
  };
}

el('host-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    const payload = await api('/api/hosts', { method: 'POST', body: collectHostForm() });
    el('host-error').textContent = '';
    dialog.close();
    if (!state.selectedHostId) state.selectedHostId = payload.host.id;
    renderHosts();
  } catch (error) {
    el('host-error').textContent = error.message;
  }
});

el('host-probe').addEventListener('click', async () => {
  const result = el('host-probe-result');
  result.className = 'probe-result';
  result.textContent = '正在连接…';
  try {
    const payload = await api('/api/hosts', { method: 'POST', body: collectHostForm() });
    const probe = await api('/api/hosts/probe', { method: 'POST', body: { hostId: payload.host.id } });
    if (probe.ok) {
      result.className = 'probe-result probe-result-ok';
      result.textContent = `连接正常：${probe.message}`;
      el('host-error').textContent = '';
      return;
    }
    result.className = 'probe-result probe-result-fail';
    const parts = [probe.message];
    if (probe.exitCode !== undefined && probe.exitCode !== null) parts.push(`退出码 ${probe.exitCode}`);
    if (probe.stderr) parts.push(probe.stderr);
    result.textContent = `连接失败：${parts.join(' · ')}`;
    el('host-error').textContent = [
      probe.keyStatus ? `密钥：${probe.keyStatus}` : '',
      probe.hostKeyPolicy ? `主机指纹策略：${probe.hostKeyPolicy}` : '',
      probe.hostKeyFingerprint ? `已记录指纹：${probe.hostKeyFingerprint}` : '',
      probe.stderr ? `远端输出：${probe.stderr}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  } catch (error) {
    result.className = 'probe-result probe-result-fail';
    result.textContent = `连接失败：${error.message}`;
  }
});

for (const button of document.querySelectorAll('[data-close]')) {
  button.addEventListener('click', () => dialog.close());
}

// ----------------------------------------------------------------- wiring

el('add-host').addEventListener('click', () => openHostDialog(null));

el('guardrail').addEventListener('change', async (event) => {
  try {
    await api('/api/settings', { method: 'POST', body: { guardrail: event.target.value } });
  } catch (error) {
    setConnection('error', `设置失败：${error.message}`);
  }
});

el('quick-run').addEventListener('submit', async (event) => {
  event.preventDefault();
  const command = el('quick-command').value.trim();
  if (!command) return;
  if (!state.selectedHostId) {
    setConnection('warn', '请先在左侧选择一台主机');
    return;
  }
  el('quick-command').value = '';
  try {
    await api('/api/runs', { method: 'POST', body: { hostId: state.selectedHostId, command } });
  } catch (error) {
    setConnection('error', `执行失败：${error.message}`);
  }
});

el('ai-send').addEventListener('click', () => {
  const input = el('ai-input');
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  void sendAgent(text);
});

el('ai-input').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    el('ai-send').click();
  }
});

el('ai-new').addEventListener('click', () => {
  state.agent.newSession = true;
  state.agent.sessionId = undefined;
  setAgentStatus('下一条指令会开启新会话');
  updateAgentControls();
});

el('ai-continue').addEventListener('click', () => {
  state.agent.newSession = false;
  setAgentStatus('下一条指令会延续上一轮');
  updateAgentControls();
});

el('ai-cancel').addEventListener('click', () => {
  if (state.agent.requestId) agentApi()?.cancel(state.agent.requestId);
});

el('terminal-open').addEventListener('click', async () => {
  const hostId = el('terminal-host').value;
  if (!hostId) return;
  try {
    await api('/api/terminals', { method: 'POST', body: { hostId } });
    el('terminal-input').focus();
  } catch (error) {
    setConnection('error', `无法打开终端：${error.message}`);
  }
});

el('terminal-close').addEventListener('click', async () => {
  if (!state.terminalId) return;
  await api('/api/terminals/close', { method: 'POST', body: { terminalId: state.terminalId } });
});

el('terminal-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = el('terminal-input');
  const data = input.value;
  if (!data || !state.terminalId) return;
  input.value = '';
  await api('/api/terminals/input', { method: 'POST', body: { terminalId: state.terminalId, data: `${data}\n` } });
});

for (const tab of document.querySelectorAll('.tab')) {
  tab.addEventListener('click', () => {
    state.activeTab = tab.dataset.tab;
    for (const item of document.querySelectorAll('.tab')) {
      const active = item === tab;
      item.classList.toggle('is-active', active);
      item.setAttribute('aria-selected', active ? 'true' : 'false');
    }
    for (const name of ['console', 'terminal', 'history']) {
      el(`panel-${name}`).classList.toggle('is-hidden', name !== state.activeTab);
    }
  });
}

// Host theme bridge, with a system-preference fallback in CSS.
const hostUi = globalThis.window?.mcode?.miniapp?.host?.ui;
if (hostUi?.subscribe) {
  hostUi.subscribe(({ theme }) => {
    document.documentElement.dataset.theme = theme;
  });
} else {
  const query = globalThis.matchMedia?.('(prefers-color-scheme: dark)');
  if (query) document.documentElement.dataset.theme = query.matches ? 'dark' : 'light';
}

// View state survives a page that the Host reloads.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    try {
      localStorage.setItem('ssh-console.view', JSON.stringify({ tab: state.activeTab, hostId: state.selectedHostId }));
    } catch {
      // View state is a convenience; losing it is not an error.
    }
  }
});

try {
  const saved = JSON.parse(localStorage.getItem('ssh-console.view') ?? 'null');
  if (saved?.tab) {
    const tab = document.querySelector(`.tab[data-tab="${saved.tab}"]`);
    if (tab) tab.click();
  }
  if (saved?.hostId) state.selectedHostId = saved.hostId;
} catch {
  // Ignore malformed view state.
}

updateAgentControls();
renderHosts();
renderGuardrail();
renderTerminal();

api('/api/state')
  .then((snapshot) => applySnapshot(snapshot))
  .catch(() => setConnection('error', '无法读取服务状态'))
  .finally(() => void startStream());
