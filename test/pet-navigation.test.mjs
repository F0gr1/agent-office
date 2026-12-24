import test from 'node:test';
import assert from 'node:assert/strict';
import { petNavigation } from '../public/pet-navigation.js';
function fixture() {
  const dialog = Object.assign(new EventTarget(), { open: false });
  const ids = [],
    actions = [];
  const links = petNavigation({
    settings: () => dialog,
    automation: (id) => actions.push('project ' + id),
    select: (id) => {
      if (!ids.includes(id)) return false;
      actions.push(id);
      return true;
    },
    navigate: (page) => actions.push(page),
    refresh: () => actions.push('refresh'),
    unavailable: () => actions.push('missing'),
    focus: () => actions.push('focus'),
  });
  return { links, ids, actions, dialog };
}
test('pets select the requested ID across reordered polls, not the first row', () => {
  const { links, actions, ids } = fixture();
  links.open({ target: 'work', runId: 'B' });
  ids.push('C', 'B', 'A');
  links.resume();
  links.resume();
  assert.deepEqual(actions, ['refresh', 'B', 'work']);
  links.open({ target: 'work', runId: 'D' });
  links.cancel();
  ids.push('D');
  links.resume();
  assert.deepEqual(actions, ['refresh', 'B', 'work', 'refresh']);
});
test('pets preserve settings and wait for close, latest command wins', () => {
  const { links, actions, dialog } = fixture();
  dialog.open = true;
  links.open({ target: 'work', runId: 'B' });
  links.open({ target: 'office' });
  assert.equal(dialog.open, true);
  assert.deepEqual(actions, []);
  dialog.open = false;
  dialog.dispatchEvent(new Event('close'));
  assert.deepEqual(actions, ['office']);
});
test('new task focuses after navigation and on repeat', (t) => {
  globalThis.window = new EventTarget();
  globalThis.location = { hash: '#office' };
  t.after(() => {
    delete globalThis.window;
    delete globalThis.location;
  });
  const { links, actions } = fixture();
  links.open({ target: 'new' });
  location.hash = '#new-task';
  window.dispatchEvent(new Event('hashchange'));
  links.open({ target: 'new' });
  assert.deepEqual(actions, ['new-task', 'focus', 'new-task', 'focus']);
});

test('a missing run reports the failure and never selects a different run', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { links, actions, ids } = fixture();
  ids.push('unrelated');
  links.open({ target: 'work', runId: 'missing' });
  t.mock.timers.tick(8001);
  ids.push('missing');
  links.resume();
  assert.deepEqual(actions, ['refresh', 'missing']);
});

test('notice opens the matching run or project', () => {
  const { links, actions, ids } = fixture();
  ids.push('A', 'B');
  links.open({ target: 'consultation', runId: 'B' });
  links.open({ target: 'results', runId: 'A' });
  links.open({ target: 'automation', runId: 'P' });
  assert.deepEqual(actions, ['B', 'consultation', 'A', 'results', 'project P']);
});
