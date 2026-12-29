import { mountAppearance } from './appearance.js';
import { mountTimes } from './times.js';
import { decisionPanel } from './decision.js';
import { markdown } from './markdown.js';
import {
  progress,
  decisionContext,
  isFindings,
  questionText,
  revisionReport,
  implementationProgress,
} from '../lib/progress.mjs';
import { deskTarget } from '../lib/desk-target.mjs';
import { petNavigation } from './pet-navigation.js';
import { mountSettings } from './settings.js';
import { mountHandoffs } from './handoffs.js';
import { mountExpedition } from './expedition.js';
import { mountSuggestions } from './suggestions.js';
import { mountMachines } from './machines.js';
import { mountFlow } from './flow.js';
import { mountProjectBoard } from './project-board.js';
import { neuron } from './crew.js';
import { speechFor } from './speech.js';
import { escalationView } from './escalation.js';
import { workflowView, resultEntries } from './workflow.js';
import { progressView } from './progress.js';
import { roleOrder as baseRoleOrder, optionalRoles, roleDefaults } from './roles.js';
import { avatars } from './avatars.js';
import {
  createExperience,
  renderReviewQueue,
  displayRunStatus,
  stoppingView,
  selectionAfterUpdate,
  continuationBlocked,
} from './experience.js';
import { verificationGroups } from './verification.js';
import { projectSetupInstruction } from './project-setup.js';
import { normalizeSelection } from '../lib/model-selection-input.mjs';

// DOM references and local UI state.
const $ = (id) => document.getElementById(id);
const ui = {
  rooms: $('agent-rooms'),
  detail: $('agent-detail'),
  history: $('run-history'),
  historyCount: $('history-count'),
  runSummary: $('current-run-summary'),
  results: $('run-results'),
  activity: $('activity-list'),
  activityRunLabel: $('activity-run-label'),
  runStatus: $('run-status-pill'),
  cancel: $('cancel-run'),
  form: $('task-form'),
  taskKind: $('task-kind'),
  instruction: $('task-instruction'),
  workspace: $('task-workspace'),
  project: $('task-project'),
  projectPath: $('project-path'),
  projectSource: $('project-source'),
  refreshProjects: $('refresh-projects'),
  mode: $('task-mode'),
  submit: $('submit-task'),
  formMessage: $('form-message'),
  connectionDot: $('connection-dot'),
  connectionLabel: $('connection-label'),
  floorLiveStatus: $('floor-live-status'),
  motionToggle: $('motion-toggle'),
  themeToggle: $('theme-toggle'),
};
let state = {
  runs: [],
  roles: [],
  activeRunId: null,
  runtime: { available: false },
  workspaceRoot: '',
};
let roleOrder = [...baseRoleOrder];
let draftCandidate = null;
let showingCurrentTeam = false;
const linkedRunId = new URLSearchParams(window.location.search).get('run');
let quickSignature;
let selectedRunId = linkedRunId;
let selectedRoleId = 'commander';
let requestInFlight = false;
let submitting = false;
const stoppingRuns = new Set();
let followupSubmitting = false;
let followupSourceId = null;
const followupDrafts = new Map();
const followupAttachmentDrafts = new Map();
let token = null;
let workspaceEdited = false;
let connected = false;
let formMessageSource = 'default';
let projects = [];
const roomNodes = new Map();

let experience = null;
let approvedRequest = null;
const attachmentDrafts = { task: [], followup: [] };
const attachmentLoading = { task: 0, followup: 0 };
let projectHistoryItems = [];
let historyGeneration = 0;
const rendered = { detail: '', history: '', run: '', activity: '', results: '' };
const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
let motionPreference = 'on';
try {
  motionPreference = localStorage.getItem('agent-office-motion') === 'off' ? 'off' : 'on';
} catch {
  /* Private storage may be unavailable. */
}
const colors = {
  office: { light: '#f7f5ed', dark: '#171e1a' },
  engineer: { light: '#edf2f4', dark: '#060e11' },
};
const themeKey = (mode) =>
  mode === 'engineer' ? 'agent-office-engineer-theme' : 'agent-office-theme';
const themes = { office: 'light', engineer: 'dark' };
for (const mode of Object.keys(themes)) {
  try {
    const saved = localStorage.getItem(themeKey(mode));
    if (['light', 'dark'].includes(saved)) themes[mode] = saved;
  } catch {
    /* Use the session default. */
  }
}
function updateThemeToggle() {
  const dark = document.documentElement.dataset.theme === 'dark';
  ui.themeToggle.setAttribute('aria-pressed', String(dark));
  ui.themeToggle.textContent = dark ? '☾ ダークモード: オン' : '☾ ダークモード: オフ';
  const { appearance, theme } = document.documentElement.dataset;
  document.querySelector('meta[name="theme-color"]').content = colors[appearance][theme];
}
mountAppearance((mode) => {
  document.documentElement.dataset.theme = themes[mode];
  updateThemeToggle();
});
ui.themeToggle.addEventListener('click', () => {
  const dark = document.documentElement.dataset.theme !== 'dark';
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  const { appearance, theme } = document.documentElement.dataset;
  themes[appearance] = theme;
  try {
    localStorage.setItem(themeKey(appearance), theme);
  } catch {
    /* The toggle still works this session. */
  }
  updateThemeToggle();
});

const dateFormatter = new Intl.DateTimeFormat('ja-JP', {
  timeZone: 'Asia/Tokyo',
  month: 'long',
  day: 'numeric',
  weekday: 'short',
});
const timeFormatter = new Intl.DateTimeFormat('ja-JP', {
  timeZone: 'Asia/Tokyo',
  hour: '2-digit',
  minute: '2-digit',
});
$('today-label').textContent = dateFormatter.format(new Date());
ui.workspace.addEventListener('input', () => {
  workspaceEdited = true;
});
ui.project.addEventListener('change', syncProjectChoice);
let ordinaryProjectChoice = null;
ui.taskKind.addEventListener('change', () => {
  clearCandidate();
  const setup = ui.taskKind.value === 'project-setup';
  if (!setup) $('quick-kind').value = ui.taskKind.value;
  updateQuestionRefs();
  const question = ui.taskKind.value === 'question';
  $('question-scope').hidden = !question;
  $('ordinary-scope').hidden = question;
  document.querySelector('.automatic-dispatch-note').hidden = question;
  $('project-setup-fields').hidden = !setup;
  document.querySelector('label[for="task-instruction"]').textContent = setup
    ? '補足すること（任意）'
    : question
      ? '指揮官への質問'
      : '何をしてほしいですか？';
  ui.instruction.required = !setup;
  if (setup && ui.project.value === '') {
    ordinaryProjectChoice = { project: ui.project.value, workspace: ui.workspace.value };
    ui.project.value = '__custom';
    syncProjectChoice();
  } else if (!setup && ordinaryProjectChoice) {
    if (ui.project.value === '__custom' && !ui.workspace.value.trim()) {
      ui.project.value = ordinaryProjectChoice.project;
      syncProjectChoice();
      ui.workspace.value = ordinaryProjectChoice.workspace;
    }
    ordinaryProjectChoice = null;
  }
});
ui.refreshProjects.addEventListener('click', loadProjects);
ui.motionToggle.addEventListener('click', () => {
  motionPreference = motionPreference === 'off' ? 'on' : 'off';
  try {
    localStorage.setItem('agent-office-motion', motionPreference);
  } catch {
    /* The toggle still works this session. */
  }
  updateMotionSetting();
});
reducedMotion?.addEventListener?.('change', updateMotionSetting);

function updateMotionSetting() {
  const systemReduced = Boolean(reducedMotion?.matches);
  document.documentElement.dataset.motion =
    motionPreference === 'off' || systemReduced ? 'off' : 'on';

  if (document.documentElement.dataset.motion === 'off')
    $('handoffs')
      .querySelectorAll('.delivering')
      .forEach((item) => item.classList.remove('delivering'));
  ui.motionToggle.disabled = systemReduced;
  ui.motionToggle.setAttribute('aria-pressed', String(motionPreference === 'off' || systemReduced));
  ui.motionToggle.textContent = systemReduced
    ? 'OS設定で動きを停止中'
    : motionPreference === 'off'
      ? '動きを再開'
      : '動きを止める';
}

// Normalize server data before displaying it.
function text(tag, value, className) {
  const node = document.createElement(tag);
  node.textContent = value == null ? '' : String(value);
  if (className) node.className = className;
  return node;
}
function role(id) {
  const fallback = roleDefaults[id] || roleDefaults.commander;
  const fromApi =
    (selectedRun()?.roles || (Array.isArray(state.roles) ? state.roles : [])).find(
      (item) => item && item.id === id,
    ) || {};
  return { ...fallback, ...fromApi, id };
}
function runs() {
  return (Array.isArray(state.runs) ? state.runs : [])
    .filter(Boolean)
    .slice()
    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
}
function selectedRun() {
  if (showingCurrentTeam) return null;
  return runs().find((item) => item.id === selectedRunId) || null;
}
function agent(run, id) {
  return (run && run.agents && run.agents[id]) || null;
}
function clean(value) {
  return typeof value === 'string' ? value.trim() : '';
}
function displayDate(value) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? timeFormatter.format(date) : '—';
}
function statusText(value, run) {
  if (value === 'needs_attention' && run) return progress(run);
  return (
    {
      queued: '開始待ち',
      running: '作業中',
      completed: 'AI確認完了',
      failed: 'エラー',
      cancelled: '中止',
      needs_attention: '確認が必要',
      idle: '待機中',
      working: '作業中',
      done: '工程完了',
      stopping: '停止要求中',
      blocked: '確認が必要',
      skipped: '今回は参加なし',
      legacy: 'この依頼には未参加',
      unknown: '状況を確認中',
      stopped: '作業停止',
    }[value] || '待機中'
  );
}
function agentStatus(run, id) {
  if (!run) return 'idle';
  if (id === 'commander' && escalationView(run)?.waiting && run.status !== 'cancelled')
    return connected ? 'blocked' : 'unknown';
  const current = agent(run, id);
  if (current?.status === 'skipped') return 'skipped';
  if (run.selectionMode === 'auto' && id !== 'commander' && run.dispatch?.assignments) {
    if (!run.dispatch.assignments.some((item) => item?.roleId === id)) return 'skipped';
  }
  if (optionalRoles.has(id) && !current) {
    if (!Array.isArray(run.specialists)) return 'legacy';
    if (!run.specialists.includes(id)) return 'skipped';
  }
  if (current?.status === 'working') {
    if (stoppingRuns.has(run.id) && ['running', 'queued'].includes(run.status)) return 'stopping';
    if (!connected || state.runtime?.available === false) return 'unknown';
    if (run.status !== 'running') return 'stopped';
  }
  return current?.status || 'idle';
}
function safeOutput(value) {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}
function latestTask(run, id) {
  return resultEntries(run)
    .filter((task) => task.roleId === id)
    .at(-1);
}
function latestAgentEvent(run, id) {
  const events = Array.isArray(run?.events) ? run.events : [];
  return events
    .slice()
    .reverse()
    .find((event) => event && event.role === id && clean(event.message));
}
function projectLabel(id) {
  if (!clean(id)) return '';
  if (id === '__custom') return '別のフォルダ';
  return clean(projects.find((project) => project.id === id)?.label);
}
function runProjectLabel(run) {
  const named = clean(run.projectLabel) || clean(run.project?.label) || projectLabel(run.projectId);
  if (named) return named;
  return clean(run.workspace) && clean(run.workspace) === clean(state.workspaceRoot)
    ? 'この作業室の専用フォルダ'
    : '別のフォルダ';
}
function syncProjectChoice() {
  const id = ui.project.value;
  const selected = projects.find((project) => project.id === id);
  ui.workspace.readOnly = id !== '__custom';
  if (id === '__custom') {
    ui.workspace.value = '';
    ui.workspace.placeholder = '/absolute/path/to/project';
    ui.projectPath.textContent = 'ローカルの絶対パスを入力してください。';
    workspaceEdited = true;
  } else {
    ui.workspace.value = selected ? selected.path : clean(state.workspaceRoot);
    ui.projectPath.textContent = selected
      ? `選択中：${selected.label} · ${selected.path}`
      : `専用フォルダ：${ui.workspace.value || '読み込み中'}`;
    workspaceEdited = Boolean(selected);
  }
  syncQuickTarget();
  loadProjectHistory();
}
async function loadProjectHistory() {
  const generation = ++historyGeneration;
  const host = $('project-history');
  projectHistoryItems = [];
  host.replaceChildren(text('p', '関連履歴を確認しています…'));
  if (!ui.project.value || ui.project.value === '__custom') {
    host.replaceChildren(
      text('p', 'Codex登録プロジェクトを選ぶと、取得済みの履歴候補を表示します。'),
    );
    return;
  }
  try {
    const response = await fetch(
      `/api/codex/history?projectId=${encodeURIComponent(ui.project.value)}`,
      { cache: 'no-store' },
    );
    if (!response.ok) throw Error();
    const data = await response.json();
    if (generation !== historyGeneration) return;
    projectHistoryItems = Array.isArray(data.items) ? data.items : [];
    host.replaceChildren(text('h3', 'Codexの関連履歴'));
    if (!projectHistoryItems.length)
      host.append(
        text('p', '取得済みの履歴候補はありません。履歴が存在しないという意味ではありません。'),
      );
    for (const item of projectHistoryItems) {
      const details = text('details');
      details.append(text('summary', item.title));
      details.append(
        text(
          'p',
          item.match === 'project'
            ? 'Codex登録上の所属が一致しています。'
            : '登録上の所属は一致していません。作業フォルダー一致で見つかった候補です。',
        ),
      );
      details.append(text('p', `履歴ID：${item.id}`));
      const label = text('label', null, 'history-include');
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.dataset.historyId = item.id;
      label.append(
        check,
        document.createTextNode('タイトル・ID・フォルダーを今回の依頼に添付する'),
      );
      details.append(label, text('p', '会話本文は未取得です。過去の指示を自動で再実行しません。'));
      host.append(details);
    }
    host.append(
      text(
        'small',
        `${data.source || '取得時点の参照情報'} · ${data.syncedAt ? new Date(data.syncedAt).toLocaleString('ja-JP') : '取得日時なし'}。再読み込みは保存済み情報の取得です。`,
      ),
    );
  } catch {
    if (generation === historyGeneration)
      host.replaceChildren(
        text('p', '履歴候補を取得できませんでした。履歴を添付せず依頼できます。'),
      );
  }
}
async function loadProjects() {
  ui.refreshProjects.disabled = true;
  ui.projectSource.textContent = '保存済み一覧を読み込み中…';
  try {
    const response = await fetch('/api/projects', { cache: 'no-store' });
    if (!response.ok) throw new Error(`一覧を取得できませんでした (${response.status})`);
    const data = await response.json();
    if (!Array.isArray(data.projects)) throw new Error('一覧の形式が正しくありません。');
    const selectedId = ui.project.value;
    projects = data.projects.filter(
      (project) =>
        project &&
        typeof project.id === 'string' &&
        typeof project.label === 'string' &&
        typeof project.path === 'string',
    );
    const options = [
      new Option('この作業室の専用フォルダ', ''),
      ...projects.map((project) => {
        const option = new Option(
          `${project.label}${project.available === false ? '（現在利用不可）' : ''}`,
          project.id,
        );
        option.disabled = project.available === false;
        return option;
      }),
      new Option('別のフォルダを指定', '__custom'),
    ];
    ui.project.replaceChildren(...options);
    board.setProjects(projects);
    flow.update();
    machines.setProjects(projects);
    ui.project.value = options.some((option) => option.value === selectedId && !option.disabled)
      ? selectedId
      : '';
    if (ui.project.value !== '__custom') syncProjectChoice();
    const date = new Date(data.syncedAt);
    const stamp = Number.isFinite(date.getTime())
      ? new Intl.DateTimeFormat('ja-JP', {
          timeZone: 'Asia/Tokyo',
          dateStyle: 'medium',
          timeStyle: 'short',
        }).format(date)
      : '日時不明';
    ui.projectSource.textContent = `${clean(data.source) || 'Codex登録プロジェクトの取得時点の一覧'} · 登録一覧の取得日時 ${stamp}。再読み込みは保存済み一覧の取得です。`;
    renderHistory();
    renderRun();
  } catch (error) {
    ui.projectSource.textContent = `保存済み一覧を取得できませんでした。${error.message || ''} 専用フォルダや別のフォルダは選べます。`;
  } finally {
    ui.refreshProjects.disabled = false;
  }
}
function agentMessage(run, id) {
  const consultation = escalationView(run);
  if (id === 'commander' && consultation?.waiting && run.status !== 'cancelled' && connected)
    return consultation.summary || consultation.reason;
  const status = agentStatus(run, id);
  if (status === 'unknown') return '接続が確認できないため、現在の作業状況は不明です。';
  if (status === 'stopping') return '停止を要求しました。処理の終了はまだ確認できていません。';
  if (status === 'stopped')
    return 'この依頼は実行中ではありません。前回の作業内容は記録をご覧ください。';
  const info = agent(run, id);
  if (status === 'working') return progressView(info).message;
  const summary = clean(info?.summary);
  if (summary) return summary;
  const invocationSummary = clean(latestTask(run, id)?.result?.summary);
  if (invocationSummary) return invocationSummary;
  const event = latestAgentEvent(run, id);
  if (event) return clean(event.message);
  if (status === 'working') return '依頼に取り組んでいます。';
  if (status === 'blocked') return '確認が必要です。作業ログをご覧ください。';
  if (status === 'done') return '担当の作業が完了しました。';
  if (status === 'skipped') return '今回は参加していません。';
  if (status === 'legacy') return 'この依頼には未参加です。';
  return run ? '担当の順番を待っています。' : '次の依頼を待っています。';
}
function setConnection(online) {
  const ready = online && state.runtime?.available !== false;
  ui.connectionDot.className = `connection-dot ${ready ? 'online' : 'offline'}`;
  ui.connectionLabel.textContent = !online
    ? '接続できません'
    : ready
      ? 'ローカルに接続中'
      : '実行環境を確認してください';
}

function liveWorkingRoles(run) {
  if (!connected || state.runtime?.available === false || run?.status !== 'running') return [];
  return roleOrder.filter((id) => agentStatus(run, id) === 'working');
}

function renderFloorStatus() {
  const run = selectedRun();
  const working = liveWorkingRoles(run);
  ui.floorLiveStatus.classList.toggle('is-working', working.length > 0);
  if (!connected)
    ui.floorLiveStatus.textContent = '接続が確認できないため、現在の作業状況は不明です。';
  else if (state.runtime?.available === false)
    ui.floorLiveStatus.textContent = '実行環境に接続できません。現在の作業状況を確認できません。';
  else if (stoppingRuns.has(run?.id) && ['running', 'queued'].includes(run?.status))
    ui.floorLiveStatus.textContent = '停止を要求しました。作業の終了はまだ確認できていません。';
  else if (working.length)
    ui.floorLiveStatus.textContent = `いま作業中：${working.map((id) => role(id).name).join('・')}`;
  else if (run?.status === 'running')
    ui.floorLiveStatus.textContent = '依頼は実行中です。担当の更新を待っています。';
  else if (run?.status === 'needs_attention')
    ui.floorLiveStatus.textContent =
      isFindings(run) || revisionReport(run)
        ? 'モカからの報告 · 返信不要'
        : progress(run) + ' · 「確認事項」で詳細を確認できます。';
  else if (run)
    ui.floorLiveStatus.textContent = `選択中の依頼：${statusText(run.status)}。作業中の担当はいません。`;
  else ui.floorLiveStatus.textContent = '依頼を待っています。作業中の担当はいません。';
}

// Create each room once so polling never restarts its animation or steals focus.
function createRoom(id) {
  const button = document.createElement('button');
  button.type = 'button';
  button.dataset.role = id;
  button.className = 'agent-room';
  const accent = text('span', '', 'room-accent');
  accent.setAttribute('aria-hidden', 'true');
  const copy = text('div', '', 'room-copy');
  const name = text('h3', '', 'room-name');
  const title = text('p', '', 'room-title');
  const current = text('p', '', 'room-current');
  const bubble = text('div', '', 'room-speech');
  const status = text('div', '', 'room-agent-status');
  status.append(text('span', '', 'agent-dot'), text('span', '', 'status-label'));
  copy.append(name, title, current, bubble, status);
  const art = text('div', '', 'room-art');
  const scene = text('span', '', 'room-scene');
  scene.setAttribute('aria-hidden', 'true');
  scene.append(
    text('span', '', 'scene-window'),
    text('span', '', 'scene-desk'),
    text('span', '', 'scene-screen'),
    text('span', '', 'scene-plant'),
  );
  const avatar = text('span', '', 'room-avatar');
  const keyboard = text('span', '', 'work-keyboard');
  const leftHand = text('span', '', 'work-hand left');
  const rightHand = text('span', '', 'work-hand right');
  const signal = text('span', '', 'work-signal');
  signal.append(text('i'), text('i'), text('i'));
  art.append(scene, avatar, keyboard, leftHand, rightHand, signal);
  button.append(accent, copy, art);
  button.addEventListener('click', () => {
    selectedRoleId = id;
    experience?.navigate('work');
    renderRooms();

    renderDetail();
    renderResults();
    if (window.innerWidth <= 1050) ui.detail.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
  return button;
}

function renderRooms() {
  const run = selectedRun();
  for (const [id, button] of roomNodes) {
    if (!roleOrder.includes(id)) {
      button.remove();
      roomNodes.delete(id);
    }
  }
  roleOrder.forEach((id) => {
    let button = roomNodes.get(id);
    if (!button) {
      button = createRoom(id);
      roomNodes.set(id, button);
      ui.rooms.append(button);
    }
    const info = role(id);
    const status = agentStatus(run, id);
    const selected = selectedRoleId === id;
    button.className = `agent-room ${status} ${selected ? 'selected' : ''}`;
    button.style.setProperty('--room-accent', info.accent);
    button.style.setProperty('--room-halo', info.halo);
    button.setAttribute('aria-pressed', String(selected));
    button.setAttribute('aria-label', `${info.name}、${statusText(status)}。詳細を表示`);
    button.querySelector('.room-name').textContent = info.name;
    button.querySelector('.room-title').textContent = info.title;
    button.querySelector('.room-current').textContent = agentMessage(run, id);
    const speech = officeSpeech(run, {
      id,
      status,
      message: agentMessage(run, id),
      verdict: agent(run, id)?.result?.verdict,
      runStatus: run?.status,
    });
    const bubble = button.querySelector('.room-speech');
    bubble.textContent = `${speech.label}：${speech.message}`;
    bubble.dataset.tone = speech.tone;
    bubble.hidden = !['working', 'done', 'blocked'].includes(speech.tone);
    button.querySelector('.status-label').textContent = statusText(status);
    const avatar = button.querySelector('.room-avatar');
    if (avatar.dataset.species !== info.species) {
      avatar.innerHTML = (avatars[info.species] || avatars.momo) + neuron;
      avatar.dataset.species = info.species;
    }
  });
}

function resultCopyText(task) {
  const result = task.result || {};
  return [
    `${role(task.roleId).name} · ${statusText(task.status)}`,
    clean(task.instruction),
    clean(task.reason),
    clean(result.summary),
    safeOutput(result.content),
    clean(result.verdict) && `判定：${result.verdict}`,
    ...(Array.isArray(result.issues)
      ? result.issues.map((issue) => `指摘：${safeOutput(issue)}`)
      : []),
    ...(Array.isArray(result.checks)
      ? result.checks.map((check) => `確認：${safeOutput(check)}`)
      : []),
    clean(task.error) && `エラー：${task.error}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

function renderResults() {
  const run = selectedRun();
  const entries = resultEntries(run);
  const signature = JSON.stringify([run?.id, entries, selectedRoleId]);
  if (rendered.results === signature) return;
  rendered.results = signature;
  const openIds = new Set(
    [...ui.results.querySelectorAll('details[open]')].map((item) => item.dataset.taskId),
  );
  const focusedTask = document.activeElement?.closest?.('.result-task');
  const focusedTaskId = focusedTask?.dataset.taskId;
  const focusedControl =
    focusedTask && document.activeElement?.classList.contains('result-copy') ? 'copy' : 'summary';
  if (!run) {
    ui.results.replaceChildren(
      text('p', '依頼が始まると、ここに担当の結果が届きます。', 'results-empty'),
    );
    return;
  }
  if (!entries.length) {
    ui.results.replaceChildren(text('p', '担当の結果を待っています。', 'results-empty'));
    return;
  }
  const content = document.createDocumentFragment();
  const byRole = new Map();
  entries.forEach((task) => {
    const id = task.roleId || 'unknown';
    if (!byRole.has(id)) byRole.set(id, []);
    byRole.get(id).push(task);
  });
  for (const [id, tasks] of byRole) {
    const section = text(
      'section',
      '',
      `result-role${selectedRoleId === id ? ' is-selected' : ''}`,
    );
    section.dataset.roleId = id;
    const heading = text('div', '', 'result-role-heading');
    const name = text('h3', role(id).name);
    const select = text('button', '担当の詳細を見る', 'text-button');
    select.type = 'button';
    select.addEventListener('click', () => {
      selectedRoleId = id;
      experience?.navigate('work');
      render();
      ui.detail.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    heading.append(name, select);
    section.append(heading);
    tasks.forEach((task, index) => {
      const result = task.result || {};
      const details = text('details', '', 'result-task');
      details.dataset.taskId = String(task.id || `${id}-${index}`);
      details.open = openIds.has(details.dataset.taskId) || (entries.length === 1 && !openIds.size);
      const summary = text('summary', '', 'result-task-summary');
      summary.append(
        text('strong', `${index + 1}回目 · ${statusText(task.status)}`),
        text(
          'span',
          clean(result.summary) ||
            clean(task.error) ||
            clean(task.instruction) ||
            '結果の記録を確認',
          'result-task-preview',
        ),
      );
      details.append(summary);
      const body = text('div', '', 'result-task-body');
      if (task.startedAt || task.finishedAt)
        body.append(
          text(
            'p',
            `${task.startedAt ? `${displayDate(task.startedAt)} 開始` : '開始時刻不明'}${task.finishedAt ? ` · ${displayDate(task.finishedAt)} 終了` : ''}`,
            'result-task-meta',
          ),
        );
      if (clean(task.reason))
        body.append(text('p', `選定理由：${task.reason}`, 'result-task-meta'));
      body.append(text('p', `呼び出しID：${task.id || '旧履歴・記録なし'}`, 'result-task-meta'));
      const application = task.skillApplication;
      body.append(text('h4', 'Officeスキルの適用'));
      body.append(
        text(
          'p',
          !application
            ? '適用記録なし（旧履歴）'
            : application.status === 'pending'
              ? '適用準備中'
              : application.status === 'not_assigned'
                ? '未割当'
                : application.status === 'error'
                  ? '適用エラー'
                  : application.entries.length
                    ? application.entries
                        .map(
                          (entry) =>
                            `${entry.name} · 版${entry.revision ?? '不明'}：${entry.reason}`,
                        )
                        .join(' ／ ')
                    : '適用記録なし',
          'result-task-meta',
        ),
      );
      if (clean(task.promptInstruction || task.instruction)) {
        const assignment = text('details', '', 'result-assignment');
        assignment.append(text('summary', '担当への依頼を確認'));
        assignment.append(markdown(task.promptInstruction || task.instruction));
        body.append(assignment);
      }
      if (clean(result.summary)) {
        body.append(text('h4', '結果の要約'));
        body.append(text('p', result.summary, 'result-task-text'));
      }
      if (result.content != null && safeOutput(result.content)) {
        body.append(text('h4', '結果の全文'));
        body.append(markdown(safeOutput(result.content)));
      }
      if (clean(result.verdict))
        body.append(text('p', `判定：${result.verdict}`, 'result-task-meta'));
      const verification = verificationGroups(result);
      for (const [key, label] of [
        ['verified', '確認済み（担当報告）'],
        ['unverified', '未確認'],
        ['failed', '確認失敗'],
        ['unclassified', '確認報告（区分未記録）'],
        ['issues', '残る指摘'],
      ]) {
        if (!verification[key].length) continue;
        body.append(text('h4', label));
        const list = text('ul', '', 'result-task-list');
        verification[key].forEach((item) =>
          list.append(
            text(
              'li',
              safeOutput(typeof item === 'string' ? item : `${item.subject}：${item.evidence}`),
            ),
          ),
        );
        body.append(list);
      }
      if (task.id && !String(task.id).startsWith('legacy-')) {
        const talk = text('button', 'この呼び出しのチャットを見る', 'text-button');
        talk.type = 'button';
        talk.addEventListener('click', () => experience?.selectTalkTask(task.id));
        body.append(talk);
      }
      if (clean(task.error)) body.append(text('p', task.error, 'run-error'));
      const meta = [task.provider, task.model, task.effort].filter(Boolean).join(' · ');
      if (meta) body.append(text('p', `起動指定：${meta}`, 'result-task-meta'));
      if (task.modelSelection?.reason)
        body.append(text('p', `選定理由：${task.modelSelection.reason}`, 'result-task-meta'));
      if (meta) body.append(text('p', '実行モデルの独立確認：未確認', 'result-task-meta'));
      const copy = text('button', 'この結果をコピー', 'result-copy');
      copy.type = 'button';
      const feedback = text('span', '', 'result-copy-feedback');
      feedback.setAttribute('role', 'status');
      copy.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(resultCopyText(task));
          feedback.textContent = 'コピーしました';
        } catch {
          feedback.textContent = 'コピーできませんでした。結果の全文を選択してコピーしてください。';
        }
      });
      body.append(copy, feedback);
      details.append(body);
      section.append(details);
    });
    content.append(section);
  }
  ui.results.replaceChildren(content);
  if (focusedTaskId) {
    const matching = [...ui.results.querySelectorAll('.result-task')].find(
      (item) => item.dataset.taskId === focusedTaskId,
    );
    matching?.querySelector(focusedControl === 'copy' ? '.result-copy' : 'summary')?.focus();
  }
}

// Draw the selected agent and the run's supporting views only when changed.
function renderDetail() {
  const run = selectedRun();
  const info = role(selectedRoleId);
  const current = agent(run, selectedRoleId);
  const invocation = latestTask(run, selectedRoleId);
  const status = agentStatus(run, selectedRoleId);
  ui.detail.dataset.status = status;
  const signature = JSON.stringify([
    selectedRoleId,
    info,
    current,
    invocation,
    status,
    latestAgentEvent(run, selectedRoleId),
    run?.mode,
    run?.escalation,
    status === 'working' ? Math.floor(Date.now() / 2000) : null,
  ]);
  if (rendered.detail === signature) return;
  rendered.detail = signature;
  const fragment = document.createDocumentFragment();
  const avatar = text('div', '', 'detail-avatar-wrap');
  avatar.innerHTML = avatars[info.species] || avatars.momo;
  avatar.append(text('span', '✳', 'avatar-sparkle'));
  fragment.append(avatar);
  fragment.append(
    text(
      'p',
      `担当 ${String(roleOrder.indexOf(selectedRoleId) + 1).padStart(2, '0')}`,
      'detail-role-index',
    ),
  );
  fragment.append(text('h2', info.name, 'detail-name'), text('p', info.title, 'detail-title'));
  const badge = text('div', '', `detail-status ${status}`);
  badge.append(text('span', '', 'agent-dot'), document.createTextNode(statusText(status)));
  fragment.append(badge);
  fragment.append(text('p', info.description, 'detail-description'));
  if (run) {
    const handoffs = text('section', '', 'detail-handoffs');
    handoffs.append(text('h3', '担当間の受け渡し', 'detail-mini-heading'));
    const tasks = (run.tasks || []).filter((task) => task.roleId === selectedRoleId);
    if (!tasks.length) handoffs.append(text('p', '今回は未参加、または呼び出し前です。'));
    for (const task of tasks) {
      const card = text('article', '', 'handoff-card');
      card.dataset.taskId = task.id;
      const instructions = text('details', '', 'result-assignment');
      instructions.append(
        text('summary', '担当へ渡した指示を読む'),
        markdown(task.promptInstruction || task.instruction || '指示の記録なし'),
        text('small', `呼び出しID ${task.id} · ${task.round ?? '旧記録'}ラウンド`),
      );
      card.append(instructions);
      card.append(
        text('h4', '状態'),
        text(
          'p',
          `${statusText(task.status)} · 開始 ${task.startedAt ? displayDate(task.startedAt) : '時刻不明'} · 最終受信 ${task.lastEventAt ? displayDate(task.lastEventAt) : '記録なし'}`,
        ),
      );
      card.append(text('h4', '報告'), text('p', task.result?.summary || task.error || '報告待ち'));
      const inbound = (task.inputRefs || []).map(
        (ref) => run.tasks.find((entry) => entry.id === ref.taskId)?.roleId || ref.taskId,
      );
      const outgoing = run.tasks
        .filter((entry) =>
          entry.inputRefs?.some((ref) => ref.runId === run.id && ref.taskId === task.id),
        )
        .map((entry) => entry.roleId);
      card.append(
        text(
          'p',
          `入力元：${inbound.length ? inbound.join('、') : '記録なし'} ／ 報告を渡した先：${outgoing.length ? outgoing.join('、') : '記録なし'}`,
        ),
      );
      for (const [label, fn] of [
        ['チャットへ', () => experience?.selectTalkTask(task.id)],
        ['成果へ', () => experience?.selectResultsTask(task.id)],
      ]) {
        const button = text('button', label, 'text-button');
        button.type = 'button';
        button.addEventListener('click', fn);
        card.append(button);
      }
      handoffs.append(card);
    }
    fragment.append(handoffs);
  }
  fragment.append(
    text('p', 'いまの仕事', 'detail-mini-heading'),
    text('div', agentMessage(run, selectedRoleId), 'detail-work'),
  );
  if (invocation?.instruction || current?.assignment) {
    fragment.append(text('p', 'この担当のゴール', 'detail-mini-heading'));
    fragment.append(text('p', invocation?.instruction || current.assignment, 'detail-assignment'));
  }
  if (status === 'working' || current?.progress) {
    const view = progressView(
      current,
      current?.finishedAt ? Date.parse(current.finishedAt) : Date.now(),
    );
    const panel = text(
      'section',
      '',
      `execution-progress${view.stale && status === 'working' ? ' is-stale' : ''}`,
    );
    panel.append(
      text('h3', status === 'working' ? view.label : 'この工程の実行記録', 'detail-mini-heading'),
    );
    const stats = text('div', '', 'execution-stats');
    stats.append(
      text('span', `処理完了 ${view.completed}件`),
      text('span', `担当時間 ${view.total}`),
    );
    if (status === 'working' && view.active !== null)
      stats.append(text('span', `実行中 ${view.activeCount}件 · ${view.active}`));
    panel.append(stats);
    if (status === 'working') panel.append(text('p', `最終イベント受信：${view.silence}前`));
    if (view.repeatFailures)
      panel.append(text('p', `同じ失敗の連続：${view.repeatFailures}回`, 'progress-warning'));
    if (view.stale && status === 'working')
      panel.append(
        text(
          'p',
          '更新が届いていません。長い処理・モデルの応答待ち・停止のどれかは、この表示だけでは判定できません。',
          'progress-warning',
        ),
      );
    fragment.append(panel);
  }
  const inactive = status === 'skipped' || status === 'legacy';
  const model = inactive
    ? '—'
    : clean(invocation?.model) ||
      clean(current?.model) ||
      (run?.mode === 'careful' && selectedRoleId === 'commander' ? 'gpt-6-astra' : '') ||
      clean(info.model) ||
      'gpt-6-sol';
  const effort = inactive
    ? '—'
    : clean(invocation?.effort) || clean(current?.effort) || clean(info.effort) || 'high';
  const providerRow = text('div', '', 'model-row');
  providerRow.append(
    text('span', '利用するAI'),
    text(
      'strong',
      (invocation?.provider || current?.provider || info.provider) === 'claude'
        ? 'Claude Code'
        : 'Codex',
    ),
  );
  fragment.append(providerRow);
  const modelRow = text('div', '', 'model-row');
  modelRow.append(text('span', '起動指定モデル'), text('strong', model));
  fragment.append(modelRow);
  const effortRow = text('div', '', 'model-row');
  effortRow.append(text('span', '推論強度'), text('strong', effort));
  fragment.append(effortRow);
  if (invocation?.modelSelection?.reason)
    fragment.append(text('p', `選定理由：${invocation.modelSelection.reason}`, 'run-meta'));
  if (invocation?.model) fragment.append(text('p', '実行モデルの独立確認：未確認', 'run-meta'));
  const result = invocation ? invocation.result : current?.result;
  if (result && Array.isArray(result.issues) && result.issues.length) {
    const section = text('section', '', 'detail-findings');
    section.append(text('h3', '指摘・未解決事項', 'detail-mini-heading'));
    const list = text('ul', '', 'detail-list issues');
    result.issues.forEach((issue) => list.append(text('li', safeOutput(issue))));
    section.append(list);
    fragment.append(section);
  }
  if (result && Array.isArray(result.checks) && result.checks.length) {
    const section = text('section', '', 'detail-findings');
    section.append(text('h3', '検証結果・未確認事項', 'detail-mini-heading'));
    const list = text('ul', '', 'detail-list checks');
    result.checks.forEach((check) => list.append(text('li', safeOutput(check))));
    section.append(list);
    fragment.append(section);
  }
  const output = safeOutput(invocation ? result?.content : result?.content || current?.output);
  if (output) {
    const section = text('div', '', 'detail-output');
    section.append(text('p', '担当からの出力', 'detail-mini-heading'), markdown(output));
    fragment.append(section);
  }
  if (run) {
    const context = text('details', null, 'detail-input-context');
    context.append(
      text('summary', '対応するユーザー入力'),
      markdown(run.rootInstruction || run.instruction),
    );
    if (run.userAdditions?.length)
      context.append(text('h4', '追加の指示'), ...run.userAdditions.map(markdown));
    fragment.append(context);
    const links = text('div', null, 'detail-view-actions');
    for (const [label, callback] of [
      ['この担当のチャットを見る', () => experience?.selectTalk(selectedRoleId)],
      ['この担当の結果を見る', () => experience?.selectResults(selectedRoleId)],
    ]) {
      const button = text('button', label, 'secondary-button');
      button.type = 'button';
      button.addEventListener('click', callback);
      links.append(button);
    }
    fragment.append(links);
  }
  ui.detail.replaceChildren(fragment);
}

function officeSpeech(run, input) {
  const view = escalationView(run);
  if (
    view &&
    input.id === 'commander' &&
    connected &&
    ['consulting', 'awaiting_user', 'failed', 'exhausted'].includes(run.escalation.status) &&
    run.status !== 'cancelled'
  ) {
    return {
      label: view.title,
      message: questionText(run) || view.summary || view.reason,
      tone: view.consulting ? 'working' : 'blocked',
    };
  }
  return speechFor(input);
}

function renderConsultation() {
  const host = $('ceo-consultation');
  const run = selectedRun();
  const view = escalationView(run);
  const answered = run && deskTarget(run, runs()).answered;
  const revision = revisionReport(run);
  const legacy = !view && ['needs_attention', 'failed'].includes(run?.status);
  host.hidden = !view && !legacy;
  if (host.hidden) return;
  const signature = JSON.stringify([
    run?.id,
    run?.updatedAt,
    run?.escalation,
    answered,
    run?.status,
    run?.error,
    connected,
    canContinue(run),
  ]);
  if (host.dataset.signature === signature) return;
  host.dataset.signature = signature;
  const content = document.createDocumentFragment();
  const findings = isFindings(run);
  const reception = progress(run) === '受付への確認依頼';
  content.append(
    text('p', findings || revision ? '指揮官からの報告' : '確認事項', 'eyebrow small'),
  );
  content.append(
    text(
      'h1',
      answered
        ? '回答済みです。続きは新しい実行で確認できます。'
        : revision
          ? revision.title + ' · 返信不要'
          : view?.waiting || legacy
            ? findings
              ? '指摘・未確認点 · 返信不要'
              : progress(run)
            : '指揮官への相談記録',
    ),
  );
  const context = decisionContext(run);
  const active = !answered && ['failed', 'needs_attention'].includes(run.status);
  if (context.subject)
    content.append(
      text(
        'p',
        context.subject + ' ・ ' + (run.kind === 'question' ? '質問（読み取り専用）' : '作業依頼'),
        'run-meta',
      ),
    );
  const input = text('section', null, 'consultation-input');
  if (!active) {
    input.append(text('h3', '対象の依頼'), markdown(context.request));
    if (run.userAdditions?.length)
      input.append(text('h4', '今回の追加指示'), markdown(run.userAdditions.at(-1)));
  }
  for (const [label, body] of [
    ['目標', run.requestContext?.outcome],
    ['作業範囲', run.requestContext?.scope],
    ['元の完了条件', run.requestContext?.done],
  ])
    if (body) input.append(text('h4', label), text('p', body));
  input.hidden = !input.childElementCount;
  const question = { ...run.escalation?.result?.consultation, question: questionText(run) };
  if (revision) {
    content.append(text('h2', revision.summary));
    for (const issue of revision.issues) content.append(markdown(issue));
    if (revision.repair && !answered)
      content.append(
        text('p', '続ける場合は「修正を依頼する」を押し、依頼文を確認して送信してください。'),
      );
  }
  if (!answered && findings)
    content.append(text('p', run.escalation.result.issues.join('\n'), 'consultation-reason'));
  const asking = active && view?.waiting && question.question;
  const actions = text('div', '', 'question-actions');
  const shortReason =
    asking &&
    context.reason &&
    context.reason.length <= 200 &&
    context.reason !== question.question &&
    context.reason !== question.recommendation;
  if (asking) {
    const prompt = text('div', '', 'question-body');
    prompt.append(markdown(question.question));
    content.append(prompt);
    if (reception) content.append(text('p', '受付のCodexが確認します。本人の返信は不要です。'));
    if (shortReason) content.append(text('strong', '確認が必要な理由'), markdown(context.reason));
    if (question.recommendation) {
      const example = text('div', '', 'answer-example');
      example.append(
        text('strong', reception ? '確認方法の提案' : '回答例（編集できます）'),
        markdown(question.recommendation),
      );
      content.append(example);
    }
    content.append(actions);
  }
  if (active) {
    const shown = [
      question.question,
      question.recommendation,
      shortReason ? context.reason : '',
      revision?.summary,
      ...(revision?.issues || (findings ? run.escalation.result.issues : [])),
    ];
    if (!revision && !findings && !question.question) shown.push(context.reason);
    const panel = decisionPanel(context, {
      shown,
      rationale: question.rationale,
      addition: run.userAdditions?.at(-1),
    });
    if (asking && panel.childElementCount) {
      const more = text('details', '', 'question-context');
      more.append(text('summary', '元の依頼・判断の根拠'), panel);
      content.append(more);
    } else if (panel.childElementCount) content.append(panel);
  }
  if (!asking) content.append(actions);
  content.append(input);
  const source = run.escalation?.sourceRole || run.stage;
  if (!revision && !findings && !answered && !question.question && (legacy || view?.waiting)) {
    (content.querySelector('.decision-panel') || input).before(
      text('h2', '停止した理由 · 質問は届いていません'),
      text('p', context.reason || '停止理由の記録がありません。', 'consultation-reason'),
    );
  }
  if (!revision) {
    content.append(text('p', `相談元　${role(source).name} · ${role(source).title}`, 'run-meta'));
    if (view?.instruction) {
      const report = text('details');
      report.append(
        text('summary', findings ? '報告の全文' : '指揮官の回答と対応方針'),
        markdown(view.instruction),
      );
      report.open = !view.waiting;
      content.append(report);
    } else if (view?.consulting)
      content.append(text('p', view.reason || '指揮官が対応を確認しています。'));
  }
  for (const entry of run.escalations || []) {
    const item = text('details');
    item.append(
      text(
        'summary',
        new Date(entry.createdAt).toLocaleString('ja-JP') +
          ' · ' +
          role(entry.sourceRole).name +
          ' · ' +
          escalationView({ escalation: entry }).title,
      ),
    );
    for (const line of [
      entry.reason,
      entry.result?.summary,
      entry.result?.content,
      entry.outcome && '再試行 ' + entry.outcome.attempt + '　' + entry.outcome.summary,
    ])
      if (line) item.append(text('p', line));
    for (const v of entry.outcome?.verification || [])
      item.append(
        text(
          'p',
          { verified: '確認済み', failed: '失敗', unverified: '未確認' }[v.status] +
            '　' +
            v.subject +
            '　' +
            v.evidence,
        ),
      );
    content.append(item);
  }
  if (!answered && (view?.waiting || legacy || revision))
    content.append(
      text('p', '送信すると元の依頼と成果を引き継いだ新しい実行が始まります。', 'followup-note'),
    );
  const chat = text('button', 'この依頼のチャットを見る', 'followup-close');
  chat.type = 'button';
  chat.onclick = () => experience.selectTalk('all');
  content.append(chat);
  const show = text('button', 'モカの詳細を見る', 'followup-close');
  show.type = 'button';
  show.addEventListener('click', () => {
    selectedRoleId = 'commander';
    render();
    experience.navigate('work');
    ui.detail.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
  content.append(show);
  if (asking && question.recommendation && !reception) {
    const q = question;
    const fill = text('button', 'おすすめを回答欄に入れる', 'followup-button');
    fill.type = 'button';
    fill.disabled = !canContinue(run);
    fill.onclick = () => {
      if (selectedRun()?.id !== run.id || !canContinue(run)) return;
      openFollowup(true);
      const field = $('followup-instruction');
      if (!field.value.trim()) field.value = q.recommendation;
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.focus();
    };
    actions.append(fill);
  }
  if (!answered && (revision || legacy || view?.waiting)) {
    const follow = text(
      'button',
      revision?.repair
        ? '修正を依頼する'
        : revision
          ? '追加の依頼を入力（任意）'
          : findings
            ? '追加で質問する（任意）'
            : reception
              ? '受付での確認結果を入力'
              : question.question
                ? '回答を入力する'
                : '追加情報を入力（任意）',
      'followup-button',
    );
    follow.type = 'button';
    follow.disabled = !canContinue(run);
    follow.addEventListener('click', () => {
      if (selectedRun()?.id !== run.id || !canContinue(run)) return;
      openFollowup(Boolean(asking));
      if (!asking) $('followup-form').scrollIntoView({ block: 'start' });
      const field = $('followup-instruction');
      if (revision?.repair && !field.value.trim()) {
        field.value = '前回の未解決の指摘を元の依頼範囲で修正し、再検証してください。';
        field.dispatchEvent(new Event('input', { bubbles: true }));
      }
      field.focus();
    });
    actions.append(follow);
  }
  host.replaceChildren(content);
}

function renderWorkflow() {
  const run = selectedRun();
  const view = stoppingView(
    workflowView(run, connected && state.runtime?.available !== false),
    stoppingRuns.has(run?.id) && ['running', 'queued'].includes(run?.status),
  );
  const attempts = implementationProgress(run);
  const host = $('workflow');
  const signature = JSON.stringify([
    run?.id,
    view,
    attempts,
    run?.escalation,
    selectedRoleId,
    run?.error,
  ]);
  if (host.dataset.signature === signature) return;
  host.dataset.signature = signature;
  const content = document.createDocumentFragment();
  host.classList.toggle('is-auto', Boolean(view.automatic));
  content.append(
    text(
      'p',
      run?.kind === 'question'
        ? '読み取り専用の質問'
        : view.automatic
          ? '担当の選定'
          : '仕事の流れ',
      'eyebrow small',
    ),
  );
  content.append(text('h2', view.headline, 'workflow-headline'));
  if (attempts) content.append(text('p', attempts, 'workflow-note'));
  if (view.automatic && view.summary) content.append(text('p', view.summary, 'dispatch-summary'));
  content.append(
    text(
      'p',
      run?.kind === 'question'
        ? '指揮官が対象を読み取り、回答します。'
        : view.automatic
          ? run?.dispatch
            ? '指揮官が今回必要な担当を選びました。担当を押すと詳しい記録が開きます。'
            : '指揮官が依頼を確認しています。担当が決まると理由と依頼内容を表示します。'
          : '工程を押すと担当の詳細が開きます。',
      'workflow-note',
    ),
  );
  if (!run) {
    host.replaceChildren(content);
    return;
  }
  const current = view.groups.flat().find((node) => node.status === 'active');
  if (current) {
    const focus = text('div', '', 'workflow-current');
    focus.append(
      text('small', '現在の工程'),
      text('strong', `${role(current.role).name} · ${current.label}`),
    );
    if (current.reason) focus.append(text('p', `選定理由：${current.reason}`));
    content.append(focus);
  }
  const path = text('ol', '', 'workflow-path');
  view.groups.forEach((group, index) => {
    const step = text('li', '', 'workflow-step');
    if (!view.automatic && index === 7)
      step.append(text('span', '2名で並行確認', 'workflow-parallel'));
    group.forEach((node) => {
      const button = text('button', '', `workflow-node is-${node.status}`);
      button.type = 'button';
      button.setAttribute(
        'aria-label',
        `${node.label}、${role(node.role).name}、${node.stateLabel}。詳細を表示`,
      );
      if (node.status === 'active') button.setAttribute('aria-current', 'step');
      button.append(
        text('strong', node.label),
        text('span', role(node.role).name),
        text('small', node.stateLabel),
      );
      if (view.automatic && node.reason)
        button.append(text('span', node.reason, 'workflow-reason'));
      button.addEventListener('click', () => {
        selectedRoleId = node.role;
        render();
        ui.detail.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
      step.append(button);
    });
    path.append(step);
  });
  content.append(path);
  if (view.automatic) {
    if (view.skipped.length) {
      const skipped = text('details', '', 'dispatch-skipped');
      skipped.append(text('summary', '今回は選ばれなかった担当を見る'));
      const list = text('ul');
      view.skipped.forEach((item) => {
        const line = text('li');
        line.append(text('strong', role(item.role).name));
        if (item.reason) line.append(document.createTextNode(`：${item.reason}`));
        list.append(line);
      });
      skipped.append(list);
      content.append(skipped);
    }
    host.replaceChildren(content);
    return;
  }
  const branch = text('div', '', `workflow-branch${view.consulting ? ' is-active' : ''}`);
  branch.append(text('p', '不明・エラー → 社長室で相談 → 対応指示 → 対象工程へ戻る'));
  branch.append(
    text('p', 'レビューで修正が必要 → 実装・修正へ ↩　／　権限・情報不足 → あなたの対応待ち'),
  );
  if (run?.escalation) {
    const button = text('button', escalationView(run)?.title || '確認事項を見る', 'followup-close');
    button.type = 'button';
    button.addEventListener('click', () => {
      experience?.navigate('consultation');
      $('ceo-consultation').scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    branch.append(button);
  } else if (run?.error) branch.append(text('p', run.error, 'workflow-error'));
  content.append(branch);
  host.replaceChildren(content);
}

function renderHistory() {
  const all = runs();
  const signature = JSON.stringify([
    selectedRunId,
    all.map((run) => [
      run.id,
      run.instruction,
      displayRunStatus(
        run,
        connected,
        state.runtime?.available !== false,
        stoppingRuns.has(run.id),
      ),
      run.createdAt,
      run.projectId,
      run.projectLabel,
      run.workspace,
    ]),
    projects,
  ]);
  if (rendered.history === signature) return;
  rendered.history = signature;
  ui.historyCount.textContent = String(all.length);
  if (!all.length) {
    ui.history.replaceChildren(text('p', 'まだ依頼はありません。', 'history-empty'));
    return;
  }
  const fragment = document.createDocumentFragment();
  all.forEach((run) => {
    const displayStatus = displayRunStatus(
      run,
      connected,
      state.runtime?.available !== false,
      stoppingRuns.has(run.id),
    );
    const button = text('button', '', `history-item ${selectedRunId === run.id ? 'selected' : ''}`);
    button.type = 'button';
    button.setAttribute('aria-pressed', String(selectedRunId === run.id));
    button.append(
      text(
        'span',
        (run.kind === 'question' ? '質問 · ' : '依頼 · ') +
          (clean(run.instruction) || '無題の依頼'),
        'history-item-title',
      ),
    );
    const meta = text('span', '', 'history-item-meta');
    meta.append(
      text('span', '', `mini-status ${displayStatus}`),
      document.createTextNode(
        `${displayDate(run.createdAt)} · ${runProjectLabel(run)} · ${statusText(displayStatus, run)}`,
      ),
    );
    button.append(meta);
    button.addEventListener('click', () => {
      showingCurrentTeam = false;
      selectedRunId = run.id;
      render();
      const target = { talk: '#talk', handoffs: '.handoffs-panel', office: '.office-section' }[
        document.body.dataset.page
      ];
      if (target) document.querySelector(target).scrollIntoView({ block: 'start' });
    });
    fragment.append(button);
  });
  ui.history.replaceChildren(fragment);
}

function renderRun() {
  const run = selectedRun();
  const displayStatus = displayRunStatus(
    run,
    connected,
    state.runtime?.available !== false,
    stoppingRuns.has(run?.id),
  );
  const signature = JSON.stringify([run, displayStatus, projects]);
  if (rendered.run === signature) return;
  rendered.run = signature;
  ui.runStatus.className = `run-status-pill ${displayStatus}`;
  ui.runStatus.lastElementChild.textContent =
    displayStatus === 'unknown'
      ? '接続を確認中'
      : run
        ? statusText(displayStatus, run)
        : '依頼を待っています';
  if (!run) {
    ui.runSummary.replaceChildren(
      text('p', 'まだ依頼はありません。下のフォームからチームへ仕事を届けられます。'),
    );
    ui.cancel.hidden = true;
    return;
  }
  const fragment = document.createDocumentFragment();
  fragment.append(text('p', clean(run.instruction) || '無題の依頼', 'run-text'));
  fragment.append(
    text('p', `${statusText(displayStatus, run)} · ${displayDate(run.createdAt)} 開始`, 'run-meta'),
  );
  fragment.append(text('p', `プロジェクト：${runProjectLabel(run)}`, 'run-meta'));
  if (run.modelSelection?.commander)
    fragment.append(
      text(
        'p',
        `指揮官の利用者指定：${run.modelSelection.commander.model} / ${run.modelSelection.commander.effort || '推論強度は設定・候補から決定'}`,
        'run-meta',
      ),
    );
  if (clean(run.workspace)) fragment.append(text('p', run.workspace, 'run-meta'));
  if (run.preparationVerification) {
    const checked = run.preparationVerification;
    fragment.append(
      text(
        'p',
        checked.status === 'verified'
          ? `準備ファイル確認済み：AGENTS.md${checked.skills?.length ? ` ／ Skill配置済み ${checked.skills.length}件：${checked.skills.join('、')}` : ' ／ 新しいSkillの配置なし'}`
          : '準備ファイルの確認・配置が必要です。依頼のエラーと担当の結果を確認してください。',
        'run-meta',
      ),
    );
  }
  if (run.attachments?.length) {
    const attachments = text('section', null, 'run-attachments');
    attachments.append(text('h3', `添付 ${run.attachments.length}件`, 'detail-mini-heading'));
    for (const item of run.attachments) {
      const row = text('div', null, 'run-attachment-row');
      row.append(text('span', attachmentLabel(item)));
      const show = text(
        'button',
        item.kind === 'stored' ? '保存情報を見る' : '内容を見る',
        'text-button',
      );
      show.type = 'button';
      show.addEventListener('click', async () => {
        try {
          const result = await mutate('/api/attachments/preview', 'POST', {
            runId: run.id,
            attachmentId: item.id,
          });
          const preview = text('div', null, 'run-attachment-preview');
          if (result.dataUrl) {
            const image = document.createElement('img');
            image.src = result.dataUrl;
            image.alt = `${item.name}の内容`;
            preview.append(image);
          } else preview.append(text('pre', result.note || result.text || '内容はありません'));
          row.querySelector('.run-attachment-preview')?.remove();
          row.append(preview);
        } catch (error) {
          row.append(text('p', error.message, 'form-message error'));
        }
      });
      row.append(show);
      attachments.append(row);
    }
    fragment.append(attachments);
  }
  if (run.environment) {
    const environment = text('section', '', 'execution-progress');
    environment.append(text('h3', 'アプリが管理する確認環境', 'detail-mini-heading'));
    const preview = run.environment.preview;
    if (preview?.status === 'ready' && /^http:\/\/127\.0\.0\.1:\d+\/$/.test(preview.url || '')) {
      const link = text('a', '確認用ページを開く', 'followup-close');
      link.href = preview.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      environment.append(
        link,
        text('p', 'ビルド済みの画面を配信中。表示・操作の合格判定は担当が行います。', 'run-meta'),
      );
    } else environment.append(text('p', preview?.reason || 'プレビューは未準備です。', 'run-meta'));
    const log = run.environment.worklog;
    environment.append(
      text(
        'p',
        log?.status === 'saved'
          ? '共通ログ：アプリが保存済み'
          : `共通ログ：${log?.reason || '未確認'}`,
        'run-meta',
      ),
    );
    fragment.append(environment);
  }
  if (run.continueFromRunId) {
    fragment.append(text('p', '前の依頼を引き継いだ修正・追加です。', 'run-meta'));
    const sourceLink = text('button', '引き継ぎ元の依頼を見る', 'followup-close');
    sourceLink.type = 'button';
    sourceLink.addEventListener('click', () => {
      if (!runs().some((item) => item.id === run.continueFromRunId)) return;
      showingCurrentTeam = false;
      selectedRunId = run.continueFromRunId;
      render();
    });
    sourceLink.disabled = !runs().some((item) => item.id === run.continueFromRunId);
    fragment.append(sourceLink);
  }
  if (run.tokenUsage) {
    const usage = run.tokenUsage;
    fragment.append(
      text(
        'p',
        `報告済みトークン：入力 ${usage.input_tokens?.toLocaleString() ?? '未取得'} / 出力 ${usage.output_tokens?.toLocaleString() ?? '未取得'}（完了した工程のみ・キャッシュ入力は入力の内数）`,
        'run-meta',
      ),
    );
  }
  fragment.append(text('p', '費用：未取得。トークン数を実測費用として表示しません。', 'run-meta'));
  const implementation = implementationProgress(run);
  if (implementation) fragment.append(text('p', implementation, 'run-meta'));
  if (run.status === 'completed') {
    fragment.append(
      text(
        'p',
        run.kind === 'question'
          ? '指揮官が質問に回答しました。'
          : run.selectionMode === 'auto'
            ? '指揮官が担当の結果をまとめ、この依頼を完了しました。'
            : '指揮官が最終承認しました。この依頼の追加実行はありません。',
        'run-meta',
      ),
    );
  }
  if (clean(run.error) && !revisionReport(run)) fragment.append(text('p', run.error, 'run-error'));
  ui.runSummary.replaceChildren(fragment);
  ui.cancel.hidden =
    !['queued', 'running'].includes(run.status) || !connected || state.runtime?.available === false;
  ui.cancel.disabled = stoppingRuns.has(run.id);
  ui.cancel.textContent = stoppingRuns.has(run.id)
    ? '停止完了を確認しています…'
    : 'この実行を中止する';
}

function renderActivity() {
  const run = selectedRun();
  const events = Array.isArray(run?.events) ? run.events.slice().reverse().slice(0, 12) : [];
  const signature = JSON.stringify([run?.id, run?.instruction, events]);
  if (rendered.activity === signature) return;
  rendered.activity = signature;
  const recent = $('console-events');
  recent.replaceChildren();
  $('console-project').parentElement.hidden = !events.length;
  $('console-project').textContent = run ? runProjectLabel(run) : '';
  $('console-run').textContent = run ? '#' + run.id.slice(0, 8) : '';
  ui.activityRunLabel.textContent = run
    ? clean(run.instruction) || '無題の依頼'
    : 'まだ記録はありません';
  if (!events.length) {
    ui.activity.replaceChildren(
      text(
        'li',
        run ? '作業の記録を待っています。' : '依頼が始まると、ここに進み具合が届きます。',
        'activity-empty',
      ),
    );
    return;
  }
  const fragment = document.createDocumentFragment();
  events.forEach((event, index) => {
    const time = displayDate(event.at);
    const agent = event.role && roleOrder.includes(event.role) ? role(event.role).name : 'チーム';
    const message = clean(event.message) || event.type || '更新';
    if (index < 3) {
      const line = text('li', '');
      line.append(text('time', time), text('b', agent), text('span', message));
      recent.append(line);
    }
    const item = text('li', '');
    item.append(
      text('span', time, 'event-time'),
      text('span', agent, 'event-agent'),
      text('span', message, 'event-message'),
    );
    fragment.append(item);
  });
  ui.activity.replaceChildren(fragment);
}

function renderReviews() {
  const queue = state.reviewQueue;
  const panel = $('review-queue');
  panel.hidden = !queue;
  if (!queue) return;
  const signature = JSON.stringify([connected, queue]);
  if (rendered.reviews === signature) return;
  rendered.reviews = signature;
  renderReviewQueue(panel, queue, connected);
}

function render() {
  renderReviews();
  flow.update();
  board.update();
  const warning = $('storage-warning');
  const message = state.storageError?.message || '';
  if (warning.textContent !== message) warning.textContent = message;
  warning.hidden = !message;
  $('mode-explainer').textContent =
    '各担当のAI・モデル・追加指示は設定画面で変更できます。モード自動調整が有効なCodex担当のみ、選択した進め方に合わせて調整します。';

  const displayRoles = selectedRun()?.roles || state.roles;
  roleOrder = displayRoles?.length ? displayRoles.map((item) => item.id) : [...baseRoleOrder];
  if (!roleOrder.includes(selectedRoleId)) selectedRoleId = 'commander';
  $('team-size-label').textContent = `${roleOrder.length}人のエージェント`;
  $('room-count').textContent = `${roleOrder.length}席`;
  $('hero-intro').textContent =
    `登録担当 ${roleOrder.length}人。依頼ごとに指揮官が参加者を選びます。`;
  document
    .querySelector('.office-floor')
    .setAttribute('aria-label', `${roleOrder.length}人のエージェントの作業状況`);
  renderFloorStatus();
  renderHandoffs(selectedRun(), connected);
  syncQuickTarget();
  const question = selectedRun();
  $('quick-answer').hidden = question?.kind !== 'question';
  if (question?.kind === 'question') {
    const answer =
      question.agents?.commander?.result?.content ||
      question.error ||
      (['running', 'queued'].includes(question.status)
        ? '指揮官が回答を準備しています。'
        : '回答の記録はありません。');
    const box = $('quick-answer');
    const signature = JSON.stringify([question.id, question.instruction, answer]);
    if (quickSignature !== signature) {
      quickSignature = signature;
      box.replaceChildren(
        text('strong', '質問'),
        markdown(question.instruction),
        text('strong', '回答'),
        markdown(answer),
      );
    }
  }
  renderRooms();
  renderDetail();
  renderResults();
  renderHistory();
  renderRun();
  renderActivity();
  renderFollowup();
  renderConsultation();
  renderWorkflow();
  experience?.update();
}
function acceptState(next) {
  const economySupported = next.supportedModes?.includes('economy');
  const economyOption = ui.mode.querySelector('option[value="economy"]');
  economyOption.disabled = !economySupported;
  if (!economySupported && ui.mode.value === 'economy') ui.mode.value = 'standard';
  $('runtime-update-note').hidden = Boolean(economySupported);
  if (!next || typeof next !== 'object') throw new Error('状態を読み取れませんでした。');
  const previousStatus = selectedRun()?.status;
  const previousEscalation = selectedRun()?.escalation?.createdAt;
  state = { ...state, ...next, reviewQueue: next.reviewQueue };
  const all = runs();
  const previousRunId = selectedRunId;
  selectedRunId = selectionAfterUpdate(all, selectedRunId, next.activeRunId);
  if (previousRunId !== selectedRunId) {
    selectedRoleId =
      roleOrder.find((id) => agentStatus(selectedRun(), id) === 'working') || 'commander';
  }
  if (selectedRun()?.status === 'completed' && previousStatus !== 'completed')
    selectedRoleId = 'commander';
  if (
    selectedRun()?.escalation?.createdAt &&
    selectedRun().escalation.createdAt !== previousEscalation
  )
    selectedRoleId = 'commander';
  if (
    !workspaceEdited &&
    ui.project.value === '' &&
    clean(next.workspaceRoot) &&
    ui.workspace.value !== next.workspaceRoot
  )
    syncProjectChoice();
  render();
}
async function loadState() {
  if (requestInFlight) return;
  requestInFlight = true;
  const selectionAtRequest = selectedRunId;
  try {
    const path = linkedRunId ? '/api/state?run=' + encodeURIComponent(linkedRunId) : '/api/state';
    const response = await fetch(path, { cache: 'no-store' });
    if (!response.ok) throw new Error(`状態取得に失敗しました (${response.status})`);
    const next = await response.json();
    // A poll started before submission may not include the newly selected run yet.
    if (selectionAtRequest !== selectedRunId && !next.runs?.some((run) => run.id === selectedRunId))
      return;
    if (!connected) token = null;
    connected = true;
    acceptState(next);
    petLinks.resume();
    setConnection(true);
    if (formMessageSource === 'connection')
      setMessage('接続が戻りました。依頼を送れます。', 'success', 'default');
  } catch (error) {
    connected = false;
    setConnection(false);
    render();
    if (formMessageSource !== 'submit')
      setMessage(`接続を確認してください。${error.message || ''}`, 'error', 'connection');
  } finally {
    requestInFlight = false;
  }
}
// Mutations keep the existing session-token and retry behavior.
async function getToken() {
  if (token) return token;
  const response = await fetch('/api/session', { cache: 'no-store' });
  if (!response.ok) throw new Error('操作用セッションを取得できませんでした。');
  const data = await response.json();
  if (!clean(data?.token)) throw new Error('操作用セッションがありません。');
  token = data.token;
  return token;
}
async function mutate(url, method, body) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const officeToken = await getToken();
    const response = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Office-Token': officeToken },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await response.json().catch(() => ({}));
    if (response.ok) return data;
    if (response.status === 401 || response.status === 403) {
      token = null;
      if (attempt === 0) continue;
    }
    throw new Error(
      clean(data.error) || clean(data.message) || `操作に失敗しました (${response.status})`,
    );
  }
}
function setMessage(message, type, source = 'submit') {
  formMessageSource = source;
  ui.formMessage.textContent = message;
  ui.formMessage.className = `form-message ${type || ''}`;
}
const attachmentKinds = {
  png: '画像入力',
  jpg: '画像入力',
  jpeg: '画像入力',
  webp: '画像入力',
  txt: '本文を解析',
  md: '本文を解析',
  csv: '本文を解析',
  tsv: '本文を解析',
  json: '本文を解析',
  log: '本文を解析',
  pdf: '保存・参照のみ（内容解析なし）',
};
function attachmentLabel(item) {
  const ext = item.name.split('.').at(-1).toLowerCase();
  return `${item.name} · ${ext.toUpperCase()} · ${(item.size / 1024).toFixed(1)} KB · ${attachmentKinds[ext] || '未対応'}`;
}
function uploadPayload(which) {
  return attachmentDrafts[which].map(({ name, dataBase64 }) => ({ name, dataBase64 }));
}
function renderAttachmentDraft(which) {
  const list = $(`${which}-attachment-list`);
  list.replaceChildren();
  attachmentDrafts[which].forEach((item, index) => {
    const li = text('li', null, 'attachment-item');
    if (item.preview) {
      const img = document.createElement('img');
      img.src = item.preview;
      img.alt = `${item.name}のプレビュー`;
      li.append(img);
    }
    li.append(text('span', attachmentLabel(item)));
    const remove = text('button', '削除', 'text-button');
    remove.type = 'button';
    remove.disabled = which === 'task' ? submitting : followupSubmitting;
    remove.addEventListener('click', () => {
      attachmentDrafts[which].splice(index, 1);
      if (which === 'task') {
        approvedRequest = null;
        $('request-review').hidden = true;
      } else {
        approvedFollowup = null;
        $('followup-review')?.remove();
      }
      renderAttachmentDraft(which);
    });
    li.append(remove);
    list.append(li);
  });
}
function readFileData(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = () => reject(new Error('ファイルを読み込めませんでした'));
    reader.readAsDataURL(file);
  });
}
function setupAttachments(which) {
  const input = $(`${which}-attachments`),
    zone = $(`${which}-dropzone`);
  async function add(files) {
    if (submitting || followupSubmitting) return;
    attachmentLoading[which]++;
    try {
      const inherited =
        which === 'followup'
          ? runs().find((r) => r.id === followupSourceId)?.attachments?.length || 0
          : 0;
      if (attachmentDrafts[which].length + files.length + inherited > 5)
        throw new Error('継承分を含む添付は5件までです');
      const total =
        attachmentDrafts[which].reduce((n, x) => n + x.size, 0) +
        files.reduce((n, x) => n + x.size, 0);
      if (total > 12 * 1024 * 1024) throw new Error('添付の合計は12MiBまでです');
      const prepared = [];
      for (const file of files) {
        const ext = file.name.split('.').at(-1).toLowerCase();
        if (!attachmentKinds[ext]) throw new Error(`${file.name}は未対応の形式です`);
        const max = attachmentKinds[ext] === '本文を解析' ? 100 * 1024 : 5 * 1024 * 1024;
        if (!file.size || file.size > max) throw new Error(`${file.name}の容量を確認してください`);
        const dataBase64 = await readFileData(file);
        prepared.push({
          name: file.name,
          size: file.size,
          dataBase64,
          preview:
            attachmentKinds[ext] === '画像入力'
              ? `data:${file.type || 'image/png'};base64,${dataBase64}`
              : null,
        });
      }
      attachmentDrafts[which].push(...prepared);
      renderAttachmentDraft(which);
      if (which === 'task') {
        approvedRequest = null;
        $('request-review').hidden = true;
      } else {
        approvedFollowup = null;
        $('followup-review')?.remove();
      }
    } finally {
      attachmentLoading[which]--;
    }
  }
  input.addEventListener('change', async () => {
    try {
      await add([...input.files]);
    } catch (error) {
      (which === 'task' ? setMessage : (msg) => ($('followup-message').textContent = msg))(
        error.message,
        'error',
      );
    }
    input.value = '';
  });
  zone.addEventListener('dragover', (event) => {
    event.preventDefault();
    zone.classList.add('is-dragging');
  });
  zone.addEventListener('dragleave', () => zone.classList.remove('is-dragging'));
  zone.addEventListener('drop', async (event) => {
    event.preventDefault();
    zone.classList.remove('is-dragging');
    try {
      await add([...event.dataTransfer.files]);
    } catch (error) {
      (which === 'task' ? setMessage : (msg) => ($('followup-message').textContent = msg))(
        error.message,
        'error',
      );
    }
  });
}
setupAttachments('task');
setupAttachments('followup');
function lockForm(form, locked) {
  form.querySelectorAll('input, select, textarea, button').forEach((control) => {
    control.disabled = locked;
  });
  renderAttachmentDraft(form.id === 'task-form' ? 'task' : 'followup');
}
let questionRefSignature;
function updateQuestionRefs() {
  const question = ui.taskKind.value === 'question';
  $('question-ref-label').hidden = !question;
  if (!question) return;
  const eligible = runs().filter((item) => item.workspace === ui.workspace.value);
  const key = JSON.stringify(eligible.map((item) => [item.id, item.instruction]));
  if (key === questionRefSignature) return;
  questionRefSignature = key;
  const select = $('question-ref'),
    previous = select.value;
  select.replaceChildren(
    new Option('参照しない', ''),
    ...eligible.map(
      (item) => new Option(item.instruction.slice(0, 80) + ' · ' + item.id.slice(0, 8), item.id),
    ),
  );
  if (eligible.some((item) => item.id === previous)) select.value = previous;
}
function requestPayload() {
  const refs = [...$('project-history').querySelectorAll('input[data-history-id]:checked')]
    .map((check) => projectHistoryItems.find((item) => item.id === check.dataset.historyId))
    .filter(Boolean)
    .map(({ id, title, cwd }) => ({ id, title, cwd }));
  const setup = ui.taskKind.value === 'project-setup';
  return {
    kind: ui.taskKind.value,
    ...(ui.taskKind.value === 'question' && $('question-ref').value
      ? { questionRunId: $('question-ref').value }
      : {}),
    ...(draftCandidate ? { candidateId: draftCandidate.id } : {}),
    instruction: setup
      ? projectSetupInstruction({
          purpose: $('project-purpose').value,
          workspace: ui.workspace.value,
          undecidedTech: $('project-undecided-tech').value,
          context: ui.instruction.value,
        })
      : clean(ui.instruction.value),
    workspace: clean(ui.workspace.value),
    projectId: ui.project.value === '__custom' ? '' : ui.project.value,
    mode: ui.mode.value,
    attachments: uploadPayload('task'),
    requestContext: {
      outcome: clean($('task-outcome').value),
      done: clean($('task-done').value),
      scope: clean($('task-scope').value),
      historyRefs: refs,
    },
  };
}
ui.form.addEventListener('input', () => {
  approvedRequest = null;
  $('request-review').hidden = true;
});
ui.form.addEventListener('change', () => {
  approvedRequest = null;
  $('request-review').hidden = true;
});
function showRequestReview(payload) {
  const setup = ui.taskKind.value === 'project-setup';
  const question = payload.kind === 'question';
  const selection = normalizeSelection(
    payload.modelSelection,
    payload.kind === 'question' ? '' : payload.instruction,
  );
  const host = $('request-review');
  host.hidden = false;
  host.replaceChildren(
    text('p', '送信前の確認', 'eyebrow small'),
    text('h2', question ? 'この内容で質問しますか？' : 'この内容で依頼しますか？'),
  );
  const dl = text('dl', null, 'request-review-list');
  for (const [label, value] of [
    ...(draftCandidate
      ? [
          [
            '採用候補',
            draftCandidate.title + ' · ' + draftCandidate.file + ' · ' + draftCandidate.line + '行',
          ],
        ]
      : []),
    ...(payload.questionRunId
      ? [['参照するOffice履歴', $('question-ref').selectedOptions[0].textContent]]
      : []),
    ['対象プロジェクト', ui.project.selectedOptions[0]?.textContent || '指定フォルダー'],
    ['作業フォルダー', payload.workspace],
    ['元の入力', setup ? clean($('project-purpose').value) : payload.instruction],
    ...(setup
      ? [
          ['未決の技術・条件', clean($('project-undecided-tech').value) || '未決'],
          ['補足', clean(ui.instruction.value) || 'なし'],
          [
            '準備予定',
            `${payload.workspace}/AGENTS.md（既存なら差分確認）\n${payload.workspace}/.agents/skills/<name>/SKILL.md（必要な場合のみ）\nGlobalは読取のみ。外部Skill候補は調査後に採否・未確認を報告します。`,
          ],
        ]
      : []),
    ['添付', attachmentDrafts.task.map(attachmentLabel).join('\n') || 'なし'],
    ['ほしい成果', payload.requestContext.outcome || '指定なし'],
    ['完了条件', payload.requestContext.done || '指定なし'],
    ['作業範囲への希望', payload.requestContext.scope || '指定なし'],
    [
      '参照するCodex履歴',
      payload.requestContext.historyRefs.map((item) => `${item.title}（${item.id}）`).join('\n') ||
        '添付なし',
    ],
    [
      '参加担当',
      question
        ? '指揮官が読み取りで回答して終了します。'
        : '最初は指揮官。内容を確認し必要な担当のみを選定します。',
    ],
    [
      '指揮官の起動指定',
      selection.commander
        ? `${selection.commander.model} / ${selection.commander.effort || '対応値から決定'}`
        : 'GPT-6.3 Astra 固定',
    ],
    [
      'AIへ渡る情報',
      '上記の入力・指定範囲と対象プロジェクトの資料。添付履歴はタイトル・ID・フォルダーのみ。担当の接続先は設定に従います。',
    ],
    [
      '編集できる担当',
      question
        ? '全員読み取り専用'
        : '既存の実装担当のみ。その他の担当は読み取り。作業範囲への希望は指示として渡します。',
    ],
  ]) {
    dl.append(text('dt', label), text('dd', value));
  }
  host.append(dl);
  if (setup) {
    const details = document.createElement('details');
    details.append(
      text('summary', '担当へ渡す準備手順を読む'),
      text('p', payload.instruction, 'run-meta'),
    );
    host.append(details);
  }
  const confirm = text(
    'button',
    question ? '指揮官に質問する' : 'この内容でチームに依頼する',
    'primary-button',
  );
  confirm.type = 'button';
  confirm.addEventListener('click', () => {
    approvedRequest = JSON.stringify(payload);
    ui.form.requestSubmit();
  });
  const back = text('button', '内容を修正する', 'secondary-button');
  back.type = 'button';
  back.addEventListener('click', () => {
    host.hidden = true;
    (setup ? $('project-purpose') : ui.instruction).focus();
  });
  host.append(confirm, back);
  host.scrollIntoView({ block: 'start', behavior: 'instant' });
  host.querySelector('h2').tabIndex = -1;
  host.querySelector('h2').focus();
}
ui.form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (submitting) return;
  if (attachmentLoading.task) {
    setMessage('添付の読み込みが終わるまでお待ちください。', 'error');
    return;
  }
  const setup = ui.taskKind.value === 'project-setup';
  const instruction = clean(ui.instruction.value);
  if (setup && !state.capabilities?.projectSetup) {
    setMessage(
      '新規プロジェクトの準備を使うにはAgent Officeを更新して再起動してください。',
      'error',
    );
    return;
  }
  const workspace = clean(ui.workspace.value);
  const projectId = ui.project.value === '__custom' ? '' : ui.project.value;
  const selectedProject = projects.find((project) => project.id === projectId);
  if (!setup && !instruction) {
    setMessage('依頼内容を入力してください。', 'error');
    ui.instruction.focus();
    return;
  }
  if (
    selectedProject &&
    (selectedProject.available === false || workspace !== selectedProject.path)
  ) {
    setMessage('プロジェクトとフォルダの組み合わせを確認してください。', 'error');
    return;
  }
  if (!workspace.startsWith('/')) {
    setMessage('作業するフォルダの絶対パスを入力してください。', 'error');
    ui.workspace.focus();
    return;
  }
  if (setup && !clean($('project-purpose').value)) {
    setMessage('新規プロジェクトの目的を入力してください。', 'error');
    $('project-purpose').focus();
    return;
  }
  if (state.runtime && state.runtime.available === false) {
    setMessage('実行環境が利用できません。接続状態を確認してください。', 'error');
    return;
  }
  const payload = requestPayload();
  if (payload.kind === 'question' && !state.capabilities?.questions) {
    setMessage('質問を使うにはOfficeの更新・接続を確認してください。', 'error');
    return;
  }
  if (
    (payload.modelSelection ||
      /[^\s。]{1,30}は\s*(?:GPT|Claude|[a-z][a-z0-9._-]+)/i.test(payload.instruction)) &&
    !state.capabilities?.modelSelection
  ) {
    setMessage('モデル指定を使うにはAgent Officeを更新して再起動してください。', 'error');
    return;
  }
  if (payload.instruction.length > 20000) {
    setMessage('依頼文が20,000文字を超えています。入力を短くしてください。', 'error');
    return;
  }
  try {
    normalizeSelection(
      payload.modelSelection,
      payload.kind === 'question' ? '' : payload.instruction,
    );
  } catch (error) {
    setMessage(error.message, 'error');
    return;
  }
  if (approvedRequest !== JSON.stringify(payload)) {
    showRequestReview(payload);
    return;
  }
  approvedRequest = null;
  submitting = true;
  lockForm(ui.form, true);
  ui.submit.firstElementChild.textContent = '依頼を届けています…';
  setMessage('チームに依頼を届けています。');
  try {
    const result = await mutate(
      payload.kind === 'question' ? '/api/questions' : '/api/runs',
      'POST',
      payload,
    );
    const created = result.run || result;
    if (created?.id) {
      showingCurrentTeam = false;
      selectedRunId = created.id;
    }
    ui.instruction.value = '';
    $('quick-text').value = '';
    clearCandidate();
    if (setup) {
      $('project-purpose').value = '';
      $('project-undecided-tech').value = '';
    }
    attachmentDrafts.task.length = 0;
    renderAttachmentDraft('task');
    for (const id of ['task-outcome', 'task-done', 'task-scope']) $(id).value = '';
    $('request-review').hidden = true;
    setMessage('依頼を受け付けました。進み具合を確認しています。', 'success');
    await loadState();
    experience?.navigate('office');
    if (payload.kind !== 'question')
      document.querySelector('.office-section').scrollIntoView({ block: 'start' });
  } catch (error) {
    setMessage(error.message || '依頼を送れませんでした。', 'error');
  } finally {
    submitting = false;
    lockForm(ui.form, false);
    ui.submit.firstElementChild.textContent = '依頼前の確認へ';
  }
});
ui.cancel.addEventListener('click', async () => {
  const run = selectedRun();
  if (!run || stoppingRuns.has(run.id)) return;
  stoppingRuns.add(run.id);
  render();
  try {
    await mutate(`/api/runs/${encodeURIComponent(run.id)}/cancel`, 'POST');
    setMessage('中止を受け付けました。', 'success');
    await loadState();
  } catch (error) {
    stoppingRuns.delete(run.id);
    render();
    setMessage(error.message || '中止できませんでした。', 'error');
  }
});

function canContinue(run) {
  return (
    !state.storageError &&
    connected &&
    state.runtime?.available !== false &&
    state.capabilities?.continuation === true &&
    !followupSubmitting &&
    !!run &&
    !deskTarget(run, runs()).answered &&
    !continuationBlocked(state, run)
  );
}

function renderFollowup() {
  const run = selectedRun();
  const supported = state.capabilities?.continuation === true;
  const button = $('open-followup');
  if (followupSourceId && followupSourceId !== run?.id) $('followup-form').hidden = true;
  button.hidden = !run || !!run.archived;
  button.disabled = !canContinue(run);
  $('followup-note').textContent = !run
    ? ''
    : run.archived
      ? 'アーカイブした依頼の記録です。'
      : !supported
        ? '引き継ぎ機能はアプリ更新後に利用できます。'
        : continuationBlocked(state, run)
          ? '実行中の依頼と重なるため、終了後に続きを依頼できます。'
          : '新しい依頼フォームと違い、前の要件と成果を覚えた状態で続けられます。';
  const source = runs().find((item) => item.id === followupSourceId);
  $('submit-followup').disabled = !canContinue(source);
  $('submit-followup').textContent = followupSubmitting
    ? '引き継いでいます…'
    : '送信内容を確認する';
  $('close-followup').disabled = followupSubmitting;
  $('followup-instruction').disabled = followupSubmitting;
  if (source) {
    const question = source.escalation?.status === 'awaiting_user' && questionText(source);
    $('followup-form').querySelector('h3').textContent = question
      ? runProjectLabel(source)
      : '前の内容を引き継いで依頼';
    $('followup-source').textContent = question
      ? question
      : `引き継ぎ元：${source.instruction}\n対象：${source.workspace}`;
    document.querySelector('label[for="followup-instruction"]').textContent = question
      ? progress(source) === '受付への確認依頼'
        ? '確認結果（任意）'
        : '確認への回答'
      : '修正・追加したいこと';
    $('followup-instruction').placeholder = question
      ? '上の質問への回答を入力してください'
      : '例　前回指摘された入力エラーを修正し、スマホ表示も確認してください。';
  }
  $('followup-inherited').textContent = source?.attachments?.length
    ? `引き継ぐ添付：${source.attachments.map(attachmentLabel).join(' ／ ')}`
    : '引き継ぐ添付：なし';
}
function openFollowup(inline) {
  if ($('open-followup').disabled) return;
  if (inline) $('consultation-reply').append($('followup-form'));
  else {
    $('followup-note').after($('followup-form'));
    experience.navigate('work');
  }
  const run = selectedRun();
  if (!run) return;
  if (followupSourceId) followupDrafts.set(followupSourceId, $('followup-instruction').value);
  if (followupSourceId)
    followupAttachmentDrafts.set(followupSourceId, [...attachmentDrafts.followup]);
  approvedFollowup = null;
  $('followup-review')?.remove();
  followupSourceId = run.id;
  $('followup-instruction').value = followupDrafts.get(run.id) || '';
  attachmentDrafts.followup = [...(followupAttachmentDrafts.get(run.id) || [])];
  renderAttachmentDraft('followup');
  $('followup-form').hidden = false;
  $('followup-message').textContent = '';
  renderFollowup();
  if (inline) $('followup-form').scrollIntoView({ block: 'start' });
  $('followup-instruction').focus();
}
$('close-followup').addEventListener('click', () => {
  $('followup-form').hidden = true;
});
let approvedFollowup = null;
$('followup-instruction').addEventListener('input', () => {
  approvedFollowup = null;
  $('followup-review')?.remove();
});
$('followup-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (followupSubmitting || $('submit-followup').disabled) return;
  if (attachmentLoading.followup) {
    $('followup-message').textContent = '添付の読み込みが終わるまでお待ちください。';
    return;
  }
  const instruction = clean($('followup-instruction').value);
  if (
    /[^\s。]{1,30}は\s*(?:GPT|Claude|[a-z][a-z0-9._-]+)/i.test(instruction) &&
    !state.capabilities?.modelSelection
  ) {
    $('followup-message').textContent =
      'モデル指定を使うにはAgent Officeを更新して再起動してください。';
    return;
  }
  if (!instruction) return;
  let followupSelection;
  try {
    followupSelection = normalizeSelection(
      undefined,
      runs().find((item) => item.id === followupSourceId)?.kind === 'question' ? '' : instruction,
    );
  } catch (error) {
    $('followup-message').textContent = error.message;
    return;
  }
  const sourceId = followupSourceId;
  const sourceRun = runs().find((item) => item.id === sourceId);
  if (!sourceRun) return;
  const target = deskTarget(sourceRun, runs());
  const fingerprint = JSON.stringify({
    target,
    sourceId,
    instruction,

    attachments: uploadPayload('followup'),
  });
  if (approvedFollowup !== fingerprint) {
    $('followup-review')?.remove();
    const source = runs().find((item) => item.id === sourceId);
    const review = text('section', null, 'request-review');
    review.id = 'followup-review';
    const question = source?.escalation?.status === 'awaiting_user' && questionText(source);
    review.append(text('h3', '送信前の確認'), text('strong', runProjectLabel(source)));
    if (question) review.append(text('h4', '届いた質問'), text('p', question));
    review.append(
      text('h4', question ? 'あなたの回答' : '今回の修正・追加'),
      text('p', instruction, 'review-text'),
      text('h4', '元の入力'),
      text('p', source?.rootInstruction || source?.instruction),
      text(
        'p',
        `指揮官の起動指定：${followupSelection.commander?.model || 'GPT-6.3 Astra 固定'}${followupSelection.commander?.effort ? ` / ${followupSelection.commander.effort}` : ''}`,
      ),
      text('h4', '引き継ぐ対象'),
      text('p', source?.workspace),
      text('h4', '添付'),
      text(
        'p',
        [
          ...(source?.attachments || []).map(attachmentLabel),
          ...attachmentDrafts.followup.map(attachmentLabel),
        ].join('\n') || 'なし',
      ),
      text(
        'p',
        source?.kind === 'question'
          ? '指揮官が前回の回答を引き継ぎ、読み取りで回答します。'
          : '元の完了条件・担当成果・指摘を引き継ぎ、新しい依頼として開始します。参加担当は指揮官が改めて選びます。',
      ),
    );
    const confirm = text('button', '確認して続きを依頼する', 'primary-button');
    confirm.type = 'button';
    confirm.addEventListener('click', () => {
      approvedFollowup = fingerprint;
      $('followup-form').requestSubmit();
    });
    review.append(confirm);
    $('followup-form').append(review);
    review.scrollIntoView({ block: 'start' });
    return;
  }
  approvedFollowup = null;
  followupSubmitting = true;
  const pendingKey = 'office.followup.' + sourceId;
  lockForm($('followup-form'), true);
  renderFollowup();
  try {
    const followupUrl =
      runs().find((run) => run.id === sourceId)?.kind === 'question'
        ? '/api/questions'
        : '/api/runs';
    const pending = localStorage.getItem(pendingKey);
    const requestId = pending || crypto.randomUUID();
    localStorage.setItem(pendingKey, requestId);
    const result = pending
      ? await mutate('/api/desk/receipt', 'POST', { requestId })
      : await mutate(followupUrl, 'POST', {
          requestId,
          target,
          instruction,
          continueFromRunId: sourceId,
          attachments: uploadPayload('followup'),
        });
    localStorage.removeItem(pendingKey);
    if (!result.id) throw Error('前回分は未受付です。もう一度内容を確認してください。');
    showingCurrentTeam = false;
    selectedRunId = result.id;
    followupDrafts.delete(sourceId);
    followupAttachmentDrafts.delete(sourceId);
    $('followup-instruction').value = '';

    attachmentDrafts.followup.length = 0;
    renderAttachmentDraft('followup');
    $('followup-form').hidden = true;
    followupSourceId = null;
    await loadState();
  } catch (error) {
    let message = error.message || '引き継ぎに失敗しました。';
    const requestId = localStorage.getItem(pendingKey);
    if (requestId) {
      try {
        const receipt = await mutate('/api/desk/receipt', 'POST', { requestId });
        localStorage.removeItem(pendingKey);
        if (receipt.id) {
          message = '受付済みです。実行 ' + receipt.id;
          followupDrafts.delete(sourceId);
          $('followup-instruction').value = '';
          await loadState();
        }
      } catch {
        message += '　受付状況が不明です。次の確認では受付結果だけを照合します。';
      }
    }
    $('followup-review')?.remove();
    $('followup-message').textContent = message;
  } finally {
    followupSubmitting = false;
    lockForm($('followup-form'), false);
    renderFollowup();
  }
});

const renderHandoffs = mountHandoffs($('handoffs'), {
  role,
  avatars,
  selectTask: (id) => experience?.selectTalkTask(id),
});
const refreshSuggestions = mountSuggestions(mutate);
const board = mountProjectBoard({
  mutate,
  state: () => state,
  connected: () => connected,
  stopping: stoppingRuns,
  openTask(task) {
    if (!runs().some((r) => r.id === task.runId)) return;
    showingCurrentTeam = false;
    selectedRunId = task.runId;
    selectedRoleId = task.roleId || 'commander';
    render();
    experience.navigate('work');
    if (task.taskId)
      requestAnimationFrame(() => {
        const card = [...ui.detail.querySelectorAll('[data-task-id]')].find(
          (el) => el.dataset.taskId === task.taskId,
        );
        card?.scrollIntoView({ block: 'center' });
        card?.querySelector('summary')?.focus({ preventScroll: true });
      });
  },
});
const flow = mountFlow({
  projects: () => projects,
  stopping: stoppingRuns,
  selected: selectedRun,
  state: () => state,
  connected: () => connected,
  open: (target, runId) => petLinks.open({ target, runId }),
});
const machines = mountMachines(mutate, flow.machines);
const refreshExpedition = mountExpedition({
  mutate,
  busy: () => !!(state.activeRunId || state.reviewQueue?.running || state.reviewQueue?.attention),
  draft(item) {
    ui.taskKind.value = 'ordinary';
    ui.taskKind.dispatchEvent(new Event('change', { bubbles: true }));
    ui.instruction.value = item.title;
    ui.instruction.dispatchEvent(new Event('input', { bubbles: true }));
    draftCandidate = item;
    $('candidate-draft').hidden = false;
    $('candidate-draft').replaceChildren(
      text('strong', '探検隊の採用候補：' + item.title),
      text('p', item.file + ' · ' + item.line + '行。対象と依頼文を確認して開始してください。'),
    );
    const detach = text('button', '候補との関連を外す', 'text-button');
    detach.type = 'button';
    detach.onclick = clearCandidate;
    $('candidate-draft').append(detach);
    experience.navigate('new-task');
  },
  openRun(id) {
    if (!runs().some((item) => item.id === id)) {
      $('expedition-message').textContent =
        '開始済みの依頼ID：' + id + '（最近の依頼の表示範囲外）';
      return;
    }
    showingCurrentTeam = false;
    selectedRunId = id;
    render();
    experience.navigate('work');
  },
});
function clearCandidate() {
  draftCandidate = null;
  approvedRequest = null;
  $('candidate-draft').hidden = true;
  $('request-review').hidden = true;
}
function syncQuickTarget() {
  updateQuestionRefs();
  const quick = $('quick-project');
  if (quick.innerHTML !== ui.project.innerHTML) quick.innerHTML = ui.project.innerHTML;
  quick.value = ui.project.value;
  $('quick-workspace').readOnly = ui.workspace.readOnly;
  if ($('quick-workspace').value !== ui.workspace.value)
    $('quick-workspace').value = ui.workspace.value;
}
$('quick-kind').addEventListener('change', () => {
  ui.taskKind.value = $('quick-kind').value;
  ui.taskKind.dispatchEvent(new Event('change', { bubbles: true }));
});
$('quick-project').addEventListener('change', () => {
  ui.project.value = $('quick-project').value;
  ui.project.dispatchEvent(new Event('change', { bubbles: true }));
});
$('quick-workspace').addEventListener('input', () => {
  ui.workspace.value = $('quick-workspace').value;
  ui.workspace.dispatchEvent(new Event('input', { bubbles: true }));
});
ui.workspace.addEventListener('input', syncQuickTarget);
$('quick-text').addEventListener('input', () => {
  ui.instruction.value = $('quick-text').value;
  ui.instruction.dispatchEvent(new Event('input', { bubbles: true }));
});
ui.instruction.addEventListener('input', () => {
  $('quick-text').value = ui.instruction.value;
});
$('quick-form').addEventListener('submit', (event) => {
  event.preventDefault();
  clearCandidate();
  ui.taskKind.value = $('quick-kind').value;
  ui.taskKind.dispatchEvent(new Event('change', { bubbles: true }));
  experience.navigate('new-task');
  ui.form.requestSubmit();
});
document.documentElement.toggleAttribute('data-paused', document.hidden);
document.addEventListener('visibilitychange', () => {
  document.documentElement.toggleAttribute('data-paused', document.hidden);
  if (!document.hidden) {
    render();
    void loadState();
    void refreshExpedition();
    void refreshSuggestions();
  }
});
const openConfirmations = mountSettings({
  mutate,
  onSaved: async () => {
    showingCurrentTeam = true;
    await loadState();
  },
});
experience = createExperience({
  pageChanged(page) {
    board.show(page);
    flow.show(page);
    machines.setVisible(page === 'office' || page === 'flow');
    if (page === 'expedition') void refreshExpedition();
    if (page === 'handoffs') renderHandoffs(selectedRun(), connected);
    if (page === 'office') void refreshSuggestions();
  },
  run: selectedRun,
  answered: (run) => deskTarget(run, runs()).answered,
  roles: () => roleOrder.map(role),
  role,
  status: statusText,
  connected: () => connected && state.runtime?.available !== false,
  stopping: () =>
    stoppingRuns.has(selectedRun()?.id) && ['running', 'queued'].includes(selectedRun()?.status),
  agentStatus,
  agentMessage,
  workflow: () => workflowView(selectedRun(), connected && state.runtime?.available !== false),
  mutate,
  refresh: loadState,
  canContinue: () => canContinue(selectedRun()),
  followup: () => {
    experience.navigate('work');
    $('open-followup').click();
    $('followup-form').scrollIntoView({ block: 'start' });
  },
});
$('open-followup').addEventListener('click', () => openFollowup(false));
const petLinks = petNavigation({
  automation: openConfirmations,
  navigate: (page) => experience.navigate(page),
  select(id) {
    if (!runs().some((run) => run.id === id)) return false;
    showingCurrentTeam = false;
    selectedRunId = id;
    selectedRoleId =
      roleOrder.find((key) => agentStatus(selectedRun(), key) === 'working') || 'commander';
    render();
    return true;
  },
  refresh: loadState,
  focus: () => ui.instruction.focus(),
  settings: () => document.querySelector('.settings-dialog'),
  unavailable: () =>
    window.alert('対象の依頼を読み込めませんでした。接続と履歴を確認してください。'),
});
const refreshTimes = mountTimes({ mutate, text });
void refreshTimes();
window.addEventListener('focus', () => void refreshTimes());
window.addEventListener('office-pet', (event) => {
  if (event.detail?.target === 'times') void refreshTimes(true);
  else petLinks.open(event.detail);
});
document.addEventListener(
  'click',
  (event) => {
    if (!event.target.closest('.settings-dialog')) petLinks.cancel();
  },
  true,
);
window.addEventListener('hashchange', petLinks.cancel);
updateMotionSetting();
render();
loadProjects();
loadState();
window.setInterval(() => {
  if (document.hidden) return;
  void loadState();
  void refreshExpedition();
  void refreshTimes();
}, 2000);
