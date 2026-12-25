import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  existsSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { homedir, tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { cliRunner, findCodex, reviewModel } from './codex-runner.mjs';
import { promptFor, report, resolveReviewer, validateReviewInput } from './review-runner.mjs';
import { taskPrompt } from './prompts.mjs';
import { sampleLoad } from './machine-load.mjs';
import {
  cleanRevision,
  loadIssue,
  peerReviewLoadIssue,
  projectPath,
  protocol,
  reviewDiskIssue,
  staleAfterMs,
} from './machine-policy.mjs';
import { withSnapshot } from './machine-snapshot.mjs';

const works = (bin, args) => spawnSync(bin, args, { timeout: 4000, stdio: 'ignore' }).status === 0;

function runtime() {
  const codex = findCodex();
  return codex.available && works(codex.bin, ['login', 'status']) && works('git', ['--version'])
    ? cliRunner(codex)
    : null;
}

function reviewRuntime(id) {
  const codex = findCodex();
  if (!codex.available || !works(codex.bin, ['login', 'status'])) return null;
  return resolveReviewer(id, codex);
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

// A stop that arrives before the request reserves its ID too. Never signal a PID from disk.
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

async function review(message, dir, signal, sample, getReviewer, stopFile) {
  const { id, role: roleId, patch, focus } = message;
  let workspace;
  let started = false;
  try {
    const resolved = getReviewer(roleId);
    if (!resolved) return reply('refused');
    const { role, runner } = resolved;
    if (
      role.id !== roleId ||
      Object.keys(reviewModel).some((key) => role[key] !== reviewModel[key])
    )
      return reply('refused');
    workspace = mkdtempSync(join(realpathSync(tmpdir()), 'office-review-' + id + '-'));
    chmodSync(workspace, 0o500);
    const prompt = promptFor({ role: roleId, patch, focus });
    const at = Date.now();
    const load = await sample();
    if (signal.aborted || existsSync(stopFile)) return reply('cancelled');
    if (reviewDiskIssue(dir, workspace) || peerReviewLoadIssue(load, at)) return reply('refused');
    const evidence = { catalog: role.modelSelection?.catalog };
    started = true;
    const result = await runner({
      run: { kind: 'dot-review', workspace },
      role,
      prompt,
      signal,
      onEvent: () => {},
      onSpawn: (launch) => {
        evidence.launch = launch;
        evidence.spawnedAt = new Date().toISOString();
      },
      onUsage: (usage) => {
        evidence.usage = usage;
      },
      onExit: (code) => {
        evidence.exitCode = code;
      },
    });
    if (signal.aborted) return reply('cancelled');
    return { ...reply('done'), ...evidence, result: report(result) };
  } catch {
    return reply(signal.aborted ? 'cancelled' : started ? 'failed' : 'refused');
  } finally {
    // Cleanup failure leaves a pending receipt. Never authorize another attempt.
    if (workspace) rmdirSync(workspace);
  }
}

export async function workerReply(
  message,
  signal,
  { home = homedir(), sample = sampleLoad, getRunner = runtime, getReviewer = reviewRuntime } = {},
) {
  if (
    message?.version !== protocol ||
    !['status', 'question', 'review-status', 'review', 'cancel'].includes(message.op)
  )
    throw Error('request');
  const dir = join(home, '.local/share/agent-office-peer');
  const lock = join(dir, 'running');
  if (message.op === 'review-status') {
    if (!['commander', 'reviewer'].includes(message.role)) throw Error('role');
    let ready = false;
    try {
      ready = !existsSync(lock) && !!getReviewer(message.role);
    } catch {
      // A missing or unsupported model catalog is not an SSH failure.
    }
    const at = Date.now();
    const load = await sample();
    return {
      version: protocol,
      op: message.op,
      busy: existsSync(lock),
      ready:
        ready &&
        !reviewDiskIssue(existsSync(dir) ? dir : home, tmpdir()) &&
        !peerReviewLoadIssue(load, at),
      load,
    };
  }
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
  const isReview = message.op === 'review';
  const respond = (value) =>
    isReview ? { ...value, id, role: message.role, patchHash: message.patchHash } : value;
  if (isReview) validateReviewInput(message);
  else if (
    typeof model !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$/.test(model) ||
    !['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(effort) ||
    typeof instruction !== 'string' ||
    !instruction.trim() ||
    instruction.length > 20000
  )
    throw Error('question');

  // Only a new ID may produce a pre-start refusal that allows local fallback.
  if (!claim(receipt, 'pending')) return respond(reply('duplicate'));
  if (!claim(lock, id)) {
    writeFileSync(receipt, 'refused');
    return respond(reply('refused'));
  }
  const stopFile = receipt + '.stop';
  const controller = new AbortController();
  const combined = AbortSignal.any([signal, controller.signal]);
  const timer = setInterval(() => {
    if (existsSync(stopFile)) controller.abort();
  }, 100);
  try {
    const result = isReview
      ? await review(message, dir, combined, sample, getReviewer, stopFile)
      : await answer(message, repository(home, message.remotePath), combined, sample, getRunner);
    writeFileSync(receipt, result.status);
    return respond(result);
  } finally {
    clearInterval(timer);
    rmSync(stopFile, { force: true });
    unlinkSync(lock);
  }
}
