import test from 'node:test';
import assert from 'node:assert/strict';
import { deskMessages, groupMessages } from '../public/chat.js';
import { conversationEntries } from '../public/experience.js';
import { deskDetail } from '../lib/desk.mjs';

const run = {
  id: 'r',
  kind: 'question',
  status: 'completed',
  round: 1,
  rootInstruction: '最初の質問',
  userAdditions: ['追加の質問'],
  continueFromRunId: 'before',
  createdAt: '2026-12-01T10:00:00Z',
  agents: { commander: { result: { content: '最終回答の本文' } } },
  tasks: [
    {
      id: 'a',
      roleId: 'builder',
      round: 1,
      instruction: '調査指示',
      result: { content: '途中の調査', summary: '別の記録' },
    },
    {
      id: 'b',
      roleId: 'commander',
      round: 1,
      instruction: 'まとめて',
      result: { content: '最終回答の本文', summary: '要点' },
    },
  ],
};
const detail = (r) =>
  deskDetail(r, { runs: [r], busy: () => false, state: () => ({ blockedContinuationIds: [] }) });
const bodies = (rows) => rows.map((row) => row.content);

test('本体と手紙で、続きの入力・最終回答と担当記録を同じように分ける', () => {
  const data = detail(run);
  for (const entries of [conversationEntries(run), deskMessages(data)]) {
    const { chat, work, final } = groupMessages(entries, { finalContent: data.final });
    assert.deepEqual(bodies(chat), ['最初の質問', '追加の質問', '最終回答の本文']);
    assert.ok(!chat[0].at);
    assert.equal(final.content, '最終回答の本文');
    assert.deepEqual(bodies(work), ['調査指示', '途中の調査', '別の記録', 'まとめて', '要点']);
  }
});
test('担当別表示と受け渡しの移動先には元のタスクIDを残す', () => {
  const { chat, work } = groupMessages(conversationEntries(run, 'builder'), { filtered: true });
  assert.equal(chat.at(-1).taskId, 'a');
  assert.equal(chat.at(-1).content, '途中の調査');
  assert.deepEqual(
    work.map((m) => m.taskId),
    ['a', 'a'],
  );
});
test('本人・受付への質問は一度だけ表示し、担当への指示や報告は展開して確認できる', () => {
  for (const recipient of ['user', 'reception']) {
    const result = {
      summary: '調査中',
      consultation: { question: '対象を確認できますか？', recipient },
    };
    const waiting = {
      ...run,
      status: 'needs_attention',
      tasks: [{ id: 'q', round: 1, roleId: 'commander', instruction: '対象の確認', result }],
      escalation: { id: 'e', status: 'awaiting_user', result },
    };
    for (const entries of [conversationEntries(waiting), deskMessages(detail(waiting))]) {
      const { chat, work } = groupMessages(entries);
      assert.deepEqual(bodies(chat), ['最初の質問', '追加の質問', result.consultation.question]);
      assert.deepEqual(bodies(work), ['対象の確認', '調査中']);
    }
  }
});
test('担当報告がない過去の実行では記録された回答やエラーを失わない', () => {
  const data = {
    original: '入力',
    additions: [],
    tasks: [],
    final: '結果だけ',
    recordedError: '停止',
  };
  assert.deepEqual(bodies(deskMessages(data)), ['入力', '結果だけ', '停止']);
  assert.deepEqual(
    bodies(
      deskMessages({
        ...data,
        final: null,
        consultation: { explicit: true, question: '旧形式の質問' },
      }),
    ),
    ['入力', '旧形式の質問', '停止'],
  );
});
