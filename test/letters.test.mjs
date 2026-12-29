import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, symlinkSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { letterBody } from '../desktop/letter.cjs';
import { submitToOffice } from '../lib/office-client.mjs';
import { taskPrompt } from '../lib/prompts.mjs';
import { companionSnapshot } from '../lib/companion-snapshot.mjs';
import { projectState } from '../desktop/companions.cjs';

const projects = [
  { id: 'a', available: true, path: '/a' },
  { id: 'b', available: false, path: '/b' },
];
const origin = 'http://127.0.0.1:4317';
for (const kind of ['ordinary', 'question']) {
  const input = {
    kind,
    projectId: 'a',
    workspace: '/b',
    instruction: ' 確認 ',
    specialists: ['qa'],
  };
  test(`desk letter (${kind}) uses the selected project and ignores supplied paths`, () => {
    const payload = letterBody(projects, input);
    assert.deepEqual(payload, { kind, workspace: '/a', projectId: 'a', instruction: '確認' });
    assert.throws(() => letterBody(projects, { ...input, projectId: 'b' }));
  });

  if (process.env.AGENT_OFFICE_WORKER === '1') {
    test(`desk letter (${kind}) rejects worker forwarding before any request`, async (t) => {
      const fetcher = t.mock.fn();
      await assert.rejects(submitToOffice(origin, letterBody(projects, input), fetcher), {
        code: 'OFFICE_RECURSIVE_DISPATCH',
      });
      assert.equal(fetcher.mock.callCount(), 0);
    });
    continue;
  }

  test(`desk letter (${kind}) sends a single request from intake`, async () => {
    const payload = letterBody(projects, input);
    let sent = 0;
    const result = await submitToOffice(origin, payload, async (url, options) => {
      if (url.endsWith('/state'))
        return Response.json({ capabilities: { automaticDispatch: true } });
      if (url.endsWith('/session')) return Response.json({ token: 'test' });
      assert.equal(new URL(url).pathname, kind === 'question' ? '/api/questions' : '/api/runs');
      assert.equal(options.method, 'POST');
      sent++;
      assert.equal(options.headers['X-Office-Token'], 'test');
      assert.deepEqual(JSON.parse(options.body), payload);
      return Response.json({ id: 'abcd' });
    });
    assert.equal(sent, 1);
    assert.equal(result.id, 'abcd');
  });
}
test('each project supplies its own role definition only to the matched worker', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'roles-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const prompt = (workspace, id) =>
    taskPrompt({
      run: { workspace, kind: 'ordinary' },
      id,
      role: { id },
      instruction: '調査',
      context: {},
    });
  const a = join(root, 'a'),
    b = join(root, 'b');
  mkdirSync(join(a, '.codex', 'agents'), { recursive: true });
  mkdirSync(b);
  writeFileSync(join(a, 'Agent.MD'), 'review');
  writeFileSync(
    join(a, '.codex', 'agents', 'dev-reviewer.toml'),
    "developer_instructions = '''review-A-only'''",
  );
  symlinkSync(join(a, '.codex'), join(b, '.codex'));
  assert.match(prompt(a, 'commander'), /dev-reviewer.toml/);
  assert.match(prompt(a, 'reviewer'), /Agent.MD/);
  assert.match(prompt(a, 'reviewer'), /review-A-only/);
  assert.doesNotMatch(prompt(a, 'builder'), /review-A-only/);
  assert.doesNotMatch(prompt(b, 'reviewer'), /review-A-only/);
});
test('concurrent projects share presence but do not expose instructions', () => {
  const roles = ['builder', 'qa'].map((id) => ({ id, name: id, title: id }));
  const runs = roles.map(({ id }, i) => ({
    id,
    createdAt: new Date(i).toISOString(),
    status: 'running',
    tasks: [{ roleId: id, status: 'working' }],
    agents: { [id]: { assignment: 'private' } },
  }));
  const projected = projectState(companionSnapshot({ runs, roles }));
  assert.equal(projected.run.parallelCount, 2);
  assert.equal(projected.run.tasks.length, 2);
  assert.doesNotMatch(JSON.stringify(projected), /private/);
});
import { runInNewContext } from 'node:vm';
import { readFileSync } from 'node:fs';
test('letter asks for confirmation again on changes and ignores a double submit', async () => {
  const fields = new Map();
  const get = (key) => {
    if (!fields.has(key))
      fields.set(key, {
        value: '',
        dataset: {},
        setSelectionRange() {},
        add() {},
        focus() {},
        selectedOptions: [{ textContent: 'example' }],
      });
    return fields.get(key);
  };
  const sends = [];
  let complete;
  const letter = {
    projects: async () => [{ id: 'a', label: 'example' }],
    send: (input) =>
      new Promise((resolve) => {
        sends.push(input);
        complete = resolve;
      }),
  };
  runInNewContext(readFileSync(new URL('../desktop/letter.js', import.meta.url), 'utf8'), {
    window: { letter },
    document: { querySelector: get, addEventListener() {} },
    Option: class {},
  });
  await new Promise((resolve) => setImmediate(resolve));
  const submit = () => get('form').onsubmit({ preventDefault() {} });
  get('#project').value = 'a';
  get('input[name=kind]:checked').value = 'ordinary';
  get('#template').onclick();
  assert.equal(get('[type=submit]').disabled, true);
  await submit();
  assert.equal(sends.length, 0);
  get('#message').value = 'test';
  get('form').oninput();
  get('#template').onclick();
  assert.equal(get('#message').value, 'test');
  await submit();
  assert.equal(get('#preview').hidden, false);
  assert.equal(get('#body-preview').textContent, 'test');
  assert.match(get('#address').textContent, /example.*作業を依頼/);
  get('#back').onclick();
  assert.equal(get('#message').value, 'test');
  assert.equal(get('#preview').hidden, true);
  await submit();
  assert.equal(sends.length, 0);
  get('input[name=kind]:checked').value = 'question';
  await submit();
  assert.equal(sends.length, 0);
  assert.match(get('#address').textContent, /読み取り専用/);
  const first = submit();
  await submit();
  assert.equal(sends.length, 1);
  assert.equal(sends[0].kind, 'question');
  complete({ id: 'ok' });
  await first;
  assert.equal(get('#message').value, '');
  assert.equal(get('#track').hidden, false);
});
