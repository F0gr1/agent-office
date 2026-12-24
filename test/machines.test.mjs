import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Office } from '../orchestrator.mjs';
import { MachinePool, sshRequest } from '../lib/machines.mjs';
import { cliRunner } from '../lib/codex-runner.mjs';
import { chooseMachine, cleanRevision, loadIssue, protocol } from '../lib/machine-policy.mjs';
import { workerReply } from '../lib/machine-worker.mjs';

const MiB = 1024 ** 2;
const load = (mb, patch = {}) => ({
  totalBytes: 8192 * MiB,
  freeBytes: mb * MiB,
  availableBytes: mb * MiB,
  pressure: 'normal',
  cpuPercent: 20,
  diskFreeBytes: 3000 * MiB,
  ...patch,
});
const config = {
  mode: 'auto',
  target: 'person@company-mac',
  projectId: 'app',
  remotePath: 'Projects/App',
};
const pass = { verdict: 'pass', summary: '回答完了', content: '回答', issues: [], checks: [] };

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'machines-test-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = join(dir, 'app');
  const home = join(dir, 'company');
  const remote = join(home, config.remotePath);
  const dataDir = join(dir, 'data');
  mkdirSync(workspace);
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Office test',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd: workspace, stdio: 'pipe' },
    );
  git('init', '-q');
  git('commit', '--allow-empty', '-m', 'テスト用の初期状態');
  cpSync(workspace, remote, { recursive: true });
  const project = { id: 'app', label: '案件', path: workspace, available: true };
  const state = {
    local: load(512),
    peer: load(1600),
    requests: [],
    events: [],
    jobs: [],
    localJobs: 0,
    waits: 0,
  };
  const deps = {
    home,
    sample: async () => state.peer,
    getRunner: () => async (job) => {
      state.jobs.push(job);
      job.onUsage({ input_tokens: 15, output_tokens: 6 });
      return pass;
    },
  };
  const options = {
    dataDir,
    projects: () => ({ projects: [project] }),
    sample: async () => state.local,
    request: async (target, message, signal) => {
      assert.equal(target, config.target);
      state.requests.push(message);
      return workerReply(message, signal, deps);
    },
    sleep: async () => {
      state.waits++;
    },
  };
  const pool = new MachinePool(options);
  const local = async () => {
    state.localJobs++;
    return pass;
  };
  const question = () => ({
    run: {
      id: randomUUID(),
      kind: 'question',
      rootInstruction: 'どこで注文しますか？',
      project,
      workspace,
      requestContext: { done: '', scope: '', outcome: '', historyRefs: [] },
    },
    prompt: 'この端末の文脈を含むプロンプト',
    role: { id: 'commander', provider: 'codex', model: 'gpt-test', effort: 'high' },
    signal: new AbortController().signal,
    onEvent: (msg) => state.events.push(msg),
  });
  return { pool, local, question, options, deps, state, remote, workspace, project, home, dataDir };
}

test('メモリの多い端末を選び、圧力・CPU・空きディスク・計測不明・古い値を除外する', () => {
  const peer = { state: 'online', ready: true, load: load(1024) };
  assert.equal(chooseMachine(load(512), peer).destination, 'peer');
  assert.equal(chooseMachine(load(1024), peer).destination, 'local');
  assert.equal(chooseMachine(load(1500), peer).destination, 'local');
  for (const patch of [
    { pressure: 'warning' },
    { pressure: 'critical' },
    { pressure: 'unknown' },
    { cpuPercent: 85 },
    { cpuPercent: null },
    { availableBytes: null },
    { diskFreeBytes: 0 },
    { availableBytes: 10000 * MiB },
  ]) {
    const busy = load(1600, patch);
    assert.ok(loadIssue(busy, true));
    assert.equal(chooseMachine(load(512), { ...peer, load: busy }).destination, 'local');
  }
  for (const patch of [
    { state: 'offline' },
    { state: 'stale' },
    { busy: true },
    { ready: false },
    { load: load(767) },
  ])
    assert.equal(chooseMachine(load(512), { ...peer, ...patch }).destination, 'local');
  assert.equal(
    chooseMachine(load(1024, { diskFreeBytes: 255 * MiB }), peer).destination,
    'waiting',
  );
  assert.equal(chooseMachine(load(383), { ...peer, load: load(768) }).destination, 'peer');
});

test('初期状態で接続せず、確認のみでは質問とプロジェクト情報を送信しない', async (t) => {
  const { pool, question, local, state, options, deps } = fixture(t);
  assert.equal((await pool.status()).peer.state, 'off');
  await pool.run(question(), local);
  assert.equal(state.requests.length, 0);
  deps.getRunner = () => {
    throw Error('monitor-only');
  };
  const view = await pool.save({ ...config, mode: 'monitor' });
  assert.equal(view.peer.state, 'online');
  assert.equal(view.config.remotePath, '');
  await pool.run(question(), local);
  assert.equal(state.localJobs, 2);
  assert.equal(state.requests.length, 1);
  assert.deepEqual(state.requests[0], { op: 'status', version: protocol, remotePath: '' });
  assert.equal(statSync(pool.file).mode & 0o777, 0o600);
  assert.deepEqual((await new MachinePool(options).status()).config, view.config);
  await pool.save({ mode: 'off' });
  assert.equal((await new MachinePool(options).status()).peer.state, 'off');
});

test('接続先、親ディレクトリ、登録案件を検査し、壊れた設定から接続しない', async (t) => {
  const { pool, state, options } = fixture(t);
  for (const input of [
    { target: '-oBad' },
    { target: 'a; echo no' },
    { target: 'ssh://host' },
    { remotePath: '../app' },
    { remotePath: '/tmp/app' },
    { remotePath: 'foo/../app' },
    { projectId: 'other' },
    { mode: 'force' },
  ])
    assert.throws(() => pool.save({ ...config, ...input }), { status: 400 });
  await pool.save({ mode: 'off' });
  writeFileSync(pool.file, '{');
  assert.equal((await new MachinePool(options).status()).config.mode, 'off');
  assert.equal(state.requests.length, 0);
});

test('通常のOfficeから同一コミットの会社Macへ振り分け、結果・使用量と実行先を保存する', async (t) => {
  const { pool, project, workspace, state, local, dataDir, options, remote } = fixture(t);
  await pool.save({ ...config, remotePath: '~/Projects/App' });
  const reopened = new MachinePool(options);
  const office = new Office({
    dataDir,
    workspaceRoot: workspace,
    runtime: { available: true },
    runner: (opts) => reopened.run(opts, local),
  });
  const run = office.start({
    kind: 'question',
    instruction: 'コードの場所は？',
    project,
    workspace,
    requestContext: { scope: '', done: '', outcome: '', historyRefs: [] },
  });
  await run.promise;
  assert.equal(run.status, 'completed');
  assert.equal(state.localJobs, 0);
  assert.equal(run.machine.destination, 'peer');
  assert.equal(run.tokenUsage.input_tokens, 15);
  assert.equal(state.jobs.length, 1);
  const [job] = state.jobs;
  assert.equal(job.run.kind, 'question');
  assert.notEqual(job.run.workspace, remote);
  assert.equal(job.run.peerSnapshot, job.run.workspace);
  assert.equal(existsSync(job.run.workspace), false);
  assert.ok(job.prompt.includes('コードの場所は？'));
  assert.deepEqual(
    state.requests.map((x) => x.op),
    ['status', 'status', 'question'],
  );
  assert.ok(!JSON.stringify(state.requests).includes(workspace));
  assert.equal(
    JSON.parse(readFileSync(join(dataDir, 'state.json'))).runs[0].machine.destination,
    'peer',
  );
  assert.equal(
    (
      await workerReply(state.requests.at(-1), job.signal, {
        home: join(remote, '../..'),
        sample: async () => state.peer,
        getRunner: () => () => assert.fail(),
      })
    ).status,
    'duplicate',
  );
});

test('添付、履歴、Slack、提案、追加条件、未許可案件、実装は従来の実行経路を使う', async (t) => {
  const { pool, question, local, state } = fixture(t);
  await pool.save(config);
  for (const patch of [
    { attachments: [{}] },
    { questionContext: {} },
    { requestContext: { done: '条件' } },
    { requestContext: { historyRefs: [{}] } },
    { continueFromRunId: 'prev' },
    { slackIntake: true },
    { automationKey: 'timer' },
    { candidateId: 'pick' },
    { suggestionKey: 'idea' },
    { project: null },
    { workspace: 'other' },
    { kind: 'ordinary' },
  ]) {
    const opts = question();
    Object.assign(opts.run, patch);
    await pool.run(opts, local);
  }
  const opts = question();
  opts.role.provider = 'claude';
  await pool.run(opts, local);
  assert.equal(state.requests.length, 1);
  assert.equal(state.localJobs, 13);
});

test('表示キャッシュを使わず実行直前に再計測し、変更中・コミット違い・接続失敗の会社Macを除く', async (t) => {
  const { pool, workspace, remote, question, local, state } = fixture(t);
  await pool.save(config);
  state.peer = load(2500, { pressure: 'warning' });
  await pool.run(question(), local);
  state.peer = load(3000);
  writeFileSync(join(remote, 'untracked'), 'x');
  await pool.run(question(), local);
  rmSync(join(remote, 'untracked'));
  writeFileSync(join(workspace, 'untracked'), 'x');
  await pool.run(question(), local);
  rmSync(join(workspace, 'untracked'));
  pool.request = async () => ({
    version: protocol,
    revision: 'abc',
    load: load(2048),
    ready: true,
    busy: false,
  });
  await pool.run(question(), local);
  pool.request = async () => {
    throw Error('login');
  };
  await pool.run(question(), local);
  assert.equal(state.localJobs, 5);
  assert.equal(state.jobs.length, 0);
  assert.match((await pool.status(true)).peer.error, /鍵認証/);
});

test('両方に余裕がなければ3回まで確認し、途中の設定変更と停止で送信しない', async (t) => {
  const { pool, question, local, state } = fixture(t);
  state.local = state.peer = load(0);
  await pool.save(config);
  assert.equal((await pool.run(question(), local)).verdict, 'blocked');
  assert.equal(state.waits, 2);
  assert.equal(state.requests.length, 4);
  const abort = new AbortController();
  pool.sleep = async () => abort.abort();
  await assert.rejects(pool.run({ ...question(), signal: abort.signal }, local), {
    name: 'AbortError',
  });
  pool.sleep = async () => pool.save({ mode: 'off' });
  assert.equal((await pool.run(question(), local)).verdict, 'blocked');
  assert.equal(state.localJobs + state.jobs.length, 0);
});

test('回答の返送時に切断しても自動再送やローカルでの二重実行をしない', async (t) => {
  const { pool, options, question, local, state } = fixture(t);
  await pool.save(config);
  pool.request = async (...args) => {
    const reply = await options.request(...args);
    if (reply.status === 'done') throw Error('lost');
    return reply;
  };
  const result = await pool.run(question(), local);
  assert.equal(result.verdict, 'blocked');
  assert.equal(state.localJobs, 0);
  assert.equal(state.jobs.length, 1);
  assert.equal(pool.last.destination, 'unknown');
  assert.match(result.summary, /再送していません/);
});

test('会社Macで送信後にも負荷とパスを検査し、実行中は別の質問を拒否する', async (t) => {
  const { home, remote, workspace, deps, question, state } = fixture(t);
  const { run, role, signal } = question();
  const job = {
    version: protocol,
    op: 'question',
    instruction: run.rootInstruction,
    id: run.id,
    model: role.model,
    effort: role.effort,
    remotePath: config.remotePath,
    revision: await cleanRevision(remote),
  };
  const send = (patch) => workerReply({ ...job, id: randomUUID(), ...patch }, signal, deps);
  symlinkSync(workspace, join(home, 'outside'));
  assert.equal((await send({ remotePath: 'outside' })).status, 'refused');
  assert.equal((await send({ revision: 'bad' })).status, 'refused');
  state.peer = load(1500, { pressure: 'unknown' });
  assert.equal((await send()).status, 'refused');
  state.peer = load(1500);
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  deps.getRunner = () => async () => {
    started.resolve();
    return gate.promise;
  };
  const first = send();
  await started.promise;
  assert.equal((await send({ op: 'status' })).busy, true);
  assert.equal((await send({ id: randomUUID() })).status, 'refused');
  gate.resolve(pass);
  assert.equal((await first).status, 'done');
  assert.equal((await send({ op: 'status' })).busy, false);
});
test('SSHの引数は固定し、質問やパスは標準入力だけに渡す', async (t) => {
  const request = {
    op: 'question',
    version: protocol,
    instruction: '改行\n「$変数」',
    remotePath: 'Projects/案件 A',
  };
  const mock = t.mock.method(childProcess, 'execFile', (file, args, options, callback) => {
    assert.equal(file, '/usr/bin/ssh');
    assert.deepEqual(args.slice(-3), [
      '--',
      config.target,
      'exec "$HOME/.local/share/agent-office-peer/worker"',
    ]);
    assert.ok(args.includes('BatchMode=yes') && args.includes('StrictHostKeyChecking=yes'));
    assert.ok(!args.join(' ').includes(request.instruction));
    assert.ok(!args.join(' ').includes(request.remotePath));
    assert.ok(!options.shell);
    return {
      stdin: {
        on() {},
        end(data) {
          assert.deepEqual(JSON.parse(data), request);
          callback(null, '{"version":1}', '');
        },
      },
    };
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  assert.deepEqual(await sshRequest(config.target, request), { version: 1 });
  assert.throws(() => sshRequest('-V', request), { status: 400 });
  assert.equal(mock.mock.callCount(), 1);
});

test('ワーカーが読み取り専用のCLIを使い、質問の回答と使用量をメインへ返す', async (t) => {
  const { pool, question, local, state, deps, home } = fixture(t);
  const bin = join(home, 'codex-test');
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const assert=require('node:assert/strict');
const args=process.argv.slice(2);
assert.ok(args.includes('default_permissions="office_peer"'));
assert.ok(args.includes('permissions.office_peer.network.enabled=false'));
const permissions=args.find(x=>x.startsWith('permissions.office_peer.filesystem='));
assert.ok(permissions.includes('":minimal"="read"') && !permissions.includes('"write"'));
assert.ok(args.includes('--ephemeral'));
assert.ok(args.includes('--strict-config'));
assert.equal(args[args.indexOf('-m')+1],'gpt-test');
assert.ok(args.includes('--ignore-user-config'));
assert.ok(args.includes('mcp_servers={}'));
assert.ok(args.includes('approval_policy="never"'));
assert.equal(process.env.AGENT_OFFICE_WORKER,'1');
const prompt=require('node:fs').readFileSync(0,'utf8');
assert.ok(prompt.includes('どこで注文しますか？'));
assert.ok(!prompt.includes('この端末の文脈'));
console.log(JSON.stringify({type:'item.completed', item:{type:'agent_message',id:'answer',text:JSON.stringify(${JSON.stringify(pass)})}}));
console.log(JSON.stringify({type:'turn.completed',usage:{output_tokens:42}}));
`,
    { mode: 0o700 },
  );
  deps.getRunner = () => cliRunner({ bin });
  await pool.save(config);
  let usage;
  const result = await pool.run(
    {
      ...question(),
      onUsage: (v) => {
        usage = v;
      },
    },
    local,
  );
  assert.deepEqual(result, pass);
  assert.deepEqual(usage, { output_tokens: 42 });
  assert.equal(state.localJobs, 0);
});

function createOffice(f) {
  return new Office({
    dataDir: f.dataDir,
    workspaceRoot: f.workspace,
    runtime: { available: true },
    runner: (opts) => f.pool.run(opts, f.local),
  });
}
const ask = (office, f) =>
  office.start({
    kind: 'question',
    instruction: '注文画面を確認',
    project: f.project,
    workspace: f.workspace,
  });

test('圧力正常かつ実測でスワップ増加なしのときだけ、小さい空きで実行できる', () => {
  const peer = { state: 'offline' };
  for (const free of [134, 248, 74]) {
    assert.equal(chooseMachine(load(free, { swapOutPages: 0 }), peer).destination, 'local');
    assert.equal(chooseMachine(load(free, { swapOutPages: null }), peer).destination, 'waiting');
    assert.equal(
      chooseMachine(load(free, { swapOutPages: 0, pressure: 'warning' }), peer).destination,
      'waiting',
    );
  }
  assert.ok(loadIssue(load(1900, { swapOutPages: 1 }), false));
  assert.ok(loadIssue(load(63, { swapOutPages: 0 }), false));
  assert.ok(loadIssue(load(127, { swapOutPages: 0 }), true));
  assert.equal(loadIssue(load(128, { swapOutPages: 0 }), true), '');
});

test('負荷確認の応答時間を返す。SSH応答がない場合に古い値を残さない', async (t) => {
  const f = fixture(t);
  const original = Date.now;
  let offset = 0;
  t.mock.method(Date, 'now', () => original() + offset);
  f.pool.request = async (...args) => {
    offset += 321;
    return f.options.request(...args);
  };
  const view = await f.pool.save({ ...config, mode: 'monitor' });
  assert.ok(view.peer.responseMs >= 321);
  f.pool.request = async () => {
    throw Error('offline');
  };
  assert.equal((await f.pool.status(true)).peer.responseMs, null);
});

test('質問受信後に再計測が古くなった場合と負荷が増えた場合は未着手を確認し手元へ切り替える', async (t) => {
  const f = fixture(t);
  await f.pool.save(config);
  let offset = 0;
  const original = Date.now;
  t.mock.method(Date, 'now', () => original() + offset);
  for (const cause of ['sleep', 'memory', 'cpu']) {
    let samples = 0;
    f.deps.sample = async () => {
      if (++samples === 1) return load(1600);
      if (cause === 'sleep') offset += 20000;
      if (cause === 'memory') return load(767);
      return load(1600, { cpuPercent: cause === 'cpu' ? 92 : 20 });
    };
    const q = f.question();
    assert.deepEqual(await f.pool.run(q, f.local), pass);
    assert.equal(q.run.machine.destination, 'local');
    assert.match(q.run.machine.reason, /未着手/);
    const duplicate = await workerReply(f.state.requests.at(-1), q.signal, f.deps);
    assert.equal(duplicate.status, 'duplicate');
  }
  assert.equal(f.state.jobs.length, 0);
  assert.equal(f.state.localJobs, 3);
});

test('会社側が断っても手元の余力がなくなったら実行しない', async (t) => {
  const f = fixture(t);
  await f.pool.save(config);
  let count = 0;
  f.deps.sample = async () => {
    if (++count === 2) {
      f.state.local = load(0);
      return load(0);
    }
    return f.state.peer;
  };
  assert.equal((await f.pool.run(f.question(), f.local)).verdict, 'blocked');
  assert.equal(f.state.localJobs + f.state.jobs.length, 0);
  assert.equal(f.state.waits, 2);
  assert.equal(f.state.requests.filter((x) => x.op === 'question').length, 1);
});

test('会社側での開始後の失敗、重複、応答不明ではローカルに再送しない', async (t) => {
  const f = fixture(t);
  await f.pool.save(config);
  for (const status of ['failed', 'duplicate', 'bad-reply']) {
    f.pool.request = async (...args) =>
      args[1].op === 'question' ? { version: protocol, status } : f.options.request(...args);
    assert.equal((await f.pool.run(f.question(), f.local)).verdict, 'blocked');
  }
  assert.equal(f.state.localJobs, 0);
});

for (const side of ['remote', 'workspace']) {
  test('回答中の版変更または編集を検出し結果を採用しない ' + side, async (t) => {
    const f = fixture(t);
    await f.pool.save(config);
    f.deps.getRunner = () => async () => {
      if (side === 'remote')
        execFileSync(
          'git',
          [
            '-c',
            'user.name=test',
            '-c',
            'user.email=a@example.invalid',
            '-c',
            'core.hooksPath=/dev/null',
            '-c',
            'commit.gpgsign=false',
            'commit',
            '--allow-empty',
            '-m',
            '別の版',
          ],
          { cwd: f.remote, stdio: 'pipe' },
        );
      else writeFileSync(join(f.workspace, 'pending.txt'), '変更中');
      return { ...pass, content: '取り込まない内容' };
    };
    const run = ask(createOffice(f), f);
    await run.promise;
    assert.equal(run.status, 'needs_attention');
    assert.match(run.error, /コミット/);
    assert.ok(!JSON.stringify(run).includes('取り込まない内容'));
    assert.equal(f.state.localJobs, 0);
  });
}

test('部分チェックアウトのGitは会社側の候補から外す', async (t) => {
  const f = fixture(t);
  execFileSync('git', ['config', 'core.sparseCheckout', 'true'], { cwd: f.remote });
  const view = await f.pool.save(config);
  assert.ok(view.peer.error);
  await f.pool.run(f.question(), f.local);
  assert.equal(f.state.jobs.length, 0);
  assert.equal(f.state.localJobs, 1);
});

test('Git管理外の規約を候補に出さず、再起動後の会話の続きは手元だけで回答する', async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.remote, '.git', 'info', 'exclude'), 'AGENTS.local.md\n');
  writeFileSync(join(f.remote, 'AGENTS.local.md'), '会社側だけの資料');
  await f.pool.save(config);
  const first = ask(createOffice(f), f);
  await first.promise;
  assert.equal(first.status, 'completed');
  const [job] = f.state.jobs;
  assert.ok(!job.prompt.includes('AGENTS.local.md'));
  const sent = f.state.requests.filter((r) => r.op === 'question');
  assert.equal(sent.length, 1);
  assert.deepEqual(Object.keys(sent[0]).sort(), [
    'effort',
    'id',
    'instruction',
    'model',
    'op',
    'remotePath',
    'revision',
    'version',
  ]);
  const receipt = join(f.home, '.local/share/agent-office-peer/receipts', first.id);
  assert.equal(readFileSync(receipt, 'utf8'), 'done');
  let prompt;
  f.local = async (opts) => {
    prompt = opts.prompt;
    return pass;
  };
  const reopened = createOffice(f);
  const saved = reopened.runs.find((r) => r.id === first.id);
  assert.equal(saved.agents.commander.result.content, pass.content);
  const prevCount = f.state.requests.length;
  const next = reopened.start({ continueFromRunId: first.id, instruction: '前の回答を詳しく' });
  await next.promise;
  assert.equal(next.status, 'completed');
  assert.equal(f.state.requests.length, prevCount);
  assert.ok(
    prompt.includes('注文画面を確認') &&
      prompt.includes('前の回答を詳しく') &&
      prompt.includes(pass.summary),
  );
});

test('停止指示が質問より先に届いてもそのIDを実行しない', async (t) => {
  const f = fixture(t);
  const { run, role, signal } = f.question();
  const req = { version: protocol, id: run.id, op: 'cancel' };
  assert.equal((await workerReply(req, signal, f.deps)).status, 'cancelled');
  const result = await workerReply(
    {
      ...req,
      op: 'question',
      model: role.model,
      effort: role.effort,
      instruction: '質問',
      revision: await cleanRevision(f.remote),
      remotePath: config.remotePath,
    },
    signal,
    f.deps,
  );
  assert.equal(result.status, 'duplicate');
  assert.equal(f.state.jobs.length, 0);
});

for (const reachable of [true, false]) {
  test(
    '手元の通信停止と別に会社Macの停止を確認する ' + (reachable ? '停止応答あり' : '停止応答なし'),
    async (t) => {
      const f = fixture(t);
      const started = Promise.withResolvers();
      const worker = new AbortController();
      let remoteJob;
      let stopId;
      f.deps.getRunner =
        () =>
        async ({ signal }) => {
          started.resolve();
          return new Promise((resolve, reject) =>
            signal.addEventListener('abort', () => reject(Error('aborted')), { once: true }),
          );
        };
      f.pool.request = async (target, req, signal) => {
        if (req.op === 'cancel') {
          stopId = req.id;
          assert.ok(!signal.aborted);
          if (!reachable) throw Error('offline');
          return workerReply(req, signal, f.deps);
        }
        if (req.op === 'status') return workerReply(req, worker.signal, f.deps);
        remoteJob = workerReply(req, worker.signal, f.deps);
        return Promise.race([
          remoteJob,
          new Promise((_, reject) =>
            signal.addEventListener('abort', () => reject(Error('closed')), { once: true }),
          ),
        ]);
      };
      await f.pool.save(config);
      const office = createOffice(f);
      const run = ask(office, f);
      await started.promise;
      try {
        assert.equal(office.cancel(run.id), true);
        await run.promise;
        assert.equal(stopId, run.id);
        assert.equal(run.status, reachable ? 'cancelled' : 'needs_attention');
        assert.equal((await f.pool.status(true)).peer.busy, !reachable);
        if (!reachable) assert.match(run.error, /停止を確認できません/);
        assert.equal(f.state.localJobs, 0);
      } finally {
        worker.abort();
        await remoteJob;
      }
    },
  );
}
