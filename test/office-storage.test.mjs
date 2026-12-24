import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActivityTracker } from '../lib/activity.mjs';
import { readSlackRun } from '../lib/slack-office.mjs';
import { Office } from '../orchestrator.mjs';

const pass = { verdict: 'pass', summary: '回答済み', content: '回答', issues: [], checks: [] };
const question = (workspace) => ({ kind: 'question', workspace, instruction: '質問' });

function setup(t, runner = async () => pass) {
  const workspaceRoot = fs.mkdtempSync(join(tmpdir(), 'office-storage-'));
  const dataDir = join(workspaceRoot, 'data');
  const file = join(dataDir, 'state.json');
  const open = () => new Office({ dataDir, workspaceRoot, runtime: { available: true }, runner });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => fs.rmSync(workspaceRoot, { recursive: true, force: true }));
  return { dataDir, workspaceRoot, file, open, read: () => JSON.parse(fs.readFileSync(file)) };
}

// Fail only the chosen write in the test directory. Leave a short write just as a full disk can.
function inject(t, target, code = 'ENOSPC', method = 'writeFileSync') {
  const original = fs[method];
  const fault = { code, attempts: 0 };
  const mock = t.mock.method(fs, method, (file, ...args) => {
    if (fault.code && file === target) {
      fault.attempts++;
      if (method === 'writeFileSync') original(file, '{');
      throw Object.assign(Error('injected'), { code: fault.code });
    }
    return original(file, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  return fault;
}

test('進捗の容量不足でも並行依頼は完了・中止でき、復旧時に最新状態を一度だけ通知する', async (t) => {
  const workers = [];
  const { open, workspaceRoot, file, read } = setup(t, ({ onEvent }) => {
    const gate = Promise.withResolvers();
    workers.push({ tracker: new ActivityTracker(onEvent), gate });
    return gate.promise;
  });
  const office = open();
  const saved = [];
  const notices = [];
  office.onRunSaved = (run) => saved.push(read().runs.find((r) => r.id === run.id));
  office.listeners.add((state) => notices.push(state.storageError?.code));
  const runs = ['a', 'b'].map((name) => {
    const dir = join(workspaceRoot, name);
    fs.mkdirSync(dir);
    return office.start(question(dir));
  });
  await Promise.resolve();
  const before = read();
  const fault = inject(t, file + '.tmp');
  workers[0].tracker.ingest({ type: 'turn.started' });
  workers[1].tracker.ingest({ type: 'turn.completed' });
  assert.equal(office.state().storageError.code, 'ENOSPC');
  assert.equal(notices.at(-1), 'ENOSPC');
  assert.equal(fault.attempts, 1);
  assert.equal(fs.existsSync(file + '.tmp'), false);
  assert.equal(office.cancel(runs[1].id), true);
  for (const { gate } of workers) gate.resolve(pass);
  await Promise.all(runs.map((run) => run.promise));
  assert.deepEqual(
    runs.map((run) => run.status),
    ['completed', 'cancelled'],
  );
  assert.ok(runs.every((run) => office.busy(run)));
  assert.equal(office.controllers.size, 0);
  assert.deepEqual(saved, []);
  assert.deepEqual(read(), before);
  const attempts = fault.attempts;
  t.mock.timers.tick(5000);
  assert.equal(fault.attempts, attempts + 1);
  fault.code = null;
  t.mock.timers.tick(5000);
  assert.equal(office.state().storageError, null);
  assert.equal(notices.at(-1), undefined);
  assert.ok(runs.every((run) => !office.busy(run)));
  assert.equal(office.persist(), true);
  t.mock.timers.tick(5000);
  assert.equal(workers.length, 2);
  assert.deepEqual(saved.map((r) => r.status).sort(), ['cancelled', 'completed']);
  assert.ok(saved.every((r) => !r.promise && r.events.some((e) => e.type === 'activity')));
  assert.deepEqual(read().runs, JSON.parse(JSON.stringify(office.runs)));
});

test('進行中に容量が戻ると最新の進捗から保存を再開し、依頼を再実行しない', async (t) => {
  const gate = Promise.withResolvers();
  const workers = [];
  const { open, workspaceRoot, file, read } = setup(t, ({ onEvent }) => {
    workers.push(new ActivityTracker(onEvent));
    return gate.promise;
  });
  const office = open();
  const input = question(workspaceRoot);
  const run = office.start(input);
  await Promise.resolve();
  const fault = inject(t, file + '.tmp');
  workers[0].ingest({ type: 'turn.started' });
  assert.throws(() => office.start(input), { status: 507 });
  workers[0].ingest({ type: 'turn.completed' });
  fault.code = null;
  t.mock.timers.tick(5000);
  assert.equal(office.storageError, null);
  assert.equal(read().runs[0].status, 'running');
  assert.equal(read().runs[0].agents.commander.progress.phase, 'finalizing');
  assert.throws(() => office.start(input), { status: 409 });
  gate.resolve(pass);
  await run.promise;
  assert.equal(read().runs[0].status, 'completed');
  assert.equal(workers.length, 1);
});

test('受付時の容量超過で依頼・受付記録・新規添付・準備用バックアップを取り消す', async (t) => {
  let starts = 0;
  const { workspaceRoot, dataDir, file, open, read } = setup(t, async () => {
    starts++;
    return pass;
  });
  const office = open();
  fs.writeFileSync(join(workspaceRoot, 'AGENTS.md'), '# existing');
  const fault = inject(t, file + '.tmp', 'EDQUOT', 'renameSync');
  const receipt = { requestId: randomUUID(), hash: 'test' };
  const input = {
    workspace: workspaceRoot,
    instruction: '準備',
    kind: 'project-setup',
    specialists: [],
    receipt,
    attachments: [{ name: 'sample.txt', dataBase64: 'eA==' }],
  };
  const seen = [];
  office.listeners.add((state) => seen.push(state.runs.length));
  assert.throws(() => office.start(input), { status: 507 });
  assert.throws(() => office.start(input), { status: 507 });
  assert.equal(office.storageError.code, 'EDQUOT');
  assert.equal(office.controllers.size, 0);
  assert.equal(starts, 0);
  assert.deepEqual(office.receipts, {});
  assert.deepEqual(office.runs, []);
  assert.ok(seen.every((count) => count === 0));
  assert.deepEqual(read(), { runs: [], receipts: {} });
  assert.equal(fs.existsSync(file + '.tmp'), false);
  for (const name of ['attachments', 'preparation-backups'])
    assert.deepEqual(fs.readdirSync(join(dataDir, name)), []);
  fault.code = null;
  const run = office.start(input);
  await run.promise;
  assert.equal(read().receipts[receipt.requestId].id, run.id);
  assert.equal(office.runs.length, 1);
  assert.equal(run.status, 'completed');
});

test('Slackの最終保存待ちを復旧後に解消し、再起動時も完了を維持する', async (t) => {
  const gate = Promise.withResolvers();
  const { open, workspaceRoot, file } = setup(t, () => gate.promise);
  const office = open();
  const run = office.start({
    ...question(workspaceRoot),
    slackIntake: { id: randomUUID(), history: [] },
  });
  await Promise.resolve();
  const fault = inject(t, file + '.tmp');
  gate.resolve(pass);
  await run.promise;
  assert.ok(readSlackRun(office, run.id).promise);
  fault.code = null;
  t.mock.timers.tick(5000);
  assert.equal(readSlackRun(office, run.id).promise, undefined);
  assert.equal(open().runs[0].status, 'completed');
});

for (const failAt of ['archive', 'state'])
  test(`履歴退避中の${failAt}保存失敗時は既存30件を保持し、未受理の依頼を復旧時に実行しない`, async (t) => {
    const { open, workspaceRoot, file, dataDir, read } = setup(t);
    const office = open();
    office.runs = Array.from({ length: 30 }, () => ({ id: randomUUID(), status: 'completed' }));
    office.persist();
    const before = read();
    const archive = join(dataDir, 'archive', office.runs.at(-1).id + '.json');
    const fault = inject(t, (failAt === 'archive' ? archive : file) + '.tmp');
    assert.throws(() => office.start(question(workspaceRoot)), { status: 507 });
    assert.deepEqual(office.runs, before.runs);
    assert.deepEqual(read(), before);
    assert.equal(fs.existsSync(archive), false);
    assert.equal(fs.existsSync(archive + '.tmp'), false);
    assert.equal(fs.existsSync(file + '.tmp'), false);
    fault.code = null;
    t.mock.timers.tick(5000);
    assert.deepEqual(read(), before);
    await office.start(question(workspaceRoot)).promise;
    assert.deepEqual(JSON.parse(fs.readFileSync(archive)), before.runs.at(-1));
    assert.equal(read().runs.length, 30);
  });

test('未保存の受け入れを公開せず、保存を回復してから再度受け入れられる', async (t) => {
  const { open, workspaceRoot, file, read } = setup(t);
  const office = open();
  const run = office.start(question(workspaceRoot));
  await run.promise;
  const before = JSON.stringify(run);
  const fault = inject(t, file + '.tmp');
  assert.throws(() => office.accept(run.id), { status: 507 });
  assert.equal(JSON.stringify(run), before);
  fault.code = null;
  assert.equal(office.accept(run.id).status, 'accepted');
  assert.equal(read().runs[0].events.filter((e) => e.type === 'accepted').length, 1);
});

test('再起動時に書き込めなくても旧ファイルを保護し、中断判定を復旧後に保存する', (t) => {
  const { open, file, read } = setup(t);
  open();
  fs.writeFileSync(
    file,
    JSON.stringify({ runs: [{ id: randomUUID(), status: 'running', agents: {} }] }),
  );
  const fault = inject(t, file + '.tmp', 'EDQUOT');
  const office = open();
  assert.equal(office.state().storageError.code, 'EDQUOT');
  assert.equal(office.runs[0].status, 'needs_attention');
  assert.equal(read().runs[0].status, 'running');
  fault.code = null;
  t.mock.timers.tick(5000);
  assert.equal(read().runs[0].status, 'needs_attention');
});

test('容量以外の書き込みエラーは握りつぶさない', (t) => {
  const { open, workspaceRoot, file } = setup(t);
  const office = open();
  inject(t, file + '.tmp', 'EIO');
  assert.throws(() => office.start(question(workspaceRoot)), { code: 'EIO' });
  assert.equal(office.runs.length, 0);
  assert.equal(office.controllers.size, 0);
  assert.equal(office.storageError, null);
});

test('一時ファイルと同名の既存ディレクトリを削除しない', (t) => {
  const { open, file } = setup(t);
  const office = open();
  const folder = file + '.tmp';
  fs.mkdirSync(folder);
  fs.writeFileSync(join(folder, 'existing'), 'keep');
  assert.throws(() => office.persist(), { code: 'EISDIR' });
  assert.equal(fs.readFileSync(join(folder, 'existing'), 'utf8'), 'keep');
});
