import {
  telemetry,
  questionTargets,
  overview,
  networkState,
  routingSummary,
  memorySummary,
} from '../public/command.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { flowActivity, guide, groupFlowJobs } from '../public/flow.js';
import { swapSummary } from '../public/machines.js';
import { petNavigation } from '../public/pet-navigation.js';

const roles = [
  { id: 'builder', name: 'ピコ' },
  { id: 'commander', name: 'モカ' },
];
const waiting = (id, recipient) => ({
  id,
  status: 'needs_attention',
  escalation: {
    status: 'awaiting_user',
    result: { consultation: { recipient, question: 'どの対象ですか？' } },
  },
});

test('稼働図は複数案件を集計し、開始待ちを作業中の人数に入れない', () => {
  const view = flowActivity({
    roles,
    runs: [
      { id: 'a', status: 'running', tasks: [{ roleId: 'builder', status: 'working' }] },
      {
        id: 'b',
        status: 'running',
        kind: 'question',
        machine: { destination: 'peer' },
        tasks: [{ roleId: 'commander', status: 'working' }],
      },
      { id: 'q', status: 'queued', stage: 'researcher' },
    ],
    reviewQueue: {
      items: [
        { status: 'running', role: 'reviewer' },
        { status: 'review_pending', role: 'commander' },
      ],
    },
  });
  assert.deepEqual([...view.working], ['builder', 'commander', 'reviewer']);
  assert.equal(view.running, 2);
  assert.equal(view.queued, 1);
  assert.equal(view.jobs[1].destination, 'peer');
  assert.match(view.jobs[0].detail, /ピコ/);
});
test('元の依頼の回答後は除外し、取消時には再表示する。指摘は本人の回答に含めない', () => {
  const child = { id: 'c', continueFromRunId: 'a', status: 'completed' };
  const state = {
    roles,
    runs: [
      waiting('a', 'user'),
      waiting('b', 'reception'),
      child,
      {
        id: 'review',
        kind: 'question',
        status: 'needs_attention',
        escalation: {
          status: 'awaiting_user',
          result: { verdict: 'revise', issues: ['未解決の指摘'] },
        },
      },
    ],
  };
  const view = flowActivity(state);
  assert.equal(view.personal, 0);
  assert.equal(view.reception, 1);
  assert.deepEqual(
    view.jobs.map((j) => j.id),
    ['b', 'review'],
  );
  assert.equal(view.jobs[1].detail, '未解決の指摘');
  child.status = 'cancelled';
  assert.equal(flowActivity(state).personal, 1);
});
test('要回答は未回答の本人宛てだけで、文中の「確認してください」では判定しない', () => {
  const person = waiting('me', 'user');
  const desk = waiting('desk', 'reception');
  desk.escalation.result.consultation.question = 'あなたへの質問を確認してください';
  const findings = {
    id: 'review',
    kind: 'question',
    status: 'needs_attention',
    escalation: {
      status: 'awaiting_user',
      result: { verdict: 'revise', issues: ['仕様を確認してください'] },
    },
  };
  const child = { id: 'reply', continueFromRunId: 'me', status: 'cancelled' };
  const runs = [
    { id: 'work', status: 'running' },
    { id: 'queue', status: 'queued' },
    { id: 'stopped', status: 'failed', error: '確認してください' },
    {
      id: 'no-question',
      status: 'needs_attention',
      escalation: { status: 'awaiting_user', result: { summary: '確認してください' } },
    },
    { id: 'done', status: 'completed' },
    desk,
    person,
    findings,
    child,
  ];
  const groups = () => groupFlowJobs(flowActivity({ roles, runs }).jobs);
  assert.deepEqual(
    groups().questions.map((j) => [j.id, j.detail, j.target]),
    [['me', 'どの対象ですか？', 'consultation']],
  );
  assert.deepEqual(
    groups()
      .activity.map((j) => j.id)
      .sort(),
    ['desk', 'no-question', 'queue', 'stopped', 'work'],
  );
  assert.deepEqual(
    groups().reports.map((j) => j.id),
    ['review'],
  );
  child.status = 'completed';
  assert.deepEqual(groups().questions, []);
  assert.equal(groups().reports.length, 1);
  child.status = 'cancelled';
  assert.equal(groups().questions.length, 1);
});

test('デスクトップの稼働状況は設定を壊さず、選択中の依頼を変更しない', () => {
  let close;
  const dialog = {
    open: true,
    addEventListener: (event, handler) => {
      assert.equal(event, 'close');
      close = handler;
    },
  };
  const pages = [];
  const nav = petNavigation({
    select: () => assert.fail(),
    navigate: (v) => pages.push(v),
    settings: () => dialog,
  });
  nav.open({ target: 'flow' });
  assert.deepEqual(pages, []);
  dialog.open = false;
  close();
  assert.deepEqual(pages, ['flow']);
});

test('PRの例は負荷不足による待機と受付停止を区別し、サブでの処理と保存先を分ける', () => {
  const scenario = (v) => guide('pr', '手元', '予備', v);
  assert.equal(scenario('peer')[2][0], '予備');
  assert.equal(scenario('peer').at(-1)[0], '手元');
  assert.equal(scenario('sleep').at(-1)[1], '受付の代行なし');
  assert.match(scenario('wait').at(-1)[1], /待つ/);
});

test('計器は実測の空き容量を比率にし、未知の値と0を区別する', () => {
  const load = {
    availableBytes: 256 * 1024 ** 2,
    totalBytes: 1024 ** 3,
    cpuPercent: 0,
    pressure: 'warning',
  };
  const local = telemetry({ load });
  assert.equal(local.cpu, 0);
  assert.equal(local.memory, 25);
  assert.equal(local.available, '256 MiB');
  assert.equal(local.alert, true);
  assert.equal(telemetry({ load: { ...load, totalBytes: 0 } }).memory, null);
  assert.equal(telemetry({ load: { ...load, availableBytes: 0 } }).memory, 0);
  assert.equal(telemetry(undefined).cpu, null);
  assert.equal(telemetry({ state: 'online', load }, true).memory, 25);
  for (const state of ['stale', 'off', 'offline', 'checking']) {
    const peer = telemetry({ state, load }, true);
    assert.equal(peer.connected, false);
    assert.equal(peer.cpu, null);
    assert.equal(peer.memory, null);
    assert.equal(peer.pressure, '未取得');
  }
});

test('管制室の質問ボタンは対象ごとの未回答の依頼を選び、件数だけが同じ場合も追従する', () => {
  const runs = [waiting('user1', 'user'), waiting('desk', 'reception'), waiting('user2', 'user')];
  const targets = () => questionTargets(flowActivity({ roles, runs }));
  assert.deepEqual(targets(), ['user1', 'desk']);
  runs.shift();
  assert.deepEqual(targets(), ['user2', 'desk']);
  runs.pop();
  assert.deepEqual(targets(), [undefined, 'desk']);
  assert.deepEqual(questionTargets(null), [undefined, undefined]);
});

test('接続・新規質問の受付・PRの空き基準を分ける', () => {
  const config = { peerName: 'サブ', mode: 'auto' };
  const snapshot = {
    config,
    peerReviewMinimumMiB: 300,
    peer: {
      state: 'online',
      ready: true,
      load: { totalBytes: 8 * 1024 ** 3, availableBytes: 263.5 * 1024 ** 2 },
    },
  };
  const { peer } = snapshot;
  assert.equal(memorySummary(snapshot), 'サブ 空き 263 MiB（PR基準まであと37 MiB）');
  assert.equal(routingSummary(snapshot)[0], '準備完了');
  peer.load.availableBytes = 300 * 1024 ** 2;
  assert.equal(memorySummary(snapshot), 'サブ 空き 300 MiB');
  assert.equal(swapSummary(peer.load), 'スワップ空き 未計測 · 書き出し 未計測');
  snapshot.peerReviewMinimumMiB = 150;
  peer.load.swapFreeBytes = 1454.5 * 1024 ** 2;
  peer.load.swapOutPages = 0;
  assert.equal(swapSummary(peer.load), 'スワップ空き 1,454 MiB · 書き出し なし');
  peer.load.availableBytes = 150 * 1024 ** 2;
  assert.equal(memorySummary(snapshot), 'サブ 空き 150 MiB');
  peer.load.availableBytes--;
  assert.equal(memorySummary(snapshot), 'サブ 空き 149 MiB（PR基準まであと1 MiB）');
  peer.error = 'Gitを確認';
  assert.deepEqual(routingSummary(snapshot), ['振り分け不可', 'Gitを確認']);
  peer.busy = true;
  assert.equal(routingSummary(snapshot)[0], '実行中');
  config.mode = 'monitor';
  assert.equal(routingSummary(snapshot)[0], '監視のみ');
  for (const state of ['stale', 'checking', 'offline']) {
    peer.state = state;
    assert.equal(memorySummary(snapshot), '');
    assert.equal(routingSummary(snapshot)[0], '接続を確認');
  }
  assert.equal(memorySummary(null), '');
});

test('ホームは本人への質問、稼働、待機、未接続を区別する', () => {
  const idle = { working: new Set(), running: 0 };
  assert.match(overview(null, null, roles)[0], /未接続/);
  assert.match(overview(idle, {}, roles)[0], /待機中/);
  assert.match(overview(idle, { waiting: 3 }, roles)[1], /PRレビュー 3件/);
  const job = { working: new Set(['commander']), running: 1 };
  assert.equal(overview(job, {}, roles)[0], 'モカが作業中');
  assert.equal(overview({ ...job, personal: 2 }, {}, roles)[0], 'モカが作業中');
  assert.match(overview({ ...idle, personal: 2 }, {}, roles)[1], /質問 2件/);
  assert.equal(networkState(null, { running: 1 }), 'offline');
  assert.equal(networkState(idle, {}), 'idle');
  assert.equal(networkState({ ...idle, personal: 1 }, {}), 'pending');
  assert.equal(networkState({ ...job, personal: 1 }, {}), 'active');
  assert.equal(networkState(idle, { running: 1 }), 'active');
});
