import test from 'node:test';
import assert from 'node:assert/strict';
import { decisionContext } from '../lib/progress.mjs';
import { deskDetail, deskList } from '../lib/desk.mjs';
import { companionSnapshot } from '../lib/companion-snapshot.mjs';

const empty = {
  request: '',
  subject: '',
  decision: '',
  conclusion: '',
  reason: '',
  evidence: [],
  next: '',
};
const waiting = (result) => ({
  id: 'a',
  status: 'needs_attention',
  kind: 'ordinary',
  escalation: { status: 'awaiting_user', result },
});

test('missing records have stable types and no invented details', () => {
  for (const run of [undefined, {}, { status: 'needs_attention' }, { status: 'completed' }])
    assert.deepEqual(decisionContext(run), empty);
});

test('explicit decision, rationale and proposed answer stay separate and private to detail', () => {
  const consultation = {
    recipient: 'user',
    question: '受付で公開しますか？',
    rationale: '公開には許可が必要',
    recommendation: '下書きまで',
  };
  const run = {
    ...waiting({
      verdict: 'blocked',
      consultation,
      summary: '公開保留',
      content: '内部資料',
      reasoning: '非公開',
      issues: ['許可待ち'],
    }),
    rootInstruction: '記事の準備',
    instruction: '追加分',
    project: { label: '広報', path: '内部パス' },
    tasks: [{ roleId: 'builder', promptInstruction: '内部指示', lastActivity: '非公開' }],
  };
  const office = { runs: [run], busy: () => false, state: () => ({ blockedContinuationIds: [] }) };
  const expected = {
    request: '記事の準備',
    subject: '広報',
    decision: 'あなたへの質問：受付で公開しますか？',
    conclusion: '公開保留',
    reason: '公開には許可が必要',
    evidence: ['許可待ち'],
    next: '下書きまで',
  };
  assert.deepEqual(decisionContext(run), expected);
  assert.deepEqual(deskDetail(run, office).decisionContext, expected);
  for (const view of [
    deskList(office, { data: { candidates: [] } }),
    companionSnapshot({ runs: [run], roles: [] }),
  ])
    assert.doesNotMatch(
      JSON.stringify(view),
      /decisionContext|記事の準備|公開しますか|下書きまで|許可待ち|内部指示/,
    );
  office.runs.push({ continueFromRunId: 'a', status: 'completed' });
  const answered = deskDetail(run, office);
  assert.equal(answered.target.answered, true);
  assert.equal(answered.consultation, null);
  assert.equal(answered.progress, '回答済み');
  consultation.recipient = 'reception';
  assert.match(decisionContext(run).decision, /^受付への確認依頼/);
});

test('legacy reception and read-only findings have different recipients', () => {
  const run = waiting({ verdict: 'blocked', issues: ['受付での確認が必要。同名ページの重複'] });
  assert.match(decisionContext(run).decision, /^受付への確認依頼：.*同名のページ/);
  run.kind = 'question';
  run.escalation.result = { verdict: 'revise', issues: ['リンク切れ'], summary: '修正あり' };
  const context = decisionContext(run);
  assert.match(context.decision, /指摘.*返信不要/);
  assert.equal(context.reason, 'リンク切れ');
  assert.equal(context.next, '');
});

test('only the last attempt per role in the current round supplies findings and verification', () => {
  const old = { verdict: 'revise', issues: ['古い'], checks: ['古い検証'] };
  const run = {
    status: 'needs_attention',
    round: 3,
    escalation: { status: 'resolved', result: { summary: '古い相談', checks: ['前の相談'] } },
    tasks: [
      { round: 2, roleId: 'qa', result: old },
      { round: 3, roleId: 'reviewer', result: old },
      {
        round: 3,
        roleId: 'reviewer',
        result: {
          verdict: 'revise',
          issues: ['未修正'],
          checks: ['手順を照合'],
          verification: ['verified', 'failed', 'unverified'].map((status) => ({
            status,
            subject: '表示',
            evidence: '確認記録',
          })),
        },
      },
    ],
  };
  assert.equal(decisionContext(run).decision, 'レビュー指摘あり（返信不要）');
  run.tasks.push({ round: 3, roleId: 'builder', result: { verdict: 'pass' } });
  const context = decisionContext(run);
  assert.equal(context.decision, '自動修正が停止（返信不要）');
  assert.match(context.conclusion, /3回/);
  assert.deepEqual(context.evidence, [
    '未修正',
    '手順を照合',
    '【確認済み】表示：確認記録',
    '【失敗】表示：確認記録',
    '【未確認】表示：確認記録',
  ]);
  run.escalation = waiting({
    verdict: 'blocked',
    consultation: { question: '続けますか？' },
  }).escalation;
  assert.equal(decisionContext(run).decision, 'あなたへの質問：続けますか？');
});

test('retry plan is excluded even when also stored as a commander task', () => {
  const plan = {
    verdict: 'pass',
    summary: '内部案',
    checks: ['内部検証'],
    consultation: { question: '内部質問' },
  };
  const run = waiting(plan);
  run.tasks = [{ roleId: 'commander', result: plan }];
  run.escalation.sourceEvidence = { issues: ['読み取り専用'] };
  assert.deepEqual(decisionContext(run), {
    ...empty,
    reason: '読み取り専用',
    evidence: ['読み取り専用'],
  });
  run.escalation.status = 'resolved';
  assert.deepEqual(decisionContext(run), empty);
  run.status = 'completed';
  run.tasks.push({ roleId: 'commander', result: { verdict: 'pass', summary: '修正済み' } });
  assert.deepEqual(decisionContext(run), { ...empty, conclusion: '修正済み' });
  run.status = 'cancelled';
  assert.deepEqual(decisionContext(run), empty);
});

test('resolved questions and failed retry sources cannot override the latest review', () => {
  const run = {
    status: 'needs_attention',
    round: 2,
    escalation: { status: 'resolved', result: { consultation: { question: '過去の質問' } } },
    tasks: [{ roleId: 'qa', round: 2, result: { verdict: 'revise', issues: ['現在の指摘'] } }],
  };
  assert.equal(decisionContext(run).reason, '現在の指摘');
  run.escalation = {
    status: 'failed',
    result: { verdict: 'pass' },
    sourceEvidence: { issues: ['前回の指摘'], checks: ['前回の検証'] },
  };
  run.error = '修正を停止';
  assert.deepEqual(decisionContext(run), { ...empty, reason: '修正を停止' });
});

test('manual repair consultations use current findings instead of commander instructions', () => {
  const run = waiting({ verdict: 'blocked', issues: [], consultation: { question: 'どちら？' } });
  run.round = 8;
  run.tasks = [{ round: 8, roleId: 'qa', result: { verdict: 'revise', issues: ['対象違い'] } }];
  run.escalation.sourceEvidence = {
    verdict: 'revise',
    issues: ['具体的な担当指示を出してください。'],
    content: '内部資料',
  };
  for (const status of ['awaiting_user', 'failed', 'exhausted']) {
    run.escalation.status = status;
    if (status !== 'awaiting_user') run.escalation.result = null;
    const context = decisionContext(run);
    assert.deepEqual(context.evidence, ['対象違い']);
    assert.equal(context.reason, '対象違い');
  }
  run.tasks = [];
  assert.deepEqual(decisionContext(run), empty);
});

test('final commander revision preserves checks and verification at repair stop', () => {
  for (const [status, label] of Object.entries({
    verified: '確認済み',
    failed: '失敗',
    unverified: '未確認',
  })) {
    const result = {
      verdict: 'revise',
      issues: ['対象の差異'],
      checks: ['照合'],
      verification: [{ status, subject: '対象', evidence: '記録' }],
    };
    const run = waiting(result);
    run.round = 10;
    run.escalation.phase = 'final';
    run.tasks = [
      { round: 10, roleId: 'builder', result: { verdict: 'pass' } },
      { round: 10, roleId: 'commander', result },
    ];
    for (const escalation of [
      run.escalation,
      { status: 'failed', result: { verdict: 'pass', checks: ['内部案'] } },
    ]) {
      const context = decisionContext({ ...run, escalation });
      assert.equal(context.decision, '自動修正が停止（返信不要）');
      assert.deepEqual(context.evidence, ['対象の差異', '照合', '【' + label + '】対象：記録']);
    }
  }
});

test('legacy questions without a reception marker are personal questions', () => {
  for (const issue of ['同名ページの重複', '手動追記の保全', '子ページの保全']) {
    const run = waiting({ verdict: 'blocked', issues: [issue] });
    assert.equal(companionSnapshot({ runs: [run], roles: [] }).counts.questions.personal, 1);
    assert.match(decisionContext(run).decision, /^あなたへの質問：1\. .*？$/);
  }
});

test('recovery drops the original incident only after the source role starts retrying', () => {
  for (const roleId of ['builder', 'qa', 'reviewer']) {
    const plan = { verdict: 'pass', summary: '内部再試行案' };
    const original = { verdict: 'blocked', issues: ['旧指摘'], checks: ['旧検証'] };
    const run = waiting(plan);
    run.round = 2;
    run.error = '権限が必要';
    Object.assign(run.escalation, {
      sourceRole: roleId,
      reason: '旧理由',
      sourceEvidence: original,
    });
    run.tasks = [
      { round: 2, roleId, result: original },
      { round: 2, roleId: 'commander', result: plan },
    ];
    assert.deepEqual(decisionContext(run), {
      ...empty,
      reason: '旧指摘',
      evidence: ['旧指摘', '旧検証'],
    });

    run.error = '再起動により中断';
    const retry = { round: 2, roleId, status: 'blocked' };
    run.tasks.push(retry);
    assert.deepEqual(decisionContext(run), { ...empty, reason: run.error });
    retry.result = {
      verdict: 'pass',
      checks: ['新検証'],
      verification: [{ status: 'verified', subject: '再試行', evidence: '成功' }],
    };
    assert.deepEqual(decisionContext(run), {
      ...empty,
      reason: run.error,
      evidence: ['新検証', '【確認済み】再試行：成功'],
    });
  }
});

test('manual repair drops the previous QA incident as soon as the round advances', () => {
  const plan = { verdict: 'pass', content: '内部再試行案' };
  const run = waiting(plan);
  run.round = 9;
  run.error = '再起動により中断';
  Object.assign(run.escalation, {
    createdAt: '2026-12-28T01:00:00.000Z',
    sourceRole: 'qa',
    reason: '8回目の修正方針の判断が必要',
    sourceEvidence: { verdict: 'revise', checks: ['旧検証'] },
  });
  run.tasks = [
    { round: 8, roleId: 'qa', result: { verdict: 'revise', issues: ['旧指摘'] } },
    { round: 8, roleId: 'commander', startedAt: '2026-12-28T01:00:01.000Z', result: plan },
  ];
  const office = { runs: [run], busy: () => false, state: () => ({ blockedContinuationIds: [] }) };
  const check = (evidence) => {
    const expected = { ...empty, reason: run.error, evidence };
    assert.deepEqual(decisionContext(run), expected);
    const detail = deskDetail(run, office);
    assert.deepEqual(detail.decisionContext, expected);
    assert.equal(detail.consultation.question, run.error);
    assert.doesNotMatch(detail.consultation.detail, /内部再試行案/);
  };
  check([]);
  const builder = { round: 9, roleId: 'builder', status: 'blocked' };
  run.tasks.push(builder);
  check([]);
  builder.status = 'completed';
  builder.result = { verdict: 'pass', checks: ['新検証'] };
  check(['新検証']);
  const qa = { round: 9, roleId: 'qa', status: 'blocked' };
  run.tasks.push(qa);
  check(['新検証']);
  qa.status = 'done';
  qa.result = { verdict: 'pass', checks: ['QA通過'] };
  run.tasks.push({ round: 9, roleId: 'reviewer', result: { verdict: 'pass' } });
  const final = {
    round: 9,
    roleId: 'commander',
    startedAt: '2026-12-28T01:05:00.000Z',
    status: 'blocked',
  };
  run.tasks.push(final);
  check(['新検証', 'QA通過']);
  final.status = 'done';
  final.result = { verdict: 'pass', summary: '最終判定' };
  check(['新検証', 'QA通過']);
  delete run.escalation.createdAt;
  run.escalation.result = { ...plan };
  check(['新検証', 'QA通過']);
});
