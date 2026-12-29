import test from 'node:test';
import assert from 'node:assert/strict';
import {
  readFileSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
  rmSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runInNewContext } from 'node:vm';
import {
  deskArtifact,
  deskRecords,
  deskDetail,
  deskSubmission,
  receiptFor,
  settleReceipt,
} from '../lib/desk.mjs';
import { companionSnapshot } from '../lib/companion-snapshot.mjs';
import { Office, validateResult } from '../orchestrator.mjs';

function temp(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'desk-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function run(id) {
  return {
    id,
    kind: 'ordinary',
    createdAt: '2026-11-30',
    project: { id, label: '案件' + id },
    status: 'running',
    instruction: '秘密',
    tasks: [
      {
        roleId: 'builder',
        status: 'working',
        instruction: '認証の障害 秘密',
        lastActivity: 'log SECRET',
      },
    ],
  };
}
const office = (runs) => ({
  runs,
  busy: () => false,
  state: () => ({ blockedContinuationIds: [] }),
});
test('容量不足で未受理を確定できないときは保存されるまで507を返す', () => {
  const id = crypto.randomUUID();
  const accepted = crypto.randomUUID();
  const o = {
    receipts: { [accepted]: { id: 'accepted' } },
    persist() {
      this.storageError = { message: '保存待ち' };
    },
  };
  assert.throws(() => settleReceipt(o, id), { status: 507 });
  assert.throws(() => settleReceipt(o, id), { status: 507 });
  assert.deepEqual(settleReceipt(o, accepted), { id: 'accepted' });
  o.storageError = null;
  assert.deepEqual(settleReceipt(o, id), { id: null });
  assert.throws(() => receiptFor({ requestId: id }, o.receipts), { status: 409 });
});

test('根拠の履歴に担当の要約、指摘、実行エラーも残す', () => {
  const item = run('history');
  item.error = '接続タイムアウト';
  item.tasks[0].result = {
    content: '詳細を確認しました。',
    summary: 'PR #2 は PR #1 待ち',
    issues: ['依存あり', '依存あり'],
  };
  const detail = deskDetail(item, office([item]));
  assert.equal(detail.recordedError, item.error);
  assert.deepEqual(detail.tasks[0].notes, ['PR #2 は PR #1 待ち', '依存あり']);
});
test('parallel work uses only fixed topics, keeps run ids and prioritizes older consultations', () => {
  const a = run('A'),
    b = run('B');
  b.project.label = '/secret/location';
  const question = {
    ...run('C'),
    status: 'needs_attention',
    escalation: { status: 'awaiting_user', reason: '秘密' },
  };
  const failed = { ...run('D'), createdAt: '2026-12-15', status: 'failed' };
  const snap = companionSnapshot({ runs: [a, b, failed, question], roles: [] }, false, null, 2);
  assert.deepEqual(snap.counts, { active: 2, waiting: 1, proposals: 2, results: 0 });
  assert.equal(snap.notices[0].id, 'C');
  assert.deepEqual(
    snap.items.map((t) => t.runId),
    ['A', 'B'],
  );
  assert.equal(snap.items[0].workLabel, '認証実装中');
  assert.doesNotMatch(JSON.stringify(snap), /秘密|secret|location/i);
});
test('only declared regular exports and live workspace preview are available', (t) => {
  const workspace = temp(t),
    a = run('a');
  a.workspace = a.project.path = workspace;
  a.tasks[0].result = {
    artifacts: ['spec.md', 'alias.txt', '../other.md', '.env.txt', 'go.command'],
  };
  writeFileSync(join(workspace, 'spec.md'), '<unsafe>');
  symlinkSync(join(workspace, 'spec.md'), join(workspace, 'alias.txt'));
  const url = 'http://127.0.0.1:50000/';
  a.environment = { preview: { status: 'ready', url } };
  const host = { servers: new Map([[workspace, { url, server: { listening: true } }]]) };
  const { artifacts } = deskDetail(a, office([a]), host);
  assert.deepEqual(
    artifacts.filter((a) => a.available).map((a) => a.label),
    ['現在の案件プレビュー（最新版）', 'spec.md'],
  );
  assert.equal(deskArtifact(a, host, 'preview').url, url);
  host.servers.clear();
  assert.throws(() => deskArtifact(a, host, 'preview'));
  const id = artifacts[1].id;
  assert.equal(deskArtifact(a, host, id).text, '<unsafe>');
  assert.throws(() => deskArtifact({ ...a, id: 'b' }, host, id));
  rmSync(join(workspace, 'spec.md'));
  assert.throws(() => deskArtifact(a, host, id));
});
test('structured question, history, rights, and a cancelled late delivery survive restart', async (t) => {
  const dir = temp(t);
  const consultation = { question: '対象は？', recommendation: 'Mac', rationale: '再現環境' };
  const result = {
    summary: '相談',
    content: '内容',
    checks: [],
    verdict: 'blocked',
    issues: [],
    consultation,
    artifacts: [],
  };
  assert.throws(() => validateResult({ ...result, consultation: {} }));
  const setup = () =>
    new Office({
      dataDir: dir,
      workspaceRoot: dir,
      runtime: { available: true },
      runner: async () => result,
    });
  const o = setup();
  const requestId = crypto.randomUUID();
  const r = o.start({
    workspace: dir,
    kind: 'question',
    instruction: '教えて',
    receipt: receiptFor({ requestId }, o.receipts),
  });
  await r.promise;
  const detail = deskDetail(r, o);
  assert.equal(detail.consultation.recommendation, 'Mac');
  assert.equal(detail.tasks[0].content, '内容');
  assert.throws(() => deskSubmission({ target: detail.target, action: 'revise' }, o));
  assert.throws(() =>
    deskSubmission({ target: { ...detail.target, projectId: 'wrong' }, action: 'answer' }, o),
  );
  const late = crypto.randomUUID();
  assert.equal(settleReceipt(o, late).id, null);
  const restored = setup();
  assert.equal(receiptFor({ requestId }, restored.receipts).id, r.id);
  assert.throws(() => receiptFor({ requestId, instruction: '別' }, restored.receipts));
  assert.throws(() => receiptFor({ requestId: late }, restored.receipts));
});

function ui(proposals = []) {
  const elements = new Map(),
    data = new Map(),
    sent = [];
  class Element {
    constructor() {
      this.options = [];
      this.value = '';
      this.children = [];
    }
    add(o) {
      this.options.push(o);
      if (this.options.length === 1) this.value = o.value;
    }
    append(child) {
      this.children.push(child);
    }
    replaceChildren() {
      this.children = [];
      this.options = [];
      this.value = '';
    }
    focus() {}
    setAttribute() {}
    find(text) {
      if (this.textContent === text) return this;
      return this.children.map((c) => c.find(text)).find(Boolean);
    }
  }
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  let open,
    resolveA,
    order = ['A', 'B'];
  const detail = (id) => ({
    label: '案件' + id,
    progress: id === 'A' ? '受付への確認依頼' : 'あなたへの質問',
    target: { runId: id, projectId: id, consultationId: id },
    kind: 'ordinary',
    status: 'needs_attention',
    original: id,
    additions: [],
    tasks: [],
    history: [],
    artifacts: [],
    consultation: { explicit: true, question: id, recommendation: 'Mac' + id, rationale: '理由' },
  });
  const api = {
    onSelect: (fn) => {
      open = fn;
    },
    desk: async (op, input) => {
      if (op === 'list')
        return { runs: order.map((id) => ({ id, roles: ['builder'] })), proposals };
      if (op === 'detail')
        return input.runId === 'A' && order[0] === 'A'
          ? new Promise((resolve) => {
              resolveA = () => resolve(detail('A'));
            })
          : detail(input.runId);
      if (op === 'submit') {
        sent.push(input);
        throw Error('切断');
      }
      if (op === 'receipt') return { id: 'C' };
    },
  };
  runInNewContext(readFileSync(new URL('../desktop/desk.js', import.meta.url), 'utf8'), {
    document: { getElementById: get, createElement: () => new Element(), querySelector: get },
    window: { letter: api },
    localStorage: {
      getItem: (k) => data.get(k),
      setItem: (k, v) => data.set(k, v),
      removeItem: (k) => data.delete(k),
    },
    crypto,
    edit() {},
    Option: class {
      constructor(label, value) {
        this.value = value;
      }
    },
  });
  return {
    get,
    sent,
    open,
    reverse: () => {
      order.reverse();
      resolveA();
    },
  };
}
test('提案ボタンから履歴の根拠と下書きを確認しても送信せず、確認後に読み取り専用で調査する', async () => {
  const proposal = {
    id: 'work-1',
    revision: 'a',
    kind: 'pr',
    label: 'カフェ',
    title: 'PR #11',
    priority: '中',
    reason: '開発の待ち',
    evidence: [{ id: 'B', at: new Date().toISOString() }],
    instruction: '後続作業の状況を確認',
  };
  const { get, sent, open } = ui([proposal]);
  await open({ target: 'ideas' });
  assert.ok(get('report').find('根拠の履歴 1件'));
  assert.equal(get('draft').value, proposal.instruction);
  assert.equal(get('destination').hidden, true);
  get('confirm').onclick();
  assert.equal(sent.length, 0);
  assert.ok(get('confirmation').find('提案を調査（読み取り専用）'));
  assert.ok(get('confirmation').find(proposal.instruction));
  assert.ok(get('confirmation').find('根拠　' + proposal.reason));
  await get('deliver').onclick({ detail: 1 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].action, 'investigate');
  assert.equal(sent[0].readOnly, true);
  assert.equal(sent[0].target.revision, 'a');
});

for (let i = 1; i <= 3; i++)
  test(
    'desk switch, stale response, confirm, close, double click and lost response ' + i,
    async () => {
      const { get, sent, open, reverse } = ui();
      const delayed = open({ target: 'work', id: 'A' });
      await new Promise((resolve) => setImmediate(resolve));
      await open({ target: 'work', id: 'B' });
      reverse();
      await delayed;
      assert.equal(get('compose').hidden, true);
      assert.equal(get('reply').hidden, false);
      assert.ok(get('report').find('要回答'));
      get('report').find('おすすめを回答欄に入れる').onclick();
      assert.equal(get('compose').hidden, false);
      assert.equal(get('reply').hidden, true);
      assert.equal(get('draft').value, 'MacB');
      assert.ok(get('report').find('確認が必要な理由'));
      assert.ok(get('report').find('回答例（編集できます）'));
      get('confirm').onclick();
      const preview = get('confirmation');
      assert.ok(preview.find('質問　B'));
      assert.ok(preview.find('案件B'));
      assert.ok(preview.find('あなたの回答'));
      assert.ok(preview.find('MacB'));
      assert.equal(preview.find('案件A'), undefined);
      assert.equal(sent.length, 0);
      get('change').onclick();
      assert.equal(preview.hidden, true);
      assert.equal(get('draft').value, 'MacB');
      get('confirm').onclick();
      get('draft').value = '編集';
      get('draft').oninput();
      await get('deliver').onclick();
      assert.equal(sent.length, 0);
      get('confirm').onclick();
      await open({ target: 'close' });
      await open({ target: 'work', id: 'A' });
      assert.equal(get('report').find('要回答'), undefined);
      assert.equal(get('report').find('おすすめを回答欄に入れる'), undefined);
      assert.equal(get('draft').value, '');
      await open({ target: 'work', id: 'B' });
      assert.equal(get('draft').value, '編集');
      await get('deliver').onclick();
      assert.equal(sent.length, 0);
      get('confirm').onclick();
      await Promise.all([get('deliver').onclick(), get('deliver').onclick()]);
      assert.equal(sent.length, 1);
      assert.equal(sent[0].target.runId, 'B');
      assert.equal(sent[0].instruction, '編集');
      assert.match(get('feedback').textContent, /実行 C/);
    },
  );

test('explicit decision pauses before review, then confirmed revision inherits the builder result', async (t) => {
  const dir = temp(t);
  const calls = [];
  const pass = { verdict: 'pass', issues: [], summary: '完了', content: '途中成果', checks: [] };
  const o = new Office({
    dataDir: dir,
    workspaceRoot: dir,
    runtime: { available: true },
    runner: async ({ role, run }) => {
      calls.push(role.id);
      if (role.id === 'builder' && !run.continueFromRunId)
        return {
          ...pass,
          consultation: {
            question: 'Mac版だけですか？',
            recommendation: 'Mac版のみ',
            rationale: '再現した環境だけを対象にします。',
          },
        };
      return pass;
    },
  });
  const source = o.start({ instruction: '修正', workspace: dir, specialists: [] });
  await source.promise;
  assert.equal(source.status, 'needs_attention');
  assert.equal(source.escalation.sourceRole, 'builder');
  assert.equal(calls.includes('reviewer'), false);
  const { target } = deskDetail(source, o);
  const body = deskSubmission({ action: 'answer', target, instruction: 'Mac版のみ' }, o);
  const answer = o.start(body);
  await answer.promise;
  assert.equal(answer.priorResults.builder.content, '途中成果');
  assert.deepEqual(answer.userAdditions, ['Mac版のみ']);
  assert.equal(answer.status, 'completed');
  const revise = deskSubmission(
    { action: 'revise', target: deskDetail(answer, o).target, instruction: '文言も修正' },
    o,
  );
  assert.equal(revise.continueFromRunId, answer.id);
  assert.throws(() => deskSubmission({ action: 'answer', target, instruction: '古い回答' }, o));
});

test('read-only findings do not solicit an answer, while blocked work remains a consultation', () => {
  const r = {
    ...run('A'),
    kind: 'question',
    status: 'needs_attention',
    escalation: {
      status: 'awaiting_user',
      result: { verdict: 'revise', issues: ['private finding'], consultation: null },
    },
  };
  const o = { runs: [r], busy: () => false, state: () => ({ blockedContinuationIds: [] }) };
  const snap = () => companionSnapshot({ roles: [], runs: [r] });
  assert.equal(snap().counts.waiting, 0);
  assert.equal(snap().notices[0].kind, 'results');
  assert.doesNotMatch(JSON.stringify(snap()), /private finding/);
  assert.equal(deskDetail(r, o).consultation, null);
  assert.deepEqual(deskDetail(r, o).findings, ['private finding']);
  r.kind = 'ordinary';
  assert.equal(snap().counts.waiting, 1);
  r.kind = 'question';
  r.escalation.result.verdict = 'blocked';
  assert.equal(snap().counts.waiting, 1);
  assert.equal(deskDetail(r, o).consultation.explicit, false);
});

test('legacy receipt checks are concrete and retain evidence without exposing it in pets', () => {
  const issue = '同名重複と手動追記・子ページの保全は未確認。受付での確認が必要です。private';
  const r = {
    ...run('A'),
    instruction: '日報 対象12/20',
    status: 'needs_attention',
    escalation: { status: 'awaiting_user', result: { verdict: 'blocked', issues: [issue] } },
  };
  const o = { runs: [r], busy: () => false, state: () => ({ blockedContinuationIds: [] }) };
  const detail = deskDetail(r, o);
  assert.equal(detail.progress, '受付への確認依頼');
  assert.equal(detail.consultation.question.split('\n').length, 3);
  assert.equal(detail.consultation.rationale, issue);
  const item = companionSnapshot({ roles: [], runs: [r] }).notices[0];
  assert.equal(item.requestLabel, '12/20 日報');
  assert.doesNotMatch(JSON.stringify(item), /private/);
});

test('history finds archived questions, additions and actual assignments without duplicating latest input', async (t) => {
  const dataDir = temp(t);
  const id = crypto.randomUUID();
  const past = {
    ...run(id),
    status: 'completed',
    kind: 'question',
    rootInstruction: '元の入力',
    instruction: '追加2',
    userAdditions: ['追加1', '追加2'],
    tasks: [
      {
        roleId: 'builder',
        instruction: '短い説明',
        promptInstruction: '実行向けの詳細',
        result: { content: '**結果**', consultation: { question: '色は？' } },
      },
    ],
  };
  const office = { dataDir, runs: [run('A')] };
  const { mkdirSync } = await import('node:fs');
  mkdirSync(join(dataDir, 'archive'));
  writeFileSync(join(dataDir, 'archive', id + '.json'), JSON.stringify(past));
  writeFileSync(join(dataDir, 'archive', crypto.randomUUID() + '.json'), '{');
  for (const query of ['元の入力', '追加1', '実行向け', '色は？']) {
    const records = await deskRecords(office, { query, category: 'question' });
    assert.deepEqual(
      records.runs.map((r) => r.id),
      [id],
    );
    assert.equal(records.unreadable, 1);
    assert.equal(records.runs[0].archived, true);
    assert.doesNotMatch(JSON.stringify(records), /実行向けの詳細|結果/);
  }
  assert.equal((await deskRecords(office, { category: 'ordinary' })).runs.length, 1);
  const data = deskDetail({ ...past, archived: true }, office);
  assert.ok(data.blocked);
  assert.equal(data.original, '元の入力');
  assert.deepEqual(data.additions, ['追加1', '追加2']);
  assert.equal(data.tasks[0].instruction, '実行向けの詳細');
  assert.equal(data.tasks[0].question, '色は？');
  assert.equal(data.tasks[0].content, '**結果**');
});
test('older history retains the assignments and output saved per agent', () => {
  const r = {
    ...run('L'),
    archived: true,
    tasks: [],
    agents: { qa: { assignment: '確認する', output: '問題なし' } },
  };
  const d = deskDetail(r, { runs: [] });
  assert.equal(d.tasks[0].instruction, '確認する');
  assert.equal(d.tasks[0].content, '問題なし');
});

test('stopped repairs show only unresolved findings from the last round, without soliciting an answer', () => {
  const r = {
    ...run('A'),
    status: 'needs_attention',
    round: 3,
    selectionMode: 'auto',
    tasks: [
      { roleId: 'qa', round: 2, result: { verdict: 'revise', issues: ['解決済み'] } },
      { roleId: 'builder', round: 3, result: { verdict: 'pass' } },
      { roleId: 'qa', round: 3, result: { verdict: 'revise', issues: ['古いリンクが返ります'] } },
    ],
  };
  const detail = deskDetail(r, office([r]));
  assert.equal(detail.progress, '自動修正が停止');
  assert.match(detail.revision.summary, /3回/);
  assert.deepEqual(detail.revision.issues, ['古いリンクが返ります']);
  assert.equal(detail.consultation, null);
  const snap = companionSnapshot({ runs: [r], roles: [] });
  assert.equal(snap.counts.waiting, 0);
  assert.match(snap.notices[0].hint, /返信不要/);
  assert.doesNotMatch(JSON.stringify(snap), /古いリンク|解決済み/);
  r.tasks = r.tasks.slice(-1);
  assert.equal(deskDetail(r, office([r])).progress, 'レビュー指摘あり');
  assert.equal(companionSnapshot({ runs: [r], roles: [] }).notices[0].kind, 'results');
});

test('final and manual stops show current issues, while an explicit decision takes precedence', () => {
  const r = {
    ...run('A'),
    status: 'needs_attention',
    round: 10,
    tasks: [
      { roleId: 'builder', round: 10, result: { verdict: 'pass' } },
      { roleId: 'commander', round: 10, result: { verdict: 'revise', issues: ['未対応の仕様'] } },
    ],
    escalation: { status: 'failed', result: { verdict: 'pass', content: '以前の指示' } },
  };
  const o = office([r]);
  assert.deepEqual(deskDetail(r, o).revision.issues, ['未対応の仕様']);
  r.escalation = {
    status: 'awaiting_user',
    phase: 'final',
    result: { verdict: 'revise', issues: ['未対応の仕様'] },
  };
  const detail = deskDetail(r, o);
  assert.equal(detail.progress, '自動修正が停止');
  assert.equal(
    deskSubmission({ action: 'answer', target: detail.target, instruction: '続きを修正' }, o)
      .continueFromRunId,
    'A',
  );
  r.escalation.result.consultation = {
    recipient: 'user',
    question: '対象はどちらですか？',
    rationale: '納期が異なります',
    recommendation: '画面Aのみ',
  };
  const decision = deskDetail(r, o);
  assert.equal(decision.revision, null);
  assert.equal(decision.progress, 'あなたへの質問');
  assert.equal(decision.consultation.recommendation, '画面Aのみ');
  assert.equal(companionSnapshot({ runs: [r], roles: [] }).counts.questions.personal, 1);
  r.escalation.result.consultation.recipient = 'reception';
  assert.equal(deskDetail(r, o).progress, '受付への確認依頼');
});

test('a retry within a round does not inflate the reported revision count', () => {
  const r = {
    ...run('A'),
    status: 'needs_attention',
    round: 10,
    agents: { builder: { attempt: 11 } },
    tasks: [
      { roleId: 'builder', round: 10, result: { verdict: 'blocked', issues: ['再試行前'] } },
      { roleId: 'builder', round: 10, result: { verdict: 'pass' } },
      { roleId: 'qa', round: 10, result: { verdict: 'revise', issues: ['最終の指摘'] } },
    ],
    escalation: { status: 'resolved', sourceRole: 'builder', result: { verdict: 'pass' } },
  };
  const detail = deskDetail(r, office([r]));
  assert.match(detail.revision.summary, /10回/);
  assert.deepEqual(detail.revision.issues, ['最終の指摘']);
  assert.equal(detail.consultation, null);
});

test('an internal retry suggestion is not displayed as a request for approval', () => {
  const r = {
    ...run('A'),
    status: 'needs_attention',
    error: '権限が必要です',
    escalation: {
      status: 'awaiting_user',
      reason: '資料を開けません',
      sourceEvidence: { issues: ['対象のファイルは読み取り専用'] },
      result: { verdict: 'pass', summary: '別の経路で再試行' },
    },
  };
  const { consultation } = deskDetail(r, office([r]));
  assert.equal(consultation.explicit, false);
  assert.match(consultation.question, /権限が必要です[\s\S]*読み取り専用/);
  assert.doesNotMatch(consultation.question, /別の経路/);
});
