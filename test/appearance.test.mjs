import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { createAppearance } from '../desktop/appearance.cjs';

function setup(directory) {
  const handlers = new Map();
  const register = createAppearance(directory, {
    handle: (key, handler) => handlers.set(key, handler),
  });
  function panel(url) {
    const messages = [];
    const sender = Object.assign(new EventEmitter(), {
      mainFrame: { url },
      getURL() {
        return this.mainFrame.url;
      },
      isDestroyed: () => false,
      send: (...event) => messages.push(event),
    });
    register(sender, (target) => target === url);
    const event = { sender, senderFrame: sender.mainFrame };
    return { event, messages };
  }
  return { panel, read: handlers.get('appearance:read'), set: handlers.get('appearance:set') };
}

test('only the appearance is shared between Office and letter, and survives restart', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'office-appearance-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const main = 'http://127.0.0.1:4317/#office';
  const { panel, read, set } = setup(dir);
  const a = panel(main);
  const b = panel('file:///letter.html');
  assert.equal(read(a.event), 'office');
  set(b.event, 'engineer');
  assert.equal(read(a.event), 'engineer');
  assert.deepEqual(a.messages, [['appearance:changed', 'engineer']]);
  assert.deepEqual(b.messages, a.messages);
  const next = setup(dir);
  assert.equal(next.read(next.panel(main).event), 'engineer');
  b.event.sender.emit('destroyed');
  set(a.event, 'office');
  assert.equal(b.messages.length, 1);
  assert.deepEqual(a.messages.at(-1), ['appearance:changed', 'office']);
});

test('rejects frames, unknown senders, navigation and invalid mode values', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'office-appearance-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { panel, read, set } = setup(dir);
  const { event, messages } = panel('file:///letter.html');
  const child = { ...event, senderFrame: { ...event.senderFrame } };
  assert.throws(() => set(child, 'engineer'));
  assert.throws(() =>
    read({ sender: { mainFrame: event.senderFrame }, senderFrame: event.senderFrame }),
  );
  assert.throws(() => set(event, 'other'));
  assert.throws(() => set(event, { mode: 'office' }));
  event.senderFrame.url = 'file:///elsewhere.html';
  assert.throws(() => read(event));
  set(panel('http://127.0.0.1:4317/').event, 'engineer');
  assert.deepEqual(messages, []);
});

test('a failed save does not change either window', () => {
  const { panel, read, set } = setup(
    join(tmpdir(), 'missing-appearance-' + process.pid, 'missing'),
  );
  const { event, messages } = panel('file:///letter.html');
  assert.throws(() => set(event, 'engineer'), { code: 'ENOENT' });
  assert.equal(read(event), 'office');
  assert.deepEqual(messages, []);
});

test('a switch in either sandboxed renderer updates the other, even before the first read returns', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'office-appearance-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const service = setup(dir);
  const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const mount =
    read('../public/appearance.js').replace('export function', 'function') + '\nmountAppearance();';
  function renderer(preload, url) {
    const { event } = service.panel(url);
    const ipcRenderer = new EventEmitter();
    ipcRenderer.invoke = async (channel, ...args) => {
      assert.ok(['appearance:read', 'appearance:set'].includes(channel));
      return service[channel.split(':')[1]](event, ...args);
    };
    event.sender.send = (key, value) => ipcRenderer.emit(key, {}, value);
    const window = {};
    const electron = {
      ipcRenderer,
      contextBridge: { exposeInMainWorld: (key, api) => (window[key] = api) },
    };
    runInNewContext(read(preload), { require: () => electron });
    const buttons = ['office', 'engineer'].map((appearanceChoice) => ({
      dataset: { appearanceChoice },
      setAttribute(k, v) {
        this[k] = v;
      },
    }));
    const root = { dataset: {} };
    const feedback = { hidden: true };
    const document = {
      documentElement: root,
      querySelectorAll: () => buttons,
      getElementById: () => feedback,
    };
    runInNewContext(mount, {
      window,
      document,
      localStorage: { getItem: () => null, setItem: () => {} },
    });
    return { buttons, feedback, root };
  }
  const main = renderer('../desktop/appearance-preload.cjs', 'http://127.0.0.1:4317/#office');
  const letter = renderer('../desktop/letter-preload.cjs', 'file:///letter.html');
  await main.buttons[1].onclick();
  for (const page of [main, letter]) {
    assert.equal(page.root.dataset.appearance, 'engineer');
    assert.equal(page.buttons[1]['aria-pressed'], 'true');
  }
  await letter.buttons[0].onclick();
  for (const page of [main, letter]) {
    assert.equal(page.root.dataset.appearance, 'office');
    assert.equal(page.buttons[1]['aria-pressed'], 'false');
    assert.ok(page.feedback.hidden);
  }
});
