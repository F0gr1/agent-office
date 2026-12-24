import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Office } from '../orchestrator.mjs';
import { cliArgs } from '../lib/codex-runner.mjs';
import { claudeArgs } from '../lib/claude-runner.mjs';
import { handoffs } from '../public/handoffs.js';
import { finalResult } from '../public/experience.js';

test('question and continuation end with the commander answer; reference must match the workspace', async (t) => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'office-question-test-')));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const calls = [];
  const office = new Office({
    dataDir: workspace,
    workspaceRoot: workspace,
    runtime: { available: true },
    runner: async (options) => {
      calls.push(options);
      return {
        verdict: 'pass',
        summary: '回答済み',
        content: '資料の記載を確認しました',
        issues: [],
        checks: [],
      };
    },
  });
  const question = { kind: 'question', workspace, instruction: '資料の仕様は？' };
  assert.throws(() => office.start({ ...question, specialists: ['qa'] }), /指揮官/);
  const first = office.start(question);
  await first.promise;
  const next = office.start({ continueFromRunId: first.id, instruction: '前の回答の出典は？' });
  await next.promise;
  const last = office.start({
    ...question,
    questionRunId: first.id,
    instruction: '指定した履歴で何を確認した？',
  });
  await last.promise;
  for (const run of [first, next, last]) {
    assert.equal(run.kind, 'question');
    assert.equal(run.status, 'completed');
    assert.deepEqual(
      run.tasks.map((task) => task.roleId),
      ['commander'],
    );
    assert.equal(run.dispatch, null);
    assert.equal(finalResult(run).summary, '回答済み');
  }
  assert.equal(calls.length, 3);
  assert.match(calls[1].prompt, /資料の記載を確認しました/);
  assert.ok(calls[2].prompt.includes(first.id));
  assert.throws(
    () =>
      office.start({ ...question, workspace: join(workspace, 'other'), questionRunId: first.id }),
    /同じ作業フォルダ/,
  );
  const codex = cliArgs(question, { id: 'commander', model: 'm', effort: 'high' });
  assert.equal(codex[codex.indexOf('-s') + 1], 'read-only');
  for (const flag of [
    '--ignore-user-config',
    'mcp_servers={}',
    'apps',
    'plugins',
    'multi_agent',
    'hooks',
  ])
    assert.ok(codex.includes(flag));
  const claude = claudeArgs({ id: 'commander', model: 'sonnet', effort: 'high' }, undefined, true);
  assert.equal(claude[claude.indexOf('--tools') + 1], 'Read,Glob,Grep');
  assert.ok(claude.includes('--strict-mcp-config'));
});
test('handoffs use actual assignments, earlier result references, and custom roles', () => {
  const tasks = [
    { id: 'a', roleId: 'architect', result: { summary: '仕様確認' } },
    {
      id: 'b',
      roleId: 'custom_red',
      inputRefs: [
        { runId: 'r', taskId: 'a' },
        { runId: 'different', taskId: 'a' },
      ],
    },
    { id: 'c', roleId: 'commander', inputRefs: [{ runId: 'r', taskId: 'unknown' }] },
  ];
  const edges = handoffs({
    id: 'r',
    tasks,
    dispatch: {
      assignments: [
        { roleId: 'custom_red', instruction: '確認依頼' },
        { roleId: 'builder', instruction: 'まだ開始前' },
      ],
    },
  });
  assert.deepEqual(
    edges.map((e) => [e.from, e.to, e.summary]),
    [
      ['commander', 'custom_red', '確認依頼'],
      ['architect', 'custom_red', '仕様確認'],
    ],
  );
  assert.equal(handoffs({ events: [], agents: {} }).length, 0);
});
