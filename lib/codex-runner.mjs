import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { ActivityTracker, commandCategory } from './activity.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
export const reviewModel = Object.freeze({
  provider: 'codex',
  model: 'gpt-6.3-astra',
  effort: 'ultra',
});

function failedCommandFingerprint(item) {
  const code = item?.exit_code;
  const output =
    typeof item?.aggregated_output === 'string'
      ? item.aggregated_output
      : typeof item?.output === 'string'
        ? item.output
        : null;
  if (typeof item?.command !== 'string' || !Number.isInteger(code) || code === 0 || output === null)
    return null;
  if (code === 1 && commandCategory(item.command) === 'search') return null;
  return createHash('sha256')
    .update(JSON.stringify([item.command, code, output]))
    .digest('hex');
}

export function findCodex() {
  const candidates = [
    process.env.OFFICE_CODEX_BIN,
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
    'codex',
  ].filter(Boolean);

  for (const bin of candidates) {
    const result = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 5000 });
    if (result.status === 0) {
      return { bin, available: true, version: result.stdout.trim() };
    }
  }
  return { bin: 'codex', available: false, version: 'Codex CLIが見つかりません' };
}

export function validateResult(value) {
  const valid =
    value &&
    typeof value.summary === 'string' &&
    typeof value.content === 'string' &&
    ['pass', 'revise', 'blocked'].includes(value.verdict) &&
    Array.isArray(value.issues) &&
    value.issues.every((issue) => typeof issue === 'string') &&
    Array.isArray(value.checks) &&
    value.checks.every((check) => typeof check === 'string') &&
    (value.consultation == null ||
      ((value.consultation.recipient === undefined ||
        ['user', 'reception'].includes(value.consultation.recipient)) &&
        ['question', 'recommendation', 'rationale'].every(
          (k) =>
            typeof value.consultation[k] === 'string' &&
            value.consultation[k].trim() &&
            value.consultation[k].length <= 4000,
        ))) &&
    (value.artifacts === undefined ||
      (Array.isArray(value.artifacts) &&
        value.artifacts.length <= 30 &&
        value.artifacts.every((path) => typeof path === 'string' && path.length <= 500))) &&
    (value.verification === undefined ||
      (Array.isArray(value.verification) &&
        value.verification.every(
          (entry) =>
            entry &&
            ['verified', 'unverified', 'failed'].includes(entry.status) &&
            typeof entry.subject === 'string' &&
            entry.subject.trim() &&
            typeof entry.evidence === 'string' &&
            (entry.status !== 'verified' || entry.evidence.trim()),
        )));
  if (!valid) throw Error('担当の回答形式を確認できませんでした');
  if (value.consultation) return { ...value, verdict: 'blocked' };
  return value.verdict === 'pass' && value.issues.length ? { ...value, verdict: 'revise' } : value;
}

export function cliArgs(run, role, schemaFile = 'result.schema.json') {
  const review = run.kind === 'dot-review';
  if (
    review &&
    (!['commander', 'reviewer'].includes(role.id) ||
      role.provider !== reviewModel.provider ||
      role.model !== reviewModel.model ||
      role.effort !== reviewModel.effort ||
      schemaFile !== 'result.schema.json' ||
      run.imagePaths?.length)
  )
    throw Error('レビュー専用の起動条件が不正です');
  const isolated =
    review || run.kind === 'expedition' || (run.kind === 'question' && run.slackIntake);
  const peer = run.kind === 'question' && !!run.peerSnapshot;
  return [
    'exec',
    '--json',
    '--ephemeral',
    '--skip-git-repo-check',
    ...(run.kind === 'question' || isolated
      ? [
          '--ignore-user-config',
          '-c',
          'mcp_servers={}',
          '-c',
          'web_search="disabled"',
          ...[
            'apps',
            'plugins',
            'hooks',
            'browser_use',
            'computer_use',
            'in_app_browser',
            'in_app_local_automation',
            'remote_plugin',
            'browser_use_external',
            'goals',
            'multi_agent',
            'multi_agent_v2',
            'image_generation',
            ...(peer
              ? ['memories', 'shell_snapshot', 'code_mode', 'view_image', 'tool_suggest']
              : []),
            ...(isolated
              ? [
                  'shell_tool',
                  'shell_snapshot',
                  'unified_exec',
                  'view_image',
                  'code_mode',
                  'memories',
                  'tool_suggest',
                  'sleep_tool',
                ]
              : []),
          ].flatMap((feature) => ['--disable', feature]),
        ]
      : []),
    '--color',
    'never',
    '-C',
    run.workspace,
    '-m',
    role.model,
    '-c',
    `model_reasoning_effort="${role.effort}"`,
    '-c',
    'approval_policy="never"',
    ...(isolated || peer
      ? [
          '--strict-config',
          '--ignore-rules',
          '--enable',
          'skip_host_skill_discovery',
          '-c',
          'suppress_unstable_features_warning=true',
          '-c',
          'project_doc_max_bytes=0',
          '-c',
          'cloud.skills.enabled=false',
          '-c',
          'skills.include_instructions=false',
          '-c',
          'tools.update_plan.enabled=false',
          '-c',
          'tools.experimental_request_user_input.enabled=false',
          '-c',
          'include_environment_context=false',
          '-c',
          'agents.enabled=false',
          ...(peer
            ? [
                '-c',
                'shell_environment_policy.inherit="none"',
                '-c',
                'shell_environment_policy.set={PATH="/usr/bin:/bin:/usr/sbin:/sbin",AGENT_OFFICE_WORKER="1"}',
                '-c',
                'default_permissions="office_peer"',
                '-c',
                `permissions.office_peer.filesystem={":minimal"="read",${JSON.stringify(realpathSync(run.workspace))}="read",${JSON.stringify(realpathSync(run.peerSnapshot))}="read"}`,
                '-c',
                'permissions.office_peer.network.enabled=false',
              ]
            : [
                '-c',
                'default_permissions="expedition"',
                '-c',
                'permissions.expedition.filesystem={":workspace_roots"="read"}',
                '-c',
                'permissions.expedition.network.enabled=false',
              ]),
        ]
      : ['-s', run.kind !== 'question' && role.id === 'builder' ? 'workspace-write' : 'read-only']),
    '--output-schema',
    join(root, schemaFile),
    ...(run.imagePaths || []).flatMap((path) => ['--image', path]),
    '-',
  ];
}

export function cliRunner(runtime) {
  return ({
    run,
    role,
    prompt,
    signal,
    onEvent,
    onUsage,
    onSpawn,
    onExit,
    schemaFile,
    imagePaths = [],
  }) =>
    new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const review = run.kind === 'dot-review';
      // Keep project-local CLI configuration and executable hooks out of question startup.
      const questionDir =
        run.kind === 'question' ? mkdtempSync(join(tmpdir(), 'office-question-')) : null;
      const workspace = questionDir || run.workspace;
      const args = cliArgs({ ...run, workspace, imagePaths }, role, schemaFile);
      const child = spawn(runtime.bin, args, {
        ...(questionDir || review || run.kind === 'expedition' ? { cwd: workspace } : {}),
        env: review
          ? {
              PATH: process.env.PATH,
              HOME: process.env.HOME,
              CODEX_HOME: process.env.CODEX_HOME,
              TMPDIR: process.env.TMPDIR,
              AGENT_OFFICE_WORKER: '1',
            }
          : { ...process.env, AGENT_OFFICE_WORKER: '1' },
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
      if (review)
        child.once('spawn', () =>
          onSpawn?.({
            model: args[args.indexOf('-m') + 1],
            effort: JSON.parse(
              args.find((arg) => arg.startsWith('model_reasoning_effort=')).split('=')[1],
            ),
            readOnly: true,
          }),
        );
      let buffer = '';
      let lastMessage = '';
      let failure = '';
      let completed = false;
      let settled = false;
      let killTimer;
      const activity = new ActivityTracker(onEvent);
      let lastFailedCommand = null;
      let repeatedFailures = 0;
      let loopGuardTriggered = false;

      const kill = () => {
        if (!killTimer) {
          killTimer = setTimeout(() => {
            try {
              if (process.platform === 'win32') child.kill('SIGKILL');
              else process.kill(-child.pid, 'SIGKILL');
            } catch {}
          }, 1500);
        }
        try {
          if (process.platform === 'win32') child.kill('SIGTERM');
          else process.kill(-child.pid, 'SIGTERM');
        } catch {}
      };
      const abort = () => {
        failure = '実行を停止しました';
        kill();
      };
      const timer = setTimeout(
        () => {
          failure = '担当の実行が30分を超えたため停止しました';
          kill();
        },
        30 * 60 * 1000,
      );
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(killTimer);
        if (questionDir) {
          try {
            rmdirSync(questionDir);
          } catch {}
        }
        signal.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve(value);
      };
      const processLine = (text) => {
        let event;
        try {
          event = JSON.parse(text);
        } catch {
          return;
        }
        if (!event || typeof event !== 'object' || Array.isArray(event)) {
          failure = 'Codexのイベント形式を確認できませんでした';
          return;
        }
        if (event.type === 'turn.completed') {
          completed = true;
          if (typeof onUsage === 'function' && event.usage && typeof event.usage === 'object') {
            const usage = Object.fromEntries(
              ['input_tokens', 'cached_input_tokens', 'output_tokens']
                .filter((key) => Number.isSafeInteger(event.usage[key]) && event.usage[key] >= 0)
                .map((key) => [key, event.usage[key]]),
            );
            if (Object.keys(usage).length) onUsage(usage);
          }
        }
        if (event.type === 'turn.failed' || event.type === 'error') {
          // CLI error details may embed command output or tool arguments.
          if (!loopGuardTriggered) failure = 'Codex実行エラー';
        }
        const item = event.item;
        if (
          (review || run.kind === 'expedition' || (run.kind === 'question' && run.slackIntake)) &&
          item &&
          !['reasoning', 'agent_message'].includes(item.type)
        ) {
          failure = '指揮官の判定でツール利用が要求されました';
          kill();
          return;
        }
        if (
          event.type === 'item.completed' &&
          item?.type === 'agent_message' &&
          !(item.id != null && activity.completed.has(String(item.id)))
        ) {
          if (run.kind === 'expedition' || review) lastMessage = item.text;
          else {
            try {
              validateResult(JSON.parse(item.text));
              lastMessage = item.text;
            } catch {}
          }
        }
        // A completed item ID is counted once, even if the CLI repeats its event.
        const duplicate =
          event.type === 'item.completed' &&
          item?.id != null &&
          activity.completed.has(String(item.id));
        if (!duplicate && event.type === 'item.completed' && item?.type === 'file_change') {
          lastFailedCommand = null;
          repeatedFailures = 0;
        }
        if (!duplicate && event.type === 'item.completed' && item?.type === 'command_execution') {
          const fingerprint = failedCommandFingerprint(item);
          if (fingerprint) {
            repeatedFailures = fingerprint === lastFailedCommand ? repeatedFailures + 1 : 1;
            lastFailedCommand = fingerprint;
          } else {
            repeatedFailures = 0;
            lastFailedCommand = null;
          }
        }
        activity.setRepeatFailures(repeatedFailures);
        activity.ingest(event);
        if (!loopGuardTriggered && repeatedFailures >= 3) {
          loopGuardTriggered = true;
          failure = '同じコマンドの失敗が3回続いたため停止しました';
          activity.emit('同じ失敗が続いたため確認が必要です', 'blocked');
          kill();
        }
      };

      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      child.stdout.setEncoding('utf8').on('data', (chunk) => {
        buffer += chunk;
        if (buffer.length > 2_000_000) {
          failure = 'イベントサイズの上限を超えました';
          kill();
          return;
        }
        let newline;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          processLine(buffer.slice(0, newline));
          buffer = buffer.slice(newline + 1);
        }
      });
      // Keep stderr drained so the child cannot block on a full pipe.
      child.stderr.resume();
      child.on('error', (error) => {
        if (review && child.pid) failure = 'レビュー担当の終了を確認中です';
        else finish(error);
      });
      child.on('close', (code) => {
        if (review) onExit?.(code);
        if (buffer) processLine(buffer);
        if (signal.aborted || failure || code !== 0 || !completed) {
          const error = Error(
            failure ||
              `Codexが正常終了しませんでした (exit ${code})。ログインとモデル利用可否を確認してください。`,
          );
          if (loopGuardTriggered) error.code = 'OFFICE_LOOP_GUARD';
          finish(error);
          return;
        }
        try {
          const value = JSON.parse(lastMessage);
          finish(null, run.kind === 'expedition' ? value : validateResult(value));
        } catch (error) {
          finish(error);
        }
      });
      child.stdin.on('error', () => {});
      child.stdin.end(prompt);
    });
}
