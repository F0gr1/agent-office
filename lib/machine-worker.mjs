import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  existsSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { cliRunner, findCodex } from './codex-runner.mjs';
import { taskPrompt } from './prompts.mjs';
import { sampleLoad } from './machine-load.mjs';
import {
  cleanRevision,
  loadIssue,
  projectPath,
  protocol,
  staleAfterMs,
} from './machine-policy.mjs';
import { withSnapshot } from './machine-snapshot.mjs';

function runtime() {
  const codex = findCodex();
  const works = (bin, args) =>
    spawnSync(bin, args, { timeout: 4000, stdio: 'ignore' }).status === 0;
  return codex.available && works(codex.bin, ['login', 'status']) && works('git', ['--version'])
    ? cliRunner(codex)
    : null;
}

function repository(home, value) {
  const path = projectPath(value);
  if (!path) return null;
  try {
    const root = realpathSync(home);
    const dir = realpathSync(join(root, path));
    return dir.startsWith(root + sep) ? dir : null;
  } catch {
    return null;
  }
}

const reply = (status) => ({ version: protocol, status });

function claim(file, value) {
  try {
    writeFileSync(file, value, { flag: 'wx', mode: 0o600 });
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  }
}

// A stop that arrives before the question reserves its ID too. Never signal a PID from disk.
async function cancel(receipt) {
  if (claim(receipt, 'cancelled')) return reply('cancelled');
  const stopFile = receipt + '.stop';
  try {
    for (let i = 0; i < 50; i++) {
      const state = readFileSync(receipt, 'utf8');
      if (state === 'cancelled' || state === 'refused') return reply('cancelled');
      if (['done', 'changed', 'failed'].includes(state)) return reply(state);
      if (i === 0) claim(stopFile, '');
      await delay(100);
    }
    return reply('unknown');
  } finally {
    if (readFileSync(receipt, 'utf8') !== 'pending') rmSync(stopFile, { force: true });
  }
}

async function answer(message, workspace, signal, sample, getRunner) {
  const { model, effort, instruction, revision } = message;
  let started = false;
  try {
    const runner = workspace && getRunner();
    if (!runner || !revision || (await cleanRevision(workspace)) !== revision)
      return reply('refused');
    const result = await withSnapshot(workspace, revision, signal, async (directory) => {
      const run = {
        kind: 'question',
        workspace: directory,
        peerSnapshot: directory,
        rootInstruction: instruction,
        userAdditions: [],
        requestContext: null,
      };
      const role = { id: 'commander', provider: 'codex', model, effort };
      const prompt =
        taskPrompt({ run, role, id: role.id, context: { previousAnswer: null } }) +
        '\nSSH接続先での参照です。対象のGit管理下の資料だけを参照し、ファイルは対象からの相対パスで示してください。';
      // Sample after preparing the snapshot. A suspend can interrupt either check.
      const at = Date.now();
      const [load, head] = await Promise.all([sample(), cleanRevision(workspace)]);
      if (signal.aborted) return reply('cancelled');
      if (head !== revision || Date.now() - at > staleAfterMs || loadIssue(load, true))
        return reply('refused');
      let usage;
      started = true;
      const value = await runner({
        run,
        role,
        prompt,
        signal,
        onEvent: () => {},
        onUsage: (x) => {
          usage = x;
        },
      });
      return { version: protocol, status: 'done', result: value, usage };
    });
    if (result.status === 'done' && (await cleanRevision(workspace)) !== revision)
      return reply('changed');
    return result;
  } catch {
    return reply(signal.aborted ? 'cancelled' : started ? 'failed' : 'refused');
  }
}

export async function workerReply(
  message,
  signal,
  { home = homedir(), sample = sampleLoad, getRunner = runtime } = {},
) {
  if (message?.version !== protocol || !['status', 'question', 'cancel'].includes(message.op))
    throw Error('request');
  const dir = join(home, '.local/share/agent-office-peer');
  const lock = join(dir, 'running');
  if (message.op === 'status') {
    const workspace = repository(home, message.remotePath);
    const runner = message.remotePath ? getRunner() : null;
    const [load, revision] = await Promise.all([sample(), cleanRevision(workspace)]);
    return { version: protocol, load, revision, ready: !!runner, busy: existsSync(lock) };
  }
  const { id, model, effort, instruction } = message;
  if (typeof id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id))
    throw Error('id');
  const receipts = join(dir, 'receipts');
  mkdirSync(receipts, { recursive: true, mode: 0o700 });
  const receipt = join(receipts, id);
  if (message.op === 'cancel') return cancel(receipt);
  if (
    typeof model !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$/.test(model) ||
    !['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(effort) ||
    typeof instruction !== 'string' ||
    !instruction.trim() ||
    instruction.length > 20000
  )
    throw Error('question');

  // Only a new ID may produce a pre-start refusal that allows local fallback.
  if (!claim(receipt, 'pending')) return reply('duplicate');
  if (!claim(lock, id)) {
    writeFileSync(receipt, 'refused');
    return reply('refused');
  }
  const stopFile = receipt + '.stop';
  const controller = new AbortController();
  const combined = AbortSignal.any([signal, controller.signal]);
  const timer = setInterval(() => {
    if (existsSync(stopFile)) controller.abort();
  }, 100);
  try {
    const result = await answer(
      message,
      repository(home, message.remotePath),
      combined,
      sample,
      getRunner,
    );
    writeFileSync(receipt, result.status);
    return result;
  } finally {
    clearInterval(timer);
    rmSync(stopFile, { force: true });
    unlinkSync(lock);
  }
}
