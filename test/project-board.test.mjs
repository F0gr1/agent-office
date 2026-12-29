import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { liveTasks, projectForRun, projectTitle } from '../lib/project-view.mjs';
import { networkRows } from '../public/crew.js';
import { deskRecords, deskDetail } from '../lib/desk.mjs';

const projects = [
  { id: 'base', path: '/Projects', label: '親' },
  { id: 'b', path: '/Projects/Bridge', label: 'タワレコ' },
  { id: 'p', path: '/Projects/PIA', label: 'pia' },
  { id: 'm', path: '/Projects/mira', label: 'ミラクリップ' },
];
const roles = [
  { id: 'builder', name: '実装担当' },
  { id: 'reviewer', name: 'レビュー担当' },
];
const run = (id, n, status = 'running') => ({
  id,
  workspace: projects[n].path,
  status,
  kind: 'question',
  instruction: '一覧を調べる',
  tasks: [{ id: 't-' + id, roleId: 'builder', status: status === 'running' ? 'working' : 'done' }],
});

test('案件は登録IDを優先し、古いフォルダ依頼は境界を保って最長一致させる', () => {
  const title = (r) => projectTitle(projectForRun(r, projects));
  assert.equal(title({ workspace: '/Projects/Bridge/app' }), 'Bridge（タワレコ）');
  assert.equal(title({ workspace: '/Projects/PIA' }), 'PIA');
  assert.equal(title({ workspace: '/Projects/PIA-next' }), '親');
  assert.equal(title({ workspace: '/other' }), '個別案件');
  assert.equal(
    title({ project: { id: 'm' }, workspace: '/Projects/Bridge' }),
    'Mira Clip（ミラクリップ）',
  );
});

test('同じ社員の並行タスクは個別に保持し、実行中の組だけに信号を流す', () => {
  const a = run('a', 1),
    b = run('b', 2),
    past = run('old', 3, 'completed');
  a.tasks.push({ ...a.tasks[0], id: 't-2' });
  const state = {
    runs: [a, b, past],
    roles,
    reviewQueue: {
      items: [
        { id: 'pr', projectId: 'b', role: 'reviewer', status: 'running', repo: 'demo', pr: 1 },
      ],
    },
  };
  const rows = liveTasks(state, projects);
  assert.equal(rows.length, 4);
  assert.deepEqual(
    rows.map((t) => t.taskId),
    ['t-a', 't-2', 't-b', undefined],
  );
  const map = networkRows(state, projects, rows);
  assert.deepEqual(
    map.map((g) => g.links),
    [
      [
        ['builder', 2],
        ['reviewer', 1],
      ],
      [['builder', 1]],
      [['builder', 0]],
    ],
  );
  assert.deepEqual(
    networkRows(
      state,
      projects,
      rows.filter((t) => t.projectId === 'p'),
      'p',
    ),
    [map[1]],
  );
});

test('担当未確定・開始待ち・停止要求・PR待機の線は光らない', () => {
  const a = run('a', 1),
    b = run('b', 2);
  const state = {
    runs: [a, { ...b, tasks: [], stage: 'commander' }, run('c', 3, 'queued')],
    roles,
    reviewQueue: { items: [{ status: 'review_pending', projectId: 'b', role: 'reviewer' }] },
  };
  const tasks = liveTasks(state, projects, new Set(['a']));
  assert.deepEqual(
    tasks.map((t) => t.status),
    ['停止要求中', '準備中', '開始待ち', 'レビュー待ち'],
  );
  assert.ok(networkRows(state, projects, tasks).every((g) => !g.links.length));
});

test('保存済みの解説を回答本文から探し、一覧に本文を載せず選択した1件だけ読む', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'project-board-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const record = run(randomUUID(), 2, 'completed');
  record.createdAt = new Date().toISOString();
  record.tasks[0].result = { summary: '要点', content: '担当の回答にだけある単語' };
  mkdirSync(join(dataDir, 'archive'));
  writeFileSync(join(dataDir, 'archive', record.id + '.json'), JSON.stringify(record));
  const office = { dataDir, runs: [] };
  const filter = { query: '回答にだけある単語' };
  const view = await deskRecords(office, filter, projects);
  assert.equal(view.runs[0].projectId, 'p');
  assert.equal(view.runs[0].archived, true);
  assert.equal(view.unreadable, 0);
  assert.doesNotMatch(JSON.stringify(view), /回答にだけある単語/);
  assert.equal((await deskRecords(office, filter)).runs.length, 0);
  assert.equal(
    deskDetail({ ...record, archived: true }, office).tasks[0].content,
    record.tasks[0].result.content,
  );
});
