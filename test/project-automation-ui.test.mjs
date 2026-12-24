import test from 'node:test';
import assert from 'node:assert/strict';
import { mountAutomation } from '../public/project-automation.js';
import { defaults } from '../lib/automation-input.mjs';

// Exercise the settings component's actual load/submit handlers with deferred local API responses.
class Field {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.events = new Map();
    this.textContent = '';
    this.value = '';
    this.checked = false;
  }
  append(...nodes) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes) {
    this.children = nodes;
  }
  addEventListener(type, fn) {
    this.events.set(type, fn);
  }
  fire(type) {
    return this.events.get(type)({ preventDefault() {} });
  }
  named(name) {
    if (this.name === name) return this;
    for (const c of this.children) {
      const match = c?.named?.(name);
      if (match) return match;
    }
  }
}
test('設定画面でAの遅い応答を破棄し、Bの保存・状態・元リンクを再取得する', async (t) => {
  const selectors = ['select', 'form', 'ul', '[role=status]', '[data-info]', '[data-refresh]'];
  const nodes = Object.fromEntries(selectors.map((tag) => [tag, new Field(tag)]));
  nodes.form.elements = { namedItem: (name) => nodes.form.named(name) };
  const originalDocument = globalThis.document,
    originalOption = globalThis.Option;
  globalThis.document = {
    createElement: (tag) => new Field(tag),
    createTextNode: (value) => value,
  };
  globalThis.Option = class {
    constructor(text, value) {
      Object.assign(this, { text, value });
    }
  };
  t.after(() => {
    if (originalDocument) globalThis.document = originalDocument;
    else delete globalThis.document;
    if (originalOption) globalThis.Option = originalOption;
    else delete globalThis.Option;
  });
  let delayed;
  const saved = { A: { ...defaults }, B: { ...defaults } };
  const view = (id) => ({
    projectId: id,
    config: saved[id],
    slackOnline: false,
    slackChannels: [],
    rows: [
      {
        action: 'bug',
        stage: 'ticketed',
        title: id + 'の報告',
        url: 'https://www.notion.so/' + id,
        ticketUrl: 'https://www.notion.so/ticket' + id,
        source: 'notion',
      },
    ],
  });
  t.mock.method(globalThis, 'fetch', async (path) => {
    if (path === '/api/projects')
      return Response.json({
        projects: [
          { id: 'A', label: '企画' },
          { id: 'B', label: '営業' },
        ],
      });
    const id = new URL(path, 'http://localhost').searchParams.get('projectId');
    if (id === 'A')
      await new Promise((resolve) => {
        delayed = resolve;
      });
    return Response.json(view(id));
  });
  const posts = [];
  const open = mountAutomation(
    { querySelector: (key) => nodes[key] },
    async (url, method, body) => {
      posts.push({ url, method, body });
      saved[body.projectId] = body.config;
      return view(body.projectId);
    },
  );
  await open();
  nodes.select.value = 'A';
  const first = nodes.select.fire('change');
  nodes.select.value = 'B';
  await nodes.select.fire('change');
  delayed();
  await first;
  const contents = () => JSON.stringify(nodes.ul.children);
  assert.match(contents(), /Bの報告/);
  assert.doesNotMatch(contents(), /Aの報告/);
  const interval = nodes.form.named('minutes');
  nodes.form.named('dotChannel').value = 'CDOT';
  nodes.form.named('dotSources').value = 'C1, C2';
  interval.value = '12';
  await nodes.form.fire('input');
  await nodes.form.fire('submit');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, '/api/project-automation');
  assert.equal(posts[0].body.projectId, 'B');
  assert.equal(posts[0].body.config.minutes, 12);
  await nodes['[data-refresh]'].fire('click');
  assert.equal(Number(interval.value), 12);
  assert.equal(saved.A.minutes, 5);
  assert.equal(saved.A.dotChannel, '');
  assert.equal(saved.B.dotChannel, 'CDOT');
  assert.deepEqual(saved.B.dotSources, ['C1', 'C2']);
  assert.match(contents(), /ticketB/);
  assert.match(contents(), /https:\/\/www.notion.so\/B/);
});
