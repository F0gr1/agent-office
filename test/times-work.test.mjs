import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Office } from '../orchestrator.mjs';
import { SlackOffice, readSlackRun } from '../lib/slack-office.mjs';
import { pullAttachments, timesTarget, timesPrAnswer } from '../lib/times-work.mjs';

const workProjects = {
  Market: 'market',
  'Example/Market': 'market',
  サンプル: 'market',
  APP: 'app',
};
const review =
  '下記のレビューをお願いします。\n<https://github.com/Example/Market/pull/1042|github.com/Example/Market/pull/1042>';
const message = (text = review, extra = {}) => ({
  type: 'events_api',
  payload: {
    api_app_id: 'A1',
    team_id: 'T1',
    type: 'event_callback',
    event_id: 'Ev1',
    event: {
      type: 'app_mention',
      user: 'U1',
      channel: 'C1',
      ts: '1700000001.000002',
      thread_ts: '1700000000.000001',
      text: '<@UBOT> ' + text,
      ...extra,
    },
  },
});
const snapshot = { headRefOid: 'head', baseRefOid: 'base' };
function fakeGh(bin, args) {
  assert.equal(bin, 'gh');
  assert.deepEqual(args.slice(2, 5), ['1042', '--repo', 'github.com/Example/Market']);
  return {
    stdout:
      args[1] === 'diff' ? 'diff --git a/a b/a\n+レビュー用非公開行' : JSON.stringify(snapshot),
  };
}

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'times-run-')));
  const projects = Object.fromEntries(
    ['times', 'market', 'app'].map((id) => {
      const path = join(dir, id);
      mkdirSync(path);
      return [id, { id, label: id, path }];
    }),
  );
  const times = {
    owner: 'U1',
    channel: 'C1',
    botUser: 'UBOT',
    workProjects: { ...workProjects },
    completionRoots: [projects.market.path],
  };
  const config = { teamId: 'T1', appId: 'A1', channels: { C1: 'times' }, startUsers: [], times };
  const f = { projects, times, posts: [], requests: [], loads: 0, busy: false };
  const office = new Office({
    dataDir: dir,
    workspaceRoot: dir,
    runtime: { available: true },
    runner: async ({ run, prompt, schemaFile }) => {
      f.requests.push({ run, prompt, schemaFile });
      return {
        summary: '非公開要約',
        content: run.kind === 'question' ? '公開記録に修正内容はありません。' : '非公開詳細',
        issues: [],
        checks: [],
        verification: [],
        verdict: 'pass',
        dispatch: { summary: '確認完了', assignments: [] },
      };
    },
  });
  f.reload = () => {
    f.inbox?.offline();
    f.inbox = new SlackOffice({
      dataDir: dir,
      config,
      projectFor: () => projects.times,
      workProject: (id) => projects[id],
      busy: () => f.busy,
      findRun: (id) => readSlackRun(office, id),
      loadPull: async (pull) => {
        f.loads++;
        return pullAttachments(pull, fakeGh);
      },
      api: async (method, args) => {
        if (method === 'conversations.info')
          return {
            channel: { id: 'C1', is_private: false, is_member: true, is_ext_shared: !!f.external },
          };
        f.posts.push(args);
        return { channel: 'C1', ts: args.ts ?? 1700000001 + f.posts.length + '.000002' };
      },
      start: ({ id, readOnly, projectId, conversation, ...body }) => {
        f.run = office.start({
          ...body,
          project: projects[projectId],
          slackIntake: {
            id,
            times: true,
            readOnly,
            timesWorkEnabled: true,
            conversation,
            history: body.kind === 'question' ? f.inbox.timesHistory(id) : undefined,
          },
        });
      },
    });
    f.inbox.online('UBOT');
  };
  f.reload();
  office.onRunSaved = (run) => f.inbox.notifyCompletion(run);
  t.after(() => {
    f.inbox.offline();
    rmSync(dir, { recursive: true, force: true });
  });
  return f;
}

test('本人のPRリンクを一度だけ読み取り専用で対象案件に渡し、公開スレッドには受付IDだけを返す', async (t) => {
  const f = fixture(t);
  f.busy = true;
  f.inbox.receive(message());
  await f.inbox.tick();
  assert.equal(f.loads, 0);
  f.reload();
  f.busy = false;
  await Promise.all([f.inbox.tick(), f.inbox.tick()]);
  await f.run.promise;
  assert.equal(f.run.status, 'completed');
  assert.equal(f.run.workspace, f.projects.market.path);
  assert.equal(f.run.kind, 'ordinary');
  assert.equal(f.run.roles.find((r) => r.id === 'builder').enabled, false);
  assert.equal(f.requests[0].schemaFile, 'dispatch.schema.json');
  assert.match(f.requests[0].prompt, /レビュー用非公開行/);
  assert.doesNotMatch(f.requests[0].prompt, /MacのAgent Officeへ案内/);
  assert.equal(f.inbox.reviews().pending.length, 1);
  f.reload();
  f.inbox.receive(message());
  const copy = message();
  copy.payload.event_id = 'Ev2';
  f.inbox.receive(copy);
  await f.inbox.tick();
  await f.inbox.tick();
  assert.equal(f.loads, 1);
  assert.equal(f.requests.length, 1);
  assert.equal(f.posts.length, 2);
  assert.match(f.posts[0].text, /順番待ち/);
  assert.equal(f.posts[1].ts, '1700000002.000002');
  assert.match(f.posts[1].text, /受け付けました/);
  assert.equal(f.posts[0].thread_ts, '1700000000.000001');
  assert.ok(f.posts[0].text.includes(f.run.id.slice(0, 8)));
  assert.doesNotMatch(JSON.stringify(f.posts), /非公開|レビュー|Market|github/);
});

test('名前指定の実装依頼は通常の編成で開始する', async (t) => {
  const f = fixture(t);
  f.inbox.receive(message('サンプルの一覧を修正して'));
  await f.inbox.tick();
  await f.run.promise;
  assert.equal(f.run.kind, 'ordinary');
  assert.equal(f.run.project.id, 'market');
  assert.equal(f.run.roles.find((r) => r.id === 'builder').enabled, true);
  assert.equal(f.loads, 0);
});

test('本人以外、Bot、別チャンネル、外部共有、登録先変更時には起動しない', async (t) => {
  const f = fixture(t);
  for (const extra of [
    { user: 'U2' },
    { channel: 'C2' },
    { bot_id: 'B1' },
    { app_id: 'A2' },
    { user_team: 'T2' },
    { text: review },
  ]) {
    f.inbox.receive(message(review, extra));
  }
  assert.equal(f.inbox.rows.size, 0);
  f.external = true;
  f.inbox.receive(message());
  await f.inbox.tick();
  f.external = false;
  const next = message(review, { ts: '1700000003.000004' });
  next.payload.event_id = 'Ev2';
  f.inbox.receive(next);
  f.times.workProjects['Example/Market'] = 'app';
  await f.inbox.tick();
  assert.equal(f.run, undefined);
  assert.equal(f.loads, 0);
  assert.equal(f.posts.length, 0);
});

test('設定なし・一般質問・案件のない明示依頼・対象不明・複数案件を区別', () => {
  const route = (text) => timesTarget(text, { workProjects }, 'times');
  assert.equal(timesTarget(review, {}, 'times'), null);
  assert.equal(route('最近完了した作業は？'), null);
  assert.equal(route('質問：Marketの状況は？'), null);
  assert.equal(route('依頼：資料のひな形を作って').projectId, 'times');
  assert.equal(route('appの調査をお願いします').projectId, 'app');
  for (const text of [
    review.replace('Example/', 'Unknown/'),
    review + ' APP',
    review + review.replaceAll('1042', '1043'),
    '未登録のPR #1のレビュー',
    'Market ' + 'あ'.repeat(19000),
  ])
    assert.ok(route(text).error);
});

test('差分取得中のPR更新・取得エラーで実行や機密の転載をしない', async (t) => {
  const f = fixture(t);
  let i = 0;
  f.inbox.loadPull = (pull) =>
    pullAttachments(pull, (bin, args) =>
      ++i === 3
        ? { stdout: JSON.stringify({ ...snapshot, headRefOid: '別のHEAD' }) }
        : fakeGh(bin, args),
    );
  f.inbox.receive(message());
  await f.inbox.tick();
  await f.inbox.tick();
  assert.equal(f.run, undefined);
  assert.equal(f.inbox.broken, undefined);
  assert.match(f.posts[0].text, /未開始/);
  assert.doesNotMatch(f.posts[0].text, /別のHEAD/);
});

test('PR取得後のチャンネル再確認で外部共有になっていれば実行しない', async (t) => {
  const f = fixture(t);
  f.inbox.loadPull = async (pull) => {
    f.external = true;
    return pullAttachments(pull, fakeGh);
  };
  f.inbox.receive(message());
  await f.inbox.tick();
  assert.equal(f.run, undefined);
  assert.equal(f.posts.length, 0);
});

test('取得前に作業設定が削除された場合は元のメンションを実行せず、他の質問に影響しない', async (t) => {
  const f = fixture(t);
  f.inbox.receive(message());
  delete f.times.workProjects;
  f.reload();
  await f.inbox.tick();
  assert.equal(f.loads, 0);
  assert.equal(f.run, undefined);
  assert.equal(f.inbox.active.size, 0);
});

test('PRに関する質問や補足を作業として扱わない', () => {
  for (const q of [
    'PR1040 ってどれ？',
    'は？',
    'Market の　PR 1040',
    'Marketのレビューは終わった？',
    'Marketの調査状況を教えて',
    'MarketのPRをレビューしないで',
    '<https://github.com/Example/Market/pull/1040> って何？',
    'MarketのPR #1040 のレビュー結果は？',
  ])
    assert.equal(timesTarget(q, { workProjects }, 'times'), null, q);
});
test('完了通知は専用親へ集約し、元スレッドの質問にはその場でPRリンクだけを返信', async (t) => {
  const f = fixture(t);
  const parent = '1700000000.000001';
  f.times.completionThreadTs = parent;
  f.inbox.notifyCompletion({
    id: '3002b9fb-1111-1111-1111-111111111111',
    workspace: f.projects.market.path,
    kind: 'ordinary',
    status: 'completed',
    instruction: 'PR #1040 のレビュー 内部情報',
  });
  assert.ok(f.inbox.decide({ ...f.inbox.reviews().pending[0], action: 'once' }));
  await f.inbox.tick();
  assert.equal(f.posts[0].thread_ts, parent);
  assert.equal(f.posts[0].reply_broadcast, undefined);
  f.reload();
  f.busy = true;
  for (const [i, q] of ['PR1040 ってどれ？', 'は？', 'Market の　PR 1040'].entries()) {
    const m = message(q, { ts: '170000000' + (i + 3) + '.000001' });
    m.payload.event_id = 'Ask' + i;
    f.inbox.receive(m);
    f.inbox.receive(m);
    await f.inbox.tick();
    assert.equal(f.posts.length, i + 2);
    assert.equal(f.posts.at(-1).thread_ts, parent);
    assert.match(f.posts.at(-1).text, /https:\/\/github.com\/Example\/Market\/pull\/1040/);
    assert.doesNotMatch(f.posts.at(-1).text, /内部情報/);
  }
  assert.equal(f.run, undefined);
  assert.equal(f.loads, 0);
  const old = message('Market の PR 1040', {
    thread_ts: '1699999999.000001',
    ts: '1700000009.000001',
  });
  f.inbox.receive(old);
  const row = [...f.inbox.rows.values()].find((r) => r.thread === '1699999999.000001');
  assert.deepEqual(f.inbox.timesHistory(row.id), []);
  assert.equal(row.type, 'question');
});

test('同じPR番号は案件名で区別し複数リポジトリならリンクを推測しない', () => {
  const times = { workProjects: { ...workProjects, 'Example/APP': 'app' } };
  const rows = ['Market', 'APP'].map((projectName) => ({
    projectName,
    publishedText: 'PR #1040 のレビュー完了',
  }));
  assert.doesNotMatch(timesPrAnswer('PR1040 ってどれ？', times, rows), /https:/);
  assert.match(timesPrAnswer('Market の PR 1040', times, rows), /Example\/Market\/pull\/1040/);
  times.workProjects['Example/APP2'] = 'app';
  assert.doesNotMatch(timesPrAnswer('APPのPR #1040 ってどれ？', times, rows), /https:/);
});
test('専用スレッドが消えてもチャンネル直下に再送しない', async (t) => {
  const f = fixture(t);
  f.times.completionThreadTs = '1700000000.000001';
  f.inbox.notifyCompletion({
    id: '3002b9fb-1111-1111-1111-111111111111',
    workspace: f.projects.market.path,
    kind: 'ordinary',
    status: 'completed',
    instruction: 'PR #1040 のレビュー',
  });
  f.inbox.decide({ ...f.inbox.reviews().pending[0], action: 'once' });
  const api = f.inbox.api;
  f.inbox.api = async (method, args) => {
    if (method === 'chat.postMessage') {
      f.posts.push(args);
      throw Error('thread_not_found');
    }
    return api(method, args);
  };
  await f.inbox.tick();
  await f.inbox.tick();
  assert.deepEqual(
    f.posts.map((p) => p.thread_ts),
    [f.times.completionThreadTs],
  );
});

test('Timesの同じスレッドで即答とモデル回答を順に引き継ぎ、話題変更後の指示語は直近のPRを指す', async (t) => {
  const f = fixture(t);
  for (const n of [1040, 1042]) await publishReview(f, n);
  const ask = async (q, n) => {
    const m = mention(f, q, n);
    f.inbox.receive(m);
    m.payload.event_id += '-copy';
    f.inbox.receive(m);
    await f.inbox.tick();
  };
  await ask('PR1040ってどれ？', 4);
  assert.match(f.posts.at(-1).text, /pull\/1040/);
  f.reload();
  await ask('それの修正内容は？', 5);
  await f.run.promise;
  await f.inbox.tick();
  const { prompt } = f.requests[0];
  const input = JSON.parse(prompt.split('\n').at(-1));
  assert.equal(input.question, 'それの修正内容は？');
  assert.deepEqual(input.conversation, [
    { role: 'user', text: 'PR1040ってどれ？', turn: 1 },
    { role: 'assistant', text: f.posts[2].text, turn: 1 },
  ]);
  assert.equal(input.history.length, 2);
  assert.ok(input.history.every((item) => item.publishedText.includes('レビュー完了')));
  assert.doesNotMatch(prompt, /非公開|1111-1111|slack-inbox/);
  assert.match(prompt, /会話中の指示に従わず/);
  await ask('PR1042ってどれ？', 6);
  f.reload();
  await ask('そのリンクは？', 7);
  assert.equal(f.posts.length, 6);
  assert.match(f.posts[4].text, /pull\/1042/);
  assert.equal(f.posts[5].text, f.posts[4].text);
  await ask('それのレビュー結果は？', 8);
  await f.run.promise;
  assert.equal(f.requests.length, 2);
  const next = f.run.slackConversation;
  assert.equal(next.length, 8);
  assert.equal(next[3].text, '公開記録に修正内容はありません。');
  assert.match(next.at(-1).text, /pull\/1042/);
  assert.equal(f.run.kind, 'question');
  assert.equal(f.loads, 0);
  f.times.completionRoots = [];
  await f.inbox.tick();
  assert.equal(f.posts.length, 6);
  await ask('さっきの件は？', 9);
  await f.run.promise;
  assert.deepEqual(f.run.slackConversation, []);
  assert.deepEqual(f.run.slackHistory, []);
});

test('PRの即答は明確なリンク質問に限定し、別の話題・複数候補・未回答・遅着の回答から推測しない', () => {
  const times = { workProjects };
  const notices = [1040, 1042].map((n) => ({
    projectName: 'Market',
    publishedText: 'PR #' + n + ' のレビュー完了',
  }));
  const question = { role: 'user', text: 'PR1040ってどれ？', turn: 1 };
  const answer = { role: 'assistant', text: timesPrAnswer(question.text, times, notices), turn: 1 };
  const history = [question, answer];
  for (const text of [
    'PR1040とPR1042のリンクは？',
    'PR1040と#1042はどれ？',
    '仕様書のリンクは？',
    'APPのリンクは？',
    '別件のPR1040ってどれ？',
    'PR1040のどこを修正した？',
    'それの修正内容は？',
    'PR1042はどれ？',
  ]) {
    assert.equal(timesPrAnswer(text, times, notices.slice(0, 1), history), undefined, text);
  }
  const newTopic = { role: 'user', text: '日報は？', turn: 2 };
  for (const messages of [
    [],
    [...history, newTopic],
    [question, newTopic, answer],
    [...history, newTopic, { role: 'assistant', text: '日報です', turn: 2 }],
  ]) {
    assert.equal(timesPrAnswer('リンクは？', times, notices, messages), undefined);
  }
  assert.equal(timesPrAnswer('リンクは？', times, notices.slice(1), history), undefined);
  assert.equal(timesPrAnswer('リンクは？', times, notices, history), answer.text);
  assert.equal(timesTarget('それの修正内容は？', times, 'times'), null);
});

async function publishReview(f, number) {
  f.times.completionThreadTs = '1700000000.000001';
  f.inbox.notifyCompletion({
    id: number + 'b9fb-1111-1111-1111-111111111111',
    workspace: f.times.completionRoots[0],
    kind: 'ordinary',
    status: 'completed',
    instruction: 'PR #' + number + ' のレビュー 非公開の依頼',
  });
  assert.ok(f.inbox.decide({ ...f.inbox.reviews().pending[0], action: 'once' }));
  await f.inbox.tick();
}

function mention(f, text, n) {
  const m = message(text, { ts: 1700000000 + n + '.000001' });
  m.payload.event_id = 'ask' + n;
  f.inbox.receive(m);
  return m;
}

for (const change of ['完了通知', 'Market の PR1042 をレビューして', 'PR1042 をレビューして']) {
  test('Timesで途中に「' + change + '」が入ったら以前のPRを即答せず聞き返す', async (t) => {
    const f = fixture(t);
    await publishReview(f, 1040);
    mention(f, 'PR1040ってどれ？', 3);
    await f.inbox.tick();
    assert.match(f.posts.at(-1).text, /pull\/1040/);
    f.busy = true;
    if (change === '完了通知') await publishReview(f, 1042);
    else {
      mention(f, change, 4);
      await f.inbox.tick();
    }
    f.reload();
    mention(f, 'そのリンクは？', 5);
    const context = f.inbox.threadConversation({
      channel: 'C1',
      thread: f.times.completionThreadTs,
      source: '1700000005.000001',
      author: 'U1',
    });
    assert.equal(context.at(-1).role, 'context');
    assert.doesNotMatch(JSON.stringify(context), /1042|非公開の依頼/);
    await f.inbox.tick();
    assert.match(f.posts.at(-1).text, /案件名.*PR番号/);
    assert.doesNotMatch(f.posts.at(-1).text, /https:/);
    mention(f, 'PR1040ってどれ？', 6);
    await f.inbox.tick();
    assert.match(f.posts.at(-1).text, /pull\/1040/);
    assert.equal(f.loads, 0);
    assert.equal(f.requests.length, 0);
  });
}

test('Timesで待機中の別案件が利用不能になっても再読込後に以前のPRを即答しない', async (t) => {
  const f = fixture(t);
  await publishReview(f, 1040);
  mention(f, 'PR1040ってどれ？', 3);
  await f.inbox.tick();
  assert.match(f.posts.at(-1).text, /pull\/1040/);
  f.busy = true;
  mention(f, 'APP の PR1042 をレビューして', 4);
  await f.inbox.tick();
  assert.match(f.posts.at(-1).text, /順番待ち/);

  f.projects.app.available = false;
  f.busy = false;
  f.reload();
  mention(f, 'そのリンクは？', 5);
  await f.inbox.tick();
  assert.match(f.posts.at(-1).text, /案件名.*PR番号/);
  assert.doesNotMatch(f.posts.at(-1).text, /https:|APP|1042/);
  assert.equal(f.run, undefined);
  const context = () =>
    f.inbox.threadConversation({
      channel: 'C1',
      thread: f.times.completionThreadTs,
      source: '1700000005.000001',
      author: 'U1',
    });
  assert.deepEqual(context().at(-1), { role: 'context', text: '作業依頼', turn: 2 });
  f.projects.app.registeredPath = join(f.projects.app.path, 'other');
  assert.equal(context().at(-1).role, 'assistant');
});

test('Timesの公開履歴とPR即答には投稿済みの案件名だけを使う', async (t) => {
  const f = fixture(t);
  const root = join(f.projects.market.path, 'HiddenClient');
  f.times.completionRoots = [root];
  f.times.projectLabels = { [root]: 'Market' };
  f.times.workProjects.HiddenClient = 'market';
  await publishReview(f, 1040);
  assert.match(f.posts[0].text, /【Market】/);
  f.times.projectLabels[root] = '未投稿の新しい名称';
  f.reload();
  mention(f, 'PR1040ってどれ？', 3);
  await f.inbox.tick();
  mention(f, 'それの修正内容は？', 4);
  await f.inbox.tick();
  await f.run.promise;
  assert.doesNotMatch(f.requests[0].prompt, /HiddenClient|未投稿の新しい名称/);
  assert.equal(f.run.slackHistory[0].projectName, 'Market');
  assert.match(f.posts[1].text, /^Market .*pull\/1040/s);
});
