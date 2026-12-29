const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { readFileSync, writeFileSync } = require('node:fs');

const os = require('node:os');
function memoryInfo(app) {
  const total = os.totalmem(),
    free = os.freemem();
  let office = null;
  try {
    const metrics = app.getAppMetrics();
    if (metrics.length && metrics.every((m) => Number.isFinite(m.memory?.workingSetSize)))
      office = Math.round(metrics.reduce((sum, m) => sum + m.memory.workingSetSize, 0) / 1024);
  } catch {
    /* The desktop can still show system memory. */
  }
  return { total: total / 2 ** 30, used: (total - free) / 2 ** 30, office };
}
function projectState({ runs = [], roles = [] }) {
  // Match the UI history order in public/main.js runs().
  const ordered = [...runs].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const current =
    ordered.find((r) => r.status === 'running') ??
    ordered.find((r) => r.status === 'queued') ??
    ordered[0];
  const roster = roles.map(({ id, name, title }) => ({ id, name, title }));
  if (!current) return { run: null, roster };
  const { id, status, stage } = current;
  const parallel = ordered.filter((r) => r.status === 'running');
  const active = parallel.length > 1 ? parallel : [current];
  const tasks = active.flatMap((r) => r.tasks || []);
  const agents = { ...current.agents };
  for (const run of active)
    for (const [key, agent] of Object.entries(run.agents || {})) {
      if (agent.assigned || agent.assignment) agents[key] = agent;
    }
  const names = new Map([...roles, ...(current.roles || [])].map((role) => [role.id, role]));
  return {
    roster,
    run: {
      id,
      status,
      stage,
      ...(active.length > 1 ? { parallelCount: active.length } : {}),
      tasks: tasks.map(({ roleId, status }) => ({ roleId, status })),
      agents: Object.fromEntries(
        Object.keys(agents).map((key) => {
          const { name = key, title = '' } = names.get(key) || agents[key];
          return [
            key,
            {
              name,
              title,
              ...(agents[key]?.assigned === true || agents[key]?.assignment
                ? { assigned: true }
                : {}),
            },
          ];
        }),
      ),
    },
  };
}

function relativePositions(bounds, point, office) {
  const relative = ({ x, y }) => ({ x: x - bounds.x, y: y - bounds.y });
  return {
    pointer: relative(point),
    office: office ? { ...relative(office), width: office.width, height: office.height } : null,
  };
}

function recoverRenderer(contents, reset, exhausted) {
  let retries = 0;
  contents.on('render-process-gone', () => {
    reset();
    if (++retries > 2) return exhausted();
    setTimeout(() => {
      if (!contents.isDestroyed() && contents.isCrashed()) contents.reload();
    }, 500 * retries);
  });
}

function createCompanions({
  origin,
  office,
  open,
  refresh,
  registerAppearance,
  closeDetails = () => {},
}) {
  const { app, BrowserWindow, ipcMain, screen, dialog } = require('electron');
  const preference = path.join(app.getPath('userData'), 'companions.json');
  const file = path.join(__dirname, 'pets.html');
  const url = pathToFileURL(file).href;
  let mode = 'counts';
  let enabled = true,
    displayId = null;
  let showMemory = false;
  try {
    const prefs = JSON.parse(readFileSync(preference, 'utf8'));
    if (prefs.mode === 'work') mode = 'work';
    enabled = prefs.enabled !== false;
    displayId = prefs.displayId ?? null;
    showMemory = prefs.showMemory === true;
  } catch {
    /* First launch uses the default. */
  }
  let win = null;
  let state = { run: null, roster: [], online: false };
  let ready = false;
  let activeRuns = [];
  function positions() {
    const visible = !office.isDestroyed() && office.isVisible() && !office.isMinimized();
    return relativePositions(
      win.getContentBounds(),
      screen.getCursorScreenPoint(),
      visible ? office.getBounds() : null,
    );
  }
  function sendState(drop) {
    if (ready) {
      const { confirmProject, ...view } = state;
      const visible =
        mode === 'work'
          ? view
          : {
              online: view.online,
              counts: view.counts,
              run: null,
              roster: [{ id: 'commander', name: 'モカ', title: '指揮官' }],
              confirmations: view.confirmations,
            };
      win.webContents.send('pets:state', {
        ...visible,
        ...(showMemory && visible.online ? { memory: memoryInfo(app) } : {}),
        mode,
        ...positions(),
        drop,
      });
    }
  }
  function capture(active) {
    if (active) win.setIgnoreMouseEvents(false);
    else win.setIgnoreMouseEvents(true, { forward: true });
  }
  function listen(channel, count, handler) {
    ipcMain.on('pets:' + channel, (event, ...args) => {
      if (
        !win ||
        event.sender !== win.webContents ||
        !event.senderFrame ||
        event.senderFrame !== event.sender.mainFrame ||
        event.senderFrame.url !== url ||
        args.length !== count
      )
        return;
      handler(...args);
    });
  }
  listen('ready', 0, () => {
    ready = true;
    sendState();
  });
  listen('capture', 1, (value) => {
    if (typeof value === 'boolean') capture(value);
  });
  listen('open', 1, (target) => {
    if (target === 'times' && state.online && state.counts?.times) return open('times', null);
    if (target === 'ideas' && state.online && state.counts?.proposals) return open('ideas', null);
    if (target === 'list') return open('list', null);
    if (['new', 'work', 'office', 'expedition'].includes(target))
      open(target, state.run?.id ?? null);
  });
  listen('role', 1, (role) => {
    if (role === 'commander') return open('list', null);
    if (!state.roster.some((r) => r.id === role)) return;
    const matches = activeRuns.filter(
      (r) => r.tasks?.some((t) => t.roleId === role) || r.agents?.[role]?.assigned,
    );
    if (matches.length === 1) open('work', matches[0].id);
    else open('list', role);
  });
  listen('review', 2, (id, kind) => {
    if (state.online && mode === 'work' && kind === 'active' && activeRuns.some((r) => r.id === id))
      return open('work', id);
    if (!state.online || !state.notices?.some((item) => item.id === id && item.kind === kind))
      return;
    open(kind === 'attention' || kind === 'failed' ? 'work' : kind, id);
  });
  listen('automation', 0, () => {
    if (state.online && state.confirmProject) open('automation', state.confirmProject);
  });
  listen('hide', 0, () => setEnabled(false));

  const display = () =>
    screen.getAllDisplays().find((d) => d.id === displayId) ?? screen.getPrimaryDisplay();
  const area = () => display().workArea;
  function savePreferences() {
    try {
      writeFileSync(preference, JSON.stringify({ enabled, displayId, mode, showMemory }));
    } catch (error) {
      dialog.showErrorBox('AI社員の表示設定を保存できませんでした', error.message);
    }
    refresh();
  }
  function moveTo(id, drop) {
    const target = screen.getAllDisplays().find((d) => d.id === id);
    if (!target) return;
    displayId = id;
    if (win) {
      win.setBounds(target.workArea);
      sendState(drop);
    }
    savePreferences();
  }
  listen('drop', 1, (role) => {
    if (role !== 'commander' && !state.roster.some((r) => r.id === role)) return;
    const point = screen.getCursorScreenPoint();
    const next = screen.getDisplayNearestPoint(point);
    if (next.id !== display().id)
      moveTo(next.id, { role, ...relativePositions(next.workArea, point).pointer });
  });
  for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) {
    screen.on(event, () => {
      if (win) {
        win.setBounds(area());
        sendState();
      }
      refresh();
    });
  }

  function show() {
    const overlay = (win = new BrowserWindow({
      ...area(),
      show: false,
      transparent: true,
      frame: false,
      alwaysOnTop: true,
      focusable: false,
      hasShadow: false,
      resizable: false,
      movable: false,
      skipTaskbar: true,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webviewTag: false,
        preload: path.join(__dirname, 'companions-preload.cjs'),
      },
    }));
    capture(false);
    const contents = overlay.webContents;
    registerAppearance(contents, (target) => target === url);
    for (const event of ['will-navigate', 'will-frame-navigate', 'will-redirect'])
      contents.on(event, (e) => e.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    function reset() {
      ready = false;
      capture(false);
    }
    contents.on('did-start-loading', reset);
    recoverRenderer(contents, reset, () => overlay.destroy());
    contents.on('did-finish-load', () => overlay.showInactive());
    let previous;
    const movement = setInterval(() => {
      if (!ready) return;
      const data = positions();
      const key = JSON.stringify(data);
      if (key !== previous) contents.send('pets:move', data);
      previous = key;
    }, 50);
    let timer;
    async function poll() {
      try {
        const response = await fetch(origin + '/api/state?view=companions&mode=' + mode, {
          redirect: 'error',
          signal: AbortSignal.timeout(3000),
        });
        if (!response.ok) throw new Error('offline');
        const raw = await response.json();
        if (win !== overlay) return;
        activeRuns = raw.runs.filter((r) => r.status === 'running');
        state = {
          ...projectState(raw),
          items: raw.items || [],
          counts: raw.counts,
          exploring: raw.exploring === true,
          online: true,
          since: Date.parse(raw.runs?.[0]?.createdAt) || 0,
          confirmations: Number(raw.confirmations) || 0,
          confirmProject: raw.confirmProject,
          notices: (raw.notices || [])
            .filter(
              (n) =>
                typeof n.id === 'string' &&
                ['consultation', 'attention', 'results', 'failed'].includes(n.kind),
            )
            .map(
              ({ id, kind, at, generation, projectLabel, requestLabel, progress, from, hint }) => ({
                from,
                hint,
                projectLabel,
                requestLabel,
                progress,
                id,
                kind,
                at,
                generation: Number.isSafeInteger(generation) ? generation : 0,
              }),
            ),
        };
      } catch {
        if (win !== overlay) return;
        state = { ...state, online: false };
      }
      sendState();
      timer = setTimeout(poll, 3000);
    }
    overlay.once('closed', () => {
      clearTimeout(timer);
      clearInterval(movement);
      ready = false;
      win = null;
      enabled = false;
      refresh();
    });
    void poll();
    overlay.loadFile(file).catch(() => {
      if (!overlay.isDestroyed()) overlay.destroy();
    });
  }

  function setEnabled(value) {
    if (!value) {
      closeDetails();
      state = { run: null, roster: [], online: false };
      activeRuns = [];
    }
    enabled = value;
    if (enabled && !win) show();
    if (!enabled && win) win.destroy();
    savePreferences();
  }
  if (enabled) show();
  return {
    get enabled() {
      return enabled;
    },
    get mode() {
      return enabled ? mode : 'hidden';
    },
    get showMemory() {
      return showMemory;
    },
    setShowMemory(value) {
      showMemory = value === true;
      savePreferences();
      sendState();
    },
    setMode(value) {
      if (value === 'hidden') return setEnabled(false);
      if (!['counts', 'work'].includes(value)) return;
      closeDetails();
      mode = value;
      setEnabled(true);
      sendState();
    },
    setEnabled,
    moveTo,
    get displayId() {
      return display().id;
    },
  };
}
module.exports = { createCompanions, projectState, relativePositions, recoverRenderer };
