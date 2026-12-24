import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SuggestionFeed } from '../lib/suggestion-feed.mjs';
import { Office } from '../orchestrator.mjs';
import { Expedition } from '../lib/expedition.mjs';
import { companionSnapshot } from '../lib/companion-snapshot.mjs';

const day = 86400000;
function fixture(t) {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'office-suggestions-')));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const now = Date.now();
  const run = (days, instruction) => ({
    id: randomUUID(),
    createdAt: new Date(now - day * days).toISOString(),
    instruction,
    workspace: dataDir,
    status: 'completed',
    kind: 'ordinary',
    project: { id: 'test', label: 'サンプル', path: dataDir },
  });
  const archive = join(dataDir, 'archive');
  mkdirSync(archive);
  const save = (r) => writeFileSync(join(archive, r.id + '.json'), JSON.stringify(r));
  const expedition = new Expedition({ dataDir });
  t.after(() => expedition.close());
  return { dataDir, now, run, save, archive, expedition };
}

test('直近の保管済み実行を含め、履歴・指摘を転載せず、未読・日付変更にも対応する', async (t) => {
  const { dataDir, now, run, save, archive, expedition } = fixture(t);
  const text = '売上を集計してください。内部の識別子SECRET123';
  const latest = run(0, text);
  save(run(2, text));
  save(run(1, text));
  save(latest);
  writeFileSync(join(archive, randomUUID() + '.json'), '{');
  const office = { dataDir, runs: [latest] };
  const feed = new SuggestionFeed(office, expedition);
  await feed.ready;
  assert.equal(feed.unreadable, 1);
  assert.equal(feed.list().length, 1);
  const [p] = feed.list();
  assert.equal(p.kind, 'routine');
  assert.equal(p.evidence.length, 3);
  assert.equal(p.evidence[0].id, latest.id);
  assert.doesNotMatch(JSON.stringify(p), /SECRET123|office-suggestions-/);
  assert.deepEqual(feed.list(now + 14 * day), []);
});

test('優先順・保留と復帰・同一根拠の再通知抑止・新しい根拠での再提示', async (t) => {
  const { dataDir, now, run, expedition } = fixture(t);
  const source = run(1, '状況を確認');
  source.agents = { commander: { result: { summary: 'PR #11 が他の開発を止めています' } } };
  const office = {
    dataDir,
    runs: [source, ...[0, 0, 1].map((i) => run(i, 'ログインエラーが発生'))],
  };
  const feed = new SuggestionFeed(office, expedition);
  await feed.ready;
  const [a, b] = feed.list();
  assert.equal(a.kind, 'incident');
  assert.equal(b.kind, 'pr');
  assert.equal(feed.defer(a).deferred, true);
  assert.equal(feed.list()[0].kind, 'pr');
  assert.throws(() => feed.question({ target: a }), { status: 409 });
  const restored = new Expedition({ dataDir });
  t.after(() => restored.close());
  const second = new SuggestionFeed(office, restored);
  await second.ready;
  const [pr, held] = second.list();
  assert.equal(held.deferred, true);
  assert.equal(second.defer(held).deferred, false);
  assert.equal(second.list()[0].kind, 'incident');
  second.defer(pr);
  second.record(run(0, 'PR #11が開発をブロック'));
  const latest = second.list().find((p) => p.kind === 'pr');
  assert.equal(latest.deferred, false);
  assert.equal(latest.evidence.length, 2);
  assert.throws(() => second.defer(pr), { status: 409 });
  assert.deepEqual(
    second.list(now + day * 2).map((p) => p.kind),
    ['pr'],
  );
});

test('根拠の一部解消と再起動で保留を維持し、追加された依存がなくなると保留に戻す', async (t) => {
  const { dataDir, run, expedition } = fixture(t);
  const office = {
    dataDir,
    runs: [
      run(6, 'PR #11 は PR #10 のマージ待ちです'),
      run(5, 'PR #12 は PR #10 のマージ待ちです'),
    ],
  };
  const feed = new SuggestionFeed(office, expedition);
  await feed.ready;
  feed.defer(feed.list()[0]);
  const record = (r) => {
    office.runs.push(r);
    feed.record(r);
  };
  record(run(4, 'PR #12 をマージしました'));
  assert.equal(feed.list()[0].deferred, true);
  record(run(3, 'PR #13 は PR #10 のマージ待ちです'));
  assert.equal(feed.list()[0].deferred, false);
  record(run(2, 'PR #20 が開発をブロック'));
  feed.defer(feed.list().find((p) => p.title.includes('#20')));
  record(run(1, 'PR #13 をマージしました'));
  const restored = new Expedition({ dataDir });
  t.after(() => restored.close());
  const second = new SuggestionFeed(office, restored);
  await second.ready;
  const held = second.list().find((p) => p.title.includes('#10'));
  assert.equal(held.deferred, true);
  assert.equal(held.evidence.length, 1);
  second.defer(held);
  assert.equal(second.list()[0].id, held.id);
  assert.deepEqual(
    second.list().map((p) => p.deferred),
    [false, true],
  );
});

test('最新の根拠だけを記録した旧形式の保留と調査を引き継ぐ', async (t) => {
  const { dataDir, run, expedition } = fixture(t);
  const office = {
    dataDir,
    runs: [run(3, 'PR #10 が開発をブロック'), run(2, 'PR #10 が開発をブロック')],
  };
  const feed = new SuggestionFeed(office, expedition);
  await feed.ready;
  const { suggestionKey } = feed.question({ target: feed.list()[0] });
  expedition.persist({ ...expedition.data, deferredSuggestions: [suggestionKey] });
  assert.equal(feed.list()[0].deferred, true);
  feed.defer(feed.list()[0]);
  assert.equal(feed.list()[0].deferred, false);
  feed.record({ ...run(1, '調査'), suggestionKey });
  assert.deepEqual(feed.list(), []);
  feed.record(run(0, 'PR #10 が開発をブロック'));
  assert.equal(feed.list()[0].deferred, false);
});

test('保管済みの調査でも、最新の実行IDが変わらず根拠が増えたら再提示する', async (t) => {
  const { dataDir, run, save, expedition } = fixture(t);
  const source = run(3, 'PR #11 は PR #10 のマージ待ちです');
  const latest = run(2, 'PR #12 は PR #10 のマージ待ちです');
  const office = { dataDir, runs: [source, latest] };
  const feed = new SuggestionFeed(office, expedition);
  await feed.ready;
  const [p] = feed.list();
  const req = feed.question({ target: p, instruction: p.instruction });
  feed.defer(p);
  save({ ...run(1, p.instruction), ...req });
  const other = new SuggestionFeed(office, expedition);
  await other.ready;
  assert.deepEqual(other.list(), []);
  other.record(run(4, 'PR #13 は PR #10 のマージ待ちです'));
  const [updated] = other.list();
  assert.equal(updated.evidence[0].id, latest.id);
  assert.equal(updated.deferred, false);
  other.record(run(0, 'PR #13 をマージしました'));
  assert.deepEqual(other.list(), []);
});

test('提案の調査は元の案件の読み取り専用に固定し、再起動後も同じ根拠で二重に依頼しない', async (t) => {
  const { dataDir, run, save, expedition } = fixture(t);
  const src = run(2, 'PR #72 は PR #71 のマージ待ちです。秘密の原文ABC');
  save(run(4, 'PR #73 は PR #71 のマージ待ちです'));
  save(src);
  const prompts = [];
  const options = {
    dataDir,
    workspaceRoot: dataDir,
    runtime: {},
    runner: async (x) => {
      prompts.push(x.prompt);
      return {
        verdict: 'pass',
        summary: 'PR #73 は PR #71 のマージ待ちです',
        content: '回答',
        issues: [],
        checks: [],
      };
    },
  };
  const office = new Office(options);
  const feed = new SuggestionFeed(office, expedition);
  office.onRunSaved = (r) => feed.record(r);
  await feed.ready;
  const [p] = feed.list();
  assert.equal(prompts.length, 0);
  const req = feed.question({
    target: p,
    workspace: '/other',
    projectId: 'other',
    instruction: p.instruction,
  });
  assert.equal(req.kind, 'question');
  assert.equal(req.workspace, dataDir);
  assert.equal(req.projectId, 'test');
  assert.equal(req.suggestionEvidence.length, 2);
  assert.equal(req.suggestionKey, req.suggestionEvidence[0]);
  const r = office.start({ ...req, project: src.project });
  assert.throws(() => feed.question({ target: p }), { status: 409 });
  await r.promise;
  assert.equal(r.status, 'completed');
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /PR #71/);
  assert.doesNotMatch(prompts[0], /秘密の原文ABC/);
  const followup = office.start({ continueFromRunId: r.id, instruction: '詳しく教えて' });
  await followup.promise;
  assert.equal(followup.status, 'completed');
  assert.equal(followup.suggestionKey, req.suggestionKey);
  assert.deepEqual(followup.suggestionEvidence, req.suggestionEvidence);
  assert.deepEqual(feed.list(), []);
  save(run(1, 'PR #72 をマージしました'));
  const other = new SuggestionFeed(new Office(options), expedition);
  await other.ready;
  assert.deepEqual(other.list(), []);
  assert.equal(
    companionSnapshot(office.state(), false, undefined, other.list().length).counts.proposals,
    0,
  );
  other.record(run(0, 'PR #74 は PR #71 のマージ待ちです'));
  assert.equal(other.list()[0].evidence.length, 2);
});

test('定期日報の変動する対象日・時刻や要確認を区別し、継続を含めず依頼件数として報告する', async (t) => {
  const { dataDir, run, expedition } = fixture(t);
  const a = run(2, 'カフェ日報の定期処理。基準時刻 12月19日11時、対象は前日。');
  const b = {
    ...run(1, 'カフェ日報定期処理、対象12/19、既存50件を再確認'),
    status: 'needs_attention',
  };
  const c = {
    ...run(0, 'カフェ定期日報。2026-12-21 11:03 JST、対象12/20、再確認0件。'),
    status: 'failed',
    error: '接続がタイムアウトしました',
  };
  const feed = new SuggestionFeed(
    {
      dataDir,
      runs: [
        a,
        b,
        c,
        { ...run(0, c.instruction), continueFromRunId: c.id },
        run(2, '店舗別の日報を集計'),
        run(1, '管理者の日報を集計'),
        run(0, '日報機能の設計を確認'),
      ],
    },
    expedition,
  );
  await feed.ready;
  const [p] = feed.list();
  assert.equal(p.kind, 'routine');
  assert.equal(p.evidence.length, 3);
  assert.match(p.reason, /依頼/);
  assert.match(p.title, /日報/);
  assert.match(p.reason, /うち2件.*完了を確認できていません/);
  assert.match(p.reason, /保存結果を自動で照合/);
});

test('終了時に新しい根拠を反映し、提案からの調査を反復作業や障害に数えない', async (t) => {
  const { dataDir, run, expedition } = fixture(t);
  const seed = 'ログインエラーが発生';
  const office = { dataDir, runs: [run(0, seed), run(1, seed)] };
  const feed = new SuggestionFeed(office, expedition);
  await feed.ready;
  const third = run(0, seed);
  for (const status of ['queued', 'running', 'cancelled']) {
    feed.record({ ...third, status });
    assert.deepEqual(feed.list(), []);
  }
  feed.record({ ...third, suggestionKey: 'prior' });
  for (const i of [2, 1, 0])
    feed.record({ ...run(i, '日報の保存を確認'), suggestionKey: 'check-' + i });
  assert.deepEqual(feed.list(), []);
  feed.record(run(0, seed));
  const [proposal] = feed.list();
  assert.equal(proposal.priority, '高');
  assert.equal(proposal.evidence.length, 3);
  assert.match(proposal.instruction, /恒久対策/);
});

test('後続PRの番号を根拠に示し、単なるレビュー待ちと混同しない', async (t) => {
  const { dataDir, run, expedition } = fixture(t);
  const feed = new SuggestionFeed(
    {
      dataDir,
      runs: [
        run(1, 'PR #35 は PR #31 のマージ待ちです'),
        run(1, 'PR #31 のマージ待ちで #36 が進めない'),
        run(1, 'PR #40はレビュー待ちです'),
        run(0, 'PR #42 が開発を止めていますか？'),
      ],
    },
    expedition,
  );
  await feed.ready;
  const list = feed.list();
  assert.equal(list.length, 1);
  assert.match(list[0].title, /#31/);
  assert.match(list[0].reason, /#35/);
  assert.match(list[0].reason, /#36/);
  feed.record(run(0, 'PR #31 をマージしました'));
  assert.deepEqual(feed.list(), []);
});
