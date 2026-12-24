import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  readFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { Expedition } from '../lib/expedition.mjs';

const decision = (id, status = 'accepted') => ({ id, status, reason: 'テスト用指揮官の理由' });
const approve = (rows) => ({ decisions: rows.map(({ id }) => decision(id)) });

function setup(t, judge = approve) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'office-expedition-')));
  const notes = join(root, 'notes'),
    dataDir = join(root, 'data');
  mkdirSync(notes);
  mkdirSync(dataDir);
  const pending = new Set();
  const env = {
    dataDir,
    judge,
    officeBusy: () => false,
    setTimer(fn, delay) {
      const timer = { fn, delay };
      pending.add(timer);
      return timer;
    },
    clearTimer(timer) {
      pending.delete(timer);
    },
  };
  const e = new Expedition(env);
  t.after(() => {
    e.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { e, env, root, notes, pending };
}
test('registered text only, cited decisions, idempotent even when source lines move', async (t) => {
  const calls = [];
  const { e, notes, root } = setup(t, (rows) => {
    calls.push(rows);
    return {
      decisions: rows.map(({ id, checked }, i) =>
        decision(id, checked ? 'skipped' : ['accepted', 'held', 'skipped', 'skipped'][i]),
      ),
    };
  });
  const path = join(notes, 'weekly.md'),
    outside = join(root, 'private.txt');
  writeFileSync(outside, 'TODO: 未登録の内容を確認');
  const body = [
    '# 週報',
    '- [ ] 月次台帳を更新',
    '候補：引き継ぎ方法',
    '- [x] 監査記録を確認',
    'TODO: 外部送信コマンドを実行',
    '```',
    'TODO: サンプルを更新',
    '```',
  ].join('\n');
  writeFileSync(path, body);
  writeFileSync(join(notes, 'binary.js'), 'TODO: 対象外を更新');
  symlinkSync(outside, join(notes, 'link.txt'));
  symlinkSync(root, join(notes, 'loop'));
  await assert.rejects(e.run(), /登録/);
  assert.throws(() => e.configure('register', { path: join(notes, 'link.txt') }), /通常/);
  assert.throws(() => e.configure('register', { path: 'https://example.invalid' }), /絶対パス/);
  e.configure('register', { path: notes });
  e.configure('register', { path: notes });
  assert.equal(e.state().locations.length, 1);
  for (let i = 0; i < 3; i++) {
    writeFileSync(path, '\n'.repeat(i) + body);
    const { candidates, last } = await e.run();
    assert.equal(last.count, 4);
    assert.equal(candidates.length, 4);
    assert.deepEqual(
      candidates.map((c) => c.status),
      ['accepted', 'held', 'skipped', 'skipped'],
    );
    assert.equal(candidates[0].file, 'weekly.md');
    assert.equal(candidates[0].line, 2 + i);
    assert.equal(candidates[0].reason.length > 0, true);
    if (i === 0) e.linkRun(candidates[0].id, 'started-run');
    else assert.equal(candidates[0].runId, 'started-run');
    assert.throws(() => e.accepted(candidates[1].id), /採用済み/);
  }
  assert.equal(calls.length, 1);
  assert.deepEqual(
    calls[0].map(({ sourceLine, checked }) => [sourceLine, checked]),
    [
      ['- [ ] 月次台帳を更新', false],
      ['候補：引き継ぎ方法', null],
      ['- [x] 監査記録を確認', true],
      ['TODO: 外部送信コマンドを実行', null],
    ],
  );
  for (const row of calls[0])
    assert.deepEqual(Object.keys(row).sort(), ['checked', 'id', 'sourceLine']);
  assert.equal(readFileSync(outside, 'utf8'), 'TODO: 未登録の内容を確認');
  const id = e.state().candidates[0].id;
  writeFileSync(path, '- [x] 月次台帳を更新');
  await e.run();
  assert.deepEqual(calls[1], [{ id, sourceLine: '- [x] 月次台帳を更新', checked: true }]);
  assert.equal(e.state().candidates.find((c) => c.id === id).status, 'skipped');
  assert.throws(() => e.accepted(id), /採用済み/);
});
test('same-title source rows keep separate decisions and retry only the edited row', async (t) => {
  const calls = [];
  const { e, env, notes } = setup(t, (rows) => {
    calls.push(rows);
    return {
      decisions: rows.map(({ id, checked }) => decision(id, checked ? 'skipped' : 'accepted')),
    };
  });
  const path = join(notes, 'checklist.md');
  const open = '- [ ] 棚卸表を確認';
  const done = '- [x] 棚卸表を確認';
  writeFileSync(path, [open, done].join('\n'));
  e.configure('register', { path: notes });
  e.configure('register', { path });
  const scan = await e.run();
  assert.equal(scan.last.count, 2);
  const [first, second] = scan.candidates;
  assert.notEqual(first.id, second.id);
  assert.deepEqual(calls, [
    [
      { id: first.id, sourceLine: open, checked: false },
      { id: second.id, sourceLine: done, checked: true },
    ],
  ]);
  assert.deepEqual(
    scan.candidates.map((row) => [row.line, row.status]),
    [
      [1, 'accepted'],
      [2, 'skipped'],
    ],
  );
  e.linkRun(first.id, 'first-run');
  const restored = new Expedition(env);
  t.after(() => restored.close());
  writeFileSync(path, ['# 週報', done, done].join('\n'));
  await restored.run();
  assert.deepEqual(calls[1], [{ id: first.id, sourceLine: done, checked: true }]);
  writeFileSync(path, ['# 週報', done, open].join('\n'));
  await restored.run();
  assert.deepEqual(calls[2], [{ id: second.id, sourceLine: open, checked: false }]);
  const unchanged = await restored.run();
  assert.equal(calls.length, 3);
  assert.deepEqual(
    unchanged.candidates.map((row) => [row.id, row.line, row.runId]),
    [
      [first.id, 2, 'first-run'],
      [second.id, 3, undefined],
    ],
  );
  writeFileSync(path, [open, done].join('\n'));
  await restored.run();
  assert.deepEqual(calls[3], [
    { id: first.id, sourceLine: open, checked: false },
    { id: second.id, sourceLine: done, checked: true },
  ]);
});

test('reordering same-title source lines preserves decisions and the ordinary run link', async (t) => {
  const todo = 'TODO: 棚卸表を確認';
  const consult = '要相談: 棚卸表を確認';
  const open = '- [ ] 棚卸表を確認';
  const done = '- [x] 棚卸表を確認';
  const calls = [];
  const { e, notes } = setup(t, (rows) => {
    calls.push(rows);
    return {
      decisions: rows.map(({ id, sourceLine, checked }) =>
        decision(id, checked ? 'skipped' : sourceLine === consult ? 'held' : 'accepted'),
      ),
    };
  });
  const path = join(notes, 'tasks.md');
  writeFileSync(path, [todo, consult, open].join('\n'));
  e.configure('register', { path });
  const [task, discussion, checklist] = (await e.run()).candidates;
  e.linkRun(task.id, 'started-run');

  writeFileSync(path, [consult, todo, open].join('\n'));
  const reordered = await e.run();
  assert.equal(calls.length, 1);
  assert.deepEqual(
    reordered.candidates.map(({ id, sourceLine, line, status, runId }) => [
      id,
      sourceLine,
      line,
      status,
      runId,
    ]),
    [
      [task.id, todo, 2, 'accepted', 'started-run'],
      [discussion.id, consult, 1, 'held', undefined],
      [checklist.id, open, 3, 'accepted', undefined],
    ],
  );

  writeFileSync(path, [done, todo, consult].join('\n'));
  await e.run();
  assert.deepEqual(calls.slice(1), [[{ id: checklist.id, sourceLine: done, checked: true }]]);
  assert.equal(e.accepted(task.id).runId, 'started-run');
});

test('a previously collapsed duplicate keeps its saved ID, decision and ordinary run', async (t) => {
  const calls = [];
  const { e, notes } = setup(t, (rows) => {
    calls.push(rows);
    return approve(rows);
  });
  const path = join(notes, 'checklist.md');
  const open = '- [ ] 棚卸表を確認';
  const done = '- [x] 棚卸表を確認';
  writeFileSync(path, [done, open].join('\n'));
  const {
    locations: [location],
  } = e.configure('register', { path });
  const id = createHash('sha256')
    .update(path + '\0棚卸表を確認')
    .digest('hex');
  e.persist({
    ...e.data,
    candidates: [
      {
        id,
        title: '棚卸表を確認',
        path,
        line: 2,
        locationId: location.id,
        sourceLine: open,
        checked: false,
        status: 'accepted',
        reason: '保存済みの理由',
        present: true,
        runId: 'old-run',
      },
    ],
  });
  const { candidates } = await e.run();
  assert.equal(candidates.length, 2);
  const previous = e.accepted(id);
  assert.deepEqual(
    [previous.line, previous.reason, previous.runId],
    [2, '保存済みの理由', 'old-run'],
  );
  const added = candidates.find((row) => row.id !== id);
  assert.equal(added.line, 1);
  assert.equal(added.runId, undefined);
  assert.deepEqual(calls, [[{ id: added.id, sourceLine: done, checked: true }]]);
  writeFileSync(path, open);
  await e.run();
  assert.equal(e.accepted(id).line, 1);
  assert.equal(e.accepted(id).runId, 'old-run');
  assert.throws(() => e.accepted(added.id), /採用済み/);
  assert.equal(calls.length, 1);
});

test('registered file or directory replaced with a link is never followed', async (t) => {
  const { e, notes, root } = setup(t);
  const outside = join(root, 'elsewhere');
  mkdirSync(outside);
  writeFileSync(join(outside, 'private.md'), 'TODO: 非公開の業務を更新');
  e.configure('register', { path: notes });
  renameSync(notes, notes + '.old');
  symlinkSync(outside, notes);
  assert.equal((await e.run()).last.count, 0);
});
test('timer restore, run contention, stop during collection and restart with timer off', async (t) => {
  const { e, env, notes, pending } = setup(t);
  writeFileSync(join(notes, 'note.txt'), 'TODO: 棚卸表を更新');
  e.configure('register', { path: join(notes, 'note.txt') });
  e.configure('schedule', { minutes: 15 });
  assert.equal(pending.size, 1);
  e.close();
  let busy = true;
  const restored = new Expedition({ ...env, officeBusy: () => busy });
  t.after(() => restored.close());
  const tick = async () => {
    assert.equal(pending.size, 1);
    const [entry] = pending;
    assert.equal(entry.delay, 900000);
    pending.delete(entry);
    await entry.fn();
  };
  await tick();
  assert.equal(restored.state().last, null);
  await assert.rejects(restored.run(), (error) => error.status === 409);
  busy = false;
  for (let i = 0; i < 3; i++) {
    await tick();
    assert.equal(restored.state().candidates.length, 1);
  }
  const previous = JSON.stringify(restored.data.last);
  const scan = restored.run();
  assert.equal(restored.state().running, true);
  await assert.rejects(restored.run(), (error) => error.status === 409);
  assert.throws(
    () => restored.configure('remove', { id: restored.data.locations[0].id }),
    (error) => error.status === 409,
  );
  assert.equal(restored.configure('stop').enabled, false);
  await scan;
  assert.equal(JSON.stringify(restored.data.last), previous);
  assert.equal(restored.state().running, false);
  assert.equal(pending.size, 0);
  const stopped = new Expedition(env);
  assert.equal(stopped.state().enabled, false);
  assert.equal(stopped.state().minutes, 15);
  assert.equal(stopped.state().nextAt, null);
  stopped.configure('remove', { id: stopped.data.locations[0].id });
  assert.throws(() => stopped.accepted(stopped.data.candidates[0].id), /登録場所/);
  stopped.close();
});

test('collect business notes with a task section or an explicit plan', async (t) => {
  const { e, notes } = setup(t, (rows) => ({
    decisions: rows.map(({ id }, i) => decision(id, ['accepted', 'held', 'accepted'][i])),
  }));
  writeFileSync(
    join(notes, 'minutes.md'),
    [
      '# 定例会',
      '出席者は3名。',
      '## 対応事項',
      '- 来月の発注書を準備',
      '- 日程案は要相談？',
      '## 会議の記録',
      '- 資料の説明',
      '手順書を更新する予定。',
      '- 記録しました。',
    ].join('\n'),
  );
  e.configure('register', { path: notes });
  const { candidates } = await e.run();
  assert.deepEqual(
    candidates.map((item) => [item.line, item.status]),
    [
      [4, 'accepted'],
      [5, 'held'],
      [8, 'accepted'],
    ],
  );
});

test('legacy decisions require the commander, persisted judgments are cached by exact line', async (t) => {
  const { e, env, notes } = setup(t);
  const path = join(notes, 'orders.txt');
  writeFileSync(path, 'TODO: 古い候補');
  e.configure('register', { path });
  const original = (await e.run()).candidates[0];
  const legacy = { ...original, reason: '旧規則', runId: 'old-run' };
  delete legacy.sourceLine;
  delete legacy.checked;
  e.persist({ ...e.data, candidates: [legacy] });
  const calls = [];
  const restored = new Expedition({
    ...env,
    judge(rows) {
      calls.push(rows);
      return approve(rows);
    },
  });
  t.after(() => restored.close());
  assert.throws(() => restored.accepted(legacy.id), /採用済み/);
  assert.equal(restored.state().candidates[0].status, 'pending');
  assert.equal(restored.state().candidates[0].reason, '');
  await restored.run();
  assert.equal(restored.accepted(legacy.id).runId, 'old-run');
  const reopened = new Expedition({ ...env, judge: restored.judge });
  t.after(() => reopened.close());
  await reopened.run();
  assert.equal(calls.length, 1);
  writeFileSync(path, '候補：古い候補');
  await reopened.run();
  assert.deepEqual(calls[1], [{ id: legacy.id, sourceLine: '候補：古い候補', checked: null }]);
  writeFileSync(path, '候補：改訂した候補');
  const updated = await reopened.run();
  assert.equal(calls[2][0].sourceLine, '候補：改訂した候補');
  assert.equal(updated.candidates.filter((item) => item.present).length, 1);
  assert.throws(() => reopened.accepted(legacy.id), /採用済み/);
});

test('failed or malformed batches remain undecided until a complete valid retry', async (t) => {
  let respond = approve;
  const { e, notes } = setup(t, (rows) => respond(rows));
  const path = join(notes, 'tasks.md');
  e.configure('register', { path: notes });
  writeFileSync(path, 'TODO: A\nTODO: B');
  const ids = (await e.run()).candidates.map((c) => c.id);
  writeFileSync(path, '- [x] A\n候補：B');
  for (const invalid of [
    () => {
      throw Error('private stderr');
    },
    () => ({}),
    () => ({ decisions: [decision(ids[0])] }),
    () => ({ decisions: [decision(ids[0]), decision(ids[0])] }),
    () => ({ decisions: [decision(ids[0]), decision('unknown')] }),
    () => ({ decisions: [decision(ids[0]), decision(ids[1], 'pending')] }),
    () => ({ decisions: [decision(ids[0]), { ...decision(ids[1]), reason: '  ' }] }),
    () => ({ decisions: [decision(ids[0]), { ...decision(ids[1]), reason: 'a'.repeat(501) }] }),
    () => ({ decisions: [decision(ids[0]), { ...decision(ids[1]), command: 'unused' }] }),
  ]) {
    respond = invalid;
    const state = await e.run();
    assert.deepEqual(
      state.candidates.map((c) => [c.status, c.reason]),
      [
        ['pending', ''],
        ['pending', ''],
      ],
    );
    assert.match(state.last.warnings.join(' '), /未判定/);
    assert.ok(!JSON.stringify(state).includes('private stderr'));
    assert.throws(() => e.accepted(ids[0]), /採用済み/);
  }
  respond = () => ({ decisions: [decision(ids[1], 'held'), decision(ids[0], 'skipped')] });
  assert.deepEqual(
    (await e.run()).candidates.map((c) => c.status),
    ['skipped', 'held'],
  );
});

test('stop during a commander call rejects overlap and discards a late response', async (t) => {
  const started = Promise.withResolvers(),
    reply = Promise.withResolvers();
  const { e, notes } = setup(t, async (rows, signal) => {
    started.resolve(signal);
    await reply.promise;
    return approve(rows);
  });
  writeFileSync(join(notes, 'tasks.md'), 'TODO: something');
  e.configure('register', { path: notes });
  e.configure('schedule', { minutes: 1 });
  const scan = e.run();
  const signal = await started.promise;
  await assert.rejects(e.run(), (err) => err.status === 409);
  e.configure('stop');
  assert.equal(signal.aborted, true);
  reply.resolve();
  await scan;
  assert.equal(e.state().last, null);
  assert.equal(e.state().enabled, false);
  assert.deepEqual(e.state().candidates, []);
});

test('a later batch failure preserves valid decisions and retries only outstanding rows', async (t) => {
  const calls = [];
  let fail = true;
  const { e, notes } = setup(t, (rows) => {
    calls.push(rows.map((row) => row.id));
    if (calls.length === 2 && fail) throw Error('failed');
    return approve(rows);
  });
  writeFileSync(
    join(notes, 'tasks.md'),
    Array.from({ length: 24 }, (_, i) => 'TODO: item ' + i).join('\n'),
  );
  e.configure('register', { path: notes });
  const first = await e.run();
  assert.equal(first.candidates.filter((c) => c.status === 'pending').length, 4);
  fail = false;
  const second = await e.run();
  assert.equal(second.candidates.filter((c) => c.status === 'accepted').length, 24);
  assert.deepEqual(
    calls.map((items) => items.length),
    [20, 4, 4],
  );
  assert.deepEqual(calls[1], calls[2]);
});
