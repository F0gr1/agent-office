import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Office } from '../orchestrator.mjs';
import { resolveProjectInput } from '../projects.mjs';
import { SlackOffice, readSlackRun, slackHistory } from '../lib/slack-office.mjs';
import { ProjectAutomation, persistedRun } from '../lib/project-automation.mjs';
import { continuationBlocked, selectionAfterUpdate } from '../public/experience.js';

const pass = { summary: 'ok', content: 'ok', verdict: 'pass', issues: [], checks: [] };
const question = (workspace) => ({ workspace, kind: 'question', instruction: '質問' });
const ordinary = (workspace) => ({ workspace, instruction: '作業', specialists: [] });
const follow = (run) => ({ continueFromRunId: run.id, instruction: '続き' });
const conflict = { status: 409 };

function fixture(t, runner = async () => pass, hostServices) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'parallel-office-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const a = join(root, 'a'),
    b = join(root, 'a-2'),
    child = join(a, 'child'),
    alias = join(root, 'alias');
  mkdirSync(child, { recursive: true });
  mkdirSync(b);
  symlinkSync(a, alias);
  const office = new Office({
    dataDir: join(root, 'data'),
    workspaceRoot: root,
    runtime: { available: true },
    runner,
    hostServices,
  });
  return { office, a, b, child, alias };
}

test('ordinary, question and both continuations respect physical paths and keep selection', async (t) => {
  const { office, a, b, child, alias } = fixture(t);
  const source = office.start(ordinary(b));
  await source.promise;
  const first = office.start(question(alias));
  assert.equal(first.workspace, a);
  for (const path of [a, alias, child, join(alias, 'child'), join(a, 'missing')])
    assert.throws(() => office.start(ordinary(path)), conflict);
  assert.equal(continuationBlocked(office.state(), source), false);
  const second = office.start(follow(source));
  assert.equal(second.workspace, b);
  assert.equal(continuationBlocked(office.state(), source), true);
  assert.throws(() => office.start(follow(source)), conflict);
  assert.equal(office.state().activeRunId, second.id);
  assert.equal(selectionAfterUpdate(office.runs, first.id, second.id), first.id);
  assert.equal(selectionAfterUpdate(office.runs, null, second.id), second.id);
  await first.promise;
  assert.equal(selectionAfterUpdate(office.runs, first.id, second.id), first.id);
  const nested = office.start(ordinary(child));
  assert.throws(() => office.start(question(alias)), conflict);
  assert.throws(() => office.start(follow(first)), conflict);
  await nested.promise;
  const continued = office.start(follow(first));
  assert.equal(continued.kind, 'question');
  await Promise.all([continued.promise, second.promise]);
  assert.equal(office.state().activeRunId, null);
  assert.equal(continuationBlocked(office.state(), { ...source, archived: true }), true);
  assert.equal(selectionAfterUpdate(office.runs, 'removed', null), continued.id);
});

test('unresolvable or redirected active workspace prevents parallel intake', async (t) => {
  const { office, a, b } = fixture(t);
  const run = office.start(question(a));
  renameSync(a, a + '-moved');
  assert.throws(() => office.start(ordinary(b)), conflict);
  symlinkSync(b, a);
  assert.throws(() => office.start(ordinary(a + '-moved')), conflict);
  renameSync(a, a + '-link');
  mkdirSync(a);
  assert.throws(() => office.start(ordinary(a + '-moved')), conflict);
  await run.promise;
});

test('Mac Data volume aliases block the same directory and descendants in both directions', async (t) => {
  const { office, a, child, b } = fixture(t);
  const alias = join('/System/Volumes/Data', a);
  if (!existsSync(alias) || realpathSync.native(alias) === a)
    return t.skip('requires a distinct Data volume path');
  const identity = (path) => {
    const { dev, ino } = statSync(path, { bigint: true });
    return [dev, ino];
  };
  assert.deepEqual(identity(alias), identity(a));
  const source = office.start(question(alias));
  await source.promise;
  for (const [active, blocked] of [
    [a, alias],
    [child, alias],
    [alias, child],
    [a, join(alias, 'child')],
    [join(alias, 'child'), a],
  ]) {
    const run = office.start(ordinary(active));
    assert.throws(() => office.start(question(blocked)), conflict);
    assert.throws(() => office.start(follow(source)), conflict);
    assert.equal(continuationBlocked(office.state(), source), true);
    const independent = office.start(question(b));
    await Promise.all([run.promise, independent.promise]);
  }
});

test('project paths require the same directory and use the saved workspace spelling', async (t) => {
  const { office, a, b, alias, child } = fixture(t);
  const project = { id: 'a', label: 'A', path: alias };
  for (const path of [b, child, join(a, 'missing')])
    assert.throws(() => office.start({ ...ordinary(a), project: { ...project, path } }), {
      status: 400,
    });
  const first = office.start({ ...ordinary(a), project });
  await first.promise;
  assert.equal(first.project.path, a);
  assert.equal(project.path, alias);
  // A previous version saved the registered spelling separately. Preserve that history.
  first.project.path = b;
  assert.throws(() => office.start(follow(first)), { status: 400 });
  first.project.path = alias;
  const next = office.start(follow(first));
  await next.promise;
  assert.equal(first.project.path, alias);
  assert.equal(next.project.path, a);
  assert.equal(next.status, 'completed');
});

function registeredFixture(t) {
  const { office, a, b } = fixture(t);
  const upper = join(office.workspaceRoot, 'A');
  const path = existsSync(upper) ? upper : a;
  const catalog = { projects: [{ id: 'a', label: 'A', path, available: true }] };
  const input = resolveProjectInput({ workspace: path, projectId: 'a' }, catalog);
  const row = {
    id: randomUUID(),
    projectId: 'a',
    registeredPath: path,
    workspace: input.workspace,
  };
  return { office, a, b, input, row };
}

test('Slack reconciles a registered question even if native realpath changes case', async (t) => {
  const { office, input, row } = registeredFixture(t);
  const slack = new SlackOffice({
    dataDir: office.dataDir,
    config: { teamId: 'T', appId: 'A', channels: { C: 'a' } },
    projectFor: () => input.project,
    findRun: (id) => readSlackRun(office, id),
    busy: () => false,
    start: ({ id, ...body }) =>
      office.start({ ...body, ...input, slackIntake: { id, history: [] } }),
    api: async (method) =>
      method === 'conversations.info'
        ? { channel: { id: 'C', is_ext_shared: false } }
        : { channel: 'C', ts: '1700000001.000001' },
  });
  slack.botUser = 'BOT';
  slack.intake({
    ...row,
    key: 'a'.repeat(64),
    team: 'T',
    app: 'A',
    channel: 'C',
    botUser: 'BOT',
    question: '質問',
  });
  await office.runs[0].promise;
  await slack.tick();
  assert.ok(!slack.broken);
  assert.equal(slack.rows.get('a'.repeat(64)).stage, 'done');
});

test('automation, question history and parallel intake agree on a registered workspace', async (t) => {
  const { office, a, b, input, row } = registeredFixture(t);
  const automation = new ProjectAutomation({
    dataDir: office.dataDir,
    findRun: (id) => persistedRun(office, id),
  });
  const task = { ...row, key: 'b'.repeat(64), action: 'task' };
  const run = office.start({
    ...ordinary(input.workspace),
    project: input.project,
    automationIntake: task,
  });
  await run.promise;
  await automation.step(task, { ...row, config: {} });
  assert.equal(automation.rows.get(task.key).stage, 'started');
  assert.equal(slackHistory(office, input.project)[0].id, run.id);
  const ref = office.start({ ...question(input.workspace), ...input, questionRunId: run.id });
  assert.equal(ref.questionContext.id, run.id);
  assert.throws(() => office.start(ordinary(a)), conflict);
  const other = office.start(ordinary(b));
  await Promise.all([ref.promise, other.promise]);
});

test('stopping either ID leaves the other running, selected and able to finish', async (t) => {
  for (const stopNewest of [false, true]) {
    const release = Promise.withResolvers();
    const { office, a, b } = fixture(t, ({ signal }) =>
      Promise.race([
        release.promise,
        new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(Error('stop')), { once: true }),
        ),
      ]),
    );
    const first = office.start(ordinary(a));
    const second = office.start(question(b));
    await new Promise((resolve) => setImmediate(resolve));
    const [stop, keep] = stopNewest ? [second, first] : [first, second];
    assert.equal(office.cancel(stop.id), true);
    assert.throws(() => office.start(question(stop.workspace)), conflict);
    await stop.promise;
    assert.equal(stop.status, 'cancelled');
    assert.equal(office.cancel(stop.id), false);
    assert.equal(office.state().activeRunId, keep.id);
    assert.equal(office.controllers.get(keep.id).signal.aborted, false);
    assert.equal(
      keep.events.some((e) => e.type === 'stopping'),
      false,
    );
    release.resolve(pass);
    await keep.promise;
    assert.equal(keep.status, 'completed');
    assert.equal(office.state().activeRunId, null);
  }
});

test('finalization protects history and workspace until finish resolves', async (t) => {
  const finishing = Promise.withResolvers(),
    release = Promise.withResolvers();
  const { office, a, b } = fixture(t, async () => pass, {
    prepare: async () => ({}),
    async finish(run) {
      if (run.workspace === a) {
        finishing.resolve();
        await release.promise;
      }
      return { status: 'saved' };
    },
  });
  const first = office.start(question(a));
  await finishing.promise;
  assert.equal(first.status, 'completed');
  assert.equal(office.cancel(first.id), false);
  assert.throws(() => office.start(follow(first)), conflict);
  assert.throws(() => office.start(ordinary(a)), conflict);
  assert.equal(continuationBlocked(office.state(), first), true);
  for (let i = 0; i < 31; i++) await office.start(question(b)).promise;
  assert.ok(office.runs.includes(first));
  assert.equal(existsSync(join(office.dataDir, 'archive', first.id + '.json')), false);
  release.resolve();
  await first.promise;
  assert.equal(continuationBlocked(office.state(), first), false);
  await office.start(follow(first)).promise;
  assert.equal(existsSync(join(office.dataDir, 'archive', first.id + '.json')), true);
});

test('all 31 live runs remain cancellable, and history shrinks after completion', async (t) => {
  const { office } = fixture(t);
  const runs = Array.from({ length: 31 }, (_, i) => {
    const path = join(office.workspaceRoot, String(i));
    mkdirSync(path);
    return office.start(question(path));
  });
  assert.equal(office.runs.length, 31);
  assert.equal(office.cancel(runs[0].id), true);
  await Promise.all(runs.map((run) => run.promise));
  assert.equal(runs[0].status, 'cancelled');
  assert.ok(runs.slice(1).every((run) => run.status === 'completed'));
  assert.equal(office.runs.length, 30);
  assert.equal(office.controllers.size, 0);
});

test('setup, expedition candidate and external intakes remain exclusive in both directions', async (t) => {
  const { office, a, b } = fixture(t);
  for (const input of [
    { ...ordinary(a), kind: 'project-setup' },
    { ...ordinary(a), candidateId: 'candidate' },
    { ...question(a), slackIntake: { id: 'slack', history: [] } },
    { ...ordinary(a), automationIntake: { id: 'automation', key: 'key' } },
  ]) {
    const regular = office.start(question(b));
    assert.throws(() => office.start(input), conflict);
    await regular.promise;
    const exclusive = office.start(input);
    assert.throws(() => office.start(question(b)), conflict);
    await exclusive.promise;
  }
});

test('a restored history folder becomes available while the other project is running', async (t) => {
  const { office, a, b } = fixture(t);
  const prior = office.start(question(a));
  await prior.promise;
  const reloaded = new Office({
    dataDir: office.dataDir,
    workspaceRoot: office.workspaceRoot,
    runtime: { available: true },
    runner: async () => pass,
  });
  const saved = reloaded.runs[0];
  renameSync(a, a + '-offline');
  const other = reloaded.start(question(b));
  assert.equal(continuationBlocked(reloaded.state(), saved), true);
  renameSync(a + '-offline', a);
  assert.equal(continuationBlocked(reloaded.state(), saved), false);
  const resumed = reloaded.start(follow(saved));
  assert.equal(other.status, 'running');
  await Promise.all([other.promise, resumed.promise]);
  assert.equal(resumed.status, 'completed');
});
