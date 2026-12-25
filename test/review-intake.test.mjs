import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { officeReview } from '../lib/office-client.mjs';
import { ReviewQueue } from '../lib/review-queue.mjs';
import { ProjectAutomation } from '../lib/project-automation.mjs';

const body = {
  requestKey: 'demo-1',
  projectId: 'demo',
  repo: 'example/demo',
  pr: 1,
  baseRef: 'main',
  baseOid: 'a'.repeat(40),
  headOid: 'b'.repeat(40),
};

test('loopback handler only enables reviews on listen success; authenticated idempotent intake, state and cancel', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'review-intake-'));
  const bin = join(dir, 'fixture');
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  writeFileSync(bin, '#!' + process.execPath + '\nconsole.log("1.2.3")\n', { mode: 0o700 });
  writeFileSync(
    join(dir, 'projects.json'),
    JSON.stringify({
      projects: [
        {
          id: 'demo',
          label: 'demo',
          path: repo,
          reviewRepo: body.repo,
          reviewPeerHost: 'review-mac',
        },
      ],
    }),
  );
  const env = {
    OFFICE_DATA_DIR: dir,
    OFFICE_WORKSPACE_DIR: repo,
    PORT: '4317',
    OFFICE_CODEX_BIN: bin,
    OFFICE_CLAUDE_BIN: bin,
    CODEX_HOME: dir,
  };
  const old = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  let handler, ready, queue, failListen;
  t.after(() => {
    queue?.close();
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const outgoing = t.mock.method(globalThis, 'fetch', async () => {
    throw Error('no external requests');
  });
  const closeServer = t.mock.fn();
  t.mock.method(ProjectAutomation.prototype, 'open', () => {});
  const open = ReviewQueue.prototype.open;
  t.mock.method(ReviewQueue.prototype, 'open', function () {
    queue = this;
    return open.call(this);
  });
  t.mock.method(http, 'createServer', (fn) => {
    handler = fn;
    return {
      close: closeServer,
      listen(port, host, cb) {
        assert.equal(host, '127.0.0.1');
        ready = cb;
      },
      on(event, fn) {
        if (event === 'error') failListen = fn;
      },
    };
  });
  const log = t.mock.method(console, 'log', () => {});
  const err = t.mock.method(console, 'error', () => {});
  await import('../server.mjs?failed-restart');
  const exit = process.exitCode;
  failListen(Object.assign(Error('fixture: port busy'), { code: 'EADDRINUSE' }));
  assert.equal(process.exitCode, 1);
  process.exitCode = exit;
  assert.equal(err.mock.callCount(), 1);
  assert.equal(queue, undefined);
  assert.equal(existsSync(join(dir, 'reviews.json')), false);
  await import('../server.mjs');
  const fetcher = async (url, { method = 'GET', body, headers = {} } = {}) => {
    const req = Readable.from(body ? [Buffer.from(body)] : []);
    Object.assign(req, {
      method,
      url: new URL(url, 'http://127.0.0.1:4317').pathname,
      headers: { host: '127.0.0.1:4317', ...Object.fromEntries(new Headers(headers)) },
    });
    let status, data;
    await handler(req, {
      setHeader() {},
      writeHead(code) {
        status = code;
      },
      end(text) {
        data = text;
      },
    });
    return new Response(data, { status });
  };
  assert.equal(queue, undefined);
  assert.equal(existsSync(join(dir, 'reviews.json')), false);
  const get = async (path) => (await fetcher('/api/' + path)).json();
  assert.equal((await get('state')).capabilities.reviewQueue, false);
  if (process.env.AGENT_OFFICE_WORKER !== '1')
    await assert.rejects(officeReview('review-file', body, fetcher), /未対応/);
  ready();
  assert.equal(queue.projectFor('demo').reviewPeerHost, 'review-mac');
  assert.equal(queue.machines.config.mode, 'off');
  assert.equal((await get('state')).capabilities.reviewQueue, true);
  const { token } = await get('session');
  const post = async (path, data, headers = {}) =>
    fetcher('/api/' + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Office-Token': token, ...headers },
      body: JSON.stringify(data),
    });
  for (const headers of [
    { 'X-Office-Token': 'wrong' },
    { origin: 'https://other.invalid' },
    { host: 'other.invalid' },
  ])
    assert.equal((await post('reviews', body, headers)).status, 403);
  assert.equal((await post('reviews', body, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await post('runs', { ...body, instruction: 'edit', workspace: repo })).status, 400);
  assert.equal((await post('reviews', { ...body, slackIntake: {} })).status, 400);
  const responses = await Promise.all(Array.from({ length: 24 }, () => post('reviews', body)));
  assert.equal(responses.filter((r) => r.status === 202).length, 1);
  assert.equal(responses.filter((r) => r.status === 200).length, 23);
  const ids = new Set(await Promise.all(responses.map(async (r) => (await r.json()).id)));
  assert.equal(ids.size, 1);
  const [id] = ids;
  assert.equal((await post('reviews', { ...body, pr: 2 })).status, 409);
  assert.equal((await post('runs', { continueFromRunId: id, instruction: 'edit' })).status, 404);
  const state = await get('state');
  assert.equal(state.reviewQueue.waiting, 1);
  assert.equal(state.runs.length, 0);
  assert.equal(state.reviewQueue.items[0].id, id);
  assert.equal((await get('reviews/' + id)).tasks.length, 0);
  assert.doesNotMatch(JSON.stringify(state.reviewQueue), /requestKey|workspace|token|tasks/);
  const confirmation = { confirmedStopped: true };
  assert.equal((await post('reviews/' + id + '/confirm-stopped', confirmation)).status, 409);
  const interrupted = (
    await (await post('reviews', { ...body, pr: 2, requestKey: 'demo-2' })).json()
  ).id;
  queue.change(interrupted, { status: 'needs_attention' });
  const path = 'reviews/' + interrupted + '/confirm-stopped';
  assert.equal((await post(path, confirmation, { 'X-Office-Token': 'wrong' })).status, 403);
  for (const input of [{}, { confirmedStopped: false }, { ...confirmation, instruction: 'edit' }])
    assert.equal((await post(path, input)).status, 400);
  assert.equal((await get('state')).reviewQueue.attention, 1);
  if (process.env.AGENT_OFFICE_WORKER === '1') {
    const fake = t.mock.fn();
    await assert.rejects(officeReview('review-file', body, fake), {
      code: 'OFFICE_RECURSIVE_DISPATCH',
    });
    await assert.rejects(officeReview('review-confirm-stopped', interrupted, fake), {
      code: 'OFFICE_RECURSIVE_DISPATCH',
    });
    assert.equal(fake.mock.callCount(), 0);
    assert.equal((await post(path, confirmation)).status, 200);
    assert.equal((await post('reviews/' + id + '/cancel', {})).status, 200);
  } else {
    const file = join(dir, 'request.json');
    writeFileSync(file, JSON.stringify(body), { mode: 0o600 });
    const cli = async (...args) => {
      const argv = process.argv;
      const fake = t.mock.method(globalThis, 'fetch', fetcher);
      try {
        process.argv = [process.execPath, 'scripts/office.mjs', ...args];
        await import('../scripts/office.mjs?fixture=' + args[0]);
        const output = log.mock.calls.at(-1).arguments[0];
        assert.ok(!output.includes(token));
        return JSON.parse(output);
      } finally {
        process.argv = argv;
        fake.mock.restore();
      }
    };
    assert.equal((await cli('--review-file', file, '--no-open')).id, id);
    assert.equal((await cli('--reviews')).items.length, 2);
    assert.equal((await cli('--review-confirm-stopped', interrupted)).status, 'cancelled');
    assert.equal((await cli('--review-status', id)).status, 'waiting');
    assert.equal((await cli('--review-cancel', id)).status, 'cancelled');
  }
  assert.equal((await get('reviews/' + id)).status, 'cancelled');
  assert.equal((await get('reviews/' + interrupted)).status, 'cancelled');
  assert.equal((await post(path, confirmation)).status, 409);
  assert.equal((await get('state')).reviewQueue.attention, 0);

  // Invoke only the handler installed by the mock server, never signal a process.
  const shutdown = process.listeners('SIGTERM').at(-1);
  assert.equal(shutdown.name, 'shutdown');
  const drain = Promise.withResolvers();
  const close = queue.close.bind(queue);
  t.mock.method(queue, 'close', () => drain.promise);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stopped = shutdown();
  assert.equal((await post('reviews', body)).status, 503);
  assert.equal(closeServer.mock.callCount(), 0);
  await close();
  drain.resolve();
  await stopped;
  assert.equal(closeServer.mock.callCount(), 1);
  assert.equal(outgoing.mock.callCount(), 0);
});
