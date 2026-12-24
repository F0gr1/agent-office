import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { findCodex } from './codex-runner.mjs';

const MAX_AGE = 24 * 60 * 60 * 1000;
const normalize = (value) =>
  String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');

export function modelCatalog(
  provider,
  runtime = findCodex(),
  home = process.env.CODEX_HOME || join(process.env.HOME || '', '.codex'),
) {
  if (provider !== 'codex')
    throw Error('Claudeのモデル候補を実行環境から確認できません。モデル指定は開始できません');
  if (!runtime.available) throw Error('Codex CLIが見つかりません');
  let cache;
  try {
    cache = JSON.parse(readFileSync(join(home, 'models_cache.json'), 'utf8'));
  } catch {
    throw Error('Codexのモデル候補を実行環境から確認できません');
  }
  const version = runtime.version.match(/\d+\.\d+\.\d+/)?.[0];
  const fetched = Date.parse(cache.fetched_at);
  if (
    !version ||
    cache.client_version !== version ||
    !Number.isFinite(fetched) ||
    fetched > Date.now() + 60000 ||
    Date.now() - fetched > MAX_AGE ||
    !Array.isArray(cache.models)
  )
    throw Error('Codexのモデル候補が現在のCLI・時刻と一致しません');
  const models = cache.models
    .filter((item) => item.visibility === 'list')
    .map((item) => ({
      id: item.slug,
      name: item.display_name,
      efforts: item.supported_reasoning_levels?.map((level) => level.effort) || [],
      defaultEffort: item.default_reasoning_level,
    }));
  if (
    !models.length ||
    models.some(
      (item) => !item.id || !item.efforts.length || !item.efforts.includes(item.defaultEffort),
    )
  )
    throw Error('Codexのモデル候補形式が不正です');
  return {
    provider,
    models,
    source: 'Codex CLI model cache',
    fetchedAt: cache.fetched_at,
    cliVersion: runtime.version,
  };
}

export function resolveModel(role, requested, catalog, source, reason) {
  if (!requested || typeof requested !== 'object' || Array.isArray(requested))
    throw Error('モデル指定の形式が不正です');
  const modelText = requested.model;
  const effortText = requested.effort;
  if (
    typeof modelText !== 'string' ||
    !modelText.trim() ||
    (effortText !== undefined && typeof effortText !== 'string')
  )
    throw Error('モデルと推論強度の指定が不正です');
  const matches = catalog.models.filter((item) =>
    [item.id, item.name].some((name) => normalize(name) === normalize(modelText)),
  );
  if (matches.length !== 1)
    throw Error(`${role.title}のモデル指定を一意に確認できません: ${modelText}`);
  const model = matches[0];
  const effort =
    effortText || (model.efforts.includes(role.effort) ? role.effort : model.defaultEffort);
  if (!model.efforts.includes(effort))
    throw Error(`${model.id}は推論強度${effort}に対応していません`);
  const selectionReason = reason || `${source}で${model.id}を指定`;
  return {
    model: model.id,
    effort,
    modelSelection: {
      source,
      reason:
        !effortText && role.effort && effort !== role.effort
          ? `${selectionReason}。${model.id}は登録強度${role.effort}に非対応のため、モデルの既定強度${effort}を使用`
          : selectionReason,
      requested: { model: modelText, ...(effortText ? { effort: effortText } : {}) },
      catalog: {
        source: catalog.source,
        fetchedAt: catalog.fetchedAt,
        cliVersion: catalog.cliVersion,
      },
      independentExecutionVerification: 'unverified',
    },
  };
}

export { normalizeSelection } from './model-selection-input.mjs';

// A stale cache must never be used to invent a specialist assignment.
export async function refreshCodexCatalog(runtime = findCodex()) {
  if (!runtime.available) throw Error('Codex CLIが見つかりません');
  const refresh = promisify(execFile)(runtime.bin, ['debug', 'models'], {
    timeout: 12000,
    maxBuffer: 8 * 1024 * 1024,
  });
  refresh.child.stdin.end();
  await refresh;
  return modelCatalog('codex', runtime);
}

export const fixedCommander = Object.freeze({
  provider: 'codex',
  model: 'gpt-6.3-astra',
  effort: 'high',
  useModeDefaults: false,
});
export function officeSettings(settings) {
  const role = settings?.agents?.find?.((r) => r?.id === 'commander');
  if (role) Object.assign(role, fixedCommander);
  return settings;
}
