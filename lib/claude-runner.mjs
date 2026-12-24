import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateResult } from './codex-runner.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const schema = JSON.stringify(JSON.parse(readFileSync(join(root, 'result.schema.json'), 'utf8')));
const MAX_OUTPUT = 2_000_000;
const TIMEOUT = 30 * 60 * 1000;

function claudeModel(role) {
  const value = String(role.model || '');
  if (!/^(?:claude-[a-z0-9.-]+|sonnet|opus|haiku|fable)$/.test(value))
    throw Error('Claudeのモデル設定が無効です。Claude用のモデルを選択してください。');
  return value;
}

function claudeEffort(role) {
  const value = String(role.effort || '');
  if (!['low', 'medium', 'high', 'max'].includes(value))
    throw Error('Claudeの推論強度設定が無効です。');
  return value;
}

export function claudeArgs(
  role,
  schemaFile = 'result.schema.json',
  question = false,
  historyOnly = false,
) {
  const expedition = ['expedition.schema.json', 'slack-expedition.schema.json'].includes(
    schemaFile,
  );
  const isolated = expedition || historyOnly;
  const builder = !question && role.id === 'builder';
  const tools = isolated ? '' : builder ? 'Read,Glob,Grep,Edit,Write' : 'Read,Glob,Grep';
  return [
    '-p',
    '--restricted',
    ...(question || expedition
      ? ['--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--setting-sources', '']
      : []),
    ...(isolated
      ? [
          '--disable-slash-commands',
          '--system-prompt',
          historyOnly
            ? '提供された作業履歴だけで回答を作成してください。'
            : '業務メモの候補行を判定し、指定されたJSONだけを返してください。',
        ]
      : []),
    '--output-format',
    'json',
    '--json-schema',
    expedition ||
    schemaFile === 'dispatch.schema.json' ||
    schemaFile === 'slack-question.schema.json'
      ? readFileSync(join(root, schemaFile), 'utf8')
      : schema,
    '--model',
    claudeModel(role),
    '--effort',
    claudeEffort(role),
    '--permission-mode',
    'dontAsk',
    '--tools',
    tools,
    ...(isolated ? [] : ['--allowedTools', tools]),
    '--disallowedTools',
    'mcp__*',
    '--no-session-persistence',
  ];
}

export function claudeRunner(runtime) {
  return ({ run, role, prompt, signal, onEvent, onUsage, schemaFile }) =>
    new Promise((resolve, reject) => {
      if (!runtime?.available) {
        reject(Error('Claude Code CLIが見つかりません。ターミナルでインストールしてください。'));
        return;
      }
      if (signal.aborted) {
        reject(Error('実行を停止しました'));
        return;
      }
      const historyOnly = run.kind === 'question' && run.slackIntake;
      const args = claudeArgs(role, schemaFile, run.kind === 'question', historyOnly);
      const workingDir = historyOnly ? mkdtempSync(join(tmpdir(), 'office-slack-question-')) : null;
      const child = spawn(runtime.bin, args, {
        env: {
          ...process.env,
          AGENT_OFFICE_WORKER: '1',
          ...(run.kind === 'expedition' || historyOnly
            ? { CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }
            : {}),
        },
        cwd: workingDir || run.workspace,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
      let output = '';
      let failure = '';
      let settled = false;
      let killTimer;
      const kill = () => {
        if (!killTimer)
          killTimer = setTimeout(() => {
            try {
              if (process.platform === 'win32') child.kill('SIGKILL');
              else process.kill(-child.pid, 'SIGKILL');
            } catch {}
          }, 1500);
        try {
          if (process.platform === 'win32') child.kill('SIGTERM');
          else process.kill(-child.pid, 'SIGTERM');
        } catch {}
      };
      const abort = () => {
        failure = '実行を停止しました';
        kill();
      };
      const timeout = setTimeout(() => {
        failure = '担当の実行が30分を超えたため停止しました';
        kill();
      }, TIMEOUT);
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        if (workingDir) rmSync(workingDir, { recursive: true, force: true });
        clearTimeout(timeout);
        clearTimeout(killTimer);
        signal.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve(value);
      };
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      if (typeof onEvent === 'function')
        onEvent('Claudeが作業中です', {
          phase: 'executing',
          completedSteps: 0,
          activeCount: 1,
          repeatFailures: 0,
        });
      child.stdout.setEncoding('utf8').on('data', (chunk) => {
        output += chunk;
        if (output.length > MAX_OUTPUT) {
          failure = 'イベントサイズの上限を超えました';
          kill();
        }
      });
      // Error output may contain prompts or credentials. Drain it, but never surface it.
      child.stderr.resume();
      child.on('error', () => finish(Error('Claude Code CLIを起動できませんでした')));
      child.on('close', (code) => {
        if (failure || signal.aborted) return finish(Error(failure || '実行を停止しました'));
        if (code !== 0)
          return finish(
            Error('Claudeが正常終了しませんでした。ログインとモデル利用可否を確認してください。'),
          );
        let envelope;
        try {
          envelope = JSON.parse(output);
        } catch {
          return finish(Error('Claudeの回答形式を確認できませんでした'));
        }
        if (!envelope || envelope.is_error || !envelope.structured_output)
          return finish(
            Error(
              'Claudeの実行または権限が拒否されました。ターミナルで認証・権限を確認してください。',
            ),
          );
        let value;
        try {
          value =
            run.kind === 'expedition'
              ? envelope.structured_output
              : validateResult(envelope.structured_output);
        } catch (error) {
          return finish(error);
        }
        const usage = envelope.usage;
        if (usage && typeof onUsage === 'function') {
          const measured = Object.fromEntries(
            [
              ['input_tokens', usage.input_tokens],
              ['cached_input_tokens', usage.cache_read_input_tokens],
              ['output_tokens', usage.output_tokens],
            ].filter(([, count]) => Number.isSafeInteger(count) && count >= 0),
          );
          if (Object.keys(measured).length) onUsage(measured);
        }
        if (typeof onEvent === 'function')
          onEvent('Claudeの作業が完了しました', {
            phase: 'finalizing',
            completedSteps: 1,
            activeCount: 0,
            repeatFailures: 0,
          });
        finish(null, value);
      });
      child.stdin.on('error', () => {});
      child.stdin.end(prompt);
    });
}
