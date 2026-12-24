import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { takeSlackTokens, slackApi, slackConfig, SlackSocket } from '../lib/slack-connection.mjs';

const config = {
  enabled: true,
  teamId: 'T1',
  appId: 'A1',
  channels: { C1: 'project' },
  startUsers: ['U1'],
};
test('未設定では無通信。許可設定を検証し、子プロセスへ渡す環境からtokenを除く', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'office-slack-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = {
    OFFICE_SLACK_APP_TOKEN: 'xapp-test',
    OFFICE_SLACK_BOT_TOKEN: 'xoxb-test',
    OTHER: 'keep',
  };
  const keys = takeSlackTokens(env);
  assert.deepEqual(env, { OTHER: 'keep' });
  const read = () => assert.fail('未設定時のキーチェーン参照');
  assert.equal(slackConfig(dir, keys, read), null);
  const save = (value) => writeFileSync(join(dir, 'slack.json'), JSON.stringify(value));
  save({ ...config, enabled: false });
  assert.equal(slackConfig(dir, keys, read), null);
  save({ ...config, channels: { '*': '__custom' } });
  assert.throws(() => slackConfig(dir, keys, read));
  save(config);
  assert.equal(
    slackConfig(dir, {}, () => ''),
    null,
  );
  assert.equal(slackConfig(dir, keys, read).teamId, 'T1');
});

test('Web APIは指定の認証ヘッダーとHTTP方式を使用し、失敗理由に秘密値を含めない', async () => {
  const calls = [],
    responses = [{ ok: true }, { ok: true }, { ok: false, error: 'xoxb-secret' }];
  const api = slackApi({ app: 'app-key', bot: 'bot-key' }, async (url, opts) => {
    calls.push({ url, opts });
    return Response.json(responses.shift());
  });
  await api('apps.connections.open');
  await api('reactions.get', { channel: 'C1', timestamp: '1.000002' });
  await assert.rejects(
    api('chat.update', { ts: '1.000002' }),
    (e) => !JSON.stringify(e).includes('secret') && !e.message.includes('secret'),
  );
  const [open, read, update] = calls;
  assert.equal(open.opts.headers.Authorization, 'Bearer app-key');
  assert.equal(read.opts.method, 'GET');
  assert.equal(read.url.searchParams.get('timestamp'), '1.000002');
  assert.equal(update.opts.headers.Authorization, 'Bearer bot-key');
  for (const { url } of calls) assert.equal(url.hostname, 'slack.com');
  const rate = slackApi(
    {},
    async () => new Response('', { status: 429, headers: { 'Retry-After': '17' } }),
  );
  await assert.rejects(rate('chat.postMessage'), (e) => e.retryAfter === 17000 && !e.uncertain);
  const lost = slackApi({}, async () => {
    throw Error('wss://secret');
  });
  await assert.rejects(
    lost('chat.postMessage'),
    (e) => e.uncertain && !e.message.includes('secret'),
  );
});

test('接続前の失敗だけを初回投稿の安全な再試行として扱う', async () => {
  const refused = Object.assign(new Error(), { code: 'ECONNREFUSED' });
  const dns = Object.assign(new Error(), { code: 'EAI_AGAIN' });
  const reset = Object.assign(new Error(), { code: 'ECONNRESET' });
  for (const [cause, uncertain] of [
    [dns, false],
    [new AggregateError([refused, refused]), false],
    [Object.assign(new Error(), { code: 'ETIMEDOUT', syscall: 'connect' }), false],
    [Object.assign(new Error(), { code: 'ENETUNREACH', syscall: 'write' }), true],
    [reset, true],
    [new AggregateError([refused, reset]), true],
  ]) {
    const api = slackApi({}, async () => {
      throw new TypeError('fetch failed', { cause });
    });
    await assert.rejects(api('chat.postMessage'), {
      code: 'transport',
      uncertain,
      retryable: true,
    });
  }
  const responseLost = slackApi({}, async () => ({
    ok: true,
    status: 200,
    async json() {
      throw dns;
    },
  }));
  await assert.rejects(responseLost('chat.postMessage'), { uncertain: true });
});

class Socket extends EventTarget {
  constructor(url) {
    super();
    this.url = url;
    this.sent = [];
    Socket.instances.push(this);
  }
  frame(message) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
  }
  send(payload) {
    this.sent.push(JSON.parse(payload));
  }
  close() {
    this.dispatchEvent(new Event('close'));
  }
  static instances = [];
}
test('永続受付の後に同じ接続へACKし、切断とエラーが重なっても新規URLは1本', async (t) => {
  Socket.instances = [];
  const calls = [],
    actions = [];
  let canSave = true;
  const client = new SlackSocket({
    config,
    WebSocketClass: Socket,
    retryMs: 1,
    api: async (method) => {
      calls.push(method);
      return method === 'auth.test'
        ? { team_id: 'T1', user_id: 'UBOT', bot_id: 'B1' }
        : { url: 'wss://fixture.invalid/' + calls.length };
    },
    receiver: {
      online: (bot) => actions.push(bot),
      offline: () => actions.push('offline'),
      receive: () => {
        if (!canSave) throw Error();
        actions.push('saved');
      },
    },
  });
  t.after(() => client.close());
  await client.connect();
  const hello = { type: 'hello', connection_info: { app_id: 'A1' } },
    frame = { type: 'events_api', envelope_id: 'E1' };
  const [first] = Socket.instances;
  first.frame(frame);
  assert.deepEqual(first.sent, []);
  first.frame(hello);
  first.frame(frame);
  assert.deepEqual(actions, ['UBOT', 'saved']);
  assert.deepEqual(first.sent, [{ envelope_id: 'E1' }]);
  canSave = false;
  first.frame({ ...frame, envelope_id: 'unwritten' });
  first.close();
  first.dispatchEvent(new Event('error'));
  await wait(20);
  assert.equal(first.sent.length, 1);
  assert.equal(Socket.instances.length, 2);
  const second = Socket.instances[1];
  assert.notEqual(first.url, second.url);
  first.frame(frame);
  second.frame(hello);
  second.frame({ type: 'disconnect' });
  second.close();
  await wait(20);
  assert.equal(Socket.instances.length, 3);
  assert.equal(calls.length, 6);
  client.close();
  await wait(10);
  assert.equal(Socket.instances.length, 3);
});

test('ワークスペースまたはhelloのアプリIDが違えば受付を開始しない', async () => {
  const methods = [];
  let team = 'T9';
  Socket.instances = [];
  const client = new SlackSocket({
    config,
    WebSocketClass: Socket,
    retryMs: 60000,
    api: async (method) => {
      methods.push(method);
      return method === 'auth.test'
        ? { team_id: team, user_id: 'U1', bot_id: 'B1' }
        : { url: 'wss://fixture.invalid/' };
    },
    receiver: { online: () => assert.fail(), offline() {}, receive: () => assert.fail() },
  });
  await client.connect();
  assert.deepEqual(methods, ['auth.test']);
  team = 'T1';
  await client.connect();
  const [ws] = Socket.instances;
  ws.frame({ type: 'hello', connection_info: { app_id: 'A9' } });
  ws.frame({ envelope_id: 'E' });
  assert.deepEqual(ws.sent, []);
  client.close();
});

test('組織移行中の読み取りは再試行可能として扱う', async () => {
  for (const code of ['team_added_to_org', 'org_login_required']) {
    const api = slackApi({}, async () => Response.json({ ok: false, error: code }));
    await assert.rejects(api('reactions.get'), (error) => error.retryable && !error.uncertain);
  }
});

test('Times は本人とBotと単一の参加先が必須', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'times-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const times = { owner: 'U1', channel: 'C1', botUser: 'UBOT' };
  function read(extra) {
    writeFileSync(
      join(dir, 'slack.json'),
      JSON.stringify({ ...config, startUsers: [], times, ...extra }),
    );
    return slackConfig(dir, { app: 'xapp-test', bot: 'xoxb-test' });
  }
  assert.deepEqual(read({}).times, times);
  for (const extra of [
    { times: null },
    { times: { ...times, completionThreadTs: 'invalid' } },
    { times: { ...times, completionThreadTs: 1234 } },
    ...['/work', ['/'], ['relative'], ['/work/../other']].map((completionRoots) => ({
      times: { ...times, completionRoots },
    })),
    { times: { ...times, owner: '' } },
    { channels: { C1: 'project', C2: 'another' } },
    { startUsers: ['U1'] },
  ])
    assert.throws(() => read(extra));
});
