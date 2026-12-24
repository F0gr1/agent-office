import { projectState } from '../desktop/companions.cjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { companionSnapshot } from '../lib/companion-snapshot.mjs';
const roles = [{ id: 'builder', name: 'ピコ', title: '実装', prompt: 'private' }];
const task = {
  roleId: 'builder',
  status: 'working',
  instruction: 'private',
  result: { summary: 'private' },
};
const run = {
  id: 'A',
  createdAt: '2026-12-10',
  status: 'running',
  roles,
  workspace: 'private',
  tasks: [task],
  agents: { builder: { assignment: 'private' } },
};
const later = { ...run, id: 'B', createdAt: '2026-12-11', status: 'completed' };
test('desktop receives one active run without instructions, results or paths', () => {
  const state = companionSnapshot({ roles, runs: [later, run] });
  assert.deepEqual(
    state.runs.map((r) => r.id),
    ['A'],
  );
  assert.deepEqual(state.runs[0].agents, { builder: { assigned: true } });
  assert.doesNotMatch(JSON.stringify(state), /private/);
});
test('desktop picks newest idle run and can show exploration before first run', () => {
  assert.equal(
    companionSnapshot({ roles, runs: [{ ...run, status: 'completed' }, later] }).runs[0].id,
    'B',
  );
  const idle = companionSnapshot({ roles, runs: [] }, true);
  assert.equal(idle.exploring, true);
  assert.deepEqual(idle.runs, []);
});

test('selected employees reach the desktop with no private content', () => {
  const projected = projectState(companionSnapshot({ roles, runs: [run] }));
  assert.equal(projected.run.agents.builder.assigned, true);
  assert.equal(projected.run.agents.builder.name, 'ピコ');
  assert.doesNotMatch(JSON.stringify(projected), /private/);
});

test('pending work stays visible until continued and accepted results are omitted', () => {
  const issue = {
    ...run,
    status: 'needs_attention',
    escalation: { status: 'awaiting_user', reason: 'private' },
  };
  const snap = (extra) => companionSnapshot({ roles, runs: [issue, ...extra] });
  assert.equal(snap([later]).notices[0].kind, 'consultation');
  assert.doesNotMatch(JSON.stringify(snap([later])), /private/);
  const next = { ...later, continueFromRunId: 'A' };
  assert.deepEqual(
    snap([next]).notices.map((n) => n.kind),
    ['results'],
  );
  assert.deepEqual(snap([{ ...next, acceptance: { status: 'accepted' } }]).notices, []);
  assert.equal(snap([{ ...next, status: 'cancelled' }]).notices[0].id, 'A');
});
test('Dot only counts current active confirmations', () => {
  const row = {
    projectId: 'p',
    stage: 'confirmation',
    confirmation: true,
    dot: { report: { ts: '2' } },
  };
  const automation = {
    rows: new Map([[1, row]]),
    profiles: new Map([['p', { config: { dot: true }, latestDotTs: '2' }]]),
    active: () => true,
  };
  const snap = () => companionSnapshot({ roles, runs: [] }, false, automation);
  assert.equal(snap().confirmProject, 'p');
  row.dot.report.ts = '1';
  assert.equal(snap().confirmations, 0);
});

test('desktop separates reception, personal questions and commander work without leaking text', () => {
  const pending = (id, question) => ({
    ...run,
    id,
    status: 'needs_attention',
    rootInstruction: 'Market日報 対象日2026-12-19 private',
    escalation: { status: 'awaiting_user', result: { consultation: { question } } },
  });
  const state = companionSnapshot({
    roles,
    runs: [
      pending('B', '受付でprivateを確認できますか。'),
      pending('C', 'privateを選びますか？'),
      { ...run, stage: 'commander', escalation: { status: 'consulting' } },
    ],
  });
  assert.deepEqual(state.counts.questions, { reception: 1, personal: 1 });
  assert.equal(state.notices[0].requestLabel, '12/19 日報');
  assert.equal(state.notices[0].progress, 'あなたへの質問');
  assert.equal(state.notices[1].progress, '受付への確認依頼');
  assert.equal(state.items[0].progress, '指揮官が相談を確認中');
  assert.doesNotMatch(JSON.stringify(state), /private|Market/);
});

test('explicit recipient overrides wording and raw questions never reach pets', () => {
  const sample = (recipient, question) =>
    companionSnapshot({
      roles,
      runs: [
        {
          ...run,
          status: 'needs_attention',
          escalation: {
            status: 'awaiting_user',
            result: { consultation: { recipient, question } },
          },
        },
      ],
    }).notices[0];
  const item = sample('reception', 'Notionのprivateを開けますか？');
  assert.equal(item.progress, '受付への確認依頼');
  assert.equal(item.hint, 'Notionのページを開けるか確認');
  assert.doesNotMatch(JSON.stringify(item), /private/);
  assert.equal(sample('user', '受付で決めてよいですか？').progress, 'あなたへの質問');
});
