'use strict';

const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
let statusCache = null;
let configCache = null;
let workshopBaseline = null;
let sandboxSchemaCache = null;
let discordWebhookConfigured = false;
let activeSandboxCategory = 'all';
let currentLog = 'all';
let currentPath = '';
let editingFilePath = '';
let fileEditorOriginal = '';
let workshopInstalledPaths = {};
let modSettingsPaths = {sandbox: '', directory: ''};
let modsDirty = false;
const commandHistory = [];
let commandHistoryIndex = 0;
const RESOURCE_REFRESH_MS = 1000;
const LOG_REFRESH_ACTIVE_MS = 1000;
const LOG_REFRESH_IDLE_MS = 5000;
const LOG_REFRESH_START_WINDOW_MS = 2 * 60 * 1000;
const RESOURCE_HISTORY_WINDOW_MS = 10 * 60 * 1000;
const RESOURCE_CHART_FRAME_MS = 50;
const RESOURCE_HISTORY_STORAGE_KEY = 'techtim-zomboid-resource-history-v1';
const STOPPED_ONLY_VIEWS = new Set(['settings', 'sandbox', 'mods', 'players', 'advanced', 'files']);
let resourceRefreshPending = false;
let resourceHistorySavedAt = 0;
let resourceChartFrameAt = 0;
let logRefreshPending = false;
let logRefreshTimer = null;
let fastLogRefreshUntil = 0;
let copyTooltipTimer = null;
let panelUpdatePollTimer = null;
let panelUpdateProgress = 0;
let pendingServerReadyOperation = '';
let playerDataCache = null;
let pendingPlayerAction = null;
let pendingMigrationFile = null;
const PANEL_UPDATE_ACTIVE = new Set(['running', 'downloading', 'preparing', 'replacing', 'verifying', 'reconnecting']);
const PANEL_UPDATE_STAGES = ['download', 'replace', 'verify', 'complete'];

function loadResourceHistory() {
  try {
    const parsed = JSON.parse(localStorage.getItem(RESOURCE_HISTORY_STORAGE_KEY) || '[]');
    const cutoff = Date.now() - RESOURCE_HISTORY_WINDOW_MS;
    return Array.isArray(parsed) ? parsed.filter(point => Array.isArray(point) && point.length === 3 && Number(point[0]) >= cutoff) : [];
  } catch (_error) { return []; }
}
const resourceHistory = loadResourceHistory();

async function api(url, options = {}) {
  const response = await fetch(url, {credentials: 'same-origin', ...options});
  const type = response.headers.get('content-type') || '';
  const data = type.includes('json') ? await response.json() : await response.text();
  if (response.status === 401) { location.assign('/login'); throw new Error('로그인이 필요합니다.'); }
  if (!response.ok) throw new Error(typeof data?.detail === 'string' ? data.detail : '요청을 완료하지 못했습니다.');
  return data;
}

function json(method, body) { return {method, headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)}; }
function message(text, error = false) { const box = $('#global-message'); box.textContent = text || ''; box.classList.toggle('error', error); }
async function perform(work, success) { try { message('처리 중입니다.'); const result = await work(); message(success || result?.message || '완료했습니다.'); return result; } catch (error) { message(error.message, true); throw error; } }
async function copyText(value) {
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(value); return; }
  } catch (_error) { /* Public-IP HTTP access may require the legacy clipboard fallback. */ }
  const input = document.createElement('textarea');
  input.value = value;
  input.setAttribute('readonly', '');
  input.style.cssText = 'position:fixed;left:-9999px;top:0';
  document.body.append(input);
  input.select();
  const copied = document.execCommand('copy');
  input.remove();
  if (!copied) throw new Error('IP를 복사하지 못했습니다.');
}
function bytes(value) { if (value == null || !Number.isFinite(Number(value))) return '-'; let n = Number(value); const units = ['B','KB','MB','GB','TB']; let i = 0; while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; } return `${n >= 10 || i === 0 ? n.toFixed(0) : n.toFixed(1)} ${units[i]}`; }
function lines(text) { return text.split(/\r?\n/).map(value => value.trim()).filter(Boolean); }
function setMeter(selector, value) { const element = $(selector); if (element) element.style.width = `${Math.max(0, Math.min(100, Number(value) || 0))}%`; }
function syncModalState() { document.body.classList.toggle('modal-open', $$('dialog').some(dialog => dialog.open)); }
function showDialog(dialog) { dialog.showModal(); syncModalState(); }
function closeDialog(dialog, returnValue = 'cancel') { if (dialog.open) dialog.close(returnValue); }

$$('dialog').forEach(dialog => {
  dialog.addEventListener('close', syncModalState);
  dialog.addEventListener('click', event => { if (event.target === dialog && dialog.dataset.persistent !== 'true') closeDialog(dialog); });
});

const titles = {overview:'홈(HOME)',console:'관리 터미널',settings:'기본 서버 설정',sandbox:'샌드박스 배율',mods:'모드 · 워크숍',players:'사용자 관리',backups:'백업 · 복원',migration:'이사하기',advanced:'샌드박스 배율 직접 수정',schedule:'예약 작업',files:'서버 폴더 탐색기',discord:'디스코드 연동'};
function serverIsRunning(status = statusCache) { return ['running', 'restarting'].includes(status?.server); }
async function migrationAvailable() {
  try {
    const status = await refreshStatus();
    if (status.engine.installed) return true;
    if (!$('#engine-required-dialog').open) showDialog($('#engine-required-dialog'));
  } catch (error) { message(error.message, true); }
  return false;
}
function showServerRunningLock() {
  const dialog = $('#server-running-lock-dialog');
  if (!dialog.open) showDialog(dialog);
}
function leaveServerRunningLock() {
  closeDialog($('#server-running-lock-dialog'), 'home');
  showView('overview');
}
$('#server-running-lock-home').addEventListener('click', leaveServerRunningLock);
$('#server-running-lock-dialog').addEventListener('cancel', event => { event.preventDefault(); leaveServerRunningLock(); });
$('#confirm-engine-required').addEventListener('click', () => closeDialog($('#engine-required-dialog'), 'confirm'));
$('#engine-required-dialog').addEventListener('cancel', event => event.preventDefault());

async function showView(name) {
  if (!titles[name]) name = 'overview';
  if (name === 'migration' && !await migrationAvailable()) return;
  $$('.view').forEach(view => view.classList.toggle('active', view.dataset.page === name));
  $$('.nav-item').forEach(item => item.classList.toggle('active', item.dataset.view === name));
  $('#overview-status').hidden = name !== 'overview';
  $('#page-title').textContent = titles[name];
  history.replaceState(null, '', `#${name}`);
  try {
    if (STOPPED_ONLY_VIEWS.has(name)) {
      await refreshStatus();
      if (serverIsRunning()) { showServerRunningLock(); return; }
    }
    if (name === 'settings') await loadConfig();
    if (name === 'sandbox') await loadSandbox();
    if (name === 'mods') await loadMods();
    if (name === 'players') await loadPlayers();
    if (name === 'backups') await loadBackups();
    if (name === 'schedule') await loadSchedule();
    if (name === 'files') await loadFiles(currentPath);
    if (name === 'discord') await loadDiscord();
    if (name === 'advanced') await loadTextFile();
    if (name === 'console') await loadLogs();
  } catch (error) { message(error.message, true); }
}

$$('[data-view]').forEach(element => element.addEventListener('click', event => { event.preventDefault(); showView(element.dataset.view); }));

function stateLabel(state) {
  return {running:'서버 실행 중',restarting:'서버 재시작 중',exited:'서버 중지됨',created:'서버 준비됨',missing:'서버 미생성',unavailable:'Docker 확인 필요'}[state] || state;
}

function shakeServerReadyDialog() {
  const dialog = $('#server-ready-dialog');
  dialog.classList.remove('dialog-shake');
  void dialog.offsetWidth;
  dialog.classList.add('dialog-shake');
}

function maybeShowServerReadyDialog(status) {
  if (!pendingServerReadyOperation || status.operation?.name !== pendingServerReadyOperation) return;
  if (status.operation.status === 'failed') { pendingServerReadyOperation = ''; return; }
  if (status.busy || status.server !== 'running' || status.operation.status !== 'completed') return;
  if ($$('dialog').some(dialog => dialog.open)) return;
  pendingServerReadyOperation = '';
  showDialog($('#server-ready-dialog'));
  shakeServerReadyDialog();
}

async function refreshStatus() {
  const status = await api('/api/status');
  statusCache = status;
  $('#engine-state').textContent = status.engine.installed ? '설치 완료' : '설치 필요';
  $('#engine-build').textContent = status.engine.installed ? `Build ${status.engine.build_id}` : 'Steam App 380870';
  $('#server-state').textContent = stateLabel(status.server);
  $('#branch-state').textContent = status.engine.branch;
  $('#panel-version').textContent = status.panel_version;
  $('#sidebar-version').textContent = `PANEL ${status.panel_version}`;
  $('#connection-endpoint').textContent = `${location.hostname} : ${status.endpoint_port}`;
  $$('[data-action]').forEach(button => {
    const action = button.dataset.action;
    button.disabled = status.busy || (action === 'start' && status.server === 'running') || (action !== 'start' && status.server !== 'running');
  });
  $('#install-engine').disabled = status.busy || status.server === 'running';
  $('#create-backup').disabled = status.busy;
  $$('#backup-list button[data-restore]').forEach(button => { button.disabled = status.busy || serverIsRunning(status); button.title = serverIsRunning(status) ? '복원하려면 서버를 먼저 중지해주세요.' : ''; });
  const terminalReady = status.server === 'running' && !status.busy;
  $('#terminal-command').disabled = !terminalReady;
  $('#terminal-command-submit').disabled = !terminalReady;
  $('#terminal-command-state').textContent = terminalReady ? '● 명령 전송 가능' : '● 서버 실행 중에만 명령 전송 가능';
  const activePage = $('.view.active')?.dataset.page;
  if (STOPPED_ONLY_VIEWS.has(activePage) && serverIsRunning(status)) showServerRunningLock();
  maybeShowServerReadyDialog(status);
  return status;
}

function saveResourceHistory(force = false) {
  const now = Date.now();
  if (!force && now - resourceHistorySavedAt < 15000) return;
  try { localStorage.setItem(RESOURCE_HISTORY_STORAGE_KEY, JSON.stringify(resourceHistory)); resourceHistorySavedAt = now; }
  catch (_error) { /* The live chart still works when browser storage is unavailable. */ }
}

function appendResourceHistory(cpu, memory) {
  const now = Date.now();
  const cpuValue = Number.isFinite(Number(cpu)) ? Math.max(0, Math.min(100, Number(cpu))) : null;
  const memoryValue = Number.isFinite(Number(memory)) ? Math.max(0, Math.min(100, Number(memory))) : null;
  if (cpuValue == null && memoryValue == null) return;
  resourceHistory.push([now, cpuValue, memoryValue]);
  const cutoff = now - RESOURCE_HISTORY_WINDOW_MS;
  while (resourceHistory.length > 1 && resourceHistory[1][0] < cutoff) resourceHistory.shift();
  saveResourceHistory();
}

function drawResourceHistory(canvasId, valueIndex, color, now = Date.now()) {
  const canvas = $(canvasId);
  const rect = canvas.getBoundingClientRect();
  if (!rect.width) return;
  const width = Math.max(1, Math.floor(rect.width));
  const height = Math.max(1, Math.floor(rect.height || 68));
  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  const pixelWidth = Math.floor(width * ratio), pixelHeight = Math.floor(height * ratio);
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) { canvas.width = pixelWidth; canvas.height = pixelHeight; }
  const context = canvas.getContext('2d');
  context.setTransform(ratio, 0, 0, ratio, 0, 0); context.clearRect(0, 0, width, height);
  const yAxisWidth = 30;
  const top = 7, bottom = height - 7, chartHeight = bottom - top;
  const plotWidth = Math.max(1, width - yAxisWidth - 1);
  context.lineWidth = 1;
  context.strokeStyle = 'rgba(119,160,150,.18)';
  for (const percent of [0, 25, 50, 75, 100]) {
    const y = bottom - chartHeight * percent / 100;
    context.beginPath(); context.moveTo(yAxisWidth, y); context.lineTo(width, y); context.stroke();
  }
  context.fillStyle = 'rgba(139,188,175,.82)';
  context.font = '700 8px ui-monospace, SFMono-Regular, Menlo, monospace';
  context.textAlign = 'left';
  context.textBaseline = 'middle';
  for (const percent of [100, 50, 0]) {
    const y = bottom - chartHeight * percent / 100;
    context.fillText(`${percent}%`, 0, y);
  }
  const start = now - RESOURCE_HISTORY_WINDOW_MS;
  const validSamples = resourceHistory.filter(point => point[valueIndex] != null);
  let firstVisible = validSamples.findIndex(point => point[0] >= start);
  if (firstVisible < 0) firstVisible = Math.max(0, validSamples.length - 1);
  else if (firstVisible > 0) firstVisible--;
  const samples = validSamples.slice(firstVisible);
  if (!samples.length) return;
  const points = samples.map(sample => [
    yAxisWidth + Math.min(plotWidth, Math.max(0, (sample[0] - start) / RESOURCE_HISTORY_WINDOW_MS * plotWidth)),
    bottom - sample[valueIndex] / 100 * chartHeight,
  ]);
  context.beginPath(); context.moveTo(points[0][0], bottom);
  for (const point of points) context.lineTo(point[0], point[1]);
  context.lineTo(points[points.length - 1][0], bottom); context.closePath();
  const fill = context.createLinearGradient(0, top, 0, bottom); fill.addColorStop(0, `${color}55`); fill.addColorStop(1, `${color}05`);
  context.fillStyle = fill; context.fill();
  context.beginPath(); context.moveTo(points[0][0], points[0][1]);
  for (const point of points.slice(1)) context.lineTo(point[0], point[1]);
  context.strokeStyle = color; context.lineWidth = 1.7; context.stroke();
  const latest = points[points.length - 1]; context.beginPath(); context.arc(latest[0], latest[1], 2.4, 0, Math.PI * 2); context.fillStyle = color; context.fill();
}

function renderResourceHistory(now = Date.now()) {
  drawResourceHistory('#cpu-history-chart', 1, '#56c9b4', now);
  drawResourceHistory('#memory-history-chart', 2, '#d2a24e', now);
}

function animateResourceHistory(frameAt) {
  if (!resourceChartFrameAt || frameAt - resourceChartFrameAt >= RESOURCE_CHART_FRAME_MS) {
    resourceChartFrameAt = frameAt;
    renderResourceHistory();
  }
  requestAnimationFrame(animateResourceHistory);
}

async function refreshResources() {
  if (resourceRefreshPending) return;
  resourceRefreshPending = true;
  try {
    const data = await api('/api/resources');
    const cpu = data.cpu.percent;
    const mem = data.memory.percent;
    const disk = data.disk.percent;
    $('#cpu-value').textContent = cpu == null ? '수집 중' : `${cpu.toFixed(1)}%`;
    $('#memory-value').textContent = mem == null ? '-' : `${mem.toFixed(1)}%`;
    $('#disk-value').textContent = `${disk.toFixed(1)}%`;
    $('#memory-detail').textContent = `${bytes(data.memory.used)} / ${bytes(data.memory.total)}`;
    $('#disk-detail').textContent = `${bytes(data.disk.used)} / ${bytes(data.disk.total)}`;
    setMeter('#disk-meter', disk);
    appendResourceHistory(cpu, mem);
    renderResourceHistory();
    const down = `${bytes(data.network.down)}/s`, up = `${bytes(data.network.up)}/s`;
    $('#network-down').textContent = down;
    $('#network-up').textContent = up;
    $('#network-value').textContent = `${down} ↓`;
  } finally { resourceRefreshPending = false; }
}

function logsNeedFastRefresh() {
  return Date.now() < fastLogRefreshUntil || statusCache?.busy || statusCache?.server === 'restarting';
}

function scheduleLogRefresh(delay = logsNeedFastRefresh() ? LOG_REFRESH_ACTIVE_MS : LOG_REFRESH_IDLE_MS) {
  clearTimeout(logRefreshTimer);
  logRefreshTimer = setTimeout(async () => {
    try { await loadLogs(); } catch (_error) { /* Keep the next refresh scheduled after transient failures. */ }
    scheduleLogRefresh();
  }, delay);
}

function startFastLogRefresh() {
  fastLogRefreshUntil = Math.max(fastLogRefreshUntil, Date.now() + LOG_REFRESH_START_WINDOW_MS);
  scheduleLogRefresh(0);
}

async function loadLogs() {
  if (logRefreshPending) return;
  logRefreshPending = true;
  try {
    const data = await api(`/api/logs?kind=${currentLog}`);
    for (const id of ['#overview-log','#full-log']) {
      const target = $(id); if (!target) continue; target.textContent = data.log;
      if ($('#auto-scroll')?.checked) target.scrollTop = target.scrollHeight;
    }
    $('#log-pulse').textContent = logsNeedFastRefresh()
      ? '● 서버 시작 로그'
      : statusCache?.server === 'running' ? '● 서버 로그 연결됨' : '● 저장된 로그 표시 중';
  } finally { logRefreshPending = false; }
}

$$('.log-tab').forEach(button => button.addEventListener('click', () => {
  currentLog = button.dataset.log;
  $$('.log-tab').forEach(item => item.classList.toggle('active', item.dataset.log === currentLog));
  loadLogs().catch(error => message(error.message, true));
}));
$('#refresh-log').addEventListener('click', () => loadLogs().catch(error => message(error.message, true)));

function supportLogFilename() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `techtim-zomboid-support-${values.year}${values.month}${values.day}-${values.hour}${values.minute}${values.second}.txt`;
}

$('#export-support-log').addEventListener('click', async event => {
  if (typeof window.showSaveFilePicker !== 'function') {
    message('저장 위치 선택은 HTTPS로 접속한 Chrome 또는 Edge에서 지원됩니다. 현재 환경에서는 자동 다운로드하지 않습니다.', true);
    return;
  }
  let handle;
  try {
    handle = await window.showSaveFilePicker({
      suggestedName: supportLogFilename(),
      types: [{description: '텍스트 로그 파일', accept: {'text/plain': ['.txt']}}],
    });
  } catch (error) {
    if (error.name !== 'AbortError') message(`저장 위치를 선택하지 못했습니다: ${error.message}`, true);
    return;
  }
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const response = await fetch('/api/logs/export', {credentials: 'same-origin'});
    if (response.status === 401) { location.assign('/login'); return; }
    if (!response.ok) throw new Error('로그 파일을 생성하지 못했습니다.');
    const writable = await handle.createWritable();
    await writable.write(await response.blob());
    await writable.close();
    message('선택한 위치에 로그를 내보냈습니다.');
  } catch (error) {
    message(error.message, true);
  } finally {
    button.disabled = false;
  }
});

const commandHelpDialog = $('#command-help-dialog');
$('#open-command-help').addEventListener('click', () => showDialog(commandHelpDialog));
$('#close-command-help').addEventListener('click', () => closeDialog(commandHelpDialog));

const textInputDialog = $('#text-input-dialog');
const textInput = $('#text-input-value');
function requestTextInput({title, description, label, placeholder = '', value = '', maxLength = 128, eyebrow = 'SERVER STORAGE'}) {
  $('#text-input-eyebrow').textContent = eyebrow;
  $('#text-input-title').textContent = title;
  $('#text-input-description').textContent = description;
  $('#text-input-label').textContent = label;
  textInput.placeholder = placeholder;
  textInput.maxLength = maxLength;
  textInput.value = value;
  textInputDialog.returnValue = '';
  showDialog(textInputDialog);
  requestAnimationFrame(() => textInput.focus());
  return new Promise(resolve => textInputDialog.addEventListener('close', () => {
    resolve(textInputDialog.returnValue === 'submit' ? textInput.value.trim() : '');
  }, {once: true}));
}
$('#text-input-form').addEventListener('submit', event => {
  event.preventDefault();
  if (textInput.reportValidity()) closeDialog(textInputDialog, 'submit');
});
$('#close-text-input').addEventListener('click', () => closeDialog(textInputDialog));
$('#cancel-text-input').addEventListener('click', () => closeDialog(textInputDialog));

$('#terminal-command').addEventListener('keydown', event => {
  if (!['ArrowUp', 'ArrowDown'].includes(event.key) || !commandHistory.length) return;
  event.preventDefault();
  if (event.key === 'ArrowUp') commandHistoryIndex = Math.max(0, commandHistoryIndex - 1);
  else commandHistoryIndex = Math.min(commandHistory.length, commandHistoryIndex + 1);
  event.currentTarget.value = commandHistory[commandHistoryIndex] || '';
});

$('#terminal-command-form').addEventListener('submit', async event => {
  event.preventDefault();
  const input = $('#terminal-command');
  const command = input.value.trim();
  if (!command) return;
  $('#terminal-command-state').textContent = `● ${command.split(/\s+/, 1)[0]} 전송 중`;
  try {
    const result = await api('/api/console/command', json('POST', {command}));
    if (commandHistory.at(-1) !== command) commandHistory.push(command);
    commandHistoryIndex = commandHistory.length;
    input.value = '';
    currentLog = 'server';
    $$('.log-tab').forEach(item => item.classList.toggle('active', item.dataset.log === 'server'));
    await new Promise(resolve => setTimeout(resolve, 350));
    await loadLogs();
    $('#terminal-command-state').textContent = `● ${result.message}`;
    input.focus();
  } catch (error) {
    $('#terminal-command-state').textContent = `● ${error.message}`;
  }
});

$('#install-engine').addEventListener('click', () => perform(() => api('/api/install', {method:'POST'}), '엔진 설치·업데이트를 시작했습니다.'));
async function runServerAction(action) {
  if (action === 'start' || action === 'restart') startFastLogRefresh();
  try {
    const result = await perform(() => api(`/api/server/${action}`, {method:'POST'}), '서버 작업을 시작했습니다.');
    if (action === 'start') pendingServerReadyOperation = '서버 시작';
    if (action === 'restart') pendingServerReadyOperation = '서버 재시작';
    return result;
  } catch (error) {
    if (action === 'start' || action === 'restart') pendingServerReadyOperation = '';
    if (action === 'start' && error.message.includes('최초 관리자 비밀번호')) {
      message('');
      showAdminPasswordDialog();
    }
    return null;
  }
}
function shakeAdminPasswordDialog() {
  const dialog = $('#admin-password-dialog');
  dialog.classList.remove('dialog-shake');
  void dialog.offsetWidth;
  dialog.classList.add('dialog-shake');
}
function showAdminPasswordDialog() {
  const form = $('#admin-password-form');
  form.reset();
  $('#admin-password-status').hidden = true;
  $('#admin-password-status').textContent = '';
  showDialog($('#admin-password-dialog'));
  shakeAdminPasswordDialog();
  requestAnimationFrame(() => $('#initial-admin-password').focus());
}
function closeAdminPasswordDialog() { closeDialog($('#admin-password-dialog')); }
$('#close-admin-password').addEventListener('click', closeAdminPasswordDialog);
$('#cancel-admin-password').addEventListener('click', closeAdminPasswordDialog);
$('#admin-password-dialog').addEventListener('animationend', event => {
  if (event.animationName === 'admin-password-shake') event.currentTarget.classList.remove('dialog-shake');
});
$('#confirm-server-ready').addEventListener('click', () => closeDialog($('#server-ready-dialog'), 'confirm'));
$('#server-ready-dialog').addEventListener('animationend', event => {
  if (event.animationName === 'server-ready-shake') event.currentTarget.classList.remove('dialog-shake');
});
$('#admin-password-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const password = $('#initial-admin-password').value;
  const confirmation = $('#initial-admin-password-confirm').value;
  const status = $('#admin-password-status');
  if (password !== confirmation) {
    status.textContent = '비밀번호와 확인 값이 일치하지 않습니다.';
    status.hidden = false;
    shakeAdminPasswordDialog();
    $('#initial-admin-password-confirm').focus();
    return;
  }
  if (!form.reportValidity()) { shakeAdminPasswordDialog(); return; }
  const submit = $('#save-admin-password');
  submit.disabled = true;
  submit.textContent = '저장 중';
  status.hidden = true;
  try {
    await api('/api/config', json('POST', {admin_password: password}));
    closeDialog($('#admin-password-dialog'), 'saved');
    form.reset();
    runServerAction('start');
  } catch (error) {
    status.textContent = error.message;
    status.hidden = false;
    shakeAdminPasswordDialog();
  } finally {
    submit.disabled = false;
    submit.textContent = '저장 후 서버 시작';
  }
});
$$('[data-action]').forEach(button => button.addEventListener('click', async () => {
  const action = button.dataset.action;
  if (action === 'start') {
    try {
      const status = await refreshStatus();
      if (!status.engine.installed) { showDialog($('#engine-required-dialog')); return; }
      if (!status.config_ready) { showAdminPasswordDialog(); return; }
    } catch (error) { message(error.message, true); return; }
  }
  runServerAction(action);
}));
$('#copy-endpoint').addEventListener('click', async () => {
  try {
    await copyText(location.hostname);
    const tooltip = $('#copy-endpoint-tooltip');
    tooltip.classList.add('visible');
    clearTimeout(copyTooltipTimer);
    copyTooltipTimer = setTimeout(() => tooltip.classList.remove('visible'), 2000);
  } catch (error) { message(error.message, true); }
});

function fillForm(form, values) {
  for (const [key, value] of Object.entries(values)) {
    const field = form.elements.namedItem(key); if (!field) continue;
    if (field.type === 'checkbox') field.checked = Boolean(value); else field.value = value ?? '';
  }
}
function formData(form) {
  const result = {};
  for (const field of form.elements) {
    if (!field.name) continue;
    if (field.type === 'checkbox') result[field.name] = field.checked;
    else if (field.type === 'number') result[field.name] = Number(field.value);
    else result[field.name] = field.value;
  }
  return result;
}

async function loadConfig() { configCache = await api('/api/config'); fillForm($('#settings-form'), configCache); }
$('#save-settings').addEventListener('click', () => perform(async () => {
  if (!configCache) throw new Error('설정을 먼저 불러와 주세요.');
  const payload = Object.fromEntries(Object.entries(formData($('#settings-form'))).filter(([k,v]) => v !== configCache[k]));
  payload._expected = Object.fromEntries(Object.keys(payload).filter(k => !k.includes('password')).map(k => [k, configCache[k]]));
  configCache = await api('/api/config', json('POST', payload)); fillForm($('#settings-form'), configCache);
}, '기본 서버 설정을 저장했습니다.'));

function sandboxField(spec) {
  const wrapper = document.createElement('label');
  wrapper.className = `sandbox-field sandbox-field-${spec.type}`;
  wrapper.dataset.search = `${spec.label} ${spec.key} ${spec.help || ''}`.toLocaleLowerCase();
  const heading = document.createElement('span'); heading.className = 'sandbox-field-title'; heading.textContent = spec.label;
  const key = document.createElement('code'); key.textContent = spec.key;
  let input;
  if (spec.type === 'boolean') {
    input = document.createElement('input'); input.type = 'checkbox';
    const switcher = document.createElement('i'); switcher.setAttribute('aria-hidden', 'true');
    const copy = document.createElement('span'); copy.className = 'sandbox-toggle-copy'; copy.append(heading, key);
    wrapper.append(input, switcher, copy);
  } else {
    wrapper.append(heading, key);
    if (spec.options?.length) {
      input = document.createElement('select');
      for (const item of spec.options) { const option = document.createElement('option'); option.value = item.value; option.textContent = `${item.value} · ${item.label}`; input.append(option); }
    } else if (spec.type === 'string' && (spec.default?.length > 60 || /List$/.test(spec.key))) {
      input = document.createElement('textarea'); input.rows = 2;
    } else {
      input = document.createElement('input'); input.type = spec.type === 'string' ? 'text' : 'number';
      if (spec.min != null) input.min = spec.min;
      if (spec.max != null) input.max = spec.max;
      if (spec.step != null) input.step = spec.step;
    }
    wrapper.append(input);
    if (spec.help) { const help = document.createElement('small'); help.textContent = spec.help; wrapper.append(help); }
  }
  input.name = spec.name;
  return wrapper;
}

function applySandboxFilters() {
  const query = $('#sandbox-search').value.trim().toLocaleLowerCase();
  let visible = 0;
  $$('.sandbox-category-panel').forEach(panel => {
    const categoryMatch = activeSandboxCategory === 'all' || panel.dataset.category === activeSandboxCategory;
    let panelVisible = 0;
    panel.querySelectorAll('.sandbox-field').forEach(field => {
      const show = categoryMatch && (!query || field.dataset.search.includes(query));
      field.hidden = !show;
      if (show) panelVisible++;
    });
    panel.hidden = panelVisible === 0;
    visible += panelVisible;
  });
  $$('.sandbox-category-button').forEach(button => button.classList.toggle('active', button.dataset.category === activeSandboxCategory));
  $('#sandbox-result-count').textContent = `${visible}개 설정`;
  $('#sandbox-empty').hidden = visible > 0;
}

function renderSandbox(schema, values) {
  const nav = $('#sandbox-categories'); nav.replaceChildren();
  const all = document.createElement('button'); all.type = 'button'; all.className = 'sandbox-category-button'; all.dataset.category = 'all'; all.innerHTML = `<strong>전체</strong><span>${schema.fields.length}</span>`; nav.append(all);
  for (const category of schema.categories) {
    const count = schema.fields.filter(field => field.category === category.id).length;
    const button = document.createElement('button'); button.type = 'button'; button.className = 'sandbox-category-button'; button.dataset.category = category.id;
    const title = document.createElement('strong'); title.textContent = category.title; const badge = document.createElement('span'); badge.textContent = count; button.append(title, badge); nav.append(button);
  }
  nav.querySelectorAll('button').forEach(button => button.addEventListener('click', () => { activeSandboxCategory = button.dataset.category; $('#sandbox-search').value = ''; applySandboxFilters(); }));

  const form = $('#sandbox-form'); form.replaceChildren();
  for (const category of schema.categories) {
    const panel = document.createElement('section'); panel.className = 'sandbox-category-panel panel'; panel.dataset.category = category.id;
    const header = document.createElement('header'); const copy = document.createElement('div'); const title = document.createElement('h3'); title.textContent = category.title;
    const description = document.createElement('p'); description.textContent = category.description; copy.append(title, description);
    const count = document.createElement('span'); count.textContent = `${schema.fields.filter(field => field.category === category.id).length} SETTINGS`; header.append(copy, count);
    const grid = document.createElement('div'); grid.className = 'sandbox-field-grid';
    schema.fields.filter(field => field.category === category.id).forEach(field => grid.append(sandboxField(field)));
    panel.append(header, grid); form.append(panel);
  }
  const empty = document.createElement('div'); empty.id = 'sandbox-empty'; empty.className = 'sandbox-empty'; empty.textContent = '검색 조건에 맞는 설정이 없습니다.'; empty.hidden = true; form.append(empty);
  fillForm(form, values);
  applySandboxFilters();
}

async function loadSandbox() {
  const [schema, values] = await Promise.all([sandboxSchemaCache || api('/api/sandbox/schema'), api('/api/sandbox')]);
  sandboxSchemaCache = schema;
  renderSandbox(schema, values);
}
$('#sandbox-search').addEventListener('input', event => { if (event.currentTarget.value.trim()) activeSandboxCategory = 'all'; applySandboxFilters(); });
$('#reset-sandbox').addEventListener('click', () => {
  if (!sandboxSchemaCache) return;
  const defaults = Object.fromEntries(sandboxSchemaCache.fields.map(spec => [spec.name, spec.default]));
  fillForm($('#sandbox-form'), defaults);
  message('모든 샌드박스 설정을 기본값으로 되돌렸습니다. 전체 설정 저장을 눌러 적용하세요.');
});
$('#save-sandbox').addEventListener('click', () => perform(() => api('/api/sandbox', json('POST', formData($('#sandbox-form')))), '샌드박스 배율을 저장했습니다.'));

async function loadMods() {
  const workshop = await api('/api/workshop');
  workshopBaseline = workshop;
  workshopInstalledPaths = workshop.installed_paths || {};
  modSettingsPaths = {sandbox: workshop.sandbox_settings_path || '', directory: workshop.settings_directory || ''};
  renderModPairs(workshop.workshop_items, workshop.mod_ids, workshop.workshop_mod_pairs); $('#map-order').value = workshop.map_order.join('\n');
  $('#workshop-count').textContent = workshop.workshop_items.length; $('#mod-count').textContent = workshop.mod_ids.length; $('#installed-mod-count').textContent = workshop.installed.length;
  setModsDirty(false);
}
function setModsDirty(dirty = true) {
  modsDirty = dirty;
  $('#mod-save-reminder').hidden = !dirty;
  $('#save-mods').classList.toggle('is-dirty', dirty);
}
function renumberModPairs() {
  const rows = $$('.mod-pair-row');
  rows.forEach((row, index) => {
    row.querySelector('.mod-pair-index').textContent = String(index + 1).padStart(2, '0');
    row.querySelector('.mod-pair-move-up').disabled = index === 0;
    row.querySelector('.mod-pair-move-down').disabled = index === rows.length - 1;
  });
}
function updateModPairCounts() {
  $('#workshop-count').textContent = new Set($$('.mod-pair-workshop').map(input => input.value.trim()).filter(Boolean)).size;
  $('#mod-count').textContent = $$('.mod-pair-id').filter(input => input.value.trim()).length;
}
function updateModFolderButton(row) {
  const workshopId = row.querySelector('.mod-pair-workshop').value.trim();
  const button = row.querySelector('.mod-pair-folder');
  const installedPath = workshopInstalledPaths[workshopId];
  button.disabled = !installedPath;
  button.title = installedPath ? `설치 폴더 열기: /data/${installedPath}` : '서버에서 다운로드된 Workshop 폴더가 없습니다.';
}
function moveModPair(row, direction) {
  const sibling = direction === 'up' ? row.previousElementSibling : row.nextElementSibling;
  if (!sibling) return;
  if (direction === 'up') row.parentElement.insertBefore(row, sibling);
  else row.parentElement.insertBefore(sibling, row);
  renumberModPairs();
  setModsDirty();
  row.querySelector(`.mod-pair-move-${direction}`).focus();
}
function createModPairRow(workshopId = '', modId = '') {
  const row = document.createElement('div'); row.className = 'mod-pair-row';
  const index = document.createElement('span'); index.className = 'mod-pair-index';
  const workshop = document.createElement('input'); workshop.className = 'mod-pair-workshop'; workshop.type = 'text'; workshop.inputMode = 'numeric'; workshop.pattern = '[0-9]*'; workshop.maxLength = 20; workshop.placeholder = '예: 2392709985'; workshop.ariaLabel = 'Steam Workshop 숫자 ID'; workshop.value = workshopId;
  const mod = document.createElement('input'); mod.className = 'mod-pair-id'; mod.type = 'text'; mod.maxLength = 128; mod.placeholder = '예: ModOptions'; mod.ariaLabel = '내부 Mod ID'; mod.value = modId;
  const folder = document.createElement('button'); folder.className = 'mod-pair-folder'; folder.type = 'button'; folder.textContent = '폴더 열기'; folder.ariaLabel = '설치된 모드 폴더 열기';
  const priority = document.createElement('div'); priority.className = 'mod-pair-priority'; priority.ariaLabel = '모드 우선순위 변경';
  const moveUp = document.createElement('button'); moveUp.className = 'mod-pair-move mod-pair-move-up'; moveUp.type = 'button'; moveUp.textContent = '↑'; moveUp.title = '위로 이동'; moveUp.ariaLabel = '모드 우선순위를 위로 이동';
  const moveDown = document.createElement('button'); moveDown.className = 'mod-pair-move mod-pair-move-down'; moveDown.type = 'button'; moveDown.textContent = '↓'; moveDown.title = '아래로 이동'; moveDown.ariaLabel = '모드 우선순위를 아래로 이동';
  const remove = document.createElement('button'); remove.className = 'mod-pair-remove'; remove.type = 'button'; remove.title = '이 모드 행 삭제'; remove.ariaLabel = '모드 행 삭제'; remove.textContent = '×';
  workshop.addEventListener('input', () => { updateModPairCounts(); updateModFolderButton(row); setModsDirty(); }); mod.addEventListener('input', () => { updateModPairCounts(); setModsDirty(); });
  folder.addEventListener('click', () => {
    const installedPath = workshopInstalledPaths[workshop.value.trim()];
    if (!installedPath) return message('설치된 모드 폴더가 없습니다. 서버에서 모드를 다운로드한 뒤 다시 확인해주세요.', true);
    openFilesAt(installedPath).catch(error => message(error.message, true));
  });
  moveUp.addEventListener('click', () => moveModPair(row, 'up'));
  moveDown.addEventListener('click', () => moveModPair(row, 'down'));
  remove.addEventListener('click', () => { row.remove(); if (!$('#mod-pair-list').children.length) $('#mod-pair-list').append(createModPairRow()); renumberModPairs(); updateModPairCounts(); setModsDirty(); });
  priority.append(moveUp, moveDown);
  row.append(index, workshop, mod, folder, priority, remove); updateModFolderButton(row); return row;
}
function renderModPairs(workshopItems = [], modIds = [], storedPairs = []) {
  const list = $('#mod-pair-list'); list.replaceChildren();
  const pairs = storedPairs.length ? storedPairs : Array.from({length: Math.max(workshopItems.length, modIds.length)}, (_, index) => ({workshop_id: workshopItems[index] || '', mod_id: modIds[index] || ''}));
  (pairs.length ? pairs : [{workshop_id: '', mod_id: ''}]).forEach(pair => list.append(createModPairRow(pair.workshop_id, pair.mod_id)));
  renumberModPairs(); updateModPairCounts();
}
function collectModPairs() {
  const pairs = $$('.mod-pair-row').map(row => ({workshop: row.querySelector('.mod-pair-workshop').value.trim(), mod: row.querySelector('.mod-pair-id').value.trim()}));
  const completed = pairs.filter(pair => pair.workshop || pair.mod);
  if (completed.some(pair => pair.workshop && !/^\d{5,20}$/.test(pair.workshop))) throw new Error('Workshop ID는 5~20자리 숫자로 입력해주세요.');
  const uniquePairs = completed.filter((pair, index) => completed.findIndex(candidate => candidate.workshop === pair.workshop && candidate.mod === pair.mod) === index);
  const workshopItems = [...new Set(uniquePairs.map(pair => pair.workshop).filter(Boolean))]; const modIds = uniquePairs.map(pair => pair.mod).filter(Boolean);
  if (new Set(modIds).size !== modIds.length) throw new Error('중복된 내부 Mod ID가 있습니다.');
  const items = uniquePairs.every(p => p.workshop && p.mod) ? uniquePairs.map(p => ({workshop_id:p.workshop, mod_id:p.mod})) : [];
  return {workshopItems, modIds, items};
}
$('#add-mod-pair').addEventListener('click', () => { $('#mod-pair-list').append(createModPairRow()); renumberModPairs(); setModsDirty(); });
$('#map-order').addEventListener('input', () => setModsDirty());
$('#open-mod-settings-file').addEventListener('click', () => {
  if (!modSettingsPaths.sandbox) return message('서버 설정 파일 경로를 확인하지 못했습니다.', true);
  openFileEditor(modSettingsPaths.sandbox);
});
$('#open-mod-settings-folder').addEventListener('click', () => {
  if (!modSettingsPaths.directory) return message('서버 설정 폴더 경로를 확인하지 못했습니다.', true);
  openFilesAt(modSettingsPaths.directory).catch(error => message(error.message, true));
});
$('#lookup-workshop').addEventListener('click', async event => {
  const button = event.currentTarget; const label = button.textContent;
  const value = await requestTextInput({
    eyebrow: 'STEAM WORKSHOP',
    title: '창작마당 모드 바로 추가',
    description: 'Steam 창작마당 URL 또는 숫자 ID를 입력하면 내부 Mod ID를 자동으로 확인합니다.',
    label: '창작마당 URL 또는 ID',
    placeholder: 'https://steamcommunity.com/sharedfiles/filedetails/?id=3796373365',
    maxLength: 300,
  });
  if (!value) return;
  button.disabled = true; button.textContent = '정보 확인 중';
  try {
    const item = await api('/api/workshop/lookup', json('POST', {value}));
    const list = $('#mod-pair-list');
    if ($$('.mod-pair-row').length === 1 && !$('.mod-pair-workshop').value.trim() && !$('.mod-pair-id').value.trim()) list.replaceChildren();
    const modIds = item.mod_ids.length ? item.mod_ids : [''];
    let added = 0;
    modIds.forEach(modId => {
      const duplicate = $$('.mod-pair-row').some(row => row.querySelector('.mod-pair-workshop').value.trim() === item.workshop_id && row.querySelector('.mod-pair-id').value.trim() === modId);
      if (!duplicate) { list.append(createModPairRow(item.workshop_id, modId)); added++; }
    });
    renumberModPairs(); updateModPairCounts();
    if (added) setModsDirty();
    if (!item.mod_ids.length) message(`${item.title}의 Workshop ID를 추가했습니다. 설명에서 내부 Mod ID를 찾지 못해 직접 입력이 필요합니다.`, true);
    else if (!added) message(`${item.title}은 이미 같은 구성으로 등록되어 있습니다.`);
    else message(`${item.title}에서 내부 Mod ID ${item.mod_ids.length}개를 확인해 ${added}개 행을 추가했습니다.`);
  } catch (error) { message(error.message, true); }
  finally { button.disabled = false; button.textContent = label; }
});
$('#save-mods').addEventListener('click', () => perform(async () => {
  if (!workshopBaseline) throw new Error('모드 목록을 먼저 불러와 주세요.');
  const pairs = collectModPairs(), config = {}, expected = {};
  const changed = (key, value) => JSON.stringify(workshopBaseline[key]) !== JSON.stringify(value);
  if (changed('workshop_items', pairs.workshopItems) || changed('mod_ids', pairs.modIds) ||
      (workshopBaseline.workshop_mod_pairs.length && changed('workshop_mod_pairs', pairs.items))) {
    config.workshop_items = pairs.workshopItems; config.mod_ids = pairs.modIds; config.workshop_mod_pairs = pairs.items;
  }
  const maps = lines($('#map-order').value);
  if (changed('map_order', maps)) config.map_order = maps;
  for (const key of Object.keys(config)) expected[key] = workshopBaseline[key];
  await api('/api/config', json('POST', {...config, _expected:expected})); await loadMods();
}, '모드 구성을 저장했습니다. 다음 시작 때 적용됩니다.'));

async function updatePlayer(username, field, value) {
  await perform(() => api('/api/players', json('POST', {username, field, value})), '사용자 DB를 변경했습니다.');
  await loadPlayers();
}
const PLAYER_ACCESS_LABELS = {none:'일반', admin:'관리자', moderator:'운영자', overseer:'감독자', gm:'게임 마스터', observer:'관전자'};
const PLAYER_ACTION_COPY = {
  ban: account => ({title: account.banned ? '블랙리스트 해제' : '블랙리스트 등록', heading: `${account.username} 계정의 접속 상태를 변경합니다.`, description: account.banned ? '차단을 해제하면 다음 서버 시작부터 다시 접속할 수 있습니다.' : '블랙리스트에 등록하면 이 계정은 서버에 접속할 수 없습니다.', button: account.banned ? '차단 해제' : '차단'}),
  reset_password: account => ({title:'비밀번호 초기화', heading:`${account.username} 계정의 비밀번호를 초기화합니다.`, description:'저장된 비밀번호만 제거합니다. 다음 접속 때 사용자가 새로운 비밀번호를 등록해야 합니다.', button:'초기화'}),
  reset_steam: account => ({title:'Steam 연결 해제', heading:`${account.username} 계정의 Steam 연결을 해제합니다.`, description:'저장된 Steam ID와 소유자 ID를 제거합니다. 다음 접속 때 계정 연결이 다시 만들어질 수 있습니다.', button:'연결 해제'}),
  delete: account => ({title:'계정 삭제', heading:`${account.username} 계정을 삭제합니다.`, description:'화이트리스트와 로그인 정보가 함께 제거됩니다. 월드 캐릭터 저장 데이터는 삭제하지 않습니다.', button:'계정 삭제'}),
};
function openPlayerAction(account, action) {
  const copy = PLAYER_ACTION_COPY[action](account);
  pendingPlayerAction = {account, action};
  $('#player-action-title').textContent = copy.title;
  $('#player-action-heading').textContent = copy.heading;
  $('#player-action-description').textContent = copy.description;
  $('#confirm-player-action').textContent = copy.button;
  $('#confirm-player-action').disabled = false;
  $('#player-action-status').hidden = true;
  $('#player-action-status').textContent = '';
  showDialog($('#player-action-dialog'));
}
function closePlayerAction() { pendingPlayerAction = null; closeDialog($('#player-action-dialog')); }
$('#close-player-action').addEventListener('click', closePlayerAction);
$('#cancel-player-action').addEventListener('click', closePlayerAction);
$('#player-action-dialog').addEventListener('close', () => { pendingPlayerAction = null; });
$('#confirm-player-action').addEventListener('click', async event => {
  if (!pendingPlayerAction) return;
  const {account, action} = pendingPlayerAction;
  const status = $('#player-action-status');
  event.currentTarget.disabled = true;
  status.hidden = false;
  status.classList.remove('error');
  status.textContent = '안전 백업 후 계정 DB를 변경하고 있습니다.';
  try {
    if (action === 'ban') await api('/api/players', json('POST', {username:account.username, field:'banned', value:!account.banned}));
    else await api('/api/players/action', json('POST', {username:account.username, action}));
    closeDialog($('#player-action-dialog'), 'completed');
    pendingPlayerAction = null;
    message('사용자 계정 변경을 완료했습니다.');
    await loadPlayers();
  } catch (error) {
    status.classList.add('error');
    status.textContent = error.message;
    event.currentTarget.disabled = false;
  }
});
function playerMatchesFilter(account) {
  const search = $('#player-search').value.trim().toLocaleLowerCase();
  const status = $('#player-status-filter').value;
  const searchable = [account.username, account.display_name, account.steam_id].join(' ').toLocaleLowerCase();
  if (search && !searchable.includes(search)) return false;
  if (status === 'operator' && (!account.access_level || account.access_level === 'none')) return false;
  if (status === 'banned' && !account.banned) return false;
  if (status === 'steam' && !account.steam_id) return false;
  return true;
}
function playerButton(label, action, account, className = '') {
  const button = document.createElement('button');
  button.type = 'button'; button.textContent = label; button.className = className;
  button.addEventListener('click', () => openPlayerAction(account, action));
  return button;
}
function renderPlayers() {
  const data = playerDataCache; const list = $('#player-list'); list.replaceChildren();
  if (!data?.accounts.length) { $('#player-counts').textContent = '전체 0 · 운영 권한 0 · 블랙리스트 0'; list.textContent = data?.message || '등록된 계정이 없습니다.'; return; }
  const accounts = data.accounts.filter(playerMatchesFilter);
  const banned = data.accounts.filter(account => account.banned).length;
  const operators = data.accounts.filter(account => account.access_level && account.access_level !== 'none').length;
  $('#player-counts').textContent = `전체 ${data.accounts.length} · 운영 권한 ${operators} · 블랙리스트 ${banned}`;
  if (!accounts.length) { list.textContent = '검색 조건에 맞는 계정이 없습니다.'; return; }
  for (const account of accounts) {
    const row = document.createElement('article'); row.className = `record player-record${account.banned ? ' is-banned' : ''}`;
    const info = document.createElement('div'); info.className = 'player-record-info';
    const heading = document.createElement('div'); heading.className = 'player-record-heading';
    const title = document.createElement('strong'); title.textContent = account.username;
    const badge = document.createElement('span'); badge.className = `player-badge ${account.banned ? 'banned' : account.protected ? 'protected' : 'active'}`; badge.textContent = account.banned ? '블랙리스트' : account.protected ? '기본 관리자' : '접속 허용';
    heading.append(title, badge);
    const details = document.createElement('small');
    const role = PLAYER_ACCESS_LABELS[account.access_level] || account.access_level || '일반';
    const steam = account.steam_id ? `Steam ${account.steam_id}` : 'Steam 미연결';
    const display = account.display_name && account.display_name !== account.username ? ` · 표시 이름 ${account.display_name}` : '';
    details.textContent = `${steam} · 권한 ${role}${display}`;
    info.append(heading, details);
    const actions = document.createElement('div'); actions.className = 'record-actions player-actions';
    if (account.protected) {
      const note = document.createElement('small'); note.className = 'player-protected-note'; note.textContent = '기본 서버 설정에서 관리'; actions.append(note);
    } else {
      if (data.capabilities?.access_level) {
        const select = document.createElement('select'); select.title = `${account.username} 운영 권한`;
        for (const level of Object.keys(PLAYER_ACCESS_LABELS)) { const option = document.createElement('option'); option.value = level; option.textContent = PLAYER_ACCESS_LABELS[level]; option.selected = account.access_level === level; select.append(option); }
        select.addEventListener('change', () => updatePlayer(account.username, 'access_level', select.value)); actions.append(select);
      }
      if (data.capabilities?.password_reset) actions.append(playerButton('비밀번호 초기화', 'reset_password', account));
      if (data.capabilities?.steam_reset && account.steam_id) actions.append(playerButton('Steam 연결 해제', 'reset_steam', account));
      if (data.capabilities?.banned) actions.append(playerButton(account.banned ? '블랙리스트 해제' : '블랙리스트 등록', 'ban', account, account.banned ? '' : 'warning'));
      if (data.capabilities?.account_delete) actions.append(playerButton('계정 삭제', 'delete', account, 'danger'));
    }
    row.append(info, actions); list.append(row);
  }
}
async function loadPlayers() {
  playerDataCache = await api('/api/players'); $('#players-summary').textContent = playerDataCache.message; renderPlayers();
}
$('#refresh-players').addEventListener('click', () => loadPlayers().catch(error => message(error.message, true)));
$('#player-search').addEventListener('input', renderPlayers);
$('#player-status-filter').addEventListener('change', renderPlayers);

async function loadSchedule() {
  const schedule = await api('/api/schedule'); const form = $('#schedule-form'); form.elements.enabled.checked = schedule.enabled;
  for (let index = 1; index <= 3; index++) form.elements[`time_${index}`].value = schedule.times[index - 1] || '';
}
$('#save-schedule').addEventListener('click', () => perform(() => {
  const form = $('#schedule-form'); const times = [1,2,3].map(index => form.elements[`time_${index}`].value).filter(Boolean);
  if (!times.length) throw new Error('재시작 시각을 하나 이상 입력해주세요.');
  return api('/api/schedule', json('POST', {enabled: form.elements.enabled.checked, times}));
}, '예약 재시작 설정을 저장했습니다.'));

async function loadBackups() {
  const [data, schedule, resources] = await Promise.all([api('/api/backups'), api('/api/backups/settings'), api('/api/resources')]);
  const form = $('#backup-schedule-form'); form.elements.enabled.checked = schedule.enabled;
  for (let index = 1; index <= 3; index++) form.elements[`time_${index}`].value = schedule.times[index - 1] || '';
  form.elements.retention_count.value = schedule.retention_count;
  form.elements.retention_days.value = schedule.retention_days;
  const disk = resources.disk || {};
  const diskPercent = Math.max(0, Math.min(100, Number(disk.percent) || 0));
  const diskMeter = $('#backup-disk-meter');
  diskMeter.setAttribute('aria-valuenow', String(diskPercent));
  diskMeter.classList.toggle('warning', diskPercent >= 75 && diskPercent < 90);
  diskMeter.classList.toggle('danger', diskPercent >= 90);
  $('#backup-disk-fill').style.width = `${diskPercent}%`;
  $('#backup-disk-percent').textContent = `${diskPercent.toFixed(1)}%`;
  $('#backup-disk-used').textContent = `${bytes(disk.used || 0)} / ${bytes(disk.total || 0)} 사용`;
  $('#backup-disk-free').textContent = `${bytes(disk.free || 0)} 여유`;
  const totalSize = data.backups.reduce((sum, backup) => sum + Number(backup.size || 0), 0);
  $('#backup-storage-summary').textContent = `${data.backups.length}개 보관 중 · ${bytes(totalSize)} 사용 · 최대 ${schedule.retention_count}개 / ${schedule.retention_days}일`;
  const list = $('#backup-list'); list.replaceChildren();
  if (!data.backups.length) { list.textContent = '아직 생성된 백업이 없습니다.'; return; }
  for (const backup of data.backups) {
    const row = document.createElement('article'); row.className = 'record';
    const info = document.createElement('div'); const title = document.createElement('strong'); title.textContent = backup.name; const meta = document.createElement('small'); meta.textContent = `${backup.created} · ${bytes(backup.size)}`; info.append(title, meta);
    const actions = document.createElement('div'); actions.className = 'record-actions';
    const download = document.createElement('a'); download.href = `/api/backups/download?name=${encodeURIComponent(backup.name)}`; download.textContent = '다운로드';
    const restore = document.createElement('button'); restore.textContent = '복원'; restore.dataset.restore = 'true'; restore.disabled = serverIsRunning(); restore.title = restore.disabled ? '복원하려면 서버를 먼저 중지해주세요.' : ''; restore.addEventListener('click', () => perform(() => api('/api/backups/restore', json('POST', {name: backup.name})), '백업을 복원했습니다.').then(loadBackups));
    actions.append(download, restore); row.append(info, actions); list.append(row);
  }
}
$('#create-backup').addEventListener('click', () => perform(() => api('/api/backups', {method:'POST'}), '백업을 생성했습니다.').then(loadBackups));
$('#save-backup-settings').addEventListener('click', () => perform(() => {
  const form = $('#backup-schedule-form');
  const times = [1,2,3].map(index => form.elements[`time_${index}`].value).filter(Boolean);
  if (!times.length) throw new Error('백업 시각을 하나 이상 입력해주세요.');
  return api('/api/backups/settings', json('POST', {
    enabled: form.elements.enabled.checked,
    times,
    retention_count: Number(form.elements.retention_count.value),
    retention_days: Number(form.elements.retention_days.value),
  }));
}, '백업 예약과 보관 정책을 저장했습니다.').then(loadBackups));

$('#migration-export').addEventListener('click', async () => {
  if (await migrationAvailable()) location.assign('/api/migration/export');
});
$('#migration-import-button').addEventListener('click', async () => {
  if (!await migrationAvailable()) return;
  if (serverIsRunning()) { showServerRunningLock(); return; }
  $('#migration-import').click();
});
$('#migration-import').addEventListener('change', event => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  pendingMigrationFile = file;
  $('#migration-import-name').textContent = `${file.name} 파일에서 세이브와 설정을 가져옵니다.`;
  showDialog($('#migration-import-dialog'));
});
function cancelMigrationImport() {
  pendingMigrationFile = null;
  closeDialog($('#migration-import-dialog'));
}
$('#close-migration-import').addEventListener('click', cancelMigrationImport);
$('#cancel-migration-import').addEventListener('click', cancelMigrationImport);
$('#migration-import-dialog').addEventListener('cancel', event => { event.preventDefault(); cancelMigrationImport(); });
$('#confirm-migration-import').addEventListener('click', async () => {
  const file = pendingMigrationFile;
  pendingMigrationFile = null;
  closeDialog($('#migration-import-dialog'), 'confirm');
  if (!file || !await migrationAvailable()) return;
  if (serverIsRunning()) { showServerRunningLock(); return; }
  const body = new FormData();
  body.append('file', file);
  await perform(() => api('/api/migration/import', {method:'POST', body}), '세이브와 설정을 가져왔습니다.');
  await Promise.all([loadConfig(), loadSandbox(), loadBackups()]);
});

async function loadTextFile() { const data = await api(`/api/text-file/${$('#text-file-kind').value}`); $('#text-file-editor').value = data.content; }
$('#text-file-kind').addEventListener('change', () => loadTextFile().catch(error => message(error.message, true)));
$('#save-text-file').addEventListener('click', () => perform(() => api(`/api/text-file/${$('#text-file-kind').value}`, json('POST', {content: $('#text-file-editor').value})), '고급 설정 파일을 저장했습니다.'));

async function openFileEditor(path) {
  const dialog = $('#file-editor-dialog');
  editingFilePath = '';
  fileEditorOriginal = '';
  $('#file-editor-title').textContent = path.split('/').at(-1) || '파일 편집';
  $('#file-editor-path').textContent = `/data/${path}`;
  $('#file-editor-status').classList.remove('error');
  $('#file-editor-status').textContent = '파일을 불러오는 중입니다.';
  $('#file-editor-content').value = '';
  $('#file-editor-content').disabled = true;
  $('#save-file-editor').disabled = true;
  showDialog(dialog);
  try {
    const data = await api(`/api/files/text?path=${encodeURIComponent(path)}`);
    if (!dialog.open) return;
    editingFilePath = data.path;
    fileEditorOriginal = data.content;
    $('#file-editor-title').textContent = data.name;
    $('#file-editor-path').textContent = `/data/${data.path} · ${bytes(data.size)}`;
    $('#file-editor-content').value = data.content;
    $('#file-editor-content').disabled = false;
    $('#save-file-editor').disabled = true;
    $('#file-editor-status').textContent = '텍스트 파일을 편집할 수 있습니다. Ctrl/Cmd+S로 저장할 수 있습니다.';
    $('#file-editor-content').focus();
  } catch (error) {
    $('#file-editor-status').classList.add('error');
    $('#file-editor-status').textContent = error.message;
  }
}
function closeFileEditor() { closeDialog($('#file-editor-dialog')); }
$('#close-file-editor').addEventListener('click', closeFileEditor);
$('#cancel-file-editor').addEventListener('click', closeFileEditor);
$('#file-editor-dialog').addEventListener('close', () => { editingFilePath = ''; fileEditorOriginal = ''; });
$('#save-file-editor').addEventListener('click', async () => {
  if (!editingFilePath) return;
  const button = $('#save-file-editor');
  const status = $('#file-editor-status');
  button.disabled = true;
  status.classList.remove('error');
  status.textContent = '파일을 저장하고 있습니다.';
  try {
    const content = $('#file-editor-content').value;
    const data = await api(`/api/files/text?path=${encodeURIComponent(editingFilePath)}`, json('POST', {content}));
    fileEditorOriginal = content;
    status.textContent = `${data.message} · ${bytes(data.size)}`;
    await loadFiles(currentPath);
  } catch (error) {
    status.classList.add('error');
    status.textContent = error.message;
  } finally { button.disabled = !editingFilePath || $('#file-editor-content').value === fileEditorOriginal; }
});
$('#file-editor-content').addEventListener('input', event => {
  $('#file-editor-status').classList.remove('error');
  $('#save-file-editor').disabled = !editingFilePath || event.currentTarget.value === fileEditorOriginal;
  if (editingFilePath) $('#file-editor-status').textContent = event.currentTarget.value === fileEditorOriginal ? '저장된 내용과 같습니다.' : '저장하지 않은 변경사항이 있습니다.';
});
$('#file-editor-content').addEventListener('keydown', event => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLocaleLowerCase() === 's') {
    event.preventDefault();
    if (!$('#save-file-editor').disabled) $('#save-file-editor').click();
  }
});

function renderBreadcrumbs(path) {
  const target = $('#breadcrumbs'); target.replaceChildren(); const root = document.createElement('button'); root.textContent = '/data'; root.addEventListener('click', () => loadFiles('')); target.append(root);
  let accumulated = '';
  for (const part of path.split('/').filter(Boolean)) { target.append(document.createTextNode(' / ')); accumulated = accumulated ? `${accumulated}/${part}` : part; const destination = accumulated; const button = document.createElement('button'); button.textContent = part; button.addEventListener('click', () => loadFiles(destination)); target.append(button); }
}
async function openFilesAt(path) {
  currentPath = path;
  await showView('files');
}
async function loadFiles(path = '') {
  const data = await api(`/api/files?path=${encodeURIComponent(path)}`); currentPath = data.path; renderBreadcrumbs(data.path); const list = $('#file-list'); list.replaceChildren();
  for (const entry of data.entries) {
    const row = document.createElement('div'); row.className = 'file-row';
    const icon = document.createElement('img'); icon.className = 'file-entry-icon'; icon.src = entry.type === 'dir' ? '/static/zomboid-file-folder-v1.png' : '/static/zomboid-file-document-v1.png'; icon.alt = entry.type === 'dir' ? '폴더' : '파일';
    const name = document.createElement('button'); name.type = 'button'; name.className = 'file-entry-name'; name.textContent = entry.name;
    name.title = entry.type === 'dir' ? '폴더 열기' : '텍스트 편집기로 열기';
    name.addEventListener('click', () => entry.type === 'dir' ? loadFiles(entry.path) : openFileEditor(entry.path));
    const size = document.createElement('small'); size.className = 'file-size'; size.textContent = entry.type === 'file' ? bytes(entry.size) : '폴더'; const date = document.createElement('small'); date.className = 'file-date'; date.textContent = entry.modified;
    const actions = document.createElement('div');
    if (entry.type === 'file') { const download = document.createElement('a'); download.href = `/api/files/download?path=${encodeURIComponent(entry.path)}`; download.textContent = '받기'; actions.append(download); }
    const remove = document.createElement('button'); remove.textContent = '삭제'; remove.addEventListener('click', () => perform(() => api(`/api/files?path=${encodeURIComponent(entry.path)}`, {method:'DELETE'}), '삭제했습니다.').then(() => loadFiles(currentPath))); actions.append(remove);
    row.append(icon, name, size, date, actions); list.append(row);
  }
}
$('#folder-up').addEventListener('click', () => loadFiles(currentPath.split('/').slice(0,-1).join('/')).catch(error => message(error.message, true)));
$('#refresh-files').addEventListener('click', () => loadFiles(currentPath).catch(error => message(error.message, true)));
$('#new-folder').addEventListener('click', async () => {
  const name = await requestTextInput({title: '새 폴더 만들기', description: '현재 경로에 생성할 폴더 이름을 입력하세요.', label: '폴더 이름', placeholder: '예: mods-backup'});
  if (!name) return;
  await perform(() => api('/api/files/directory', json('POST', {path: currentPath, name})), '폴더를 만들었습니다.');
  await loadFiles(currentPath);
});
$('#file-upload').addEventListener('change', async event => {
  const input = event.currentTarget;
  const file = input.files[0];
  if (!file) return;
  const data = new FormData(); data.append('path', currentPath); data.append('file', file);
  try { await perform(() => api('/api/files/upload', {method:'POST', body:data}), '파일을 올렸습니다.'); await loadFiles(currentPath); }
  catch (_error) { /* perform already displays the upload error. */ }
  finally { input.value = ''; }
});
$('#folder-upload').addEventListener('change', async event => {
  const input = event.currentTarget;
  const files = [...input.files];
  if (!files.length) return;
  const data = new FormData(); data.append('path', currentPath);
  files.forEach(file => data.append('files', file, file.webkitRelativePath || file.name));
  try {
    const result = await perform(() => api('/api/files/upload-folder', {method:'POST', body:data}));
    message(result.message || `폴더의 파일 ${files.length}개를 업로드했습니다.`);
    await loadFiles(currentPath);
  } catch (_error) { /* perform already displays the upload error. */ }
  finally { input.value = ''; }
});

function renderDiscord(data) {
  const config = data.config || data;
  const form = $('#discord-form');
  discordWebhookConfigured = Boolean(config.webhook_configured);
  fillForm(form, config);
  form.elements.webhook_url.value = '';
  form.elements.webhook_url.placeholder = discordWebhookConfigured ? '새 URL을 입력하면 기존 웹훅이 교체됩니다.' : 'https://discord.com/api/webhooks/...';
  form.elements.clear_webhook.checked = false;
  form.elements.webhook_url.disabled = false;
  $('#discord-enabled-label').textContent = config.enabled ? '사용 중' : '사용 안 함';
  $('#discord-webhook-hint').textContent = discordWebhookConfigured ? config.webhook_hint : 'Discord 채널 웹훅 URL이 등록되지 않았습니다.';
  const state = $('#discord-state');
  state.textContent = config.enabled ? '연동 사용 중' : discordWebhookConfigured ? '웹훅 등록됨' : '연동 꺼짐';
  state.classList.toggle('online', Boolean(config.enabled && discordWebhookConfigured));
  $('#test-discord').disabled = !discordWebhookConfigured;
  updateDiscordPreview();
}

function updateDiscordPreview() {
  const username = $('#discord-form').elements.username.value.trim() || 'TechTim Project Zomboid Server';
  $('#discord-preview-username').textContent = username;
  const now = new Date();
  const messageTime = new Intl.DateTimeFormat('ko-KR', {
    timeZone:'Asia/Seoul', hour:'numeric', minute:'2-digit', hour12:true,
  }).format(now);
  const eventTime = new Intl.DateTimeFormat('sv-SE', {
    timeZone:'Asia/Seoul', year:'numeric', month:'2-digit', day:'2-digit',
    hour:'2-digit', minute:'2-digit', second:'2-digit', hour12:false,
  }).format(now);
  $$('.discord-preview-time').forEach(element => { element.textContent = `오늘 ${messageTime}`; });
  $('#discord-preview-event-time').textContent = `${eventTime} KST`;
}

async function loadDiscord() {
  const data = await api('/api/discord');
  renderDiscord(data);
  const status = $('#discord-status');
  status.className = 'discord-status';
  status.textContent = '';
  status.hidden = true;
}

$('#discord-form').elements.enabled.addEventListener('change', event => { $('#discord-enabled-label').textContent = event.target.checked ? '사용 중' : '사용 안 함'; });
$('#discord-form').elements.username.addEventListener('input', updateDiscordPreview);
$('#discord-form').elements.clear_webhook.addEventListener('change', event => { $('#discord-form').elements.webhook_url.disabled = event.target.checked; });
$('#save-discord').addEventListener('click', async () => {
  const status = $('#discord-status');
  status.hidden = false;
  status.className = 'discord-status'; status.textContent = 'Discord 연동 설정을 저장하고 있습니다.';
  try {
    const data = await api('/api/discord', json('POST', formData($('#discord-form'))));
    renderDiscord(data); status.className = 'discord-status success'; status.textContent = data.message;
  } catch (error) { status.className = 'discord-status error'; status.textContent = error.message; }
});
$('#test-discord').addEventListener('click', async () => {
  const status = $('#discord-status');
  status.hidden = false;
  status.className = 'discord-status'; status.textContent = 'Discord 테스트 메시지를 전송하고 있습니다.';
  try {
    const data = await api('/api/discord/test', {method:'POST'});
    status.className = 'discord-status success'; status.textContent = data.message;
  } catch (error) { status.className = 'discord-status error'; status.textContent = error.message; }
});

function panelUpdateStageIndex(stage) {
  if (stage === 'prepare') return 0;
  if (stage === 'rollback') return 2;
  const index = PANEL_UPDATE_STAGES.indexOf(stage);
  return index < 0 ? 0 : index;
}

function renderPanelUpdate(data) {
  const state = data.status || 'idle';
  const active = PANEL_UPDATE_ACTIVE.has(state);
  const failed = state === 'failed';
  const completed = state === 'completed' && !data.available;
  const showProgress = active || failed || completed;
  const labels = {
    running: '업데이트 진행 중', downloading: '이미지 다운로드 중', preparing: '교체 준비 중', replacing: '패널 교체 중',
    verifying: '재연결 확인 중', reconnecting: '패널 재연결 중', completed: '업데이트 완료', failed: '업데이트 실패',
  };
  const defaultProgress = {running: 48, downloading: 8, preparing: 30, replacing: 48, verifying: 78, reconnecting: 88, completed: 100, failed: 100};
  const progress = Math.max(0, Math.min(100, Number(data.progress ?? defaultProgress[state] ?? 0)));
  if (active) panelUpdateProgress = Math.max(panelUpdateProgress, progress);
  else panelUpdateProgress = progress;
  const renderedProgress = active ? panelUpdateProgress : progress;
  const available = Boolean(data.available && !active && !failed);

  $('#update-dot').hidden = !available;
  $('#update-bubble').hidden = !available;
  $('#update-current-version').textContent = data.current_version || data.version || statusCache?.panel_version || '-';
  $('#update-image-status').textContent = available ? '업데이트 가능' : (labels[state] || '최신 이미지 사용 중');
  $('#update-image-detail').textContent = data.error || data.message || (available ? `${data.current_image} → ${data.latest_image}` : `이미지 ${data.current_image || data.image_id || '-'}`);

  const progressPanel = $('#panel-update-progress');
  progressPanel.hidden = !showProgress;
  progressPanel.classList.toggle('is-complete', completed);
  progressPanel.classList.toggle('is-failed', failed);
  $('#panel-update-progress-label').textContent = labels[state] || '업데이트 준비';
  $('#panel-update-progress-percent').textContent = `${Math.round(renderedProgress)}%`;
  $('#panel-update-progress-bar').style.width = `${renderedProgress}%`;
  $('#panel-update-progress-track').setAttribute('aria-valuenow', String(Math.round(renderedProgress)));
  $('#panel-update-progress-message').textContent = data.message || '업데이트 상태를 확인하고 있습니다.';

  const stageIndex = panelUpdateStageIndex(data.stage || (completed ? 'complete' : 'download'));
  $$('.panel-update-steps li').forEach((step, index) => {
    step.classList.toggle('done', completed || index < stageIndex);
    step.classList.toggle('active', !completed && index === stageIndex);
  });

  const button = $('#apply-update');
  button.disabled = active || completed || (!available && !failed);
  button.textContent = active ? '업데이트 중' : failed ? '다시 시도' : '구동기 업데이트';
  return {active, failed, completed};
}

function schedulePanelUpdatePoll(delay = 1200) {
  clearTimeout(panelUpdatePollTimer);
  panelUpdatePollTimer = setTimeout(pollPanelUpdate, delay);
}

async function pollPanelUpdate() {
  try {
    const data = await api('/api/panel-update');
    const rendered = renderPanelUpdate(data);
    if (rendered.active) schedulePanelUpdatePoll();
    else panelUpdatePollTimer = null;
  } catch (_error) {
    renderPanelUpdate({
      status: 'reconnecting', stage: 'verify', progress: Math.max(panelUpdateProgress, 88),
      message: '패널을 교체하는 동안 연결이 잠시 중단되었습니다. 자동으로 다시 연결하고 있습니다.',
      current_version: statusCache?.panel_version,
    });
    schedulePanelUpdatePoll(1600);
  }
}

function startPanelUpdatePolling() {
  panelUpdateProgress = Math.max(panelUpdateProgress, 8);
  schedulePanelUpdatePoll(400);
}

async function checkPanelUpdate(showMessage = false) {
  const data = await api('/api/panel-update');
  const rendered = renderPanelUpdate(data);
  if (rendered.active) startPanelUpdatePolling();
  if (showMessage && data.error) message(`업데이트 확인 실패: ${data.error}`, true);
  return data;
}
async function openPanelUpdateDialog() {
  const dialog = $('#panel-update-dialog');
  showDialog(dialog);
  $('#update-image-status').textContent = '확인 중';
  $('#update-image-detail').textContent = '컨테이너 레지스트리를 확인합니다.';
  $('#panel-update-progress').hidden = true;
  try { await checkPanelUpdate(); }
  catch (error) { $('#update-image-status').textContent = '확인 실패'; $('#update-image-detail').textContent = error.message; }
}
$('#panel-update-button').addEventListener('click', openPanelUpdateDialog);
$('#open-update-dialog').addEventListener('click', openPanelUpdateDialog);
$('#close-panel-update').addEventListener('click', () => closeDialog($('#panel-update-dialog')));
$('#cancel-panel-update').addEventListener('click', () => closeDialog($('#panel-update-dialog')));
$('#apply-update').addEventListener('click', async event => {
  event.currentTarget.disabled = true;
  panelUpdateProgress = 3;
  renderPanelUpdate({status:'downloading', stage:'download', progress:3, message:'업데이트 요청을 전달하고 있습니다.', current_version:statusCache?.panel_version});
  startPanelUpdatePolling();
  try {
    await api('/api/panel-update', {method:'POST'});
  } catch (error) {
    renderPanelUpdate({status:'reconnecting', stage:'verify', progress:Math.max(panelUpdateProgress, 30), message:`업데이트 상태를 다시 확인하고 있습니다. ${error.message}`, current_version:statusCache?.panel_version});
  }
  startPanelUpdatePolling();
});

$('#logout').addEventListener('click', () => {
  $('#logout-confirm-status').hidden = true;
  $('#logout-confirm-status').textContent = '';
  $('#confirm-logout').disabled = false;
  showDialog($('#logout-confirm-dialog'));
});
$('#close-logout-confirm').addEventListener('click', () => closeDialog($('#logout-confirm-dialog')));
$('#cancel-logout').addEventListener('click', () => closeDialog($('#logout-confirm-dialog')));
$('#confirm-logout').addEventListener('click', async event => {
  const status = $('#logout-confirm-status');
  event.currentTarget.disabled = true;
  status.hidden = false;
  status.classList.remove('error');
  status.textContent = '로그아웃하고 있습니다.';
  try {
    const data = await api('/api/auth/logout', {method:'POST'});
    location.assign(data.redirect);
  } catch (error) {
    status.classList.add('error');
    status.textContent = error.message;
    event.currentTarget.disabled = false;
  }
});
async function refreshAll(notify = false) {
  try { await Promise.all([refreshStatus(), refreshResources(), loadLogs()]); if (notify) message('최신 상태로 갱신했습니다.'); } catch (error) { message(error.message, true); }
}

showView(location.hash.slice(1) || 'overview');
refreshAll().finally(() => scheduleLogRefresh());
checkPanelUpdate().catch(() => {});
setInterval(() => refreshStatus().catch(() => {}), 3000);
setInterval(() => refreshResources().catch(() => {}), RESOURCE_REFRESH_MS);
setInterval(() => checkPanelUpdate().catch(() => {}), 300000);
window.addEventListener('resize', () => renderResourceHistory());
window.addEventListener('pagehide', () => saveResourceHistory(true));
requestAnimationFrame(animateResourceHistory);
