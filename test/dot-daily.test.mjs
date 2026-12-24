import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractDotDailyTasks } from '../lib/dot-daily.mjs';
import { ProjectAutomation } from '../lib/project-automation.mjs';
import { SlackOffice } from '../lib/slack-office.mjs';
import { slackApi } from '../lib/slack-connection.mjs';

const header =
  '*12/15 サンプル｜参加メンバー全員の担当* :white_circle: 未着手　:large_yellow_circle: 着手中　:white_check_mark: 完了　:double_vertical_bar: 確認待ち　:grey_question: 状態未確認';
const sample = [
  header,
  '*担当さん*',
  '• :large_yellow_circle: 着手中：検索画面Dev。<https://example.slack.com/archives/C123/p1797310100000003|進め方>',
  '• :grey_question: 状態未確認：画面仕様書、<https://example.slack.com/archives/C123/p1797245000000002|#1024の再レビュー>、<https://example.slack.com/archives/C123/p1797231000000001|#1019の確認>。',
  '*別担当さん*',
  '• :white_circle: 未着手：担当さんに資料作成',
];
for (const form of ['改行', '空白', '単独行']) {
  test(form + '形式のサンプルから本人の4件と原文3リンクだけを抽出', () => {
    const text =
      form === '空白'
        ? sample.join('  ')
        : form === '単独行'
          ? sample.join('\n').replaceAll('*', '')
          : sample.join('\n');
    const items = extractDotDailyTasks(text, '担当さん');
    assert.deepEqual(
      items.map(({ title, status }) => [title, status]),
      [
        ['検索画面Dev', '着手中'],
        ['画面仕様書', '状態未確認'],
        ['#1024の再レビュー', '状態未確認'],
        ['#1019の確認', '状態未確認'],
      ],
    );
    assert.deepEqual(
      items.flatMap((i) => i.links.map((l) => l.ts)),
      ['1797310100.000003', '1797245000.000002', '1797231000.000001'],
    );
    assert.deepEqual(extractDotDailyTasks(text, '別の人'), []);
  });
}

const config = {
  dot: true,
  dotUser: 'UDOT',
  dotBot: 'BDOT',
  dotApp: 'ADOT',
  dotTeam: 'T1',
  dotChannel: 'C2',
  dotSources: ['C1'],
  assignee: 'U1',
  dotMember: '本人さん',
};
const title = '会議の議事録を作成';
const original = { user: 'U1', ts: '1797245000.000002', text: '<@U1> 【未着手】' + title };
const url = 'https://example.slack.com/archives/C1/p1797245000000002';
const report = {
  type: 'message',
  user: 'UDOT',
  bot_id: 'BDOT',
  app_id: 'ADOT',
  channel: 'C2',
  thread_ts: '1797300000.000000',
  ts: '1797310000.000000',
  text: [header, '*本人さん*', '• :white_circle: 未着手：' + title + '。<' + url + '|依頼>'].join(
    ' ',
  ),
};
function fixture(t, sourceTitle = title) {
  const dir = mkdtempSync(join(tmpdir(), 'office-dot-test-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const f = {
    msg: { ...original },
    event: { ...report },
    later: [],
    runs: [],
    calls: [],
    judgments: 0,
    now: Date.now(),
    decision: { status: 'accepted', draft: title, reason: '同じ業務です' },
  };
  const projectFor = (id) => ({ id, available: true, path: dir, registeredPath: dir });
  const api = async (method, args) => {
    f.calls.push([method, args.channel]);
    if (f.hook) await f.hook(method, args);
    switch (method) {
      case 'conversations.info':
        return { channel: { id: args.channel, is_ext_shared: false } };
      case 'chat.getPermalink':
        return { channel: 'C1', permalink: url };
      case 'reactions.get':
        return { channel: 'C1', type: 'message', message: { ...f.msg } };
      case 'conversations.history':
        if (f.historyError) throw Object.assign(Error(), { code: f.historyError });
        return (
          f.pages?.[args.cursor || 'first'] || {
            messages: [{ ts: f.event.thread_ts, reply_count: 1, latest_reply: f.event.ts }],
            has_more: false,
          }
        );
      case 'conversations.replies':
        if (f.denied) throw Object.assign(Error(), { code: 'missing_scope' });
        if (f.other && args.channel === 'C2' && args.ts === f.other.thread_ts)
          return { has_more: false, messages: [{ ts: args.ts }, f.other] };
        if (args.channel === 'C2')
          return { has_more: false, messages: [{ ts: f.event.thread_ts }, f.event, ...f.later] };
        return { has_more: !!f.partial, messages: [f.msg, ...(f.replies || [])] };
      default:
        assert.fail(method);
    }
  };
  const boot = () => {
    f.auto = new ProjectAutomation({
      dataDir: dir,
      projectFor,
      busy: () => false,
      start: (row) =>
        f.runs.push({
          id: row.id,
          kind: 'ordinary',
          project: { id: row.projectId },
          workspace: row.workspace,
          automationKey: row.key,
          instruction: row.approvedTitle,
        }),
      findRun: (id) => f.runs.find((r) => r.id === id),
      runs: () => f.runs,
      now: () => f.now,
      judge: async (candidate) => {
        assert.equal(candidate.automation, 'dot-task');
        assert.equal(candidate.sourceLine, sourceTitle);
        f.judgments++;
        return f.decision;
      },
    });
    f.slack = new SlackOffice({
      dataDir: dir,
      config: { channels: { C1: 'A', C2: 'A' }, appId: 'AOFFICE', teamId: 'T1' },
      automation: f.auto,
      api,
      findRun: () => null,
    });
    f.slack.botUser = 'UOFFICE';
    f.auto.slack = f.slack;
  };
  f.boot = boot;
  boot();
  f.auto.configure('A', config);
  f.receive = (e, envelope) =>
    f.slack.receive({
      type: 'events_api',
      payload: {
        type: 'event_callback',
        team_id: 'T1',
        api_app_id: 'AOFFICE',
        event_id: 'Ev1',
        event: e || f.event,
        ...envelope,
      },
    });
  f.rows = () => f.auto.view('A').rows;
  return f;
}

test('Dotの識別子・チャンネル・返信・受信アプリを限定し、他のBotを受付しない', (t) => {
  const f = fixture(t);
  for (const change of [
    { user: 'UOTHER' },
    { bot_id: 'B2' },
    { app_id: 'A2' },
    { team: 'T2' },
    { user_team: 'T2' },
    { bot_profile: { team_id: 'T2' } },
    { channel: 'C1' },
    { subtype: 'message_changed' },
    { thread_ts: undefined },
    { thread_ts: report.ts },
  ])
    f.receive({ ...report, ...change });
  for (const change of [{ team_id: 'T2' }, { api_app_id: 'A2' }, { is_ext_shared_channel: true }])
    f.receive(report, change);
  assert.deepEqual(f.rows(), []);
  assert.equal(f.slack.rows.size, 0);
  f.receive(report);
  assert.equal(f.rows().length, 1);
});

test('新しい日報・再起動・通常Slack入口で同じ原文を受けても通常受付は1件', async (t) => {
  const f = fixture(t);
  f.receive();
  await f.auto.tick();
  assert.equal(f.judgments, 1);
  assert.equal(f.runs.length, 0);
  await f.auto.tick();
  assert.deepEqual(
    f.runs.map((r) => r.instruction),
    [title],
  );
  assert.equal(f.calls.filter(([m]) => m === 'conversations.replies').length, 4);
  f.boot();
  f.event = { ...report, ts: '1797410000.000000', thread_ts: '1797400000.000000' };
  f.receive();
  f.receive();
  f.receive(report);
  f.auto.configure('A', { ...config, slack: true, channels: ['C1'], authors: ['U1'] });
  f.auto.receiveSlack({ ...original, channel: 'C1', text: original.text }, 'A');
  await f.auto.tick();
  assert.equal(f.rows().length, 1);
  assert.equal(f.rows()[0].dot.history.length, 2);
  assert.equal(f.runs.length, 1);
});

test('状態未確認はOfficeの本人確認後にも原文の進捗を再取得する', async (t) => {
  const f = fixture(t);
  f.event.text = report.text.replace('• :white_circle: 未着手', '• :grey_question: 状態未確認');
  f.receive();
  await f.auto.tick();
  const [row] = f.rows();
  assert.equal(row.stage, 'confirmation');
  assert.equal(row.proposed, title);
  assert.throws(() => f.auto.confirmDot('B', row.key, row.confirmation));
  assert.throws(() => f.auto.confirmDot('A', row.key, 'old'));
  f.auto.confirmDot('A', row.key, row.confirmation);
  assert.throws(() => f.auto.confirmDot('A', row.key, row.confirmation));
  f.msg.reactions = [{ name: 'eyes' }];
  await f.auto.tick();
  assert.match(f.rows()[0].error, /リアクション/);
  assert.equal(f.runs.length, 0);
  f.msg.reactions = [];
  f.now += 60000;
  await f.auto.tick();
  assert.equal(f.runs.length, 1);
});

for (const [name, change, reason] of [
  [
    'スレッド権限不足',
    (f) => {
      f.denied = true;
    },
    /権限/,
  ],
  [
    '原文の別人',
    (f) => {
      f.msg.user = 'U2';
    },
    /本人/,
  ],
  [
    '本人投稿でも宛先なし',
    (f) => {
      f.msg.text = '【未着手】' + title;
    },
    /本人宛てのメンション/,
  ],
  [
    '日報の履歴を取得する権限なし',
    (f) => {
      f.historyError = 'missing_scope';
    },
    /チャンネルの履歴の読み取り権限不足/,
  ],
  [
    '日報の履歴が途中まで',
    (f) => {
      f.pages = { first: { has_more: true, messages: [] } };
    },
    /履歴を全件/,
  ],
  [
    '他者宛て',
    (f) => {
      f.msg.text = '未着手：<@U2> ' + title;
    },
    /本人の原文/,
  ],
  [
    '未着手の明示なし',
    (f) => {
      f.msg.text = '<@U1> ' + title;
    },
    /本人の原文/,
  ],
  [
    '原文スレッドの続きが未取得',
    (f) => {
      f.partial = true;
    },
    /全件/,
  ],
  [
    '後続の日報返信',
    (f) => {
      f.later = [{ ts: '1797310001.000000', thread_ts: report.thread_ts }];
    },
    /後続/,
  ],
  [
    '原文の返信',
    (f) => {
      f.replies = [{ ts: report.ts, thread_ts: original.ts }];
    },
    /返信/,
  ],
  [
    '指揮官が保留',
    (f) => {
      f.decision = { status: 'held', reason: '対象不明', draft: '' };
    },
    /指揮官が保留/,
  ],
  [
    '指揮官が別業務を返す',
    (f) => {
      f.decision.draft = '画面の仕様書を更新';
    },
    /指揮官が保留/,
  ],
]) {
  test(name + 'では理由を残し受付しない', async (t) => {
    const f = fixture(t);
    f.receive();
    change(f);
    await f.auto.tick();
    assert.equal(f.runs.length, 0);
    assert.match(f.rows()[0].error || f.rows()[0].reason, reason);
  });
}

test('着手直前に別の日報で完了になった場合は古い判定で受付しない', async (t) => {
  const f = fixture(t);
  f.receive();
  await f.auto.tick();
  f.hook = (method) => {
    if (method !== 'reactions.get') return;
    f.event = {
      ...report,
      ts: '1797410000.000000',
      text: report.text.replace('• :white_circle: 未着手', '• :white_check_mark: 完了'),
    };
    f.receive();
  };
  await f.auto.tick();
  assert.equal(f.runs.length, 0);
  assert.equal(f.rows()[0].stage, 'skipped');
});

test('Slackスレッド取得はGETで権限不足を呼び出し元に伝える', async () => {
  const api = slackApi({ bot: 'fixture' }, async (url, opts) => {
    assert.equal(opts.method, 'GET');
    assert.equal(url.searchParams.get('ts'), report.ts);
    return Response.json({ ok: false, error: 'missing_scope' });
  });
  await assert.rejects(api('conversations.replies', { ts: report.ts }), { code: 'missing_scope' });
});

test('翌日の日報で原文が別の人の担当になれば古い確認・遅れて届いた日報から起動しない', async (t) => {
  const f = fixture(t);
  f.receive();
  await f.auto.tick();
  f.event = {
    ...report,
    ts: '1797410000.000000',
    text: report.text.replace('*本人さん*', '*別の人*'),
  };
  f.receive();
  f.boot();
  f.receive(report);
  await f.auto.tick();
  assert.equal(f.runs.length, 0);
  assert.match(f.rows()[0].reason, /最新の日報/);
});

test('確認待ち・完了の候補と複数原文の候補を履歴に残して指揮官へ渡さない', async (t) => {
  const f = fixture(t);
  f.event.text = [
    header,
    '本人さん',
    '• :double_vertical_bar: 確認待ち：資料の確認。<' + url + '|資料>',
    '• :white_check_mark: 完了：画面仕様書',
    '• :white_circle: 未着手：別の依頼。<' + url + '|元資料><' + url + '|関連>',
  ].join('\n');
  f.receive();
  await f.auto.tick();
  assert.deepEqual(
    f
      .rows()
      .map((r) => r.dot.item.status)
      .sort(),
    ['確認待ち', '完了', '未着手'].sort(),
  );
  assert.equal(f.judgments, 0);
  assert.equal(f.runs.length, 0);
});

test('改行形式では他人の項目の末尾で太字の本人名に言及しても氏名見出しにならない', () => {
  const text = [
    header,
    '*別の人*',
    '• :grey_question: 状態未確認：相談先 *本人さん*',
    '• :white_circle: 未着手：資料を作成',
  ].join('\n');
  assert.deepEqual(extractDotDailyTasks(text, '本人さん'), []);
});

for (const space of [' ', '  ']) {
  test('空白' + space.length + '個でつながった他人欄の太字の言及は受付しない', async (t) => {
    const f = fixture(t);
    f.event.text = [
      header,
      '*別の人*',
      '• :grey_question: 状態未確認：相談先 *本人さん*',
      '• :white_circle: 未着手：' + title + '。<' + url + '|原文>',
    ].join(space);
    assert.deepEqual(extractDotDailyTasks(f.event.text, config.dotMember), []);
    f.receive();
    await f.auto.tick();
    await f.auto.tick();
    assert.equal(f.rows().length, 1);
    assert.equal(f.rows()[0].stage, 'attention');
    assert.match(f.rows()[0].reason, /氏名見出しと言及/);
    assert.equal(f.judgments, 0);
    assert.equal(f.runs.length, 0);
  });
}

for (const separator of ['\n', ' ', '  ']) {
  test('注記のある次の氏名欄を指揮官や受付に渡さない ' + JSON.stringify(separator), async (t) => {
    const f = fixture(t);
    f.event.text = [
      header,
      '*本人さん*',
      '• :white_check_mark: 完了：画面仕様書',
      '*別担当さん*',
      '（本日分）',
      '• :white_circle: 未着手：' + title + '。<' + url + '|原文>',
    ].join(separator);
    f.receive();
    await f.auto.tick();
    await f.auto.tick();
    assert.equal(f.judgments, 0);
    assert.equal(f.runs.length, 0);
    assert.deepEqual(
      extractDotDailyTasks(f.event.text, config.dotMember).map((item) => item.title),
      separator === '\n' ? ['画面仕様書'] : [],
    );
    if (separator !== '\n') assert.match(f.rows()[0].reason, /氏名欄と本文の境界/);
  });
}

for (const suffix of ['*追記* この依頼は取り消し', '*取り消し*']) {
  test('空白化した項目の太字の追記を切り落として受付しない ' + suffix, async (t) => {
    const f = fixture(t);
    f.event.text += ' ' + suffix;
    f.receive();
    await f.auto.tick();
    await f.auto.tick();
    assert.match(f.rows()[0].reason, /氏名欄と本文の境界/);
    assert.equal(f.judgments, 0);
    assert.equal(f.runs.length, 0);
  });
}

for (const matches of [true, false]) {
  test(
    '「する」で終わる許可業務と指揮官の採用件名が' + (matches ? '一致' : '不一致'),
    async (t) => {
      const sourceTitle = title + 'する';
      const otherTitle = '画面の仕様書を更新する';
      const f = fixture(t, sourceTitle);
      f.auto.configure('A', { ...config, allowedTasks: [sourceTitle, otherTitle] });
      f.msg.text = original.text.replace(title, sourceTitle);
      f.event.text = report.text.replace(title, sourceTitle);
      f.decision.draft = matches ? sourceTitle : otherTitle;
      f.receive();
      await f.auto.tick();
      await f.auto.tick();
      assert.equal(f.judgments, 1);
      assert.deepEqual(
        f.runs.map((run) => run.instruction),
        matches ? [sourceTitle] : [],
      );
      assert.equal(f.rows()[0].stage, matches ? 'started' : 'attention');
    },
  );
}

for (const [name, heading] of [
  ['担当変更', '*別の人*'],
  ['本人が継続', '*本人さん*'],
]) {
  test('切断中の翌日日報を古い親スレッドの履歴2ページ目から取得：' + name, async (t) => {
    const f = fixture(t);
    f.receive();
    await f.auto.tick();
    assert.equal(f.judgments, 1);
    f.boot();
    f.other = {
      ...report,
      ts: '1797410000.000000',
      thread_ts: '1797200000.000000',
      text: report.text.replace('12/15', '12/16').replace('*本人さん*', heading),
    };
    f.pages = {
      first: {
        has_more: true,
        response_metadata: { next_cursor: 'second' },
        messages: [{ ts: report.thread_ts, latest_reply: report.ts }],
      },
      second: { has_more: false, messages: [{ ts: f.other.thread_ts, latest_reply: f.other.ts }] },
    };
    await f.auto.tick();
    assert.equal(f.runs.length, 0);
    if (name === '担当変更') {
      assert.equal(f.rows()[0].stage, 'attention');
      assert.match(f.rows()[0].reason, /最新の日報/);
    } else {
      assert.equal(f.rows()[0].dot.report.ts, f.other.ts);
      await f.auto.tick();
      await f.auto.tick();
      assert.equal(f.judgments, 2);
      assert.equal(f.runs.length, 1);
    }
  });
}

test('同じ日報で原文を共有する2件は両方を理由付きで保留する', async (t) => {
  const f = fixture(t);
  f.event.text += ' • :white_circle: 未着手：別作業。<' + url + '|依頼>';
  f.receive();
  await f.auto.tick();
  assert.equal(f.rows().length, 2);
  assert.ok(f.rows().every((row) => row.reason.includes('同じ原文')));
  assert.equal(f.judgments, 0);
});

test('Botの識別情報が欠けたDot投稿は通常Slackの許可投稿者に含めても起動しない', (t) => {
  const f = fixture(t);
  f.auto.configure('A', { ...config, slack: true, authors: ['UDOT'], channels: ['C1'] });
  f.receive({
    type: 'message',
    channel: 'C1',
    user: 'UDOT',
    ts: original.ts,
    text: '<@U1> 未着手：' + title,
  });
  assert.deepEqual(f.rows(), []);
});

test('本文内の原文ラベルを保ち、翌日のリンクなし継続案件を同じ履歴にまとめる', (t) => {
  const f = fixture(t);
  const text = [
    header,
    '*本人さん*',
    '• :large_yellow_circle: 着手中：今週は<' + url + '|資料作成>を優先。',
    '• :grey_question: 状態未確認：画面仕様書を確認。',
  ].join('\n');
  assert.equal(extractDotDailyTasks(text, '本人さん')[0].title, '今週は資料作成を優先');
  f.receive({ ...report, text });
  f.receive({ ...report, text: text.replace('12/15', '12/16'), ts: '1797396400.000000' });
  assert.equal(f.rows().length, 2);
  assert.ok(f.rows().every((row) => row.dot.history.length === 2));
  assert.equal(f.runs.length, 0);
});

test('案件の許可依頼元から本人宛ての未着手業務だけを照合し、許可の取消後は開始しない', async (t) => {
  const f = fixture(t);
  f.auto.configure('A', { ...config, authors: ['U2'] });
  f.msg.user = 'U2';
  f.receive();
  await f.auto.tick();
  assert.equal(f.judgments, 1);
  f.auto.configure('A', config);
  await f.auto.tick();
  assert.equal(f.runs.length, 0);
  assert.match(f.rows()[0].error, /依頼元/);
});

for (const separator of ['\n', ' ', '  ']) {
  test('取消の次が箇条書きでも着手しない ' + JSON.stringify(separator), async (t) => {
    const f = fixture(t);
    f.event.text = [
      header,
      '*本人さん*',
      '• :white_circle: 未着手：' + title + '。<' + url + '|依頼>',
      '*取り消し*',
      '• :white_check_mark: 完了：確認',
    ].join(separator);
    f.receive();
    await f.auto.tick();
    await f.auto.tick();
    assert.equal(f.judgments, 0);
    assert.equal(f.runs.length, 0);
    assert.match(f.rows()[0].reason, /取消/);
  });
}
test('空白化された次の担当の平文見出しで他人の依頼を取り込まない', async (t) => {
  const f = fixture(t);
  f.event.text = [
    header,
    '*本人さん*',
    '• :white_check_mark: 完了：画面仕様書',
    '別担当さん',
    '• :white_circle: 未着手：' + title + '。<' + url + '|依頼>',
  ].join(' ');
  f.receive();
  await f.auto.tick();
  await f.auto.tick();
  assert.equal(f.judgments, 0);
  assert.equal(f.runs.length, 0);
  assert.match(f.rows()[0].reason, /境界/);
});
