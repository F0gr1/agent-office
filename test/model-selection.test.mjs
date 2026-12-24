import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Office } from '../orchestrator.mjs';
import { defaultSettings } from '../lib/settings.mjs';
import { modelCatalog, normalizeSelection, resolveModel } from '../lib/model-selection.mjs';
import { cliArgs } from '../lib/codex-runner.mjs';
import { claudeArgs } from '../lib/claude-runner.mjs';

const catalog = {
  provider: 'codex',
  source: 'test cache',
  fetchedAt: '2026-12-15T00:00:00Z',
  cliVersion: '0.174.0',
  models: [
    {
      id: 'gpt-6.2-astra',
      name: 'GPT-6.2-Astra',
      efforts: ['medium', 'high'],
      defaultEffort: 'medium',
    },
    { id: 'gpt-6-sol', name: 'GPT-6-Sol', efforts: ['medium', 'high'], defaultEffort: 'high' },
  ],
};
const ok = {
  summary: 'ok',
  content: 'ok',
  verdict: 'pass',
  issues: [],
  checks: [],
  verification: [],
};
function office(t, runner, settings = defaultSettings()) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'office-model-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return new Office({
    dataDir: dir,
    workspaceRoot: dir,
    runtime: {},
    runner,
    getSettings: () => settings,
    getModelCatalog: (provider) => {
      if (provider !== 'codex') throw Error('Claude候補未確認');
      return catalog;
    },
  });
}

test('request phrase selects commander before first invocation and constrains fact check', async (t) => {
  const calls = [];
  const app = office(t, async ({ role, run }) => {
    calls.push({ id: role.id, model: role.model, effort: role.effort });
    if (run.tasks.length === 1)
      return {
        ...ok,
        dispatch: {
          summary: 'fact check',
          assignments: [
            {
              roleId: 'qa',
              reason: '事実確認が必要',
              instruction: '事実確認を行う',
              model: 'gpt-6.2-astra',
              effort: 'high',
              modelReason: '正確な確認に適する',
              constraintIds: ['constraint-1'],
            },
          ],
        },
      };
    return ok;
  });
  const run = app.start({
    instruction: '指揮官はGPT-6.2 Astra。調査は任せる。事実確認はGPT-6.2 Astraのhigh',
    workspace: app.workspaceRoot,
  });
  await run.promise;
  assert.equal(run.status, 'completed');
  assert.deepEqual(calls, [
    { id: 'commander', model: 'gpt-6.2-astra', effort: 'high' },
    { id: 'qa', model: 'gpt-6.2-astra', effort: 'high' },
    { id: 'commander', model: 'gpt-6.2-astra', effort: 'high' },
  ]);
  assert.equal(run.tasks[1].modelSelection.reason, '正確な確認に適する');
  assert.equal(run.tasks[1].independentExecutionVerification, 'unverified');
  const saved = JSON.parse(readFileSync(join(app.dataDir, 'state.json'))).runs[0];
  assert.equal(saved.tasks[1].model, calls[1].model);
  const args = cliArgs(
    { workspace: app.workspaceRoot },
    run.roles.find((role) => role.id === 'qa'),
  );
  assert.deepEqual(args.slice(args.indexOf('-m'), args.indexOf('-m') + 4), [
    '-m',
    'gpt-6.2-astra',
    '-c',
    'model_reasoning_effort="high"',
  ]);
});

test('invalid explicit model and unsupported effort stop before runner', (t) => {
  let calls = 0;
  const app = office(t, async () => {
    calls++;
    return ok;
  });
  for (const commander of [{ model: 'unknown' }, { model: 'gpt-6.2-astra', effort: 'ultra' }])
    assert.throws(() =>
      app.start({
        instruction: '確認',
        workspace: app.workspaceRoot,
        modelSelection: { commander },
      }),
    );
  assert.equal(calls, 0);
  assert.equal(app.runs.length, 0);
});

test('unknown effort in request phrase stops before commander starts', (t) => {
  let calls = 0;
  const app = office(t, async () => {
    calls++;
    return ok;
  });
  for (const instruction of [
    '指揮官はGPT-6.2 Astraのsuperhigh',
    '指揮官はGPT-6.2 Astraのhighish',
    '事実確認はGPT-6.2 Astraの超高',
  ])
    assert.throws(() => app.start({ instruction, workspace: app.workspaceRoot }), /推論強度/);
  assert.equal(calls, 0);
  assert.equal(app.runs.length, 0);
});

test('task model without effort lets commander select a supported effort', async (t) => {
  const calls = [];
  const app = office(t, async ({ role, run }) => {
    calls.push({ id: role.id, model: role.model, effort: role.effort });
    if (run.tasks.length === 1)
      return {
        ...ok,
        dispatch: {
          summary: 'fact check',
          assignments: [
            {
              roleId: 'qa',
              reason: '事実確認が必要',
              instruction: '事実確認を行う',
              model: 'gpt-6.2-astra',
              effort: 'medium',
              modelReason: '今回の事実確認にはmediumで十分',
              constraintIds: ['constraint-1'],
            },
          ],
        },
      };
    return ok;
  });
  const run = app.start({
    instruction: '事実確認はGPT-6.2 Astra',
    workspace: app.workspaceRoot,
  });
  await run.promise;
  assert.equal(run.status, 'completed');
  assert.equal(run.modelSelection.constraints[0].model, 'gpt-6.2-astra');
  assert.equal(run.modelSelection.constraints[0].effort, undefined);
  assert.deepEqual(calls[1], { id: 'qa', model: 'gpt-6.2-astra', effort: 'medium' });
  assert.equal(run.tasks[1].modelSelection.reason, '今回の事実確認にはmediumで十分');
});

test('Claude commander selection stops when this runtime has no verified candidate catalog', (t) => {
  let calls = 0;
  const settings = defaultSettings();
  Object.assign(
    settings.agents.find((role) => role.id === 'commander'),
    { provider: 'claude', model: 'claude-sonnet-4', effort: 'high', useModeDefaults: false },
  );
  const app = office(
    t,
    async () => {
      calls++;
      return ok;
    },
    settings,
  );
  assert.throws(
    () =>
      app.start({
        instruction: '確認',
        workspace: app.workspaceRoot,
        modelSelection: { commander: { model: 'claude-sonnet-4' } },
      }),
    /候補未確認/,
  );
  assert.equal(calls, 0);
});

test('invalid dispatch stops every specialist without fallback', async (t) => {
  const calls = [];
  const app = office(t, async ({ role, run }) => {
    calls.push(role.id);
    return run.tasks.length === 1
      ? {
          ...ok,
          dispatch: {
            summary: '調査',
            assignments: [
              {
                roleId: 'researcher',
                reason: '調査',
                instruction: '調査',
                model: 'unlisted',
                effort: 'high',
                modelReason: '選定',
                constraintIds: [],
              },
            ],
          },
        }
      : ok;
  });
  const run = app.start({ instruction: '調査', workspace: app.workspaceRoot });
  await run.promise;
  assert.equal(run.status, 'needs_attention');
  assert.deepEqual(calls, ['commander']);
});

test('continuations retain user commander choice and only replace new choice', async (t) => {
  const calls = [];
  const app = office(t, async ({ role, run }) => {
    calls.push([role.model, role.effort]);
    return { ...ok, dispatch: { summary: '回答', assignments: [] } };
  });
  const first = app.start({
    instruction: '確認',
    workspace: app.workspaceRoot,
    modelSelection: { commander: { model: 'gpt-6.2-astra', effort: 'medium' } },
  });
  await first.promise;
  const second = app.start({ instruction: '追加確認', continueFromRunId: first.id });
  await second.promise;
  const third = app.start({
    instruction: '変更',
    continueFromRunId: second.id,
    modelSelection: { commander: { model: 'gpt-6-sol', effort: 'high' } },
  });
  await third.promise;
  assert.deepEqual(calls, [
    ['gpt-6.2-astra', 'medium'],
    ['gpt-6.2-astra', 'medium'],
    ['gpt-6-sol', 'high'],
  ]);
  assert.equal(first.modelSelection.commander.model, 'gpt-6.2-astra');
});

test('continuation changes only commander model and keeps explicit effort', async (t) => {
  const calls = [];
  const app = office(t, async ({ role }) => {
    calls.push([role.model, role.effort]);
    return { ...ok, dispatch: { summary: '回答', assignments: [] } };
  });
  const first = app.start({
    instruction: '確認',
    workspace: app.workspaceRoot,
    modelSelection: { commander: { model: 'gpt-6.2-astra', effort: 'medium' } },
  });
  await first.promise;
  const second = app.start({
    instruction: 'モデルを変更',
    continueFromRunId: first.id,
    modelSelection: { commander: { model: 'gpt-6-sol' } },
  });
  await second.promise;
  const third = app.start({ instruction: '再確認', continueFromRunId: second.id });
  await third.promise;
  assert.deepEqual(calls, [
    ['gpt-6.2-astra', 'medium'],
    ['gpt-6-sol', 'medium'],
    ['gpt-6-sol', 'medium'],
  ]);
  assert.deepEqual(second.modelSelection.commander, { model: 'gpt-6-sol', effort: 'medium' });
});

test('continuation rejects inherited effort when changed model does not support it', async (t) => {
  const app = office(t, async () => ({
    ...ok,
    dispatch: { summary: '回答', assignments: [] },
  }));
  const first = app.start({
    instruction: '確認',
    workspace: app.workspaceRoot,
    modelSelection: { commander: { model: 'gpt-6.2-astra', effort: 'medium' } },
  });
  await first.promise;
  const originalCatalog = app.getModelCatalog;
  app.getModelCatalog = (provider) => ({
    ...originalCatalog(provider),
    models: catalog.models.map((item) =>
      item.id === 'gpt-6-sol' ? { ...item, efforts: ['high'] } : item,
    ),
  });
  assert.throws(
    () =>
      app.start({
        instruction: 'モデルを変更',
        continueFromRunId: first.id,
        modelSelection: { commander: { model: 'gpt-6-sol' } },
      }),
    /対応していません/,
  );
  assert.equal(app.runs.length, 1);
});

test('mode baseline survives when commander is unspecified; explicit choice wins', async (t) => {
  const calls = [];
  const app = office(t, async ({ role }) => {
    calls.push([role.model, role.effort]);
    return { ...ok, dispatch: { summary: '回答', assignments: [] } };
  });
  const first = app.start({ instruction: '確認', workspace: app.workspaceRoot, mode: 'careful' });
  await first.promise;
  const second = app.start({
    instruction: '確認',
    workspace: app.workspaceRoot,
    mode: 'careful',
    modelSelection: { commander: { model: 'gpt-6-sol', effort: 'medium' } },
  });
  await second.promise;
  assert.deepEqual(calls, [
    ['gpt-6-astra', 'high'],
    ['gpt-6-sol', 'medium'],
  ]);
});

test('manual path keeps its team while applying explicit commander and role choices', async (t) => {
  const calls = [];
  const app = office(t, async ({ role }) => {
    calls.push([role.id, role.model, role.effort]);
    return ok;
  });
  const run = app.start({
    instruction: '確認',
    workspace: app.workspaceRoot,
    specialists: ['qa'],
    modelSelection: {
      commander: { model: 'gpt-6.2-astra', effort: 'medium' },
      constraints: [{ roleId: 'qa', model: 'gpt-6.2-astra', effort: 'high' }],
    },
  });
  await run.promise;
  assert.equal(run.selectionMode, 'manual');
  assert.equal(run.status, 'completed');
  assert.deepEqual(calls[0], ['commander', 'gpt-6.2-astra', 'medium']);
  assert.ok(
    calls.some((call) => call[0] === 'qa' && call[1] === 'gpt-6.2-astra' && call[2] === 'high'),
  );
});

test('manual path rejects model choice for a specialist outside the team before runner', (t) => {
  let calls = 0;
  const app = office(t, async () => {
    calls++;
    return ok;
  });
  assert.throws(
    () =>
      app.start({
        instruction: '確認',
        workspace: app.workspaceRoot,
        specialists: ['researcher'],
        modelSelection: { constraints: [{ roleId: 'qa', model: 'gpt-6.2-astra' }] },
      }),
    /参加担当に含まれていません/,
  );
  assert.equal(calls, 0);
  assert.equal(app.runs.length, 0);
});

test('catalog rejects stale or different CLI cache and Claude has no invented candidates', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'office-catalog-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'models_cache.json'),
    JSON.stringify({ fetched_at: new Date().toISOString(), client_version: '0.1.0', models: [] }),
  );
  assert.throws(
    () => modelCatalog('codex', { available: true, version: 'codex-cli 0.174.0' }, dir),
    /一致しません/,
  );
  assert.throws(() => modelCatalog('claude'), /確認できません/);
});

test('ambiguous duplicate phrases and incompatible provider are not normalized away', () => {
  assert.throws(
    () => normalizeSelection({ commander: { model: 'gpt-6-sol' } }, '指揮官はGPT-6.2 Astra'),
    /矛盾/,
  );
  assert.throws(
    () => normalizeSelection(undefined, '指揮官はGPT-6.2 Astra。指揮官はGPT-6 Sol'),
    /複数/,
  );
  assert.throws(
    () =>
      resolveModel({ title: 'QA', effort: 'high' }, { model: 'Claude Sonnet' }, catalog, 'user'),
    /一意/,
  );
  assert.deepEqual(normalizeSelection(undefined, '例「指揮官はGPT-6.2 Astra」'), {
    constraints: [],
  });
  assert.equal(
    normalizeSelection({ commander: { model: 'gpt-6.2-astra' } }, '指揮官はGPT-6.2 Astraのhigh')
      .commander.effort,
    'high',
  );
  const args = claudeArgs({ id: 'qa', model: 'claude-sonnet-4', effort: 'high' });
  assert.deepEqual(args.slice(args.indexOf('--model'), args.indexOf('--model') + 4), [
    '--model',
    'claude-sonnet-4',
    '--effort',
    'high',
  ]);
});

test('request review uses the same phrase normalization as server startup', () => {
  const selection = normalizeSelection(undefined, '指揮官はGPT-6.2 Astra。調査は任せる。');
  assert.deepEqual(selection.commander, { model: 'GPT-6.2 Astra' });
});

test('ordinary work terms and a prefixed commander create no specialist constraint', () => {
  const selection = normalizeSelection(
    undefined,
    '今回はGitHubを確認。今回の指揮官はGPT-6.2 Astra。出力はMarkdown。',
  );
  assert.deepEqual(selection, { commander: { model: 'GPT-6.2 Astra' }, constraints: [] });
});

test('records the reason for using the supported default effort', () => {
  const candidate = catalog.models[0];
  const result = resolveModel(
    { title: '指揮官', effort: 'unsupported' },
    { model: candidate.id },
    catalog,
    'user',
    '明示指定',
  );
  assert.equal(result.effort, candidate.defaultEffort);
  assert.match(result.modelSelection.reason, /unsupported.*既定強度/);
});

test('Office policy pins commander and recovers missing candidates before dispatch', async (t) => {
  const { fixedCommander } = await import('../lib/model-selection.mjs');
  let refresh = 0;
  const calls = [];
  const app = office(t, async ({ role, run }) => {
    calls.push(role.model);
    if (run.tasks.length === 1)
      return {
        ...ok,
        dispatch: {
          summary: 'QA',
          assignments: [
            {
              roleId: 'qa',
              reason: '確認',
              instruction: '確認',
              model: 'gpt-6-sol',
              effort: 'medium',
              modelReason: '簡単な確認',
              constraintIds: [],
            },
          ],
        },
      };
    return ok;
  });
  app.commanderPolicy = fixedCommander;
  app.getModelCatalog = () => {
    if (!refresh) throw Error('stale');
    return catalog;
  };
  app.refreshCatalog = async () => {
    refresh++;
    return catalog;
  };
  const options = { instruction: '確認', workspace: app.workspaceRoot, mode: 'careful' };
  assert.throws(
    () => app.start({ ...options, modelSelection: { commander: { model: 'gpt-6-sol' } } }),
    /固定/,
  );
  const run = app.start(options);
  await run.promise;
  assert.equal(refresh, 1);
  assert.equal(run.status, 'completed');
  assert.deepEqual(calls, ['gpt-6.3-astra', 'gpt-6-sol', 'gpt-6.3-astra']);
});
