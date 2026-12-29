import { petNavigation } from '../public/pet-navigation.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { pathToFileURL } from 'node:url';
import { projectState, relativePositions, recoverRenderer } from '../desktop/companions.cjs';
import { companionSnapshot } from '../lib/companion-snapshot.mjs';

const roles = [{ id: 'pg', name: 'ピコ', title: '実装', prompt: 'secret' }];
const run = {
  id: '1',
  status: 'running',
  stage: 'pg',
  createdAt: '2026-01-01',
  instruction: 'secret',
  roles: [{ ...roles[0], name: '当時の名前' }],
  agents: { pg: { output: 'secret' } },
  tasks: [{ roleId: 'pg', status: 'running', instruction: 'secret' }],
};
test('running precedes queued and newest, only public fields survive', () => {
  const newer = { ...run, id: '2', createdAt: '2026-02-01', status: 'queued' };
  assert.deepEqual(projectState({ runs: [newer, run], roles }), {
    roster: [{ id: 'pg', name: 'ピコ', title: '実装' }],
    run: {
      id: '1',
      status: 'running',
      stage: 'pg',
      agents: { pg: { name: '当時の名前', title: '実装' } },
      tasks: [{ roleId: 'pg', status: 'running' }],
    },
  });
  assert.equal(projectState({ runs: [{ ...run, status: 'done' }, newer] }).run.id, '2');
  assert.equal(
    projectState({ runs: [run, newer].map((r) => ({ ...r, status: 'done' })) }).run.id,
    '2',
  );
  assert.equal(projectState({}).run, null);
});
test('relative pointer and window include negative offsets and hidden office', () => {
  const bounds = { x: -500, y: 25 };
  const point = { x: -480, y: 30 };
  assert.deepEqual(relativePositions(bounds, point, { x: -520, y: 50, width: 120, height: 60 }), {
    pointer: { x: 20, y: 5 },
    office: { x: -20, y: 25, width: 120, height: 60 },
  });
  assert.equal(relativePositions(bounds, point, null).office, null);
});
test('renderer recovery stops after two retries', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const contents = new EventEmitter();
  contents.isDestroyed = () => false;
  contents.isCrashed = () => true;
  contents.reload = t.mock.fn();
  const exhausted = t.mock.fn();
  recoverRenderer(contents, () => {}, exhausted);
  for (let n = 0; n < 3; n++) {
    contents.emit('render-process-gone');
    t.mock.timers.tick(2000);
  }
  assert.equal(contents.reload.mock.callCount(), 2);
  assert.equal(exhausted.mock.callCount(), 1);
});

function simulate(file, electron, globals = {}) {
  const require = createRequire(import.meta.url);
  const module = { exports: {} };
  runInNewContext(readFileSync(new URL('../desktop/' + file, import.meta.url), 'utf8'), {
    module,
    __dirname: '/desktop',
    require: (id) => (id === 'electron' ? electron : id === 'node:fs' ? globals.fs : require(id)),
    ...globals,
  });
  return module.exports;
}
test('consultation alerts survive polling gaps, reloads, and memory display changes', () => {
  const issue = { id: 'A', status: 'needs_attention', escalation: { status: 'awaiting_user' } };
  const storage = new Map();
  const opened = [];
  function render() {
    let update, changeAppearance;
    const elements = {};
    const element = () => ({
      hidden: true,
      style: { setProperty() {} },
      classList: { toggle() {}, contains() {}, remove() {} },
      append(...children) {
        this.children = [...(this.children || []), ...children];
      },
      prepend(child) {
        this.children.unshift(child);
      },
      replaceChildren(...children) {
        this.children = children;
      },
      querySelector: element,
      querySelectorAll: () => [],
      setAttribute() {},
    });
    simulate('pets.js', null, {
      window: {
        addEventListener() {},
        pets: {
          onState(fn) {
            update = fn;
          },
          onMove() {},
          onAppearance(fn) {
            changeAppearance = fn;
          },
          open: (...args) => opened.push(args),
          review: (...args) => opened.push(args),
        },
      },
      document: {
        documentElement: { dataset: {} },
        addEventListener() {},
        createElement: element,
        querySelector: element,
        getElementById: (id) => (elements[id] ??= element()),
      },
      innerWidth: 1200,
      innerHeight: 800,
      setInterval() {},
      setTimeout() {},
      clearTimeout() {},
      matchMedia: () => ({ matches: true }),
      localStorage: { getItem: (k) => storage.get(k), setItem: (k, v) => storage.set(k, v) },
    });
    return {
      elements,
      changeAppearance,
      show(runs, waiting, visible, display = {}) {
        const snapshot = companionSnapshot({ runs, roles });
        assert.equal(snapshot.counts.waiting, waiting);
        update({ ...snapshot, ...projectState(snapshot), mode: 'work', online: true, ...display });
        assert.equal(elements['review-card'].hidden, !visible);
      },
    };
  }
  let view = render();
  view.show([issue], 1, true);
  const counts = view.elements.counts;
  const countText = counts.textContent;
  view.changeAppearance('engineer');
  assert.match(counts.children[0].textContent, /作業状況/);
  assert.equal(view.elements['review-card'].hidden, false);
  view.changeAppearance('office');
  assert.equal(counts.textContent, countText);
  for (const mode of ['counts', 'work']) {
    const { counts: pending } = companionSnapshot({
      runs: [issue],
      roles,
      storageError: { code: 'ENOSPC', message: 'secret' },
    });
    view.show([issue], 1, true, { mode, counts: pending });
    assert.match(counts.textContent, /容量不足で保存待ち/);
    assert.doesNotMatch(JSON.stringify(pending), /secret|ENOSPC/);
    view.show([issue], 1, true, { mode, memory: { used: 8, total: 16, office: 512 } });
    assert.equal(counts.textContent, countText + '\nMac 約 8.0 / 16.0 GiB   ·   Office 512 MiB');
    assert.match(counts.title, /Mac .*Office /s);
    view.show([issue], 1, true, { mode });
    assert.equal(counts.textContent, countText);
    assert.equal(counts.title, '履歴と質問を開く');
  }
  view.elements.read.onclick();
  view.changeAppearance('engineer');
  view.show([issue], 1, false);
  assert.equal(view.elements['review-card'].hidden, true);
  view.changeAppearance('office');
  const child = { id: 'B', continueFromRunId: 'A', status: 'running' };
  view.show([child, issue], 0, false);
  child.status = 'cancelled';
  view.show([issue, child], 1, true);
  view.elements.read.onclick();
  view = render();
  view.show([child, issue], 1, false);
  const second = { ...child, id: 'C' };
  view.show([second, issue, child], 1, true);
  assert.deepEqual(opened, []);
  view.elements.review.onclick();
  assert.deepEqual(opened, [['A', 'consultation']]);
  view.show([], 0, false, {
    mode: 'counts',
    counts: { active: 0, waiting: 0, results: 0, proposals: 2 },
  });
  view.changeAppearance('engineer');
  assert.equal(view.elements.counts.children[0].textContent, 'AGENT OFFICE  /  件数のみ');
  assert.equal(view.elements.counts.children.length, 2);
  view.changeAppearance('office');
  assert.equal(view.elements.ideas.hidden, false);
  assert.equal(view.elements.ideas.textContent, 'モカの提案　2件');
  view.elements.ideas.onclick();
  assert.deepEqual(opened.at(-1), ['ideas']);
  view.show([], 0, false);
  assert.equal(view.elements.ideas.hidden, true);
});

test('sandbox bridge sends only permitted commands and removes listeners', async () => {
  const ipcRenderer = new EventEmitter();
  const sent = [];
  ipcRenderer.send = (...args) => sent.push(args);
  let pets;
  simulate('companions-preload.cjs', {
    ipcRenderer,
    contextBridge: {
      exposeInMainWorld(key, api) {
        assert.equal(key, 'pets');
        pets = api;
      },
    },
  });
  assert.deepEqual(Object.keys(pets).sort(), [
    'automation',
    'capture',
    'drop',
    'hide',
    'onAppearance',
    'onMove',
    'onState',
    'open',
    'review',
    'setAppearance',
  ]);
  let initial;
  const received = [];
  ipcRenderer.invoke = (key, value) => {
    if (key === 'appearance:read')
      return new Promise((resolve) => {
        initial = resolve;
      });
    assert.equal(key, 'appearance:set');
    assert.equal(value, 'engineer');
    ipcRenderer.emit('appearance:changed', {}, value);
  };
  const stop = pets.onAppearance((v) => received.push(v));
  await pets.setAppearance('engineer');
  initial('office');
  await new Promise((resolve) => setImmediate(resolve));
  stop();
  ipcRenderer.emit('appearance:changed', {}, 'office');
  assert.deepEqual(received, ['engineer']);
  const values = [];
  const off = pets.onState((data) => values.push(data));
  ipcRenderer.emit('pets:state', {}, 1);
  off();
  ipcRenderer.emit('pets:state', {}, 2);
  assert.deepEqual(values, [1]);
  pets.capture(1);
  pets.capture(true);
  pets.open('invalid');
  pets.open('work', 'pg');
  pets.open('new');
  pets.open('expedition');
  pets.review('1', 'attention');
  pets.automation();
  pets.drop('pg');
  pets.hide();
  assert.deepEqual(sent, [
    ['pets:ready'],
    ['pets:capture', true],
    ['pets:role', 'pg'],
    ['pets:open', 'new'],
    ['pets:open', 'expedition'],
    ['pets:review', '1', 'attention'],
    ['pets:automation'],
    ['pets:drop', 'pg'],
    ['pets:hide'],
  ]);
});
test('overlay checks sender, restores pass-through, and persists display preferences', async () => {
  let win, saved;
  const ipcMain = new EventEmitter();
  const screen = new EventEmitter();
  let y = 25;
  screen.getPrimaryDisplay = () => ({ id: 1, workArea: { x: 0, y, width: 900, height: 700 } });
  let external = null;
  screen.getAllDisplays = () => [screen.getPrimaryDisplay(), ...(external ? [external] : [])];
  screen.getDisplayNearestPoint = () => external ?? screen.getPrimaryDisplay();
  screen.getCursorScreenPoint = () => ({ x: 10, y: 30 });
  const sent = [],
    opened = [],
    ignored = [];
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      win = this;
      this.options = options;
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: { url: pathToFileURL('/desktop/pets.html').href },
        setWindowOpenHandler: (fn) => {
          this.popup = fn;
        },
        send: (channel, data) => sent.push([channel, data]),
      });
    }
    setBounds(area) {
      Object.assign(this.options, area);
    }
    getContentBounds() {
      return this.options;
    }
    setIgnoreMouseEvents(ignore, opts) {
      ignored.push([ignore, opts?.forward]);
    }
    async loadFile(file) {
      assert.equal(file, '/desktop/pets.html');
    }
    destroy() {
      this.emit('closed');
    }
  }
  const { createCompanions } = simulate(
    'companions.cjs',
    {
      BrowserWindow,
      screen,
      ipcMain,
      app: {
        getPath: () => '/fake',
        getAppMetrics: () => [{ memory: { workingSetSize: 512 * 1024 } }],
      },
    },
    {
      fs: {
        readFileSync: () => saved,
        writeFileSync: (_, value) => {
          saved = value;
        },
      },
      setInterval: () => 0,
      clearInterval() {},
      setTimeout: () => 0,
      clearTimeout() {},
      AbortSignal,
      fetch: async () => ({
        ok: true,
        json: async () => ({
          runs: [
            run,
            {
              ...run,
              id: '2',
              agents: { qa: { assigned: true } },
              tasks: [{ roleId: 'qa', status: 'working' }],
            },
          ],
          roles: [...roles, { id: 'qa', name: 'ユキ', title: 'QA' }],
          items: [{ runId: '1', projectLabel: '案件名', roleId: 'pg' }],
          counts: { active: 2, waiting: 1, proposals: 1 },
          confirmProject: 'secret',
          notices: [{ id: '1', kind: 'consultation', generation: 2 }],
        }),
      }),
    },
  );
  let menuRefreshes = 0;
  const start = () =>
    createCompanions({
      registerAppearance(contents, allowed) {
        assert.equal(contents, win.webContents);
        assert.equal(allowed(contents.mainFrame.url), true);
        assert.equal(allowed('file:///elsewhere.html'), false);
      },
      origin: 'http://127.0.0.1:4317',
      office: { isDestroyed: () => true },
      open: (...args) => opened.push(args),
      refresh: () => menuRefreshes++,
    });
  const api = start();
  await new Promise((resolve) => setImmediate(resolve));
  const main = readFileSync(new URL('../desktop/main.cjs', import.meta.url), 'utf8');
  const desktopMenu = () => {
    let menu;
    runInNewContext(
      main.slice(main.indexOf('function refreshTrayMenu'), main.indexOf('function createTray')) +
        '\nrefreshTrayMenu();',
      {
        tray: { setContextMenu: (items) => (menu = items) },
        Menu: { buildFromTemplate: (items) => items },
        companions: api,
        screen,
        origin: null,
        app: { isPackaged: false },
        process,
        showWindow() {},
        loginItemEnabled: () => false,
        toggleLoginItem() {},
      },
    );
    return menu.find(({ label }) => label === 'デスクトップの表示').submenu;
  };
  assert.equal(api.enabled, true);
  assert.equal(win.options.webPreferences.sandbox, true);
  assert.equal(win.popup().action, 'deny');
  const sender = win.webContents;
  const event = { sender, senderFrame: sender.mainFrame };
  ipcMain.emit('pets:ready', event);
  assert.equal(sent[0][1].pointer.y, 5);
  assert.equal(sent[0][1].online, true);
  assert.equal(api.mode, 'counts');
  assert.equal(sent[0][1].counts.waiting, 1);
  assert.equal(sent[0][1].items, undefined);
  assert.equal(sent[0][1].run, null);
  assert.equal(api.showMemory, false);
  assert.equal(sent[0][1].memory, undefined);
  for (const mode of ['counts', 'work']) {
    api.setMode(mode);
    const before = sent.at(-1)[1];
    const refreshes = menuRefreshes;
    const memoryItem = () => desktopMenu().find(({ label }) => label === 'メモリ使用量を表示');
    assert.equal(memoryItem().type, 'checkbox');
    assert.equal(memoryItem().checked, false);
    memoryItem().click({ checked: true });
    assert.equal(api.showMemory, true);
    assert.equal(memoryItem().checked, true);
    assert.equal(
      desktopMenu().filter(({ type, checked }) => type === 'radio' && checked).length,
      1,
    );
    assert.equal(menuRefreshes, refreshes + 1);
    assert.deepEqual(JSON.parse(saved), { enabled: true, displayId: null, mode, showMemory: true });
    const { memory, ...rest } = sent.at(-1)[1];
    assert.equal(memory.office, 512);
    assert.deepEqual(rest, { ...before });
    memoryItem().click({ checked: false });
    assert.equal(api.showMemory, false);
    assert.equal(memoryItem().checked, false);
    assert.equal(menuRefreshes, refreshes + 2);
    assert.equal(JSON.parse(saved).showMemory, false);
    assert.deepEqual({ ...sent.at(-1)[1] }, { ...before });
  }
  api.setMode('work');
  assert.equal(sent.at(-1)[1].items[0].projectLabel, '案件名');
  assert.equal(sent.at(-1)[1].notices[0].generation, 2);
  api.setMode('counts');
  assert.doesNotMatch(JSON.stringify(sent.at(-1)), /案件名/);
  api.setMode('work');
  assert.doesNotMatch(JSON.stringify(sent), /secret|historyIndex/);
  ipcMain.emit('pets:open', { ...event, sender: {} }, 'office');
  ipcMain.emit('pets:open', { sender, senderFrame: { ...sender.mainFrame } }, 'office');
  ipcMain.emit('pets:open', event, 'invalid');
  ipcMain.emit('pets:open', event, 'new', 1);
  ipcMain.emit('pets:role', event, 'qa');
  ipcMain.emit('pets:open', event, 'work');
  ipcMain.emit('pets:open', event, 'expedition');
  ipcMain.emit('pets:open', event, 'ideas');
  ipcMain.emit('pets:review', event, '1', 'results');
  ipcMain.emit('pets:review', event, '2', 'consultation');
  ipcMain.emit('pets:review', event, '1', 'consultation');
  ipcMain.emit('pets:automation', event);
  assert.deepEqual(opened, [
    ['work', '2'],
    ['work', '1'],
    ['expedition', '1'],
    ['ideas', null],
    ['consultation', '1'],
    ['automation', 'secret'],
  ]);
  for (const value of [1, true, false]) ipcMain.emit('pets:capture', event, value);
  assert.deepEqual(ignored, [
    [true, true],
    [false, undefined],
    [true, true],
  ]);
  ipcMain.emit('pets:capture', event, true);
  for (const change of ['display-added', 'display-removed', 'display-metrics-changed']) {
    y += 10;
    screen.emit(change);
    assert.equal(ignored.at(-1)[0], false);
    assert.equal(sent.at(-1)[1].pointer.y, 30 - y);
  }
  external = { id: 2, workArea: { x: -1920, y: -200, width: 1920, height: 1080 } };
  screen.getCursorScreenPoint = () => ({ x: -1600, y: 100 });
  ipcMain.emit('pets:drop', event, 'unknown');
  assert.equal(api.displayId, 1);
  ipcMain.emit('pets:drop', event, 'pg');
  assert.equal(api.displayId, 2);
  assert.equal(win.options.x, -1920);
  assert.deepEqual({ ...sent.at(-1)[1].drop }, { role: 'pg', x: 320, y: 300 });
  assert.equal(JSON.parse(saved).displayId, 2);
  const old = external;
  external = null;
  screen.emit('display-removed');
  assert.equal(win.options.x, 0);
  external = old;
  screen.emit('display-added');
  assert.equal(win.options.x, -1920);
  api.moveTo(1);
  assert.equal(win.options.x, 0);
  sender.emit('did-start-loading');
  assert.deepEqual(ignored.at(-1), [true, true]);
  ipcMain.emit('pets:hide', event);
  assert.equal(JSON.parse(saved).enabled, false);
  const destroyed = win;
  const messages = sent.length;
  api.setShowMemory(true);
  assert.equal(api.mode, 'hidden');
  assert.equal(win, destroyed);
  assert.equal(sent.length, messages);
  assert.deepEqual(JSON.parse(saved), {
    enabled: false,
    displayId: 1,
    mode: 'work',
    showMemory: true,
  });
  const restored = start();
  assert.equal(restored.mode, 'hidden');
  assert.equal(restored.showMemory, true);
  restored.setShowMemory(false);
  assert.equal(start().showMemory, false);
  saved = JSON.stringify({ enabled: false, displayId: 1, mode: 'work' });
  assert.equal(start().showMemory, false);
  saved = JSON.stringify({ ...JSON.parse(saved), showMemory: 'true' });
  assert.equal(start().showMemory, false);
});

function officePage(initialHash) {
  const source = readFileSync(new URL('../desktop/main.cjs', import.meta.url), 'utf8');
  const location = { hash: initialHash };
  const page = { settings: true, current: 'talk', draft: '書きかけ', selected: [] };
  const window = new EventTarget();
  const dialog = {
    addEventListener(event, callback) {
      if (event === 'close') page.afterClose = callback;
    },
    get open() {
      return page.settings;
    },
    close() {
      page.settings = false;
    },
  };
  const document = { querySelector: () => (page.settings ? dialog : null) };
  const context = {
    window,
    document,
    location,
    CustomEvent,
    setTimeout(fn, ms) {
      page.expire = fn;
      page.delay = ms;
      return fn;
    },
    clearTimeout(fn) {
      if (page.expire === fn) page.expire = null;
    },
  };
  const createLinks = runInNewContext('(' + petNavigation + ')', context);
  let ids = [];
  page.refreshes = 0;
  const links = createLinks({
    settings: () => dialog,
    select(id) {
      if (!ids.includes(id)) return false;
      page.selected.push(id);
      return true;
    },
    navigate(route) {
      page.current = route;
      location.hash = '#' + route;
    },
    focus() {
      if (page.current === 'new-task') page.focused = 'task-instruction';
    },
    unavailable() {
      page.notified = true;
    },
    refresh() {
      page.refreshes++;
    },
  });
  window.addEventListener('office-pet', (event) => links.open(event.detail));
  window.addEventListener('hashchange', links.cancel);
  page.poll = (next) => {
    ids = next;
    links.resume();
  };
  const navigate = runInNewContext(
    source.slice(
      source.indexOf('function navigateFromPets'),
      source.indexOf('function openFromPets'),
    ) + '\nnavigateFromPets',
    context,
  );
  page.open = (target, id) => {
    const before = location.hash;
    navigate(target, id);
    if (page.settings) {
      assert.equal(page.current, 'talk');
      dialog.close();
      page.afterClose();
    }
    if (location.hash !== before) window.dispatchEvent(new Event('hashchange'));
  };
  return page;
}

test('settings stay open until dismissed, then navigate even on unchanged hashes', () => {
  for (const target of ['new', 'office']) {
    const route = target === 'new' ? 'new-task' : 'office';
    for (const hash of ['#talk', '#' + route]) {
      const page = officePage(hash);
      page.open(target);
      assert.equal(page.settings, false);
      assert.equal(page.current, route);
      assert.equal(page.draft, '書きかけ');
      if (target === 'new') assert.equal(page.focused, 'task-instruction');
    }
  }
});

test('work waits for matching Office state and cancels pending selection on navigation', async () => {
  const page = officePage('#talk');
  page.open('work', 'B');
  await page.poll(['A']);
  assert.deepEqual(page.selected, []);
  assert.equal(page.current, 'talk');
  await page.poll(['A', 'B', 'C']);
  assert.equal(page.current, 'work');
  assert.deepEqual(page.selected, ['B']);
  page.open('work', 'D');
  page.open('new');
  await page.poll(['D']);
  assert.deepEqual(page.selected, ['B']);
});

test('offline work opens the cached ID without waiting for refresh or selecting another run', () => {
  const page = officePage('#office');
  page.poll(['C', 'B', 'A']);
  page.open('work', 'B');
  assert.deepEqual(page.selected, ['B']);
  assert.equal(page.current, 'work');
  assert.equal(page.refreshes, 0);
  page.open('office');
  page.open('work', 'missing');
  assert.equal(page.refreshes, 1);
  assert.equal(page.current, 'office');
  assert.deepEqual(page.selected, ['B']);
  assert.equal(page.delay, 8000);
  page.expire();
  assert.equal(page.notified, true);
  page.poll(['missing']);
  assert.deepEqual(page.selected, ['B']);
});
