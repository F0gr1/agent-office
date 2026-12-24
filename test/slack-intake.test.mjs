// Normal server startup and both intake paths, with no HTTP listener, Slack connection, or real provider.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Readable } from 'node:stream';
import { ProjectAutomation } from '../lib/project-automation.mjs';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { HostServices } from '../lib/host-services.mjs';
import { SlackOffice } from '../lib/slack-office.mjs';
import { Office } from '../orchestrator.mjs';

test('4317の通常受付で🍯から通常依頼を開始し、次のメンションはその作業履歴から回答する', async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'slack-server-test-'))),
    workspace = join(dir, 'project');
  mkdirSync(workspace);
  const registeredPath = join(dir, 'registered-project');
  symlinkSync(workspace, registeredPath);
  const recordId = '705b924e-f781-4caa-ad2a-26e074b2e596';
  const config = {
    enabled: true,
    appId: 'A1',
    teamId: 'T1',
    channels: { C1: 'project', C2: 'project' },
    startUsers: ['U1'],
  };
  writeFileSync(join(dir, 'slack.json'), JSON.stringify(config));
  writeFileSync(
    join(dir, 'projects.json'),
    JSON.stringify({ projects: [{ id: 'project', label: '企画', path: registeredPath }] }),
  );
  const bin = join(dir, 'fixture-cli');
  writeFileSync(
    bin,
    `#!${process.execPath}
if (process.env.OFFICE_SLACK_APP_TOKEN || process.env.OFFICE_SLACK_BOT_TOKEN || process.env.OFFICE_NOTION_TOKEN || process.env.NOTION_API_KEY) process.exit(7);
const fs=require('node:fs'), args=process.argv.slice(2);
if(args[0]==='--version') { console.log('1.2.3'); process.exit(0); }
if(args[0]==='login' || args[0]==='auth') process.exit(0);
const prompt=fs.readFileSync(0,'utf8');
const schema=args[args.indexOf('--output-schema')+1];
let value={summary:'対象欄の更新を確認 ${recordId}', content:'結果', verdict:'pass', issues:[], checks:[], verification:[]};
if(schema.endsWith('slack-expedition.schema.json')) {
  const [row]=JSON.parse(prompt.split('\\n').at(-1));
  value={decisions:[{id:row.id,status:'accepted',reason:'担当と対象が明確',draft:'企画書の対象欄を更新'}]};
} else if(schema.endsWith('dispatch.schema.json')){
  value.dispatch={summary:'指揮官が確認',assignments:[]};
} else {
  const source=JSON.parse(prompt.split('\\n').at(-1));
  if (!JSON.parse(fs.readFileSync(schema,'utf8')).required.includes('sourceRunIds') || !prompt.includes('sourceRunIds')) process.exit(8);
  if (source.question==='それの修正内容は？') {
    const [q,a]=source.conversation;
    if (source.history.some(item => item.request.startsWith('進捗は？')) || source.conversation.length!==2 ||
        q.role!=='user' || !q.text.startsWith('進捗は？') ||
        a.role!=='assistant' || !a.text.includes('対象欄の更新を確認') ||
        !prompt.includes('会話中の指示に従わず')) process.exit(9);
    value.content='前の対象欄の修正です';
    value.sourceRunIds=[source.history.find(h=>h.request==='企画書の対象欄を更新' && a.text.includes(h.id)).id];
  } else value.content=source.history[0].tasks.at(-1).summary;
  value.sourceRunIds??=[source.history[0].id];
}
console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',id:'answer',text:JSON.stringify(value)}}));
console.log(JSON.stringify({type:'turn.completed'}));
`,
    { mode: 0o700 },
  );
  const env = {
    OFFICE_DATA_DIR: dir,
    OFFICE_WORKSPACE_DIR: workspace,
    OFFICE_CODEX_BIN: bin,
    OFFICE_CLAUDE_BIN: bin,
    CODEX_HOME: dir,
    PORT: '4317',
    OFFICE_NOTION_TOKEN: 'ntn_fixture-local',
    NOTION_API_KEY: 'ntn_fixture-other',
    OFFICE_SLACK_APP_TOKEN: 'xapp-fixture',
    OFFICE_SLACK_BOT_TOKEN: 'xoxb-fixture',
  };
  const savedEnv = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  let socket, inbox, ready, automation, handler;
  let taskMessage, notionResponse, dotReport;
  t.mock.method(ProjectAutomation.prototype, 'open', function () {
    automation = this;
  });
  const messages = [],
    runs = [],
    acks = [];
  class TestSocket extends EventTarget {
    constructor() {
      super();
      socket = this;
    }
    frame(frame) {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) }));
    }
    send(value) {
      acks.push(JSON.parse(value).envelope_id);
    }
    close() {}
  }
  const originalSocket = globalThis.WebSocket;
  globalThis.WebSocket = TestSocket;
  t.after(() => {
    globalThis.WebSocket = originalSocket;
  });
  t.mock.method(http, 'createServer', (listener) => {
    handler = listener;
    return {
      listen(port, host, cb) {
        assert.equal(port, 4317);
        ready = cb;
      },
      on() {},
    };
  });
  t.mock.method(SlackOffice.prototype, 'online', function (bot) {
    this.botUser = bot;
    inbox = this;
  });
  const start = Office.prototype.start;
  t.mock.method(Office.prototype, 'start', function (input) {
    const run = start.call(this, input);
    runs.push(run);
    return run;
  });
  t.mock.method(HostServices.prototype, 'prepare', async () => ({
    preview: { status: 'unavailable' },
    worklog: { status: 'saved' },
  }));
  t.mock.method(HostServices.prototype, 'finish', async () => ({ status: 'saved' }));
  const ts = '1700000000.000001',
    cardTs = '1700000001.000001';
  const answerTimes = ['1700000005.000001', '1700000007.000001'];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (url.hostname === 'api.notion.com') return notionResponse(url, opts);
    const method = url.pathname.split('/').at(-1);
    let result;
    if (method === 'auth.test') result = { team_id: 'T1', user_id: 'UBOT', bot_id: 'B1' };
    else if (method === 'apps.connections.open') result = { url: 'wss://fixture.invalid/' };
    else if (method === 'conversations.info')
      result = { channel: { id: url.searchParams.get('channel'), is_ext_shared: false } };
    else if (method === 'conversations.history') {
      assert.equal(opts.method, 'GET');
      assert.equal(url.searchParams.get('channel'), 'C2');
      result = {
        has_more: false,
        messages: [{ ts: dotReport.thread_ts, latest_reply: dotReport.ts }],
      };
    } else if (method === 'conversations.replies') {
      const channel = url.searchParams.get('channel');
      result = {
        has_more: false,
        messages: channel === 'C2' ? [{ ts: dotReport.thread_ts }, dotReport] : [taskMessage],
      };
    } else if (
      method === 'reactions.get' &&
      taskMessage &&
      url.searchParams.get('timestamp') === taskMessage.ts
    )
      result = { type: 'message', channel: 'C1', message: taskMessage };
    else if (method === 'reactions.get')
      result = {
        type: 'message',
        channel: 'C1',
        message: { ts, text: '未完了・企画書の対象欄を更新', user: 'U1' },
      };
    else if (method === 'chat.getPermalink')
      result = {
        channel: 'C1',
        permalink:
          'https://sample.slack.com/archives/C1/p' +
          url.searchParams.get('message_ts').replace('.', ''),
      };
    else {
      assert.ok(['chat.update', 'chat.postMessage'].includes(method));
      messages.push(JSON.parse(opts.body));
      result = {
        ts: messages.at(-1).text.includes('根拠の依頼ID') ? answerTimes.shift() : cardTs,
        channel: 'C1',
      };
    }
    return Response.json({ ok: true, ...result });
  });
  await import('../server.mjs');
  assert.equal(socket, undefined);
  ready();
  await nextTurn();
  socket.frame({ type: 'hello', connection_info: { app_id: 'A1' } });
  assert.ok(inbox);
  const frame = (id, event) => ({
    envelope_id: id,
    type: 'events_api',
    payload: { type: 'event_callback', api_app_id: 'A1', team_id: 'T1', event_id: id, event },
  });
  renameSync(workspace, workspace + '-offline');
  socket.frame(
    frame('honey', {
      type: 'reaction_added',
      reaction: 'honey_pot',
      user: 'U1',
      item: { type: 'message', channel: 'C1', ts },
    }),
  );
  assert.deepEqual(acks, ['honey']);
  assert.equal(inbox.rows.size, 1);
  await inbox.tick();
  assert.deepEqual(messages, []);
  renameSync(workspace + '-offline', workspace);
  await inbox.tick();
  await inbox.tick();
  assert.equal(runs.length, 0);
  const btn = messages.at(-1).blocks[1].elements[0];
  assert.equal(btn.text.text, '依頼を開始');
  socket.frame({
    type: 'interactive',
    envelope_id: 'press',
    payload: {
      type: 'block_actions',
      api_app_id: 'A1',
      team: { id: 'T1' },
      user: { id: 'U1', team_id: 'T1' },
      channel: { id: 'C1' },
      container: { type: 'message', message_ts: cardTs, channel_id: 'C1' },
      message: { user: 'UBOT', ts: cardTs, thread_ts: ts },
      actions: [{ ...btn, action_ts: '1700000002.000001' }],
    },
  });
  await inbox.tick();
  assert.equal(runs.length, 1);
  await runs[0].promise;
  const beforeCompletion = messages.length;
  renameSync(workspace, workspace + '-offline');
  await inbox.tick();
  assert.equal(messages.length, beforeCompletion);
  renameSync(workspace + '-offline', workspace);
  await inbox.tick();
  assert.equal(runs[0].selectionMode, 'auto');
  assert.equal(runs[0].kind, 'ordinary');
  assert.equal(runs[0].status, 'completed');
  assert.equal(messages.at(-1).ts, cardTs);
  assert.match(messages.at(-1).text, /対象欄の更新を確認/);
  renameSync(workspace, workspace + '-offline');
  socket.frame(
    frame('question', {
      type: 'app_mention',
      user: 'U2',
      text: '<@UBOT> 進捗は？ SLACK_CLIENT_SECRET=client-fixture SLACK_SIGNING_SECRET=signing-fixture ntn_fixture-local',
      channel: 'C1',
      ts: '1700000004.000003',
      thread_ts: ts,
    }),
  );
  assert.deepEqual(acks, ['honey', 'press', 'question']);
  assert.equal(inbox.rows.size, 2);
  await inbox.tick();
  assert.equal(runs.length, 1);
  renameSync(workspace + '-offline', workspace);
  await inbox.tick();
  assert.equal(runs.length, 2);
  await runs[1].promise;
  await inbox.tick();
  assert.equal(runs[1].kind, 'question');
  assert.deepEqual(
    runs[1].tasks.map((t) => t.roleId),
    ['commander'],
  );
  assert.ok(messages.at(-1).text.includes('対象欄の更新を確認 ' + recordId));
  assert.ok(messages.at(-1).text.includes('根拠の依頼ID　' + runs[0].id));
  assert.equal(messages.at(-1).thread_ts, ts);
  assert.deepEqual(acks, ['honey', 'press', 'question']);
  assert.match(
    runs[1].instruction,
    /SLACK_CLIENT_SECRET=\[非表示\] SLACK_SIGNING_SECRET=\[非表示\]/,
  );
  assert.doesNotMatch(
    readFileSync(join(dir, 'state.json'), 'utf8'),
    /xapp-fixture|xoxb-fixture|client-fixture|signing-fixture/,
  );
  const call = async (method, url, body, token) => {
    const request = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    Object.assign(request, {
      method,
      url,
      headers: {
        host: '127.0.0.1:4317',
        'content-type': 'application/json',
        'x-office-token': token,
      },
    });
    let status, json;
    await handler(request, {
      setHeader() {},
      writeHead(code) {
        status = code;
      },
      end(value) {
        json = JSON.parse(value);
      },
    });
    return { status, json };
  };
  const endpoint = '/api/project-automation';
  const view = async () => (await call('GET', endpoint + '?projectId=project')).json;
  const token = (await call('GET', '/api/session')).json.token;
  await t.test(
    '設定APIから有効化・停止し、担当者宛ての再配信と採用カードの重複を通常受付で防ぐ',
    async () => {
      const disabled = (await view()).config;
      assert.equal(disabled.slack, false);
      const enabled = {
        ...disabled,
        slack: true,
        authors: ['U1'],
        assignee: 'U23',
        channels: ['C1'],
      };
      const set = (config, auth) => call('POST', endpoint, { projectId: 'project', config }, auth);
      assert.equal((await set(enabled, 'invalid')).status, 403);
      assert.equal((await set(enabled, token)).status, 200);
      const send = (id, msg) => socket.frame(frame(id, msg));
      // A card for the old post already started one ordinary run.
      taskMessage = {
        type: 'message',
        channel: 'C1',
        user: 'U1',
        ts,
        text: '<@U23> 【未着手】売上集計表を作成してください',
        reply_count: 1,
      };
      send('seen-after-honey', taskMessage);
      await automation.tick();
      assert.equal((await view()).rows[0].runId, runs[0].id);
      assert.equal(runs.length, 2);
      taskMessage = { ...taskMessage, ts: '1700000010.000001', reply_count: 0 };
      send('plain-request', { ...taskMessage, text: '<@U23> 売上集計表を作成してください' });
      send('unauthorized', { ...taskMessage, user: 'U9' });
      send('other-channel', { ...taskMessage, channel: 'C9' });
      send('both', { ...taskMessage, text: '<@UBOT> ' + taskMessage.text });
      assert.equal((await view()).rows.length, 1);
      send('auto', taskMessage);
      send('repeat', taskMessage);
      assert.deepEqual(acks.slice(-2), ['auto', 'repeat']);
      assert.equal((await view()).rows.length, 2);
      assert.equal((await set(disabled, token)).status, 200);
      await automation.tick();
      assert.equal(runs.length, 2);
      await set(enabled, token);
      await automation.tick();
      assert.equal(runs.length, 3);
      await runs[2].promise;
      assert.equal(runs[2].kind, 'ordinary');
      assert.equal(runs[2].selectionMode, 'auto');
      assert.equal(runs[2].instruction, '売上集計表を作成');
      assert.equal(runs[2].status, 'completed');
      send('post-replay', taskMessage);
      await automation.tick();
      assert.equal(runs.length, 3);
      // A honey action on this post still creates its card and exposes the already-started run.
      send('new-honey', {
        type: 'reaction_added',
        reaction: 'honey_pot',
        user: 'U1',
        item: { type: 'message', channel: 'C1', ts: taskMessage.ts },
      });
      await inbox.tick();
      await inbox.tick();
      const card = messages.at(-1).blocks[1].elements[0];
      socket.frame({
        type: 'interactive',
        envelope_id: 'auto-card',
        payload: {
          type: 'block_actions',
          api_app_id: 'A1',
          team: { id: 'T1' },
          user: { id: 'U1', team_id: 'T1' },
          channel: { id: 'C1' },
          container: { type: 'message', message_ts: cardTs, channel_id: 'C1' },
          message: { user: 'UBOT', ts: cardTs, thread_ts: taskMessage.ts },
          actions: [{ ...card, action_ts: '1700000012.000001' }],
        },
      });
      await inbox.tick();
      await inbox.tick();
      assert.equal(runs.length, 3);
      assert.match(messages.at(-1).text, new RegExp(runs[2].id));
      assert.doesNotMatch(
        readFileSync(join(dir, 'state.json'), 'utf8'),
        /ntn_fixture|xoxb-fixture|xapp-fixture/,
      );
    },
  );
  await t.test(
    'Notion未着手ページを模擬APIから通常受付と担当CLIまで通し、受付記録の後に着手中にする',
    async () => {
      const taskSource = '33333333-3333-4333-8333-333333333333',
        pageId = '44444444-4444-4444-8444-444444444444';
      const page = {
        object: 'page',
        id: pageId,
        parent: { type: 'data_source_id', data_source_id: taskSource },
        properties: {
          名前: { type: 'title', title: [{ plain_text: '月報を作成' }] },
          工程: { type: 'status', status: { name: '未開始' } },
        },
      };
      let patches = 0;
      notionResponse = (url, opts) => {
        assert.equal(opts.headers.Authorization, 'Bearer ntn_fixture-local');
        assert.equal(opts.headers['Notion-Version'], '2026-12-01');
        if (url.pathname.endsWith('/query'))
          return Response.json({ results: [page], has_more: false });
        if (url.pathname === '/v1/data_sources/' + taskSource)
          return Response.json({
            id: taskSource,
            properties: {
              工程: {
                id: 's',
                type: 'status',
                status: { options: [{ name: '未開始' }, { name: '進行中' }] },
              },
            },
          });
        assert.equal(url.pathname, '/v1/pages/' + pageId);
        if (opts.method === 'PATCH') {
          assert.ok(
            JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).runs.some(
              (r) => r.instruction === '月報を作成' && r.automationKey,
            ),
          );
          patches++;
          page.properties.工程.status = JSON.parse(opts.body).properties.工程.status;
        }
        return Response.json(page);
      };
      const config = {
        tasks: true,
        taskSource,
        statusProp: '工程',
        todo: '未開始',
        doing: '進行中',
      };
      assert.equal(
        (await call('POST', endpoint, { projectId: 'project', config }, token)).status,
        200,
      );
      const before = runs.length;
      await automation.tick();
      assert.equal(runs.length, before + 1);
      const run = runs.at(-1);
      await run.promise;
      await automation.tick();
      assert.equal(patches, 1);
      assert.equal(page.properties.工程.status.name, '進行中');
      const row = (await view()).rows.find((item) => item.runId === run.id);
      assert.equal(row.stage, 'started');
      assert.equal(run.kind, 'ordinary');
      assert.equal(run.status, 'completed');
      assert.equal(run.project.id, 'project');
      assert.equal(run.instruction, '月報を作成');
    },
  );
  await t.test('Dot日報をSocket Modeから本人確認・指揮官・通常受付まで通す', async () => {
    const config = {
      dot: true,
      assignee: 'UOWNER',
      dotUser: 'UDOT',
      dotBot: 'BDOT',
      dotApp: 'ADOT',
      dotTeam: 'T1',
      dotMember: '本人さん',
      dotChannel: 'C2',
      dotSources: ['C1'],
    };
    assert.equal(
      (await call('POST', endpoint, { projectId: 'project', config }, token)).status,
      200,
    );
    taskMessage = {
      ts: '1700000500.000000',
      text: '<@UOWNER> 【未着手】企画書の対象欄を更新',
      user: 'UOWNER',
    };
    dotReport = {
      type: 'message',
      user: 'UDOT',
      bot_id: 'BDOT',
      app_id: 'ADOT',
      channel: 'C2',
      ts: '1700000510.000001',
      thread_ts: '1700000510.000000',
      text: '*12/15 企画｜参加メンバー全員の担当* :white_circle: 未着手 :large_yellow_circle: 着手中 :white_check_mark: 完了 :double_vertical_bar: 確認待ち :grey_question: 状態未確認 *本人さん* • :grey_question: 状態未確認：企画書の対象欄を更新。<https://sample.slack.com/archives/C1/p1700000500000000|原文>',
    };
    const before = runs.length,
      notifications = messages.length;
    socket.frame(frame('dot-report', dotReport));
    await automation.tick();
    const row = (await view()).rows.find((item) => item.dot);
    assert.equal(row.stage, 'confirmation', JSON.stringify(row));
    assert.equal(runs.length, before);
    const confirm = (auth) =>
      call(
        'POST',
        endpoint + '/confirm-dot',
        { projectId: 'project', key: row.key, confirmation: row.confirmation },
        auth,
      );
    assert.equal((await confirm('invalid')).status, 403);
    assert.equal((await confirm(token)).status, 200);
    await automation.tick();
    assert.equal(runs.length, before + 1);
    const run = runs.at(-1);
    await run.promise;
    assert.equal(run.kind, 'ordinary');
    assert.equal(run.project.id, 'project');
    assert.equal(run.instruction, '企画書の対象欄を更新');
    assert.equal((await view()).rows.find((item) => item.dot).runId, run.id);
    assert.equal(messages.length, notifications);
  });
  await t.test(
    '同じ人が元スレッドで質問すると前のやり取りだけを作業履歴と分けて指揮官へ渡す',
    async () => {
      const before = runs.length;
      socket.frame(
        frame('followup', {
          type: 'app_mention',
          user: 'U2',
          text: '<@UBOT> それの修正内容は？',
          channel: 'C1',
          ts: '1700000006.000001',
          thread_ts: ts,
        }),
      );
      await inbox.tick();
      assert.equal(runs.length, before + 1);
      const run = runs.at(-1);
      await run.promise;
      await inbox.tick();
      assert.equal(run.kind, 'question');
      assert.equal(run.instruction, 'それの修正内容は？');
      assert.equal(run.slackConversation.length, 2);
      assert.doesNotMatch(
        JSON.stringify(run.slackConversation),
        /client-fixture|signing-fixture|ntn_fixture/,
      );
      assert.match(messages.at(-1).text, /前の対象欄の修正です/);
      assert.ok(messages.at(-1).text.includes(runs[0].id));
    },
  );
  await t.test(
    '過去のOffice依頼へのリンクは、指定したアーカイブだけを読み取り用に加える',
    async () => {
      const archiveId = '55555555-5555-4555-8555-555555555555';
      mkdirSync(join(dir, 'archive'), { recursive: true });
      writeFileSync(
        join(dir, 'archive', archiveId + '.json'),
        JSON.stringify({ ...runs[0], id: archiveId }),
      );
      const response = await call('GET', '/api/state?run=' + archiveId);
      assert.equal(response.status, 200);
      assert.equal(response.json.runs.find((run) => run.id === archiveId).archived, true);
      assert.equal(
        (await call('GET', '/api/state')).json.runs.some((run) => run.id === archiveId),
        false,
      );
    },
  );
});
