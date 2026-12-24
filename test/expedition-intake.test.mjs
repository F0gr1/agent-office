// Exercise the actual HTTP handler and runner with fixture CLIs and an in-memory server.
import { judgeWithCommander } from '../lib/expedition.mjs';
import { providerRunner } from '../lib/providers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Readable } from 'node:stream';
import {
  existsSync,
  readFileSync,
  chmodSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Office } from '../orchestrator.mjs';
import { HostServices } from '../lib/host-services.mjs';

test('registered note to confirmed ordinary request through authenticated routes', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'office-intake-expedition-')));
  const workspace = join(root, 'workspace'),
    notes = join(root, 'notes.md'),
    bin = join(root, 'fake-provider');
  mkdirSync(workspace);
  const source = '非公開の周辺本文\n- [ ] 月次レポートを更新\n候補：定例会\n- [x] 台帳を確認';
  writeFileSync(notes, source);
  const capture = join(root, 'calls.jsonl');
  const modeFile = join(root, 'fixture-mode');
  writeFileSync(modeFile, 'ok');
  writeFileSync(
    bin,
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8');
if (args[0] === '--version') { console.log('1.2.3'); process.exit(0); }
if (['login','auth'].includes(args[0])) process.exit(mode === 'denied' ? 1 : 0);
const prompt = fs.readFileSync(0, 'utf8');
const cliDirectory = args[0] === 'exec' ? fs.realpathSync(args[args.indexOf('-C') + 1]) : null;
fs.appendFileSync(${JSON.stringify(capture)}, JSON.stringify({args, prompt, cliDirectory, cwd: process.cwd()}) + '\\n');
if (mode === 'failed') process.exit(1);
if (mode === 'null-output') { console.log('null'); process.exit(0); }
const rows = JSON.parse(prompt.split('\\n').at(-1));
const decisions = rows.map(({id}, i) => ({id, status: ['accepted','held','skipped'][i], reason: 'CLIから返した理由'}));
if (args[0] === 'exec') {
  const emit = item => console.log(JSON.stringify({type: 'item.completed', item}));
  emit({id:'answer', type:'agent_message', text:JSON.stringify({decisions})});
  if (mode === 'malformed') emit({id:'last', type:'agent_message', text:'invalid'});
  if (mode === 'tool') emit({id:'tool', type:'command_execution'});
  console.log(JSON.stringify({type:'turn.completed'}));
} else {
  const output = Buffer.from(JSON.stringify({is_error:false, structured_output:{decisions}}));
  const split = output.indexOf(Buffer.from('返')) + 1;
  process.stdout.write(output.subarray(0, split), () => {
    setTimeout(() => process.stdout.write(output.subarray(split)), 20);
  });
}
`,
  );
  const captures = () =>
    readFileSync(capture, 'utf8')
      .trim()
      .split('\n')
      .map((s) => JSON.parse(s));
  chmodSync(bin, 0o700);
  const config = {
    OFFICE_WORKSPACE_DIR: workspace,
    OFFICE_DATA_DIR: join(root, 'data'),
    OFFICE_CODEX_BIN: bin,
    OFFICE_CLAUDE_BIN: bin,
  };
  const old = Object.fromEntries(Object.keys(config).map((key) => [key, process.env[key]]));
  Object.assign(process.env, config);
  t.after(() => {
    for (const [key, val] of Object.entries(old)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    rmSync(root, { recursive: true, force: true });
  });
  let handler, finish;
  const starts = [];
  t.mock.method(http, 'createServer', (fn) => {
    handler = fn;
    return { listen() {}, on() {} };
  });
  t.mock.method(HostServices.prototype, 'finish', async () => ({ status: 'saved' }));
  t.mock.method(Office.prototype, 'execute', async (run) => {
    starts.push(run);
    await new Promise((resolve) => {
      finish = resolve;
    });
    run.status = 'completed';
  });
  await import('../server.mjs');
  let token;
  async function request(path, body) {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    Object.assign(req, {
      method: body === undefined ? 'GET' : 'POST',
      url: '/api/' + path,
      headers: {
        host: '127.0.0.1:' + (process.env.PORT || 4317),
        'content-type': 'application/json',
        'x-office-token': token || '',
      },
    });
    let status, data;
    await handler(req, {
      setHeader() {},
      writeHead(value) {
        status = value;
      },
      end(value) {
        data = JSON.parse(value);
      },
    });
    return { status, data };
  }
  assert.equal((await request('expedition/register', { path: notes })).status, 403);
  token = (await request('session')).data.token;
  assert.equal((await request('expedition')).data.enabled, false);
  assert.equal((await request('expedition/register', { path: notes })).status, 200);
  const settings = (await request('settings')).data.settings;
  const role = settings.agents.find((agent) => agent.id === 'commander');
  Object.assign(role, {
    model: 'gpt-6.2-astra',
    effort: 'xhigh',
    instructions: '担当指示の私的メモ',
  });
  assert.equal((await request('settings', settings)).status, 200);
  const scan = request('expedition/run', {});
  // The body reader is asynchronous; wait until the service has reserved the slot.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await request('expedition')).data.running, true);
  const ordinary = {
    workspace,
    kind: 'ordinary',
    instruction: '承認した月次レポートを更新',
    specialists: [],
  };
  assert.equal((await request('runs', ordinary)).status, 409);
  const { data: result } = await scan;
  assert.equal(result.candidates.length, 3);
  assert.deepEqual(
    result.candidates.map((c) => c.status),
    ['accepted', 'held', 'skipped'],
  );
  const [codex] = captures();
  assert.equal(codex.args[codex.args.indexOf('-m') + 1], 'gpt-6.3-astra');
  assert.ok(codex.args.includes('model_reasoning_effort="high"'));
  for (const flag of [
    'shell_tool',
    'unified_exec',
    'view_image',
    'hooks',
    'multi_agent',
    'apps',
    'plugins',
    'memories',
  ])
    assert.equal(codex.args[codex.args.indexOf(flag) - 1], '--disable');
  for (const setting of [
    'project_doc_max_bytes=0',
    'skills.include_instructions=false',
    'tools.update_plan.enabled=false',
    'tools.experimental_request_user_input.enabled=false',
    'mcp_servers={}',
    'permissions.expedition.network.enabled=false',
  ])
    assert.ok(codex.args.includes(setting));
  assert.equal(codex.cliDirectory, codex.cwd);
  assert.ok(!existsSync(codex.cwd));
  for (const other of [notes, root, '非公開の周辺本文', role.instructions])
    assert.ok(!codex.prompt.includes(other));
  const sent = JSON.parse(codex.prompt.split('\n').at(-1));
  assert.deepEqual(
    sent,
    result.candidates.map(({ id, sourceLine, checked }) => ({ id, sourceLine, checked })),
  );
  assert.ok(result.candidates.every((c) => c.reason === 'CLIから返した理由'));
  assert.equal(starts.length, 0);
  assert.equal(
    (await request('runs', { ...ordinary, candidateId: result.candidates[1].id })).status,
    400,
  );
  const payload = { ...ordinary, candidateId: result.candidates[0].id };
  const first = await request('runs', payload);
  assert.equal(first.status, 202);
  assert.equal(starts.length, 1);
  assert.equal(starts[0].workspace, workspace);
  assert.equal(starts[0].instruction, ordinary.instruction);
  assert.equal(starts[0].attachments.length, 0);
  assert.equal((await request('expedition/run', {})).status, 409);
  const again = await request('runs', payload);
  assert.equal(again.data.id, first.data.id);
  assert.equal(starts.length, 1);
  assert.equal((await request('expedition')).data.candidates[0].runId, first.data.id);
  finish();
  await starts[0].promise;
  assert.equal(
    (await request('questions', { continueFromRunId: first.data.id, instruction: '続ける' }))
      .status,
    400,
  );
  assert.equal((await request('questions', ordinary)).status, 400);
  const answer = await request('questions', {
    workspace,
    instruction: '何を確認しましたか？',
    questionRunId: first.data.id,
  });
  assert.equal(answer.status, 202);
  assert.equal(starts[1].kind, 'question');
  assert.equal(starts[1].questionContext.id, first.data.id);
  finish();
  await starts[1].promise;

  writeFileSync(notes, source.replace('候補：定例会', 'TODO: 定例会'));
  for (const mode of ['denied', 'failed', 'malformed', 'tool', 'null-output']) {
    writeFileSync(modeFile, mode);
    const retry = (await request('expedition/run', {})).data;
    assert.deepEqual(
      retry.candidates.map((c) => c.status),
      ['accepted', 'pending', 'skipped'],
    );
    assert.match(retry.last.warnings.join(' '), /再試行/);
    if (mode === 'denied') assert.equal(captures().length, 1);
  }
  writeFileSync(modeFile, 'ok');
  Object.assign(role, { provider: 'claude', model: 'sonnet', effort: 'medium' });
  assert.equal((await request('settings', settings)).status, 200);
  writeFileSync(modeFile, 'null-output');
  const emptyReply = (await request('expedition/run', {})).data;
  assert.equal(emptyReply.candidates[1].status, 'pending');
  writeFileSync(modeFile, 'ok');
  const retried = (await request('expedition/run', {})).data;
  assert.equal(retried.candidates[1].status, 'accepted');
  assert.equal(retried.candidates[1].reason, 'CLIから返した理由');
  const pinned = captures().at(-1);
  assert.equal(pinned.args[pinned.args.indexOf('-m') + 1], 'gpt-6.3-astra');
  // Retain provider-level coverage independently of the Office commander policy.
  await judgeWithCommander(
    providerRunner(),
    role,
    [{ id: '1', sourceLine: 'test' }],
    new AbortController().signal,
  );
  const claude = captures().at(-1);
  const arg = (key) => claude.args[claude.args.indexOf(key) + 1];
  assert.equal(arg('--model'), 'sonnet');
  assert.equal(arg('--effort'), 'medium');
  assert.equal(arg('--tools'), '');
  assert.equal(arg('--mcp-config'), '{"mcpServers":{}}');
  assert.ok(claude.args.includes('--strict-mcp-config'));
  assert.deepEqual(JSON.parse(arg('--json-schema')).required, ['decisions']);
  assert.equal(JSON.parse(claude.prompt.split('\n').at(-1)).length, 1);
  assert.ok(!existsSync(claude.cwd));
  const before = captures().length;
  await request('expedition/run', {});
  assert.equal(captures().length, before);
  assert.equal(starts.length, 2);

  const other = join(root, 'workspace-2');
  mkdirSync(other);
  const parallel = await request('runs', { ...ordinary, workspace: other });
  assert.equal(parallel.status, 202);
  const finishOther = finish;
  const dataAlias = join('/System/Volumes/Data', other);
  if (existsSync(dataAlias))
    assert.equal((await request('runs', { ...ordinary, workspace: dataAlias })).status, 409);
  const followup = { continueFromRunId: answer.data.id, instruction: '続き' };
  assert.equal((await request('questions', followup)).status, 202);
  assert.equal((await request('runs', ordinary)).status, 409);
  assert.equal((await request('questions', followup)).status, 409);
  assert.equal((await request('runs', { ...ordinary, workspace: root })).status, 409);
  assert.equal((await request('expedition/run', {})).status, 409);
  finish();
  await starts[3].promise;
  assert.equal((await request('state')).data.activeRunId, parallel.data.id);

  const upper = join(root, 'WORKSPACE');
  const registered = existsSync(upper) ? upper : workspace;
  writeFileSync(
    join(config.OFFICE_DATA_DIR, 'projects.json'),
    JSON.stringify({ projects: [{ id: 'test', label: 'Test', path: registered }] }),
  );
  for (const route of ['runs', 'questions']) {
    const input = { projectId: 'test', workspace: registered, instruction: '登録案件' };
    const initial = await request(route, input);
    assert.equal(initial.status, 202);
    const saved = starts.at(-1);
    finish();
    await saved.promise;
    const continuation = await request(route, {
      continueFromRunId: initial.data.id,
      instruction: '継続',
    });
    assert.equal(continuation.status, 202);
    assert.equal(saved.project.path, registered);
    assert.equal(saved.workspace, registered);
    assert.equal(starts.at(-1).workspace, registered);
    assert.deepEqual(starts.at(-1).project, saved.project);
    finish();
    await starts.at(-1).promise;
  }
  finishOther();
  await starts[2].promise;

  // Same HTTP handler as the desktop. No socket or real work is started.
  const list = (await request('desk/list', {})).data;
  const target = list.proposals[0];
  const beforeHold = starts.length;
  assert.equal((await request('desk/defer', { target })).data.deferred, true);
  assert.equal((await request('desk/defer', { target })).status, 409);
  assert.equal(starts.length, beforeHold);
  const held = (await request('desk/list', {})).data.proposals[0];
  const start = {
    action: 'start',
    target: held,
    requestId: crypto.randomUUID(),
    instruction: held.title,
    projectId: 'test',
    workspace: registered,
  };
  assert.equal((await request('runs', { ...start, target })).status, 409);
  const accepted = await request('runs', start);
  assert.equal(accepted.status, 202, JSON.stringify(accepted));
  assert.equal((await request('runs', start)).data.id, accepted.data.id);
  assert.equal(starts.length, beforeHold + 1);
  const sourceRun = starts.at(-1);
  finish();
  await sourceRun.promise;
  const ask = {
    action: 'ask',
    target: (await request('desk/detail', { runId: sourceRun.id })).data.target,
    requestId: crypto.randomUUID(),
    instruction: 'なぜ？',
  };
  assert.equal((await request('questions', ask)).status, 202);
  assert.equal(starts.at(-1).kind, 'question');
  assert.equal(starts.at(-1).questionContext.id, sourceRun.id);
  finish();
  await starts.at(-1).promise;
  for (let i = 0; i < 3; i++) {
    const source = starts.at(-1);
    source.status = 'needs_attention';
    source.escalation = { status: 'awaiting_user', id: crypto.randomUUID(), reason: '確認' };
    const target = (await request('desk/detail', { runId: source.id })).data.target;
    const body = {
      action: 'answer',
      requestId: crypto.randomUUID(),
      target,
      instruction: 'Mac版だけ',
    };
    const privacy = (await request('state?view=companions&mode=counts')).data;
    assert.equal(privacy.counts.waiting, 1);
    assert.deepEqual(privacy.runs, []);
    assert.equal(privacy.items, undefined);
    const count = starts.length;
    const officeAnswer = {
      target,
      continueFromRunId: source.id,
      instruction: '別の回答',
      requestId: crypto.randomUUID(),
    };
    const replies = await Promise.all(
      [body, body, officeAnswer].map((b) => request('questions', b)),
    );
    assert.deepEqual(
      replies.map((r) => r.status),
      [202, 200, 409],
    );
    assert.equal(starts.length, count + 1);
    assert.equal(starts.at(-1).kind, 'question');
    assert.equal(starts.at(-1).continueFromRunId, source.id);
    assert.equal(
      (await request('desk/receipt', { requestId: body.requestId })).data.id,
      starts.at(-1).id,
    );
    finish();
    await starts.at(-1).promise;
    assert.equal((await request('questions', officeAnswer)).status, 409);
    starts.at(-1).status = 'cancelled';
    assert.equal((await request('questions', officeAnswer)).status, 409);
    const renewed = (await request('desk/detail', { runId: source.id })).data.target;
    assert.equal(renewed.answered, false);
    assert.notEqual(target.revision, renewed.revision);
    assert.equal((await request('questions', { ...officeAnswer, target: renewed })).status, 202);
    finish();
    await starts.at(-1).promise;
  }
});
