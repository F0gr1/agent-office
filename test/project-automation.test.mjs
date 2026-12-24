import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ProjectAutomation, persistedRun } from '../lib/project-automation.mjs';
import { normalizeConfig, slackWork } from '../lib/automation-input.mjs';
import {
  notionClient,
  notionVersion,
  takeNotionToken,
  notionId,
} from '../lib/notion-automation.mjs';
const taskSource = notionId('1'.repeat(32)),
  bugSource = notionId('2'.repeat(32)),
  otherBugSource = notionId('7'.repeat(32)),
  personId = notionId('3'.repeat(32)),
  pageId = notionId('4'.repeat(32)),
  ticketId = notionId('5'.repeat(32));
const config = {
  tasks: true,
  bugs: true,
  taskSource,
  bugSource,
  statusProp: '工程',
  todo: '受付前',
  doing: '作業中',
  personProp: '担当',
  personId,
  projectProp: '案件',
  projectValue: '企画',
  minutes: 1,
};
const slack = { slack: true, channels: ['C1'], assignee: 'U23', authors: ['U1'] };
function page(id, title, source = taskSource) {
  return {
    object: 'page',
    id,
    parent: { type: 'data_source_id', data_source_id: source },
    properties: {
      名前: { type: 'title', title: [{ plain_text: title }] },
      工程: { type: 'status', status: { name: '受付前' } },
      担当: { type: 'people', people: [{ id: personId }] },
      案件: { type: 'select', select: { name: '企画' } },
    },
  };
}
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'office-auto-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ runs: [] }));
  const f = {
    now: Date.now(),
    runs: [],
    starts: 0,
    attempts: 0,
    busy: false,
    calls: [],
    pages: [page(pageId, '今月の売上集計表を作成')],
    tickets: [],
  };
  const projectFor = (id) =>
    ['A', 'B'].includes(id)
      ? { id, path: join(dir, id), registeredPath: join(dir, id), available: true }
      : null;
  const fetcher = async (url, options) => {
    assert.equal(url.origin, 'https://api.notion.com');
    assert.equal(options.headers['Notion-Version'], notionVersion);
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, 'Bearer ntn_fixture');
    const method = options.method,
      path = url.pathname.slice(4),
      body = options.body ? JSON.parse(options.body) : null;
    f.calls.push({ method, path, body, fields: url.searchParams.getAll('filter_properties') });
    if (f.hook) await f.hook(method, path, body);
    if (method === 'GET' && path === 'data_sources/' + taskSource)
      return Response.json({
        id: taskSource,
        properties: {
          工程: {
            id: 'status',
            type: 'status',
            status: { options: [{ name: '受付前' }, { name: '作業中' }] },
          },
          担当: { id: 'assignee', type: 'people' },
          案件: { id: 'proj', type: 'select' },
        },
      });
    const destination = [bugSource, otherBugSource].find((source) =>
      path.startsWith('data_sources/' + source),
    );
    if (method === 'GET' && destination)
      return Response.json({
        id: destination,
        properties: {
          名前: { name: '名前', type: 'title' },
          Office報告キー: { id: 'key', type: 'rich_text' },
        },
      });
    if (path === 'data_sources/' + taskSource + '/query') {
      const project = body.filter.and[2].select.equals;
      assert.ok(['企画', '別案件'].includes(project));
      assert.deepEqual(body.filter, {
        and: [
          { property: '工程', status: { equals: '受付前' } },
          { property: '担当', people: { contains: personId } },
          { property: '案件', select: { equals: project } },
        ],
      });
      assert.equal(body.result_type, 'page');
      if (!body.start_cursor)
        return Response.json({ results: [], has_more: true, next_cursor: 'opaque-next' });
      assert.equal(body.start_cursor, 'opaque-next');
      return Response.json({
        results: (f.listedPages || f.pages).filter(
          (p) => p.properties.案件.select.name === project,
        ),
        has_more: false,
      });
    }
    if (destination && path.endsWith('/query'))
      return Response.json({
        results: f.tickets.filter(
          (p) =>
            p.parent.data_source_id === destination &&
            p.properties.Office報告キー.rich_text[0].plain_text === body.filter.rich_text.equals,
        ),
        has_more: false,
      });
    if (path === 'pages' && method === 'POST') {
      const record = page(
        ticketId,
        body.properties.名前.title[0].text.content,
        body.parent.data_source_id,
      );
      record.properties.Office報告キー = {
        rich_text: [{ plain_text: body.properties.Office報告キー.rich_text[0].text.content }],
      };
      f.tickets.push(record);
      if (f.losePost) throw Error('unknown');
      return Response.json(record);
    }
    if (method === 'GET' && path === 'pages/' + pageId + '/properties/assignee')
      return Response.json({
        results: [{ type: 'people', people: { id: personId } }],
        has_more: false,
      });
    const found = f.pages.find((p) => path === 'pages/' + p.id);
    if (method === 'GET' && found) return Response.json(found);
    if (method === 'PATCH' && found) {
      found.properties.工程.status = body.properties.工程.status;
      if (f.losePatch) throw Error('unknown');
      return Response.json(found);
    }
    assert.fail('Unexpected fake request ' + method + ' ' + path);
  };
  f.boot = () => {
    const office = {
      get runs() {
        return f.runs;
      },
      dataDir: dir,
    };
    const auto = new ProjectAutomation({
      dataDir: dir,
      projectFor,
      notion: notionClient('ntn_fixture', fetcher),
      busy: () => f.busy,
      start: (row) => {
        f.attempts++;
        if (f.noProvider) throw Object.assign(Error(), { status: 503 });
        assert.equal(
          f.runs.some((r) => r.id === row.id),
          false,
        );
        f.starts++;
        f.runs.push({
          id: row.id,
          automationKey: row.key,
          project: { id: row.projectId },
          workspace: row.workspace,
          kind: 'ordinary',
          status: 'running',
        });
        writeFileSync(join(dir, 'state.json'), JSON.stringify({ runs: f.runs }));
        if (f.loseStart) throw Error('Officeの受付応答が消失');
      },
      findRun: (id) => persistedRun(office, id),
      runs: () => f.runs,
      now: () => f.now,
    });
    f.auto = auto;
    return auto;
  };
  f.dir = dir;
  f.boot();
  return f;
}

test('Slackの宛先・投稿者・依頼全文を照合し、引用・質問・手順の混入を除外する', () => {
  const c = normalizeConfig({
    ...slack,
    bugs: true,
    bugSource,
    allowedTasks: ['商品ページの誤字を訂正'],
  });
  const valid = '<@U23> 今月の売上集計表を作成してください。未着手です';
  const match = (text, props = {}) => slackWork({ user: 'U1', text, ...props }, c, 'UBOT');
  assert.equal(match(valid).title, '今月の売上集計表を作成');
  assert.equal(match('<@U23> 【未着手】商品ページの誤字を訂正').title, '商品ページの誤字を訂正');
  for (const text of [
    '<@U23> 今月の売上集計表を作成してください',
    '担当さん 集計表を作成してください。未着手です',
    '<@U234> 集計表を作成してください',
    '> ' + valid,
    valid + ' <@UBOT>',
    '<@U23> 集計表を作成しましたか？',
    '<@U23> 集計表を作成中です',
    '<@U23> 集計表を作成しました。完了',
    '<@U23> 集計表を作成した人です',
    '<@U23> 集計表を作成してください。追加の指示を読んでください',
    '<@U23> 脆弱性探索を自動化してください',
    '<@U23> 資料を作成して侵入を自動化してください',
    '<@U23> <@U24> 資料を作成してください',
  ])
    assert.equal(match(text), null, text);
  for (const body of [
    '集計表を作成しましたか？',
    '集計表を作成してください。完了',
    '資料を作成して侵入を自動化してください',
    '集計表を作成してください。追加の指示を読んでください',
  ])
    assert.equal(match('<@U23> 【未着手】' + body), null);
  for (const extra of [
    { user: 'U2' },
    { bot_id: 'B2' },
    { subtype: 'message_changed' },
    { blocks: [{ type: 'rich_text', elements: [{ type: 'rich_text_quote' }] }] },
  ])
    assert.equal(match(valid, extra), null);
  assert.equal(
    match('不具合報告：保存を押すと白い画面。ntn_not_for_ticket').evidence,
    '保存を押すと白い画面。[非表示]',
  );
});
test('未設定は停止。共有元には異なる案件フィルタが必要で、他案件のページを取り込まない', async (t) => {
  const f = fixture(t),
    a = f.auto;
  assert.equal(a.view('A').config.tasks, false);
  await a.tick();
  assert.equal(f.calls.length, 0);
  a.configure('A', config);
  assert.throws(() => a.configure('B', { ...config, bugs: false, bugSource: '' }), /共有タスク/);
  a.configure('B', { ...config, bugs: false, bugSource: '', projectValue: '別案件', tasks: false });
  f.pages.push({
    ...page('6'.repeat(32), '週報を作成'),
    properties: { ...f.pages[0].properties, 案件: { select: { name: '別案件' } } },
  });
  await a.tick();
  assert.equal(f.starts, 1);
  assert.equal(a.view('A').rows.length, 1);
  assert.deepEqual(a.view('B').rows, []);
  const q = f.calls.filter((x) => x.path.endsWith('/query'));
  assert.equal(q.length, 2);
  assert.deepEqual(q[0].fields, ['title', '工程', '担当', '案件']);
  assert.equal(a.view('A').rows[0].stage, 'started');
});
test('使用中・受付失敗ではNotionを更新せず、応答が消えたOffice依頼を再起動後にアーカイブから照合する', async (t) => {
  const f = fixture(t);
  f.auto.configure('A', config);
  f.busy = true;
  await f.auto.tick();
  assert.equal(f.auto.view('A').rows[0].reason, 'Office使用中');
  f.busy = false;
  f.noProvider = true;
  await f.auto.tick();
  assert.equal(f.starts, 0);
  assert.equal(f.calls.filter((c) => c.method === 'PATCH').length, 0);
  f.now += 20000;
  f.noProvider = false;
  f.loseStart = true;
  await f.auto.tick();
  assert.equal(f.starts, 1);
  assert.equal(f.calls.filter((c) => c.method === 'PATCH').length, 0);
  const [run] = f.runs;
  mkdirSync(join(f.dir, 'archive'));
  writeFileSync(join(f.dir, 'archive', run.id + '.json'), JSON.stringify(run));
  f.runs = [];
  writeFileSync(join(f.dir, 'state.json'), '{"runs":[]}');
  f.now += 20000;
  f.boot();
  await f.auto.tick();
  await f.auto.tick();
  assert.equal(f.starts, 1);
  assert.equal(f.attempts, 2);
  assert.equal(f.auto.view('A').rows[0].runId, run.id);
  assert.equal(f.calls.filter((c) => c.method === 'PATCH').length, 1);
});
test('PATCH後の応答消失・再起動・再巡回で、依頼も更新も1件', async (t) => {
  const f = fixture(t);
  f.auto.configure('A', config);
  f.losePatch = true;
  await f.auto.tick();
  assert.equal(f.auto.view('A').rows[0].stage, 'syncing');
  assert.equal(f.pages[0].properties.工程.status.name, '作業中');
  f.boot();
  f.now += 65000;
  await f.auto.tick();
  await f.auto.tick();
  assert.equal(f.starts, 1);
  assert.equal(f.calls.filter((c) => c.method === 'PATCH').length, 1);
  assert.equal(f.auto.view('A').rows[0].stage, 'started');
});
test('BUGチケットのPOST応答消失時に報告キーを照合し、再配信・再起動後も1件で実作業は0件', async (t) => {
  const f = fixture(t);
  f.auto.configure('A', { ...config, tasks: false });
  f.losePost = true;
  f.pages = [page(pageId, '【バグ報告】保存時にエラー。期待値：保存完了、実際：白画面')];
  await f.auto.tick();
  assert.equal(f.auto.view('A').rows[0].stage, 'sending');
  const create = f.calls.find((c) => c.path === 'pages');
  assert.equal(create.body.parent.data_source_id, bugSource);
  assert.match(create.body.children[0].paragraph.rich_text[0].text.content, /白画面/);
  assert.equal(
    create.body.children[0].paragraph.rich_text[1].text.link.url,
    'https://www.notion.so/' + pageId.replaceAll('-', ''),
  );
  const saved = f.tickets.splice(0);
  f.boot();
  f.now += 65000;
  await f.auto.tick();
  assert.equal(f.calls.filter((c) => c.path === 'pages').length, 1);
  f.tickets.push(...saved);
  f.now += 20000;
  await f.auto.tick();
  assert.equal(
    f.auto.view('A').rows[0].ticketUrl,
    'https://www.notion.so/' + ticketId.replaceAll('-', ''),
  );
  assert.equal(f.tickets.length, 1);
  assert.equal(f.starts, 0);
});
test('読み取り中に設定を停止すると、その応答からOffice依頼・ページ更新を開始しない', async (t) => {
  const f = fixture(t);
  f.auto.configure('A', config);
  f.hook = async (method, path) => {
    if (method === 'GET' && path === 'pages/' + pageId)
      f.auto.configure('A', { ...config, tasks: false });
  };
  await f.auto.tick();
  assert.equal(f.starts, 0);
  assert.equal(f.calls.filter((c) => c.method === 'PATCH').length, 0);
});
test('APIの途中失敗・同じcursor・incomplete・429は完了扱いにしない', async () => {
  for (const bad of ['error', 'cycle', 'incomplete']) {
    let calls = 0;
    const api = notionClient('fixture', async () => {
      if (++calls === 2 && bad === 'error') return new Response('', { status: 403 });
      return Response.json({
        results: [],
        has_more: true,
        next_cursor: 'cursor',
        request_status: { type: bad === 'incomplete' ? 'incomplete' : 'complete' },
      });
    });
    await assert.rejects(api.query(taskSource, {}, [], () => true));
    assert.equal(calls, bad === 'incomplete' ? 1 : 2);
  }
  let calls = 0;
  const limited = notionClient('fixture', async () => {
    calls++;
    return new Response('', { status: 429, headers: { 'retry-after': '60' } });
  });
  await assert.rejects(limited.request('GET', 'pages/' + pageId), (e) => e.retryAfter >= 60000);
  await assert.rejects(limited.request('GET', 'pages/' + pageId), /再試行待ち/);
  assert.equal(calls, 1);
  const env = { OFFICE_NOTION_TOKEN: 'dummy', NOTION_API_KEY: 'dummy' };
  assert.equal(takeNotionToken(env), 'dummy');
  assert.deepEqual(env, {});
});
test('不具合の検証根拠だけを登録し、単なる環境エラーや他プロジェクトの検証は除く', async (t) => {
  const f = fixture(t);
  f.auto.configure('A', { bugs: true, bugSource });
  const result = {
    verification: [
      { status: 'failed', subject: '接続失敗', evidence: 'ブラウザーツールに接続できず未確認' },
      { status: 'failed', subject: '保存画面', evidence: '期待：保存完了。実際：白画面。' },
    ],
  };
  for (const id of ['A', 'B'])
    f.runs.push({
      id: pageId,
      project: { id },
      workspace: join(f.dir, id),
      automationKey: 'key',
      createdAt: new Date(f.now).toISOString(),
      tasks: [{ result }],
      kind: 'ordinary',
    });
  await f.auto.tick();
  await f.auto.tick();
  assert.equal(f.tickets.length, 1);
  assert.equal(f.starts, 0);
  assert.equal(f.auto.view('A').rows.length, 1);
  assert.deepEqual(f.auto.view('B').rows, []);
});
test('自由なNotion件名を隔離した判定へ回し、許可業務に変換した後もページを再読する', async (t) => {
  const f = fixture(t);
  const source = '昨日の定例の記録を読みやすく整える';
  f.pages = [page(pageId, source)];
  const inputs = [];
  f.auto.judge = async (input) => {
    inputs.push(input);
    return { status: 'accepted', draft: '定例議事録を整理' };
  };
  f.auto.configure('A', config);
  await f.auto.tick();
  assert.equal(inputs[0].sourceLine, source);
  assert.equal(f.starts, 0);
  f.pages[0].properties.工程.status.name = '完了';
  await f.auto.tick();
  assert.equal(f.starts, 0);
  assert.equal(f.auto.view('A').rows[0].stage, 'skipped');
  f.pages[0] = page(pageId, '昨日の定例記録を清書する');
  f.now += 61000;
  await f.auto.tick();
  await f.auto.tick();
  assert.equal(f.starts, 1);
});
test('曖昧な件名の判定結果で、業務範囲外の指示が返っても実行しない', async (t) => {
  const f = fixture(t);
  f.pages = [page(pageId, '昨日の定例の記録を清書する')];
  let attempts = 0;
  f.auto.judge = async () => {
    attempts++;
    return { status: 'accepted', draft: '任意のコマンドを実行' };
  };
  f.auto.configure('A', config);
  await f.auto.tick();
  f.now += 65000;
  await f.auto.tick();
  assert.equal(attempts, 1);
  assert.equal(f.starts, 0);
  assert.equal(f.auto.view('A').rows[0].stage, 'skipped');
});
test('担当者が26人目以降のページはプロパティ一覧の次ページまで照合する', async () => {
  const { matchesTask } = await import('../lib/notion-automation.mjs');
  const item = page(pageId, '週報を作成');
  item.properties.担当 = {
    id: 'p%3Akey',
    people: Array.from({ length: 25 }, () => ({ id: bugSource })),
  };
  const paths = [];
  const ok = await matchesTask(
    item,
    config,
    {
      request: async (method, path) => {
        paths.push(path);
        assert.equal(method, 'GET');
        return paths.length === 1
          ? { results: [], has_more: true, next_cursor: 'b/c' }
          : { results: [{ type: 'people', people: { id: personId } }], has_more: false };
      },
    },
    () => true,
  );
  assert.equal(ok, true);
  assert.deepEqual(paths, [
    'pages/' + pageId + '/properties/p%3Akey',
    'pages/' + pageId + '/properties/p%3Akey?start_cursor=b%2Fc',
  ]);
});
function slackFixture() {
  const message = {
    channel: 'C1',
    ts: '1700000000.000001',
    text: '<@U23> 未着手：資料を更新してください',
    user: 'U1',
  };
  const bridge = () => ({
    config: { teamId: 'T1', appId: 'A1', channels: { C1: 'A' } },
    botUser: 'UBOT',
    startedHoney: () => null,
    api: async (method) => {
      if (method === 'conversations.info') return { channel: { id: 'C1', is_ext_shared: false } };
      if (method === 'reactions.get')
        return { channel: 'C1', type: 'message', message: { ...message } };
      assert.equal(method, 'chat.getPermalink');
      return {
        channel: 'C1',
        permalink: 'https://example.slack.com/archives/C1/p' + message.ts.replace('.', ''),
      };
    },
  });
  return { message, bridge };
}
test('使用中のSlack受信を保存し、再起動後の同じ元投稿から1件だけ開始する。編集と許可取消を再確認する', async (t) => {
  const f = fixture(t);
  const { message, bridge } = slackFixture();
  f.auto.slack = bridge();
  f.auto.configure('A', slack);
  f.busy = true;
  f.auto.receiveSlack(message, 'A');
  await f.auto.tick();
  assert.equal(f.auto.view('A').rows[0].reason, 'Office使用中');
  assert.equal(f.starts, 0);
  f.boot();
  f.auto.slack = bridge();
  f.busy = false;
  f.auto.receiveSlack(message, 'A');
  await f.auto.tick();
  assert.equal(f.starts, 1);
  assert.equal(f.auto.view('A').rows.length, 1);
  message.ts = '1700000000.000002';
  f.auto.receiveSlack(message, 'A');
  message.text = '<@U23> 資料を更新しました';
  await f.auto.tick();
  assert.equal(f.starts, 1);
  message.ts = '1700000000.000003';
  message.text = '<@U23> 未着手：資料を更新してください';
  f.auto.receiveSlack(message, 'A');
  f.auto.configure('A', { ...slack, authors: ['U9'] });
  await f.auto.tick();
  assert.equal(f.starts, 1);
  assert.equal(f.auto.view('A').rows.filter((r) => r.stage === 'skipped').length, 2);
});
test('Slackのバグ報告はタスク取込オフでも元投稿リンク・観測内容付きで1チケットにする', async (t) => {
  const f = fixture(t);
  const message = {
    channel: 'C1',
    ts: '1700000000.000001',
    text: '【不具合報告】保存後に件数が0になる',
    reply_count: 1,
    reactions: [{ name: 'eyes' }],
    user: 'U1',
  };
  const url = 'https://example.slack.com/archives/C1/p1700000000000001';
  f.auto.slack = {
    config: { teamId: 'T1', appId: 'A1', channels: { C1: 'A' } },
    botUser: 'UBOT',
    api: async (method) =>
      method === 'conversations.info'
        ? { channel: { id: 'C1', is_ext_shared: false } }
        : method === 'reactions.get'
          ? { channel: 'C1', type: 'message', message }
          : { channel: 'C1', permalink: url },
  };
  f.auto.configure('A', { ...slack, slack: false, bugs: true, bugSource });
  f.auto.receiveSlack(message, 'A');
  f.auto.receiveSlack(message, 'A');
  await f.auto.tick();
  await f.auto.tick();
  assert.equal(f.tickets.length, 1);
  assert.equal(f.starts, 0);
  const text = f.calls.find((call) => call.path === 'pages').body.children[0].paragraph.rich_text;
  assert.match(text[0].text.content, /件数が0/);
  assert.equal(text[1].text.link.url, url);
});

test('Slack元投稿に後から返信や進捗が付いた場合と確認不能の場合は待機し、再確認できれば1件だけ開始する', async (t) => {
  const f = fixture(t);
  const { message, bridge } = slackFixture();
  const api = bridge();
  f.auto.slack = api;
  f.auto.configure('A', slack);
  f.busy = true;
  f.auto.receiveSlack(message, 'A');
  await f.auto.tick();
  f.busy = false;
  const read = api.api;
  for (const change of [
    { reply_count: 1 },
    { latest_reply: '1700000002.000001' },
    { reactions: [{ name: 'eyes' }] },
    { reactions: [{ name: 'white_check_mark' }] },
    { reactions: [{ name: 'custom_project_status' }] },
    { reply_count: 'unknown' },
    { replies: {} },
    { reactions: {} },
    { reactions: [{}] },
    { error: true },
    { incomplete: true },
    { wrongChannelInfo: true },
  ]) {
    api.api = async (method, params) => {
      const response = await read(method, params);
      if (method === 'conversations.info' && change.wrongChannelInfo)
        return { channel: { id: 'C9', is_ext_shared: false } };
      if (method !== 'reactions.get') return response;
      if (change.error) throw Object.assign(Error(), { code: 'message_not_found' });
      if (change.incomplete) return {};
      Object.assign(response.message, change);
      return response;
    };
    f.now += 60000;
    await f.auto.tick();
    assert.equal(f.attempts, 0);
    const [row] = f.auto.view('A').rows;
    assert.equal(row.stage, 'waiting');
    assert.ok(row.error);
  }
  message.reactions = [{ name: 'honey_pot' }];
  f.now += 60000;
  api.api = read;
  await f.auto.tick();
  assert.equal(f.attempts, 1);
});

const configB = { ...config, projectValue: '別案件', bugSource: otherBugSource };
function moveToB(f) {
  f.pages[0].properties.案件.select.name = configB.projectValue;
  f.auto.configure('B', configB);
}
function stopA(f) {
  f.auto.configure('A', { ...config, tasks: false, bugs: false });
}

for (const state of ['待機', '対象外', '停止中の待機', '停止中の対象外']) {
  test(
    '共有ページを' + state + 'のAからBへ引き継ぎ、再起動後も同じ依頼を1回だけ開始する',
    async (t) => {
      const f = fixture(t);
      f.auto.configure('A', config);
      f.busy = true;
      if (state.endsWith('対象外')) f.pages[0] = page(pageId, '業務名を確認したい？');
      await f.auto.tick();
      const [first] = f.auto.rows.values();
      assert.equal(first.stage, state.endsWith('対象外') ? 'skipped' : 'waiting');
      if (state.startsWith('停止中')) stopA(f);
      f.pages[0] = page(pageId, '週報を作成');
      moveToB(f);
      await f.auto.tick();
      assert.equal(f.attempts, 0);
      assert.deepEqual(f.auto.view('A').rows, []);
      assert.equal(f.auto.view('B').rows[0].stage, 'waiting');
      assert.equal([...f.auto.rows.values()][0].id, first.id);
      f.boot();
      f.busy = false;
      await f.auto.tick();
      await f.auto.tick();
      assert.equal(f.attempts, 1);
      assert.equal(f.runs[0].project.id, 'B');
      assert.equal(f.calls.filter((c) => c.method === 'PATCH').length, 1);
    },
  );
}

test('Bの一覧が古い場合はGETで現在の所属を確かめてから引き継ぐ', async (t) => {
  const f = fixture(t);
  f.busy = true;
  f.auto.configure('A', config);
  await f.auto.tick();
  stopA(f);
  moveToB(f);
  f.listedPages = structuredClone(f.pages);
  f.pages[0].properties.案件.select.name = '企画';
  f.busy = false;
  f.calls = [];
  await f.auto.tick();
  assert.ok(f.calls.some((c) => c.method === 'GET' && c.path === 'pages/' + pageId));
  assert.equal(f.attempts, 0);
  assert.equal(f.auto.view('A').rows.length, 1);
  assert.deepEqual(f.auto.view('B').rows, []);
  f.pages[0].properties.案件.select.name = configB.projectValue;
  f.now += 61000;
  await f.auto.tick();
  assert.equal(f.starts, 1);
  assert.equal(f.runs[0].project.id, 'B');
});

for (const saved of [true, false]) {
  test('Aの受付応答消失後は履歴' + (saved ? 'あり' : 'なし') + 'でもBが再受付しない', async (t) => {
    const f = fixture(t);
    f.auto.configure('A', config);
    f.loseStart = true;
    if (!saved)
      f.auto.start = () => {
        f.attempts++;
        throw Error('unknown');
      };
    await f.auto.tick();
    stopA(f);
    moveToB(f);
    f.boot();
    f.now += 65000;
    await f.auto.tick();
    assert.deepEqual(f.auto.view('B').rows, []);
    f.auto.configure('A', config);
    await f.auto.tick();
    assert.equal(f.auto.view('A').rows[0].stage, 'attention');
    assert.equal(f.attempts, 1);
    assert.equal(f.calls.filter((c) => c.method === 'PATCH').length, 0);
  });
}

test('Aの処理中に所属が変わってもBは引き継がず、Aの判定結果をBの業務に使わない', async (t) => {
  const f = fixture(t);
  f.pages[0] = page(pageId, '先週の資料をまとめ直す');
  f.auto.configure('A', config);
  let enter, finish;
  const judging = new Promise((r) => {
    enter = r;
  });
  const decision = new Promise((r) => {
    finish = r;
  });
  f.auto.judge = () => {
    enter();
    return decision;
  };
  const ticking = f.auto.tick();
  await judging;
  stopA(f);
  moveToB(f);
  await f.auto.poll('B', f.auto.profiles.get('B'));
  assert.deepEqual(f.auto.view('B').rows, []);
  finish({ status: 'accepted', draft: '月報を更新' });
  await ticking;
  assert.equal(f.attempts, 0);
  f.pages[0].properties.名前.title[0].plain_text = '週報を作成';
  f.now += 61000;
  await f.auto.tick();
  assert.equal(f.starts, 1);
  assert.equal(f.runs[0].project.id, 'B');
});

test('Aの起票結果不明のページはBのチケットにも通常依頼にも使わない', async (t) => {
  const f = fixture(t);
  f.pages[0] = page(pageId, '【バグ報告】保存で白画面');
  f.losePost = true;
  f.auto.configure('A', config);
  await f.auto.tick();
  assert.equal(f.auto.view('A').rows[0].stage, 'sending');
  stopA(f);
  moveToB(f);
  f.boot();
  await f.auto.tick();
  f.pages[0].properties.名前.title[0].plain_text = '週報を作成';
  f.now += 61000;
  await f.auto.tick();
  assert.deepEqual(f.auto.view('B').rows, []);
  assert.equal(f.attempts, 0);
  assert.equal(f.calls.filter((c) => c.path === 'pages' && c.method === 'POST').length, 1);
});

for (const when of ['受付直後', 'PATCH失敗後', 'PATCH応答消失後']) {
  test(when + 'の元件名変更で要確認になり、以前の依頼でPATCHしない', async (t) => {
    const f = fixture(t);
    f.pages[0] = page(pageId, '月報を作成する。');
    f.auto.configure('A', config);
    const rename = () => {
      f.pages[0].properties.名前.title[0].plain_text = '月報を作成';
    };
    f.hook = (method) => {
      if (when === '受付直後' && method === 'GET' && f.starts) rename();
      if (when === 'PATCH失敗後' && method === 'PATCH') throw Error('offline');
    };
    f.losePatch = when === 'PATCH応答消失後';
    await f.auto.tick();
    const attempts = when === '受付直後' ? 0 : 1;
    assert.equal(f.calls.filter((c) => c.method === 'PATCH').length, attempts);
    rename();
    f.hook = null;
    f.boot();
    f.now += 65000;
    await f.auto.tick();
    assert.equal(f.attempts, 1);
    const [row] = f.auto.view('A').rows;
    assert.equal(row.stage, 'attention');
    assert.match(row.reason, /元件名/);
    assert.equal(f.calls.filter((c) => c.method === 'PATCH').length, attempts);
  });
}

test('指揮官の判定を経たページは、受付後に元の件名が判定後の業務名に変わってもPATCHしない', async (t) => {
  const f = fixture(t);
  f.pages[0] = page(pageId, '定例の記録を読みやすく整える');
  f.auto.judge = async () => ({ status: 'accepted', draft: '議事録を整理' });
  f.auto.configure('A', config);
  await f.auto.tick();
  f.hook = (method) => {
    if (method === 'GET' && f.starts)
      f.pages[0].properties.名前.title[0].plain_text = '議事録を整理';
  };
  await f.auto.tick();
  assert.equal(f.starts, 1);
  assert.equal(f.auto.view('A').rows[0].stage, 'attention');
  assert.equal(f.calls.filter((c) => c.method === 'PATCH').length, 0);
});

for (const when of ['初回', '再試行']) {
  test(when + 'の担当者一覧取得中に改題されたら、旧件名でPATCHしない', async (t) => {
    const f = fixture(t);
    const source = f.pages[0];
    source.last_edited_time = '2026-12-01T10:00:00Z';
    source.properties.担当 = {
      type: 'people',
      id: 'assignee',
      people: Array.from({ length: 25 }, () => ({ id: bugSource })),
    };
    f.auto.configure('A', config);
    if (when === '再試行') {
      f.hook = (method) => {
        if (method === 'PATCH') throw Error('offline');
      };
      await f.auto.tick();
      assert.equal(f.auto.view('A').rows[0].stage, 'syncing');
      assert.equal(f.calls.filter((c) => c.method === 'PATCH').length, 1);
      f.boot();
      f.now += 65000;
      f.calls = [];
    }
    let readAfterAcceptance = false;
    f.hook = (method, path) => {
      if (f.starts && method === 'GET' && path === 'pages/' + pageId) readAfterAcceptance = true;
      if (readAfterAcceptance && path.endsWith('/properties/assignee')) {
        source.properties.名前.title[0].plain_text = '週報を更新';
        source.last_edited_time = '2026-12-01T10:01:00Z';
      }
    };
    await f.auto.tick();
    assert.equal(f.attempts, 1);
    assert.equal(f.calls.filter((c) => c.method === 'PATCH').length, 0);
    const [row] = f.auto.view('A').rows;
    assert.equal(row.stage, 'attention');
    assert.match(row.reason, /元件名/);
  });
}

test('PATCH応答に新しい件名が含まれれば、再送せず要確認にする', async (t) => {
  const f = fixture(t);
  f.auto.configure('A', config);
  f.hook = (method) => {
    if (method === 'PATCH') f.pages[0].properties.名前.title[0].plain_text = '週報を更新';
  };
  await f.auto.tick();
  f.boot();
  await f.auto.tick();
  assert.equal(f.attempts, 1);
  assert.equal(f.calls.filter((c) => c.method === 'PATCH').length, 1);
  assert.equal(f.auto.view('A').rows[0].stage, 'attention');
  assert.match(f.auto.view('A').rows[0].reason, /元件名/);
});

for (const changed of ['所属', 'ステータス', '報告内容', '担当']) {
  test('Bのチケット検索中に' + changed + 'が変われば新規POSTしない', async (t) => {
    const f = fixture(t);
    f.auto.configure('A', config);
    f.busy = true;
    await f.auto.tick();
    stopA(f);
    const source = page(pageId, '【バグ報告】保存で白画面');
    f.pages[0] = source;
    moveToB(f);
    f.hook = (method, path) => {
      if (path !== 'data_sources/' + otherBugSource + '/query') return;
      if (changed === '所属') source.properties.案件.select.name = config.projectValue;
      if (changed === 'ステータス') source.properties.工程.status.name = config.doing;
      if (changed === '報告内容')
        source.properties.名前.title[0].plain_text = '【バグ報告】画像が消える';
      if (changed === '担当') source.properties.担当.people = [];
    };
    await f.auto.tick();
    assert.equal(f.calls.filter((c) => c.method === 'POST' && c.path === 'pages').length, 0);
    assert.equal(f.auto.view('B').rows[0].stage, 'skipped');
    assert.equal(f.attempts, 0);
  });
}

test('Aの未受付タスクをBのバグ報告として起票し、応答消失後にAへ戻しても以前の行から着手しない', async (t) => {
  const f = fixture(t);
  f.auto.configure('A', config);
  f.busy = true;
  await f.auto.tick();
  stopA(f);
  f.pages[0] = page(pageId, '【バグ報告】保存で白画面');
  moveToB(f);
  f.losePost = true;
  await f.auto.tick();
  assert.equal(f.tickets[0].parent.data_source_id, otherBugSource);
  assert.equal(f.auto.view('A').rows[0].stage, 'skipped');
  f.pages[0] = page(pageId, '今月の売上集計表を作成');
  f.auto.configure('B', { ...configB, tasks: false, bugs: false });
  f.auto.configure('A', config);
  f.busy = false;
  f.boot();
  await f.auto.tick();
  assert.equal(f.attempts, 0);
  assert.equal(f.tickets.length, 1);
});

test('旧台帳の受付済み依頼は元件名がなければ更新せず要確認にする', async (t) => {
  const f = fixture(t);
  f.auto.configure('A', config);
  f.loseStart = true;
  await f.auto.tick();
  const [row] = f.auto.rows.values();
  const file = join(f.dir, 'project-automation', 'inbox', row.key + '.json');
  const old = JSON.parse(readFileSync(file));
  delete old.originalTitle;
  writeFileSync(file, JSON.stringify(old));
  f.boot();
  f.now += 65000;
  await f.auto.tick();
  assert.equal(f.attempts, 1);
  assert.equal(f.auto.view('A').rows[0].stage, 'attention');
  assert.equal(f.calls.filter((c) => c.method === 'PATCH').length, 0);
});

test('旧台帳の対象外行に受付試行の記録があれば、再巡回で消去せずAでもBでも再受付しない', async (t) => {
  const f = fixture(t);
  f.auto.configure('A', config);
  f.auto.start = () => {
    f.attempts++;
    throw Error('unknown');
  };
  await f.auto.tick();
  const [row] = f.auto.rows.values();
  assert.ok(row.statusBinding);
  f.auto.save(row, { stage: 'skipped' });
  f.boot();
  await f.auto.tick();
  assert.equal(f.attempts, 1);
  assert.ok([...f.auto.rows.values()][0].statusBinding);
  stopA(f);
  moveToB(f);
  await f.auto.tick();
  assert.deepEqual(f.auto.view('B').rows, []);
  assert.equal(f.attempts, 1);
});

test('Bの起票応答消失後に同じページを業務名に戻しても、元の報告キーで照合する', async (t) => {
  const f = fixture(t);
  f.auto.configure('A', config);
  f.busy = true;
  await f.auto.tick();
  stopA(f);
  f.pages[0] = page(pageId, '【バグ報告】保存で白画面');
  moveToB(f);
  f.losePost = true;
  await f.auto.tick();
  const [report] = f.auto.view('B').rows;
  assert.equal(report.stage, 'sending');
  const saved = f.tickets.splice(0);
  f.pages[0].properties.名前.title[0].plain_text = '週報を作成';
  f.busy = false;
  f.boot();
  f.now += 65000;
  await f.auto.tick();
  assert.equal(f.attempts, 0);
  assert.deepEqual(
    f.auto.view('B').rows.map((r) => r.reportKey),
    [report.reportKey],
  );
  assert.equal(f.auto.view('A').rows[0].stage, 'skipped');
  f.tickets.push(...saved);
  f.now += 65000;
  await f.auto.tick();
  assert.equal(f.auto.view('B').rows[0].stage, 'ticketed');
  assert.equal(f.calls.filter((c) => c.path === 'pages' && c.method === 'POST').length, 1);
  assert.equal(f.attempts, 0);
});

test('Bの受付応答消失後に同じページをバグ報告に変えても、元の依頼IDで照合する', async (t) => {
  const f = fixture(t);
  f.auto.configure('A', config);
  f.busy = true;
  await f.auto.tick();
  stopA(f);
  moveToB(f);
  f.busy = false;
  f.loseStart = true;
  await f.auto.tick();
  const [run] = f.runs.splice(0);
  assert.equal(run.project.id, 'B');
  writeFileSync(join(f.dir, 'state.json'), JSON.stringify({ runs: [] }));
  f.pages[0].properties.名前.title[0].plain_text = '【バグ報告】保存で白画面';
  f.boot();
  f.now += 65000;
  await f.auto.tick();
  assert.equal(f.tickets.length, 0);
  assert.deepEqual(
    f.auto.view('B').rows.map((r) => r.stage),
    ['attention'],
  );
  f.runs.push(run);
  writeFileSync(join(f.dir, 'state.json'), JSON.stringify({ runs: f.runs }));
  f.now += 65000;
  await f.auto.tick();
  const [row] = f.auto.view('B').rows;
  assert.equal(row.runId, run.id);
  assert.match(row.reason, /元件名/);
  assert.equal(f.attempts, 1);
  assert.equal(f.calls.filter((c) => c.path === 'pages' && c.method === 'POST').length, 0);
  assert.equal(f.calls.filter((c) => c.method === 'PATCH').length, 0);
});

for (const action of ['task', 'bug']) {
  test(
    '同じ案件に両方の待機行があるとき、' + action + ' の送信直前も相手の受付記録を確認する',
    async (t) => {
      const f = fixture(t);
      moveToB(f);
      const titles = { task: '週報を作成', bug: '【バグ報告】保存で白画面' };
      const otherAction = action === 'task' ? 'bug' : 'task';
      const title = f.pages[0].properties.名前.title[0];
      // An existing inbox can contain both unaccepted candidates after an edit.
      for (const kind of [otherAction, action]) {
        title.plain_text = titles[kind];
        f.now += 61000;
        await f.auto.poll('B', f.auto.profiles.get('B'));
      }
      const other = [...f.auto.rows.values()].find((r) => r.action === otherAction);
      f.auto.save(other, { retryAt: f.now + 60000 });
      f.boot();
      let changed = false;
      f.hook = (method, path) => {
        const finalRead =
          action === 'task'
            ? method === 'GET' && path === 'pages/' + pageId
            : method === 'POST' && path === 'data_sources/' + otherBugSource + '/query';
        if (!finalRead) return;
        changed = true;
        f.auto.save(
          other,
          otherAction === 'bug'
            ? { stage: 'sending', retryAt: f.now + 60000 }
            : {
                stage: 'attention',
                statusBinding: [config.statusProp, config.todo, config.doing],
                retryAt: f.now + 60000,
              },
        );
      };
      await f.auto.tick();
      assert.ok(changed);
      const held = f.auto.view('B').rows.find((r) => r.action === action);
      assert.equal(held.stage, 'waiting');
      assert.match(held.reason, /同じページ/);
      assert.equal(f.attempts, 0);
      assert.equal(f.calls.filter((c) => c.method === 'POST' && c.path === 'pages').length, 0);
    },
  );
}
