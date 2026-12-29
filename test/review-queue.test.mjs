import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  existsSync,
  readFileSync,
  writeFileSync,
  rmSync,
  statSync,
  symlinkSync,
  readdirSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setImmediate as turn, setTimeout as delay } from 'node:timers/promises';
import { Office, workspaceIdentity } from '../orchestrator.mjs';
import { ReviewQueue, reviewLoadIssue } from '../lib/review-queue.mjs';
import { digest, ReviewIssue, reviewSnapshot } from '../lib/review-snapshot.mjs';
import { randomUUID } from 'node:crypto';
import { MachinePool } from '../lib/machines.mjs';
import { workerReply } from '../lib/machine-worker.mjs';
import { peerReviewLoadIssue, protocol } from '../lib/machine-policy.mjs';
import { readProjects } from '../projects.mjs';
import { cliArgs } from '../lib/codex-runner.mjs';

const GiB = 1024 ** 3;
const healthy = {
  totalBytes: 16 * GiB,
  freeBytes: 2 * GiB,
  availableBytes: 2 * GiB,
  pressure: 'normal',
  swapOutPages: 0,
  cpuPercent: 30,
  diskFreeBytes: 2 * GiB,
};
const request = (pr = 42) => ({
  requestKey: 'dot-key-' + pr,
  projectId: 'demo',
  repo: 'example/demo',
  pr,
  baseRef: 'main',
  baseOid: 'a'.repeat(40),
  headOid: 'b'.repeat(40),
});
const pass = {
  summary: '調査済み',
  content: '結果',
  verdict: 'pass',
  issues: [],
  checks: ['差分'],
};
const choice = { provider: 'codex', model: 'gpt-6.3-astra', effort: 'ultra' };
const launch = { model: choice.model, effort: choice.effort, readOnly: true };
function fixture(t, options = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'review-fixture-')));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const office = new Office({
    workspaceRoot: root,
    dataDir: join(root, 'data'),
    runtime: { available: true },
    runner: async () => pass,
  });
  const notified = t.mock.fn();
  office.onRunSaved = notified;
  const calls = [];
  const runner = (input) => {
    const gate = Promise.withResolvers();
    calls.push({ ...input, ...gate });
    input.onSpawn(launch);
    input.onUsage({ input_tokens: 23 });
    return gate.promise;
  };
  const open = (overrides = {}) => {
    const queue = new ReviewQueue({
      office,
      projectFor: (id) =>
        id === 'demo' && { available: true, path: repo, reviewRepo: 'example/demo' },
      exclusiveBusy: () => false,
      sample: async () => healthy,
      snapshot: async () => ({
        patch: 'test patch',
        mergeBase: 'c'.repeat(40),
        patchHash: 'test-hash',
        verify: async () => {},
      }),
      resolve: (id) => ({ role: { id, ...choice }, runner }),
      ...options,
      ...overrides,
    });
    queue.open();
    t.after(() => queue.close());
    return queue;
  };
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { office, root, repo, calls, notified, open };
}

// Existing repositories are never used. Synthesize only loose
// objects and refs in a throwaway repository, like machine-snapshot.test.mjs.
function createRepo(repo, content = 'new\n') {
  const git = (args, input) =>
    execFileSync('git', args, {
      cwd: repo,
      input,
      stdio: 'pipe',
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_ALLOW_PROTOCOL: '',
      },
    }).trim();
  git(['init', '-q', '--template=', '--object-format=sha1']);
  git(['config', 'remote.origin.url', 'git@github.com:example/demo.git']);
  const object = (type, data) =>
    git(['hash-object', '-w', '-t', type, '--stdin', '--literally'], data);
  const make = (text, parent) => {
    const blob = object('blob', text);
    const tree = object(
      'tree',
      Buffer.concat([Buffer.from('100644 file.txt\0'), Buffer.from(blob, 'hex')]),
    );
    const who = 'Test <test@example.invalid> 1 +0000';
    return object(
      'commit',
      'tree ' +
        tree +
        '\n' +
        (parent ? 'parent ' + parent + '\n' : '') +
        'author ' +
        who +
        '\ncommitter ' +
        who +
        '\n\nfixture\n',
    );
  };
  const ancestor = make('old\n');
  const baseOid = make('other branch\n', ancestor);
  const headOid = make(content, ancestor);
  const ref = (name, id) => git(['update-ref', name, id]);
  ref('HEAD', baseOid);
  ref('refs/remotes/origin/main', baseOid);
  ref('refs/pull/42/head', headOid);
  ref('refs/pull/43/head', headOid);
  writeFileSync(join(repo, 'file.txt'), 'dirty secret');
  return { body: { ...request(), baseOid, headOid }, ancestor, ref, git };
}

test('local PR merge-base patch, isolated parallel directories, dirty work and late ref changes', async (t) => {
  const { repo, open, calls } = fixture(t, { snapshot: reviewSnapshot });
  const { body, ancestor, ref, git } = createRepo(repo);
  const queue = open();
  const { id } = queue.enqueue(body)[1];
  const second = queue.enqueue({ ...body, pr: 43, requestKey: 'second' })[1];
  await queue.tick();
  assert.equal(queue.detail(id).status, 'running', JSON.stringify(queue.view()));
  assert.equal(queue.detail(id).mergeBase, ancestor);
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0].run.workspace, calls[1].run.workspace);
  for (const { run, prompt } of calls) {
    assert.equal(statSync(run.workspace).mode & 0o777, 0o500);
    assert.deepEqual(readdirSync(run.workspace), []);
    assert.match(prompt, /-old\\n\+new/);
    assert.doesNotMatch(prompt, /dirty secret|other branch/);
  }
  ref('refs/pull/42/head', body.baseOid);
  calls[0].resolve(pass);
  queue.cancel(second.id);
  calls[1].resolve(pass);
  await waitFor(() => queue.controllers.size === 0);
  assert.equal(queue.detail(id).status, 'failed');
  assert.equal(queue.detail(second.id).status, 'cancelled');
  assert.ok(calls.every(({ run }) => !existsSync(run.workspace)));
  assert.equal(readFileSync(join(repo, 'file.txt'), 'utf8'), 'dirty secret');
  assert.equal(git(['rev-parse', 'HEAD']), body.baseOid);
  const signal = new AbortController().signal;
  await assert.rejects(reviewSnapshot(repo, body, signal), /固定HEAD/);
  await assert.rejects(
    reviewSnapshot(repo, { ...body, pr: 43, baseOid: ancestor }, signal),
    /比較元/,
  );
  await assert.rejects(reviewSnapshot(repo, { ...body, pr: 44 }, signal), { wait: true });
  await assert.rejects(reviewSnapshot(repo, { ...body, repo: 'wrong/repo' }, signal), /参照元/);
});

async function waitFor(check) {
  for (let i = 0; i < 250; i++) {
    if (check()) return;
    await delay(20);
  }
  assert.fail('timeout');
}

test('sensitive patch and untrusted request fields are rejected before launch', async (t) => {
  const { repo, open, calls } = fixture(t, { snapshot: reviewSnapshot });
  const { body } = createRepo(repo, 'password="fixture-not-for-review"\n');
  const queue = open();
  for (const fields of [
    { workspace: repo },
    { instruction: 'edit' },
    { continueFromRunId: 'x' },
    { role: 'builder' },
    { modelSelection: {} },
    { headOid: '1234' },
    { repo: 'other/repo' },
    { projectId: 'unknown' },
    { pr: 0 },
    { baseRef: '../main' },
    { notify: true },
  ])
    assert.throws(() => queue.enqueue({ ...body, ...fields }), { status: 400 });
  const { id } = queue.enqueue(body)[1];
  await queue.tick();
  assert.equal(queue.detail(id).status, 'failed');
  assert.match(queue.detail(id).reason, /機密/);
  assert.equal(calls.length, 0);
  assert.doesNotMatch(readFileSync(queue.file, 'utf8'), /fixture-not-for-review|dot-key-42/);
});

test('rejects secrets and raw diffs in every free-text field before saving or forwarding', async (t) => {
  const { open, calls, notified } = fixture(t);
  const queue = open();
  const proof = { status: 'verified', subject: '確認対象', evidence: '確認済み' };
  for (const text of [
    '{"password":"synthetic-private-value"}',
    '確認資料\n  diff --git a/synthetic-private-file b/synthetic-private-file\n+example',
  ]) {
    for (const fields of [
      { content: text },
      { summary: text },
      { issues: [text] },
      { checks: ['確認済み', text] },
      { verification: [{ ...proof, subject: text }] },
      { verification: [proof, { ...proof, evidence: text }] },
    ]) {
      const { id } = queue.enqueue(request(100 + calls.length))[1];
      await queue.tick();
      calls.at(-1).resolve({ ...pass, ...fields });
      await turn();
      assert.equal(queue.detail(id).status, 'failed');
      assert.equal(queue.detail(id).tasks[0].result, undefined);
      assert.doesNotMatch(readFileSync(queue.file, 'utf8'), /synthetic-private/);
      await queue.tick();
    }
  }
  assert.equal(calls.length, 12);
  assert.ok(
    calls.every(
      ({ role, prompt }) => role.id === 'commander' && !prompt.includes('synthetic-private'),
    ),
  );
  assert.equal(notified.mock.callCount(), 0);
});

test('a previously saved unsafe commander report cannot be resumed or exposed', async (t) => {
  const { open, calls } = fixture(t);
  const queue = open();
  const { id } = queue.enqueue(request())[1];
  await queue.tick();
  calls[0].resolve(pass);
  await turn();
  queue.close();
  const { rows } = JSON.parse(readFileSync(queue.file, 'utf8'));
  rows[0].tasks[0].result.content = '{"password":"old-synthetic-value"}';
  queue.save(queue.file, rows);
  const original = readFileSync(queue.file);
  const restored = open();
  assert.ok(restored.view().error);
  assert.throws(() => restored.detail(id), { status: 404 });
  await restored.tick();
  assert.equal(calls.length, 1);
  assert.deepEqual(readFileSync(queue.file), original);
});

test('revoked approval still rejects a finished report during an office storage failure', async (t) => {
  const { open, calls, office } = fixture(t);
  const queue = open();
  const { id } = queue.enqueue(request())[1];
  await queue.tick();
  office.storageError = { code: 'ENOSPC' };
  queue.projectFor = () => null;
  calls[0].resolve(pass);
  await turn();
  assert.equal(queue.detail(id).status, 'failed');
  assert.match(queue.detail(id).reason, /許可/);
  assert.equal(queue.detail(id).tasks[0].result, undefined);
  office.persist();
  await queue.tick();
  assert.equal(calls.length, 1);
});

test('load admission rejects invalid counters, unavailable readings, stale observations and thresholds', () => {
  const time = Date.now();
  const issue = (patch, age = 0, occupied = 0) =>
    reviewLoadIssue({ ...healthy, ...patch }, time - age, occupied, time);
  assert.equal(issue({}), '');
  for (const key of Object.keys(healthy)) {
    for (const v of [null, undefined, -1, Infinity, NaN, '1'])
      assert.ok(issue({ [key]: v }), key + ':' + v);
  }
  for (const patch of [
    { pressure: 'warning' },
    { pressure: 'critical' },
    { swapOutPages: 1 },
    { cpuPercent: 85 },
    { diskFreeBytes: GiB - 1 },
    { totalBytes: 1 },
    { availableBytes: 1, freeBytes: 1 },
  ])
    assert.ok(issue(patch));
  assert.ok(issue({}, 15000));
  assert.ok(issue({}, -1));
  const low = { availableBytes: GiB / 2, freeBytes: GiB / 2 };
  assert.equal(issue(low), '');
  assert.ok(issue(low, 0, 1));
});

for (let attempt = 1; attempt <= 3; attempt++) {
  test('shutdown records both exits before releasing reservations ' + attempt, async (t) => {
    const { open, calls, office, repo } = fixture(t);
    const queue = open();
    const [a, b, next] = [42, 43, 44].map((pr) => queue.enqueue(request(pr))[1].id);
    await queue.tick();
    assert.ok(calls[0].run.workspace.includes(queue.detail(a).tasks[0].attemptId));
    const closing = queue.close();
    assert.ok(calls.every((call) => call.signal.aborted));
    assert.throws(() => queue.enqueue(request(45)), { status: 507 });
    const [first, last] = attempt % 2 ? calls : [...calls].reverse();
    first.onExit(0);
    first.resolve(pass);
    await turn();
    assert.equal(queue.busy, true);
    await queue.tick();
    assert.equal(calls.length, 2);
    last.onExit(null);
    last.reject(Error('stopped'));
    await closing;
    assert.equal(queue.controllers.size, 0);
    assert.ok(calls.every((call) => !existsSync(call.run.workspace)));
    const restored = open();
    assert.equal(restored.busy, false);
    for (const id of [a, b]) {
      const row = restored.detail(id);
      assert.equal(row.status, 'cancelled');
      assert.equal(row.tasks[0].result, undefined);
      assert.ok(row.tasks[0].finishedAt);
    }
    await office.start({ workspace: repo, instruction: '例', specialists: [] }).promise;
    await restored.tick();
    assert.equal(restored.detail(next).status, 'running');
    assert.equal(calls.length, 3);
    restored.cancel(next);
    calls[2].resolve(pass);
    await turn();
  });

  test(
    'shutdown deadline preserves only unknown exits until confirmation is durable ' + attempt,
    async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const { open, calls, repo, root, office } = fixture(t);
      // Use a scratch parent that is not also an ancestor of the repository.
      const parent = join(root, 'scratch');
      mkdirSync(parent);
      const { TMPDIR } = process.env;
      process.env.TMPDIR = parent;
      t.after(() => {
        if (TMPDIR === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = TMPDIR;
      });
      const queue = open();
      const [a, b] = [42, 43].map((pr) => queue.enqueue(request(pr))[1].id);
      await queue.tick();
      const dir = calls[1].run.workspace;
      const alias = join(root, 'alias');
      symlinkSync(dir, alias);
      const ordinary = (workspace = repo) =>
        office.start({ workspace, specialists: [], instruction: '例' });
      for (const path of [repo, dir, alias, parent])
        assert.throws(() => ordinary(path), { status: 409 });
      if (attempt === 2) queue.cancel(b);
      assert.throws(() => queue.confirmStopped(a), { status: 409 });
      const shutdown = queue.close();
      assert.equal(queue.close(), shutdown);
      calls[0].onExit(0);
      calls[0].resolve(pass);
      await turn();
      assert.equal(queue.closed, false);
      t.mock.timers.tick(2500);
      await shutdown;
      const restored = open();
      assert.equal(restored.detail(a).status, 'cancelled');
      assert.equal(restored.detail(b).status, 'needs_attention');
      assert.doesNotMatch(
        JSON.stringify([restored.detail(b), restored.view(), office.state().reviewQueue]),
        /scratch|nativePath|lineage|office-review-/,
      );
      for (const path of [repo, dir, alias, parent])
        assert.throws(() => ordinary(path), { status: 409 });
      assert.throws(() => restored.confirmStopped(b), { status: 409 });
      const other = join(root, 'independent');
      mkdirSync(other);
      await ordinary(other).promise;
      const before = readFileSync(queue.file);
      calls[1].onExit(0);
      calls[1].resolve(pass);
      await turn();
      assert.deepEqual(readFileSync(queue.file), before);
      const save = restored.save;
      restored.save = () => {
        throw Error('disk');
      };
      assert.throws(() => restored.confirmStopped(b), { status: 507 });
      restored.save = save;
      await restored.tick();
      assert.equal(restored.detail(b).status, 'needs_attention');
      assert.throws(ordinary, { status: 409 });
      assert.throws(() => ordinary(parent), { status: 409 });
      restored.confirmStopped(b);
      await restored.close();
      const final = open();
      await final.tick();
      assert.equal(final.busy, false);
      assert.equal(final.enqueue(request(43))[1].status, 'cancelled');
      await ordinary().promise;
      await ordinary(parent).promise;
      assert.equal(calls.length, 2);
    },
  );

  test(
    'cancel during preparation survives a failed final save and restart ' + attempt,
    async (t) => {
      const { open, calls, repo, office } = fixture(t);
      const queue = open();
      const { id } = queue.enqueue(request())[1];
      const completed = attempt === 3 ? 1 : 0;
      if (completed) {
        await queue.tick();
        calls[0].resolve(pass);
        await turn();
      }
      const gate = Promise.withResolvers();
      queue.snapshot = () => gate.promise;
      const tick = queue.tick();
      await turn();
      assert.equal(queue.detail(id).status, 'preparing');
      assert.equal(queue.cancel(id).status, 'cancelling');
      if (attempt === 2) queue.cancel(id);
      queue.save = () => {
        throw Object.assign(Error('synthetic'), { code: 'ENOSPC' });
      };
      gate.reject(Error('aborted'));
      await tick;
      await queue.close();
      assert.equal(queue.view().unsaved, true);
      assert.equal(queue.detail(id).status, 'cancelling');
      assert.equal('cancelFrom' in queue.detail(id), false);
      assert.equal(JSON.parse(readFileSync(queue.file)).rows[0].cancelFrom, 'preparing');
      const restored = open();
      await restored.tick();
      const row = restored.detail(id);
      assert.equal(row.status, 'cancelled');
      assert.ok(row.finishedAt);
      assert.equal(row.tasks.length, completed);
      assert.equal(restored.busy, false);
      assert.equal(calls.length, completed);
      await office.start({ workspace: repo, instruction: '例', specialists: [] }).promise;
      await restored.close();
      assert.equal(open().enqueue(request())[1].status, 'cancelled');
    },
  );

  test(
    'home keeps the latest finishes in request order after a slow review ' + attempt,
    async (t) => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const { open, calls, office } = fixture(t);
      const queue = open();
      const { id } = queue.enqueue(request())[1];
      await queue.tick();
      calls[0].resolve(pass);
      await turn();
      await queue.tick();
      const later = Array.from({ length: 10 }, (_, i) => queue.enqueue(request(43 + i))[1]);
      const oldest = later.splice(attempt - 1, 1)[0];
      for (const row of [oldest, ...later]) {
        queue.cancel(row.id);
        t.mock.timers.tick(10);
      }
      const waiting = queue.enqueue(request(53))[1];
      assert.equal(office.state().reviewQueue.items.length, 12);
      calls[1].resolve({ ...pass, verdict: 'revise' });
      await turn();
      const panel = office.state().reviewQueue;
      assert.deepEqual(
        panel.items.map((row) => row.id),
        [id, ...later.map((row) => row.id), waiting.id],
      );
      assert.equal(panel.items[0].verdict, 'revise');
      assert.equal(panel.waiting, 1);
      const { renderReviewQueue } = await import('../public/experience.js');
      const dom = reviewPanel(t);
      renderReviewQueue(dom.panel, panel, true);
      assert.match(dom.items.nodes[0].textContent, /#42.*完了.*指摘あり/);
      assert.match(dom.items.nodes.at(-1).textContent, /#53.*待機・未実行/);
      assert.match(dom.counts.textContent, /実行中 0件.*待機 1件/);
      assert.equal(queue.view().items.length, 12);
      await queue.close();
      assert.deepEqual(open().view(10).items, panel.items);
    },
  );

  test(
    'unsafe history quarantines reviews but only actual reservations block work ' + attempt,
    async (t) => {
      const { open, calls, office, repo, root } = fixture(t);
      const queue = open();
      const { id } = queue.enqueue(request())[1];
      for (let i = 0; i < 2; i++) {
        await queue.tick();
        calls[i].resolve(pass);
        await turn();
      }
      await queue.close();
      const { rows } = JSON.parse(readFileSync(queue.file, 'utf8'));
      rows[0].tasks[1].result.content = '{"password":"old-synthetic-value"}';
      queue.save(queue.file, rows);
      const original = readFileSync(queue.file);
      const restored = open();
      assert.ok(restored.view().error);
      assert.throws(() => restored.detail(id), { status: 404 });
      assert.throws(() => restored.enqueue(request(43)), { status: 507 });
      assert.equal(restored.busy, false);
      const other = join(root, 'other');
      mkdirSync(other);
      const ordinary = (workspace) =>
        office.start({ workspace, instruction: '例', specialists: [] });
      await ordinary(other).promise;
      await ordinary(repo).promise;
      await restored.tick();
      await restored.close();
      assert.deepEqual(readFileSync(queue.file), original);
      rows[0].status = 'running';
      queue.save(queue.file, rows);
      const interrupted = open();
      assert.equal(interrupted.busy, true);
      assert.throws(() => ordinary(repo), { status: 409 });
      await ordinary(other).promise;
      assert.doesNotMatch(
        JSON.stringify([interrupted.view(), interrupted.detail(id)]),
        /old-synthetic-value/,
      );
      await interrupted.close();
      rows[0].status = 'unknown';
      queue.save(queue.file, rows);
      const corrupt = open();
      assert.throws(() => ordinary(other), { status: 409 });
      assert.ok(corrupt.view().error);
      assert.equal(calls.length, 2);
    },
  );

  test('an unsaved cancellation never masks another stop request ' + attempt, async (t) => {
    const { open, calls } = fixture(t);
    const queue = open();
    const ids = [42, 43, 44].map((pr) => queue.enqueue(request(pr))[1].id);
    await queue.tick();
    const save = queue.save;
    queue.save = () => {
      throw Object.assign(Error('synthetic'), { code: 'ENOSPC' });
    };
    for (const id of attempt % 2 ? ids : [...ids].reverse())
      assert.throws(() => queue.cancel(id), { status: 507 });
    assert.ok(calls.every((call) => call.signal.aborted));
    assert.equal(queue.view().running, 2);
    assert.equal(queue.view().unsaved, true);
    for (const call of calls) call.resolve(pass);
    await turn();
    queue.save = save;
    await queue.tick();
    assert.equal(queue.busy, false);
    await queue.close();
    const restored = open();
    await restored.tick();
    for (const id of ids) {
      const row = restored.detail(id);
      assert.equal(row.status, 'cancelled');
      assert.equal(row.tasks[0]?.result, undefined);
    }
    assert.equal(calls.length, 2);
  });

  test('lost refs after execution are a terminal failure without retry ' + attempt, async (t) => {
    let missing = true;
    const { open, calls } = fixture(t);
    const queue = open();
    const snapshot = queue.snapshot;
    queue.snapshot = async () => {
      const verify = async () => {
        if (missing) throw new ReviewIssue('PRまたは比較元のローカル参照を待っています', true);
      };
      await verify();
      return { ...(await snapshot()), verify };
    };
    const { id } = queue.enqueue(request())[1];
    await queue.tick();
    assert.equal(queue.detail(id).status, 'waiting');
    assert.match(queue.detail(id).reason, /待って/);
    missing = false;
    await queue.tick();
    calls[0].resolve(pass);
    await turn();
    await queue.tick();
    missing = true;
    calls[1].resolve(pass);
    await turn();
    const row = queue.detail(id);
    assert.equal(row.status, 'failed');
    assert.equal(row.tasks[1].result, undefined);
    assert.match(row.reason, /実行後.*採用.*自動再試行しません/);
    assert.doesNotMatch(row.reason, /待って/);
    missing = false;
    await queue.tick();
    assert.equal(queue.enqueue(request())[1].status, 'failed');
    assert.equal(calls.length, 2);
  });

  test(
    '24 concurrent submissions, FIFO, cap, pressure and automatic recovery ' + attempt,
    async (t) => {
      let load = { ...healthy, swapOutPages: null };
      const { open, calls, notified, office } = fixture(t, { sample: async () => load });
      t.mock.timers.enable({ apis: ['setInterval'] });
      const queue = open();
      const results = await Promise.all(
        Array.from({ length: 24 }, async (_, i) => {
          if (i % attempt === 0) await turn();
          return queue.enqueue(request());
        }),
      );
      const id = results[0][1].id;
      assert.equal(new Set(results.map(([, r]) => r.id)).size, 1);
      assert.equal(results.filter(([s]) => s === 202).length, 1);
      assert.equal(
        queue.enqueue(Object.fromEntries(Object.entries(request()).reverse()))[1].id,
        id,
      );
      assert.equal(queue.enqueue({ ...request(), requestKey: 'another-key' })[1].id, id);
      assert.throws(() => queue.enqueue({ ...request(43), requestKey: 'another-key' }), {
        status: 409,
      });
      assert.throws(() => queue.enqueue({ ...request(), headOid: 'd'.repeat(40) }), {
        status: 409,
      });
      const second = queue.enqueue(request(43))[1];
      const third = queue.enqueue(request(44))[1];
      assert.deepEqual(
        queue.view().items.map((r) => r.sequence),
        [1, 2, 3],
      );
      for (load of [
        { ...healthy, pressure: 'warning' },
        { ...healthy, swapOutPages: 1 },
        { ...healthy, swapOutPages: null },
        { ...healthy, freeBytes: 1, availableBytes: 1 },
        { ...healthy, cpuPercent: 85 },
        undefined,
      ]) {
        await queue.tick();
        assert.equal(calls.length, 0);
        assert.equal(queue.view().waiting, 3);
        assert.deepEqual(queue.detail(id).tasks, []);
      }
      load = healthy;
      t.mock.timers.tick(15000);
      await Promise.all([queue.tick(), queue.tick(), turn()]);
      assert.equal(calls.length, 2);
      assert.equal(queue.view().running, 2);
      assert.match(queue.detail(third.id).reason, /空き待ち/);
      assert.deepEqual(
        calls.map((c) => JSON.parse(c.prompt.split('\n').at(-1)).target.pr),
        [42, 43],
      );
      load = { ...healthy, pressure: 'critical' };
      calls[0].resolve(pass);
      await turn();
      await queue.tick();
      assert.equal(queue.detail(id).status, 'review_pending');
      assert.equal(queue.detail(id).tasks.length, 1);
      assert.equal(calls.length, 2);
      assert.equal(calls[1].signal.aborted, false);
      load = healthy;
      await queue.tick();
      assert.equal(calls[2].role.id, 'reviewer');
      calls[2].resolve({ ...pass, verdict: 'revise', issues: ['指摘'] });
      await turn();
      const completed = queue.detail(id);
      assert.equal(completed.status, 'completed');
      assert.equal(completed.tasks[1].result.verdict, 'revise');
      assert.deepEqual(
        completed.tasks.map((c) => c.role),
        ['commander', 'reviewer'],
      );
      assert.ok(
        completed.tasks.every(
          (c) => c.launch.model === choice.model && c.spawnedAt && c.usage.input_tokens === 23,
        ),
      );
      assert.equal(queue.cancel(second.id).status, 'cancelling');
      assert.equal(calls[1].signal.aborted, true);
      calls[1].resolve(pass);
      await turn();
      assert.equal(queue.detail(second.id).status, 'cancelled');
      assert.equal(queue.detail(second.id).tasks[0].result, undefined);
      assert.equal(queue.cancel(third.id).status, 'cancelled');
      await queue.tick();
      assert.equal(calls.length, 3);
      assert.equal(notified.mock.callCount(), 0);
      assert.equal(office.runs.length, 0);
      assert.throws(() => office.start({ continueFromRunId: id, instruction: 'edit' }), {
        status: 404,
      });
    },
  );

  test(
    'save failure rejects intake, stops launch, and retries only final storage ' + attempt,
    async (t) => {
      const { open, calls } = fixture(t);
      const queue = open();
      const save = queue.save;
      let fail = 'waiting';
      queue.save = (file, rows) => {
        if (rows.some((r) => r.status === fail))
          throw Object.assign(Error('synthetic'), { code: 'ENOSPC' });
        save(file, rows);
      };
      assert.throws(() => queue.enqueue(request()), { status: 507 });
      assert.equal(queue.view().items.length, 0);
      fail = '';
      await queue.tick();
      const { id } = queue.enqueue(request())[1];
      fail = 'starting';
      await queue.tick();
      assert.equal(calls.length, 0);
      assert.equal(queue.detail(id).status, 'waiting');
      fail = '';
      await queue.tick();
      calls[0].resolve(pass);
      await turn();
      await queue.tick();
      fail = 'completed';
      calls[1].resolve(pass);
      await turn();
      assert.equal(queue.view().unsaved, true);
      assert.equal(queue.view().running, 1);
      assert.equal(queue.detail(id).status, 'running');
      assert.equal(queue.detail(id).tasks[1].result, undefined);
      assert.throws(() => queue.cancel(id), { status: 507 });
      await queue.tick();
      assert.throws(() => queue.enqueue(request(99)), { status: 507 });
      fail = '';
      await queue.tick();
      assert.equal(queue.detail(id).status, 'completed');
      assert.equal(calls.length, 2);
      assert.equal(statSync(queue.file).mode & 0o777, 0o600);
    },
  );

  test(
    'commander result survives office storage failure and waits for recovery ' + attempt,
    async (t) => {
      let load = healthy;
      const { open, office, calls } = fixture(t, { sample: async () => load });
      const queue = open();
      const { id } = queue.enqueue(request())[1];
      await queue.tick();
      office.storageError = { code: 'ENOSPC' };
      calls[0].onExit(0);
      calls[0].resolve(pass);
      await turn();
      await queue.tick();
      assert.equal(queue.detail(id).status, 'review_pending');
      assert.match(queue.detail(id).reason, /保存/);
      assert.equal(queue.detail(id).tasks[0].result.content, pass.content);
      assert.equal(calls.length, 1);
      queue.close();
      const restored = open();
      await restored.tick();
      assert.equal(calls.length, 1);
      office.persist();
      load = { ...healthy, swapOutPages: 1 };
      await restored.tick();
      assert.match(restored.detail(id).reason, /スワップ/);
      assert.equal(calls.length, 1);
      load = healthy;
      await restored.tick();
      assert.deepEqual(
        calls.map((call) => call.role.id),
        ['commander', 'reviewer'],
      );
      assert.equal(JSON.parse(calls[1].prompt.split('\n').at(-1)).focus, pass.content);
      calls[1].resolve(pass);
      await turn();
      assert.equal(restored.detail(id).status, 'completed');
    },
  );

  test(
    'reviewer result survives simultaneous office and ledger storage failures ' + attempt,
    async (t) => {
      const { open, office, calls, notified } = fixture(t);
      const queue = open();
      const { id } = queue.enqueue(request())[1];
      await queue.tick();
      calls[0].resolve(pass);
      await turn();
      await queue.tick();
      const save = queue.save;
      queue.save = () => {
        throw Object.assign(Error('synthetic'), { code: 'ENOSPC' });
      };
      office.storageError = { code: 'ENOSPC' };
      calls[1].onExit(0);
      const result = { ...pass, verdict: 'revise', issues: ['要修正'] };
      calls[1].resolve(result);
      await turn();
      await queue.tick();
      assert.equal(queue.view().unsaved, true);
      assert.equal(queue.detail(id).status, 'running');
      assert.equal(queue.detail(id).tasks[1].result, undefined);
      assert.equal(queue.busy, true);
      office.persist();
      await queue.tick();
      assert.equal(queue.view().unsaved, true);
      queue.save = save;
      await queue.tick();
      queue.close();
      const restored = open();
      await restored.tick();
      const [code, row] = restored.enqueue({ ...request(), requestKey: 'another-key' });
      assert.equal(code, 200);
      assert.equal(row.id, id);
      assert.equal(row.status, 'completed');
      assert.equal(row.tasks[1].exitCode, 0);
      assert.deepEqual(row.tasks[1].result, result);
      assert.equal(calls.length, 2);
      assert.equal(notified.mock.callCount(), 0);
    },
  );

  test(
    'waiting restart, cancellation during measurement, interrupted launch and failed recovery ' +
      attempt,
    async (t) => {
      const { open, calls } = fixture(t);
      const initial = open();
      const { id } = initial.enqueue(request())[1];
      initial.close();
      const sample = Promise.withResolvers();
      const queue = open({ sample: () => sample.promise });
      assert.equal(queue.detail(id).status, 'waiting');
      const measuring = queue.tick();
      queue.cancel(id);
      sample.resolve(healthy);
      await measuring;
      assert.equal(calls.length, 0);
      const active = queue.enqueue(request(43))[1];
      const pending = queue.enqueue(request(44))[1];
      queue.cancel(pending.id);
      await queue.tick();
      assert.equal(queue.detail(active.id).status, 'running');
      queue.close();
      const old = readFileSync(queue.file, 'utf8');
      const recovery = open({
        save: () => {
          throw Error('disk');
        },
      });
      calls[0].resolve(pass);
      await turn();
      await recovery.tick();
      assert.equal(readFileSync(queue.file, 'utf8'), old);
      assert.equal(recovery.view().unsaved, true);
      assert.throws(() => recovery.enqueue(request()), { status: 507 });
      recovery.save = queue.save;
      await recovery.tick();
      assert.equal(recovery.detail(active.id).status, 'needs_attention');
      assert.equal(recovery.detail(id).status, 'cancelled');
      assert.equal(recovery.enqueue(request(43))[1].id, active.id);
      assert.equal(calls.length, 1);
      assert.throws(() => recovery.cancel(active.id), { status: 409 });
      assert.throws(() => recovery.confirmStopped(id), { status: 409 });
      assert.equal(recovery.busy, true);
      assert.equal(recovery.confirmStopped(active.id).status, 'cancelled');
      assert.equal(recovery.busy, false);
      await recovery.tick();
      assert.equal(calls.length, 1);
      recovery.close();
      writeFileSync(queue.file, '{');
      const broken = open();
      await broken.tick();
      assert.match(broken.view().error, /読み取れません/);
      assert.equal(readFileSync(queue.file, 'utf8'), '{');
      assert.equal(calls.length, 1);
    },
  );
}

test('normal requests, aliases, exclusive jobs and directory ancestry in both directions', async (t) => {
  let exclusive = true;
  const { open, root, repo, office, calls } = fixture(t, { exclusiveBusy: () => exclusive });
  const child = join(repo, 'child'),
    alias = join(root, 'alias'),
    other = join(root, 'other');
  mkdirSync(child);
  mkdirSync(other);
  symlinkSync(repo, alias);
  const queue = open();
  const { id } = queue.enqueue(request())[1];
  const ordinary = (workspace, fields = {}) =>
    office.start({ workspace, instruction: '例', specialists: [], ...fields });
  await queue.tick();
  assert.equal(calls.length, 0);
  exclusive = false;
  let last;
  for (const path of [child, alias, repo, root]) {
    const gate = Promise.withResolvers();
    office.runner = () => gate.promise;
    last = ordinary(path);
    await queue.tick();
    assert.equal(calls.length, 0);
    gate.resolve(pass);
    await last.promise;
  }
  await queue.tick();
  assert.equal(queue.detail(id).status, 'running');
  assert.ok(office.state().blockedContinuationIds.includes(last.id));
  for (const path of [child, alias, repo, root, calls[0].run.workspace])
    assert.throws(() => ordinary(path), { status: 409 });
  for (const fields of [
    { kind: 'project-setup' },
    { candidateId: 'test' },
    { slackIntake: { id: 'slack' } },
    { automationIntake: { key: 'demo' } },
  ])
    assert.throws(() => ordinary(other, fields), { status: 409 });
  await ordinary(other).promise;
  queue.cancel(id);
  calls[0].resolve(pass);
  await turn();
  await ordinary(alias).promise;
});

test('history beyond 30, duplicate after restore and immutable outcome', async (t) => {
  const { open, calls } = fixture(t);
  const queue = open();
  const { id } = queue.enqueue(request())[1];
  for (let i = 0; i < 2; i++) {
    await queue.tick();
    calls[i].resolve(pass);
    await turn();
  }
  for (let i = 1; i <= 32; i++) queue.cancel(queue.enqueue(request(i))[1].id);
  assert.equal(queue.view(10).items.length, 10);
  queue.close();
  const reopened = open();
  assert.equal(reopened.detail(id).tasks[1].result.content, pass.content);
  assert.equal(reopened.enqueue(request())[1].id, id);
  await reopened.tick();
  assert.equal(calls.length, 2);
});

test('aborted preparation, changed load at launch, runner failure and possible secrets', async (t) => {
  const gate = Promise.withResolvers();
  const { open, calls } = fixture(t);
  const queue = open();
  const snapshot = queue.snapshot;
  queue.snapshot = () => gate.promise;
  const { id } = queue.enqueue(request())[1];
  const tick = queue.tick();
  await turn();
  queue.cancel(id);
  gate.resolve(await snapshot());
  await tick;
  assert.equal(queue.detail(id).status, 'cancelled');
  assert.equal(calls.length, 0);
  queue.snapshot = snapshot;
  let count = 0;
  queue.sample = async () => (++count === 1 ? healthy : { ...healthy, swapOutPages: 1 });
  const next = queue.enqueue(request(45))[1];
  await queue.tick();
  assert.equal(queue.detail(next.id).status, 'waiting');
  assert.equal(calls.length, 0);
  queue.sample = async () => healthy;
  await queue.tick();
  calls[0].reject(Error('sensitive raw log'));
  await turn();
  assert.equal(queue.detail(next.id).status, 'failed');
  const third = queue.enqueue(request(46))[1];
  await queue.tick();
  calls[1].resolve({ ...pass, content: 'xoxb-fixture-token' });
  await turn();
  assert.equal(queue.detail(third.id).status, 'failed');
  assert.doesNotMatch(
    readFileSync(queue.file, 'utf8'),
    /sensitive raw log|xoxb-fixture-token|test patch/,
  );
});

test('review rejects writing role, default commander effort and attachments', () => {
  const run = { kind: 'dot-review', workspace: tmpdir() };
  assert.throws(() => cliArgs(run, { id: 'builder', ...choice }));
  assert.throws(() => cliArgs(run, { id: 'commander', ...choice, effort: 'high' }));
  assert.throws(() => cliArgs({ ...run, imagePaths: ['x'] }, { id: 'reviewer', ...choice }));
});

test('catalog gates both actual CLI launches, isolates argv/environment and stops forbidden tool events', async (t) => {
  const { open, root, notified } = fixture(t, { resolve: undefined });
  const bin = join(root, 'codex-fixture.cjs');
  const env = {
    OFFICE_CODEX_BIN: bin,
    CODEX_HOME: root,
    OFFICE_SLACK_APP_TOKEN: 'fixture-do-not-send',
  };
  const old = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const install = (tool = false) =>
    writeFileSync(
      bin,
      '#!' +
        process.execPath +
        '\n' +
        'const fs=require("node:fs");' +
        'if(process.argv[2]==="--version"){console.log("codex-cli 1.2.3");process.exit(0)}' +
        'const args=process.argv.slice(2);const input=fs.readFileSync(0,"utf8");' +
        'const data={args,dir:process.cwd(),empty:fs.readdirSync(".").length===0,worker:process.env.AGENT_OFFICE_WORKER,unexpected:!!process.env.OFFICE_SLACK_APP_TOKEN};' +
        'fs.appendFileSync(process.env.CODEX_HOME+"/calls",JSON.stringify(data)+"\\n");' +
        (tool
          ? 'console.log(JSON.stringify({type:"item.started",item:{type:"command_execution"}}));'
          : '') +
        'console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:JSON.stringify(' +
        JSON.stringify(pass) +
        ')}}));' +
        'console.log(JSON.stringify({type:"turn.completed",usage:{input_tokens:11,output_tokens:7}}));',
      { mode: 0o700 },
    );
  install();
  const catalog = (effort) =>
    writeFileSync(
      join(root, 'models_cache.json'),
      JSON.stringify({
        fetched_at: new Date().toISOString(),
        client_version: '1.2.3',
        models: [
          {
            slug: choice.model,
            display_name: 'Example',
            visibility: 'list',
            default_reasoning_level: effort,
            supported_reasoning_levels: [{ effort }],
          },
        ],
      }),
    );
  const queue = open();
  const { id } = queue.enqueue(request())[1];
  await queue.tick();
  assert.equal(queue.detail(id).status, 'waiting');
  assert.deepEqual(queue.detail(id).tasks, []);
  assert.match(queue.detail(id).reason, /候補/);
  catalog('high');
  await queue.tick();
  assert.equal(queue.detail(id).status, 'failed');
  assert.equal(existsSync(join(root, 'calls')), false);
  catalog('ultra');
  const next = queue.enqueue(request(43))[1];
  for (let i = 0; i < 2; i++) {
    await queue.tick();
    await waitFor(() => queue.controllers.size === 0);
  }
  const completed = queue.detail(next.id);
  assert.equal(completed.status, 'completed', JSON.stringify(completed));
  const calls = readFileSync(join(root, 'calls'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(calls.length, 2);
  for (const [i, { args, dir, empty, worker, unexpected }] of calls.entries()) {
    assert.equal(dir, args[args.indexOf('-C') + 1]);
    assert.ok(empty && !unexpected && !existsSync(dir));
    assert.equal(worker, '1');
    assert.equal(args[args.indexOf('-m') + 1], choice.model);
    for (const flag of [
      'model_reasoning_effort="ultra"',
      '--ignore-user-config',
      '--strict-config',
      '--ephemeral',
      'permissions.expedition.filesystem={":workspace_roots"="read"}',
      'permissions.expedition.network.enabled=false',
      'mcp_servers={}',
      'web_search="disabled"',
    ])
      assert.ok(args.includes(flag), flag);
    for (const feature of [
      'apps',
      'plugins',
      'hooks',
      'multi_agent',
      'shell_tool',
      'unified_exec',
      'memories',
    ])
      assert.equal(args[args.indexOf(feature) - 1], '--disable');
    assert.ok(!args.includes('workspace-write'));
    const task = completed.tasks[i];
    assert.deepEqual(task.requested, choice);
    assert.deepEqual(task.resolved, choice);
    assert.deepEqual(task.launch, launch);
    assert.equal(task.usage.input_tokens, 11);
    assert.equal(task.exitCode, 0);
    assert.equal(task.independentExecutionVerification, 'unverified');
    assert.equal(task.catalog.cliVersion, 'codex-cli 1.2.3');
    assert.ok(task.spawnedAt && task.finishedAt && task.result);
  }
  install(true);
  const invalid = queue.enqueue(request(44))[1];
  await queue.tick();
  await waitFor(() => queue.controllers.size === 0);
  assert.equal(queue.detail(invalid.id).status, 'failed');
  assert.equal(notified.mock.callCount(), 0);
});

test('stale observation while persisting the launch cannot start either model', async (t) => {
  const { open, calls } = fixture(t);
  const queue = open();
  const { id } = queue.enqueue(request())[1];
  const save = queue.save;
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  queue.save = (file, rows) => {
    save(file, rows);
    if (rows[0].status === 'starting') t.mock.timers.tick(15000);
  };
  await queue.tick();
  assert.equal(calls.length, 0);
  assert.equal(queue.detail(id).status, 'waiting');
  assert.deepEqual(queue.detail(id).tasks, []);
});

test('the last durable stage determines whether restarting is safe', async (t) => {
  const { open, calls } = fixture(t);
  const gate = Promise.withResolvers();
  const first = open({ snapshot: () => gate.promise });
  const { id } = first.enqueue(request())[1];
  const preparing = first.tick();
  await turn();
  assert.equal(first.detail(id).status, 'preparing');
  first.close();
  const next = open();
  gate.reject(Error('aborted'));
  await preparing;
  assert.equal(next.detail(id).status, 'waiting');
  await next.tick();
  calls[0].resolve(pass);
  await turn();
  assert.equal(next.detail(id).status, 'review_pending');
  next.close();
  const deferred = Promise.withResolvers();
  const attempt = open({
    resolve: (id) => ({ role: { id, ...choice }, runner: () => deferred.promise }),
  });
  await attempt.tick();
  assert.equal(attempt.detail(id).status, 'starting');
  assert.deepEqual(
    attempt.detail(id).tasks.map((task) => task.role),
    ['commander', 'reviewer'],
  );
  assert.equal(attempt.detail(id).tasks[1].spawnedAt, undefined);
  const { scratch } = JSON.parse(readFileSync(attempt.file)).rows[0];
  assert.deepEqual(scratch, workspaceIdentity(scratch.path));
  assert.ok(scratch.path.includes(attempt.detail(id).tasks[1].attemptId));
  assert.equal('scratch' in attempt.detail(id), false);
  attempt.close();
  const final = open();
  assert.throws(() => final.confirmStopped(id), { status: 409 });
  deferred.resolve(pass);
  await turn();
  await final.tick();
  assert.equal(final.detail(id).status, 'needs_attention');
  assert.equal(calls.length, 1);
});

function reviewPanel(t) {
  const counts = {},
    items = {
      replaceChildren(...nodes) {
        this.nodes = nodes;
      },
      append(node) {
        this.nodes.push(node);
      },
    };
  const panel = { querySelector: (id) => (id === '#review-counts' ? counts : items) };
  const original = globalThis.document;
  globalThis.document = { createElement: (tag) => ({ tag }) };
  t.after(() => {
    if (original) globalThis.document = original;
    else delete globalThis.document;
  });
  return { panel, counts, items };
}

test('review panel shows order, waiting reason, result, errors and last known state when disconnected', async (t) => {
  const { renderReviewQueue } = await import('../public/experience.js');
  const { panel, counts, items } = reviewPanel(t);
  const view = { running: 0, waiting: 0, attention: 0, items: [] };
  renderReviewQueue(panel, view, true);
  assert.match(items.nodes[0].textContent, /依頼はありません/);
  renderReviewQueue(panel, { ...view, error: '過去の回答の安全性を確認できません' }, true);
  assert.match(counts.textContent, /過去の回答/);
  assert.match(items.nodes[0].textContent, /履歴を表示できません/);
  view.running = 1;
  view.waiting = 1;
  view.items = [
    { ...request(), sequence: 12, status: 'completed', verdict: 'revise' },
    { ...request(43), sequence: 13, status: 'running', role: 'reviewer' },
    { ...request(44), sequence: 14, status: 'waiting', reason: 'メモリ圧力が高いです' },
  ];
  renderReviewQueue(panel, view, true);
  assert.match(counts.textContent, /実行中 1件.*待機 1件.*メモリ/);
  assert.deepEqual(
    items.nodes.map((entry) => entry.value),
    [12, 13, 14],
  );
  assert.match(items.nodes[0].textContent, /#42.*完了.*指摘あり/);
  assert.match(items.nodes[1].textContent, /レビュワー/);
  assert.match(items.nodes[2].textContent, /未実行.*メモリ/);
  renderReviewQueue(panel, { ...view, error: '保存失敗' }, false);
  assert.match(counts.textContent, /保存失敗.*切断中/);
});

const MiB = 1024 ** 2;
const withFree = (bytes) => ({ ...healthy, freeBytes: bytes, availableBytes: bytes });
const atLimit = { ...withFree(150 * MiB), totalBytes: 8 * GiB, swapFreeBytes: 512 * MiB };
const peerHost = 'review-host';
const samplePatch = 'diff --git a/file.txt b/file.txt\n+example\n';

// Only the question project has a remote path. No copy of the review repo exists there.
function peerFixture(t) {
  const f = fixture(t);
  const dataDir = f.office.dataDir;
  const home = join(f.root, 'peer');
  mkdirSync(home);
  const question = { id: 'question', path: f.root };
  const project = {
    id: 'demo',
    path: f.repo,
    reviewRepo: request().repo,
    reviewPeerHost: peerHost,
  };
  const file = join(dataDir, 'projects.json');
  const register = (fields = {}) =>
    writeFileSync(
      file,
      JSON.stringify({
        projects: [
          question,
          { ...project, ...fields },
          { ...project, id: 'local', reviewPeerHost: undefined },
        ],
      }),
    );
  register();
  const projects = () => readProjects(file);
  const state = {
    local: withFree(511 * MiB),
    peer: atLimit,
    messages: [],
    jobs: [],
    result: pass,
  };
  const deps = {
    home,
    sample: async () => state.peer,
    getReviewer: (id) => ({
      role: { id, ...choice },
      runner: async (job) => {
        state.jobs.push(job);
        job.onSpawn(launch);
        job.onUsage({ input_tokens: 5 });
        const result = await state.result;
        job.onExit(0);
        return result;
      },
    }),
  };
  const deliver = (message, signal = new AbortController().signal) =>
    workerReply(message, signal, deps);
  function pool(fields = {}) {
    writeFileSync(
      join(dataDir, 'machines.json'),
      JSON.stringify({
        mode: 'auto',
        target: peerHost,
        projectId: question.id,
        localPath: question.path,
        remotePath: 'Projects/Question',
        ...fields,
      }),
    );
    return new MachinePool({
      dataDir,
      projects,
      request: async (host, message, signal) => {
        state.messages.push({ host, ...message });
        return (state.send ?? deliver)(message, signal);
      },
    });
  }
  const machines = pool();
  const open = (extra) =>
    f.open({
      machines,
      projectFor: (id) => projects().projects.find((p) => p.id === id),
      sample: async () => state.local,
      snapshot: async () => ({
        patch: samplePatch,
        patchHash: digest(samplePatch),
        mergeBase: 'c'.repeat(40),
        verify: async () => {},
      }),
      ...extra,
    });
  return { ...f, open, state, register, deps, machines, deliver, pool };
}

test('peer review thresholds, invalid samples and unchanged local reserves', () => {
  const time = Date.now();
  const issue = (patch, age = 0) => peerReviewLoadIssue({ ...atLimit, ...patch }, time - age, time);
  assert.equal(issue({ cpuPercent: 84.99, diskFreeBytes: GiB }, 14999), '');
  assert.ok(issue(withFree(150 * MiB - 1)));
  for (const swapFreeBytes of [
    512 * MiB - 1,
    null,
    undefined,
    '536870912',
    -1,
    NaN,
    Infinity,
    512 * MiB + 0.5,
  ]) {
    assert.ok(issue({ ...withFree(300 * MiB - 1), swapFreeBytes }));
    assert.equal(issue({ ...withFree(300 * MiB), swapFreeBytes }), '');
  }
  assert.ok(reviewLoadIssue(atLimit, time, false, time));
  assert.ok(reviewLoadIssue({ ...withFree(511 * MiB), swapFreeBytes: GiB }, time, false, time));
  assert.ok(issue({}, 15000));
  assert.ok(issue({}, -1));
  for (const key of Object.keys(healthy)) {
    for (const value of [null, undefined, NaN, -1, Infinity, '0'])
      assert.ok(issue({ [key]: value }));
  }
  for (const patch of [
    { pressure: 'warning' },
    { pressure: 'critical' },
    { swapOutPages: 1 },
    { cpuPercent: 85 },
    { diskFreeBytes: GiB - 1 },
    { freeBytes: GiB },
  ])
    assert.ok(issue(patch));
  for (const [occupied, min] of [
    [0, 512 * MiB],
    [1, GiB],
  ]) {
    assert.ok(reviewLoadIssue(withFree(min - 1), time, occupied, time));
    assert.equal(reviewLoadIssue(withFree(min), time, occupied, time), '');
  }
});

test('peer review restores both pending stages behind a local-only row and sends only checked data', async (t) => {
  const { open, state, calls, repo, register, deliver } = peerFixture(t);
  const { body } = createRepo(repo);
  register({ reviewPeerHost: undefined });
  const first = open();
  const skip = first.enqueue({ ...request(41), projectId: 'local' })[1].id;
  const { id } = first.enqueue(body)[1];
  await first.tick();
  assert.equal(state.messages.length, 0);
  await first.close();
  register();
  for (const [index, role] of ['commander', 'reviewer'].entries()) {
    const queue = open({ snapshot: reviewSnapshot });
    assert.equal(queue.detail(id).status, index ? 'review_pending' : 'waiting');
    await queue.tick();
    await waitFor(() => !queue.controllers.size);
    const row = queue.detail(id);
    assert.equal(row.status, index ? 'completed' : 'review_pending', row.reason);
    const task = row.tasks[index];
    assert.equal(task.destination, 'peer');
    assert.equal(task.peerHost, peerHost);
    assert.equal(task.role, role);
    assert.deepEqual(task.launch, launch);
    assert.deepEqual(task.resolved, choice);
    assert.equal(task.usage.input_tokens, 5);
    assert.equal(task.exitCode, 0);
    assert.ok(task.spawnedAt && task.finishedAt);
    const [probe, msg] = state.messages.slice(index * 2);
    assert.deepEqual(probe, { host: peerHost, op: 'review-status', version: protocol, role });
    assert.deepEqual(msg, {
      version: protocol,
      host: peerHost,
      op: 'review',
      id: task.attemptId,
      role,
      patch: msg.patch,
      patchHash: digest(msg.patch),
      ...(index ? { focus: pass.content } : {}),
    });
    assert.match(msg.patch, /\+new/);
    assert.equal(row.patchHash, msg.patchHash);
    assert.equal(queue.view().items[1].destination, 'peer');
    assert.doesNotMatch(
      JSON.stringify(msg),
      /dirty secret|dot-key|example\/demo|slack|Projects\/|remotePath|workspace|baseOid|headOid/i,
    );
    const job = state.jobs[index];
    assert.deepEqual(job.role, { id: role, ...choice });
    assert.equal(job.run.kind, 'dot-review');
    assert.ok(job.run.workspace.includes(task.attemptId));
    assert.ok(!existsSync(job.run.workspace));
    assert.deepEqual(JSON.parse(job.prompt.split('\n').at(-1)), {
      patch: msg.patch,
      ...(index ? { focus: pass.content } : {}),
    });
    assert.equal((await deliver(msg)).status, 'duplicate');
    assert.equal(queue.detail(skip).status, 'waiting');
    assert.doesNotMatch(readFileSync(queue.file, 'utf8'), /diff --git|dirty secret/);
    await queue.close();
  }
  assert.notEqual(state.messages[1].id, state.messages[3].id);
  assert.equal(state.jobs.length, 2);
  assert.equal(calls.length, 0);
});

test('peer review never routes a disabled, mismatched or revoked project or an old worker', async (t) => {
  const { open, pool, state, register, deliver } = peerFixture(t);
  const queue = open();
  const { id } = queue.enqueue(request())[1];
  for (const fields of [
    { reviewPeerHost: undefined },
    { reviewPeerHost: 'REVIEW-host' },
    { reviewPeerHost: peerHost + ' ' },
    { reviewPeerHost: true },
    { reviewRepo: 'other/repo' },
  ]) {
    register(fields);
    await queue.tick();
  }
  register();
  for (const config of [
    { mode: 'off' },
    { mode: 'monitor', localPath: undefined },
    { target: '-bad' },
    { target: 'other-host' },
    { projectId: 'missing' },
    { remotePath: '../other' },
  ]) {
    queue.machines = pool(config);
    await queue.tick();
  }
  assert.deepEqual(state.messages, []);
  queue.machines = pool();
  state.send = async () => ({ version: protocol, busy: false, ready: true, load: healthy });
  await queue.tick();
  assert.match(queue.detail(id).reason, /ワーカー/);
  state.send = async (message) => {
    const value = await deliver(message);
    register({ reviewPeerHost: 'other-host' });
    return value;
  };
  await queue.tick();
  register();
  state.send = deliver;
  const save = queue.save;
  queue.save = (file, rows) => {
    save(file, rows);
    if (rows[0].status === 'starting') register({ reviewPeerHost: undefined });
  };
  await queue.tick();
  assert.equal(queue.detail(id).status, 'waiting');
  assert.deepEqual(queue.detail(id).tasks, []);
  assert.equal(state.messages.length, 3);
  assert.ok(state.messages.every((m) => m.op === 'review-status'));
});

test('review waiting reasons identify both configured machines when both lack memory', async (t) => {
  const { open, pool, state } = peerFixture(t);
  const queue = open({ machines: pool({ localName: '作業機', peerName: '予備機' }) });
  state.peer = withFree(299 * MiB);
  const { id } = queue.enqueue(request())[1];
  await queue.tick();
  assert.equal(
    queue.detail(id).reason,
    '作業機はレビュー用の空きメモリが不足しています。予備機はレビュー用の空きメモリが不足しています',
  );
  assert.equal(state.jobs.length, 0);
});

test('peer review refuses fresh load changes before either launch without losing commander results', async (t) => {
  const { open, state, deps, calls } = peerFixture(t);
  const queue = open();
  const { id } = queue.enqueue(request())[1];
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const peer of [
    withFree(300 * MiB - 1),
    { ...withFree(150 * MiB - 1), swapFreeBytes: GiB },
    { ...healthy, swapOutPages: 1 },
    { ...healthy, pressure: 'warning' },
  ]) {
    state.peer = peer;
    await queue.tick();
  }
  assert.ok(state.messages.every((m) => m.op === 'review-status'));
  for (let index = 0; index < 2; index++) {
    let count = 0;
    deps.sample = async () => {
      if (++count === 1) return atLimit;
      if (index) t.mock.timers.tick(15000);
      return index ? healthy : { ...atLimit, swapFreeBytes: 512 * MiB - 1 };
    };
    await queue.tick();
    await turn();
    assert.equal(count, 2);
    assert.equal(queue.detail(id).status, index ? 'review_pending' : 'waiting');
    assert.equal(queue.detail(id).tasks.length, index);
    assert.equal(state.jobs.length, index);
    deps.sample = async () => atLimit;
    await queue.tick();
    await turn();
    assert.equal(state.jobs.length, index + 1);
  }
  assert.equal(queue.detail(id).status, 'completed');
  assert.equal(calls.length, 0);
});

test('peer review checks the post-run HEAD and rejects changed or unsafe input before SSH', async (t) => {
  const { open, state, repo, deliver } = peerFixture(t);
  const { body, ref, ancestor } = createRepo(repo);
  const queue = open({ snapshot: reviewSnapshot });
  const { id } = queue.enqueue(body)[1];
  state.send = async (message, signal) => {
    const response = await deliver(message, signal);
    if (message.op === 'review') ref('refs/pull/42/head', ancestor);
    return response;
  };
  await queue.tick();
  await waitFor(() => !queue.controllers.size);
  assert.equal(queue.detail(id).status, 'failed');
  assert.match(queue.detail(id).reason, /固定HEAD/);
  assert.equal(queue.detail(id).tasks[0].result, undefined);
  for (const [i, patch] of [samplePatch + 'password=example', samplePatch + 'changed'].entries()) {
    const next = queue.enqueue(request(46 + i))[1];
    queue.snapshot = async () => ({
      patch,
      patchHash: i ? digest(samplePatch) : digest(patch),
      verify: async () => {},
    });
    await queue.tick();
    assert.equal(queue.detail(next.id).status, 'failed');
  }
  assert.equal(state.messages.filter((m) => m.op === 'review').length, 1);
});

for (let attempt = 1; attempt <= 3; attempt++) {
  test('peer review shares the question lock and global slots ' + attempt, async (t) => {
    const { open, calls, deliver, deps, state } = peerFixture(t);
    const gate = Promise.withResolvers();
    state.result = gate.promise;
    const queue = open();
    const [first, second, third] = [42, 43, 44].map((pr) => queue.enqueue(request(pr))[1].id);
    state.local = withFree(512 * MiB);
    await Promise.all([queue.tick(), queue.tick()]);
    await turn();
    assert.equal(queue.detail(first).tasks[0].destination, 'local');
    assert.equal(queue.detail(second).tasks[0].destination, 'peer');
    assert.equal(queue.detail(third).status, 'waiting');
    assert.equal(queue.view().running, 2);
    assert.equal(state.jobs.length, 1);
    assert.equal(calls.length, 1);
    const job = state.jobs[0];
    assert.deepEqual(readdirSync(job.run.workspace), []);
    assert.equal(statSync(job.run.workspace).mode & 0o777, 0o500);
    const question = {
      version: protocol,
      op: 'question',
      id: randomUUID(),
      model: 'test',
      effort: 'high',
      instruction: 'example',
      remotePath: '.local',
      revision: '0'.repeat(40),
    };
    deps.getRunner = t.mock.fn(() => async () => pass);
    assert.equal((await deliver(question)).status, 'refused');
    assert.equal(deps.getRunner.mock.callCount(), 0);
    assert.equal((await deliver({ ...state.messages[1], id: randomUUID() })).status, 'refused');
    gate.resolve(pass);
    calls[0].resolve(pass);
    await turn();
    assert.equal(queue.detail(second).status, 'review_pending');
    const activeQuestion = deliver({ ...question, id: randomUUID() });
    const response = await deliver({ ...state.messages[1], id: randomUUID() });
    assert.equal(response.status, 'refused');
    await activeQuestion;
    assert.equal(deps.getRunner.mock.callCount(), 1);
    assert.equal(state.jobs.length, 1);
  });

  test(
    'peer review lost reply or unconfirmed stop stays reserved across restart ' + attempt,
    async (t) => {
      const { open, state, deliver, calls } = peerFixture(t);
      const queue = open();
      const { id } = queue.enqueue(request())[1];
      const late = Promise.withResolvers();
      state.send = async (message, signal) => {
        if (message.op === 'review-status') return deliver(message, signal);
        if (message.op === 'cancel') throw Error('offline');
        const result = await deliver(message, signal);
        if (attempt === 1) throw Error('disconnect');
        if (attempt === 2) return { ...result, patchHash: 'wrong' };
        await late.promise;
        throw Error('connection closed');
      };
      await queue.tick();
      await turn();
      if (attempt === 3) {
        queue.cancel(id);
        late.resolve();
        await turn();
        assert.equal(state.messages.at(-1).op, 'cancel');
        assert.equal(state.messages.at(-1).id, queue.detail(id).tasks[0].attemptId);
      }
      const row = queue.detail(id);
      assert.equal(row.status, 'needs_attention');
      assert.equal(row.tasks[0].finishedAt, undefined);
      assert.equal(row.tasks[0].result, undefined);
      await queue.close();
      const restored = open();
      state.local = healthy;
      await restored.tick();
      assert.equal(restored.busy, true);
      assert.equal(restored.detail(id).status, 'needs_attention');
      assert.equal(restored.enqueue(request())[1].id, id);
      assert.equal(state.jobs.length, 1);
      assert.equal(calls.length, 0);
      assert.equal(restored.confirmStopped(id).status, 'cancelled');
      await restored.tick();
      assert.equal(calls.length, 0);
    },
  );

  test(
    'peer review cancellation reserves the attempt before delayed delivery ' + attempt,
    async (t) => {
      const { open, state, deliver } = peerFixture(t);
      const queue = open();
      const { id } = queue.enqueue(request())[1];
      state.send = (message, signal) =>
        message.op === 'review'
          ? new Promise((_, reject) =>
              signal.addEventListener('abort', () => reject(Error('abort'))),
            )
          : deliver(message, signal);
      await queue.tick();
      const task = queue.detail(id).tasks[0];
      assert.equal(queue.cancel(id).status, 'cancelling');
      await turn();
      assert.equal(queue.detail(id).status, 'cancelled');
      assert.deepEqual(state.messages[2], {
        host: peerHost,
        op: 'cancel',
        version: protocol,
        id: task.attemptId,
      });
      assert.equal((await deliver(state.messages[1])).status, 'duplicate');
      assert.equal(state.jobs.length, 0);
      assert.equal(queue.busy, false);
    },
  );
}

test('peer review shutdown with a late response never releases an unconfirmed attempt', async (t) => {
  const { open, state, calls } = peerFixture(t);
  const gate = Promise.withResolvers();
  state.result = gate.promise;
  const queue = open();
  const { id } = queue.enqueue(request())[1];
  await queue.tick();
  await turn();
  const closing = queue.close();
  queue.finishClose(true);
  await closing;
  const restored = open();
  state.local = healthy;
  gate.resolve(pass);
  await turn();
  await restored.tick();
  assert.equal(restored.detail(id).status, 'needs_attention');
  assert.equal(restored.detail(id).tasks[0].result, undefined);
  assert.equal(state.jobs.length, 1);
  assert.equal(calls.length, 0);
});

test('peer review accepts only safe results with verified launch evidence', async (t) => {
  const { open, state, deliver } = peerFixture(t);
  const queue = open();
  for (const [i, extra] of [
    { launch: { ...launch, readOnly: false } },
    { launch: { ...launch, effort: 'high' } },
    { exitCode: 1 },
    { result: { ...pass, content: 'xoxb-fixture-token' } },
    {},
  ].entries()) {
    const { id } = queue.enqueue(request(50 + i))[1];
    if (i === 4) state.result = { ...pass, summary: 'password=hidden' };
    state.send = async (message, signal) => {
      const result = await deliver(message, signal);
      return message.op === 'review' ? { ...result, ...extra } : result;
    };
    await queue.tick();
    await turn();
    assert.equal(queue.detail(id).status, 'failed');
    assert.equal(queue.detail(id).tasks[0].result, undefined);
  }
  assert.doesNotMatch(readFileSync(queue.file, 'utf8'), /xoxb-|password=hidden/);
});

test('peer review confirms an already running worker stopped over a separate connection', async (t) => {
  const { open, state, deps, deliver } = peerFixture(t);
  const queue = open();
  const { id } = queue.enqueue(request())[1];
  const started = Promise.withResolvers();
  deps.getReviewer = (role) => ({
    role: { id: role, ...choice },
    runner: ({ signal, run, onSpawn }) => {
      onSpawn(launch);
      started.resolve(run.workspace);
      return new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(Error('stopped'))),
      );
    },
  });
  let remote;
  state.send = (message, signal) => {
    if (message.op !== 'review') return deliver(message, signal);
    remote = deliver(message); // The original SSH abort does not reach this worker.
    return new Promise((_, reject) =>
      signal.addEventListener('abort', () => reject(Error('offline'))),
    );
  };
  await queue.tick();
  const workspace = await started.promise;
  assert.equal(queue.cancel(id).status, 'cancelling');
  assert.equal((await remote).status, 'cancelled');
  await waitFor(() => !queue.controllers.size);
  assert.equal(queue.detail(id).status, 'cancelled');
  assert.equal(state.messages.at(-1).op, 'cancel');
  assert.equal(state.messages.at(-1).id, queue.detail(id).tasks[0].attemptId);
  assert.ok(!existsSync(workspace));
  assert.ok(!existsSync(join(deps.home, '.local/share/agent-office-peer/running')));
});

test('peer review rechecks route, observation age and local storage before dispatch', async (t) => {
  const { open, state, deliver, machines } = peerFixture(t);
  const queue = open();
  const { id } = queue.enqueue(request())[1];
  state.local = { ...atLimit, diskFreeBytes: GiB - 1 };
  await queue.tick();
  assert.equal(state.messages.length, 0);
  state.local = atLimit;
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  state.send = async (message) => {
    const data = await deliver(message);
    t.mock.timers.tick(15000);
    return data;
  };
  await queue.tick();
  assert.equal(queue.detail(id).status, 'waiting');
  state.send = async (message) => {
    const data = await deliver(message);
    machines.config = { ...machines.config, target: 'another-host' };
    return data;
  };
  await queue.tick();
  assert.deepEqual(
    state.messages.map((m) => m.op),
    ['review-status', 'review-status'],
  );
  assert.deepEqual(queue.detail(id).tasks, []);
});
