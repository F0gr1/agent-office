import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { validateResult } from './codex-runner.mjs';
import { sampleLoad } from './machine-load.mjs';
import {
  chooseMachine,
  cleanRevision,
  loadIssue,
  projectPath,
  protocol,
  staleAfterMs,
} from './machine-policy.mjs';

const off = { mode: 'off', target: '', projectId: '', remotePath: '' };
const iso = () => new Date().toISOString();
const targetPattern = /^(?:[a-zA-Z0-9_][\w.-]{0,63}@)?[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/;
function bad(message) {
  throw Object.assign(Error(message), { status: 400 });
}

function configuration(input, projects) {
  if (input?.mode === 'off') return off;
  if (!['monitor', 'auto'].includes(input?.mode)) bad('利用モードを選んでください。');
  const target = typeof input.target === 'string' ? input.target.trim() : '';
  if (!targetPattern.test(target)) bad('SSH接続先を user@host または別名で入力してください。');
  if (input.mode === 'monitor') return { ...off, mode: 'monitor', target };
  const remotePath = projectPath(input.remotePath);
  if (!remotePath) bad('会社Macのホームからの相対パスを入力してください。');
  const project = projects().projects.find((p) => p.available && p.id && p.id === input.projectId);
  if (!project) bad('利用可能な登録プロジェクトを選んでください。');
  const localPath = realpathSync(project.path);
  return { mode: 'auto', target, projectId: project.id, remotePath, localPath };
}

// Only the host is an SSH argument. The command is constant and all job data travels over stdin.
export function sshRequest(target, message, signal) {
  if (!targetPattern.test(target)) bad('SSH接続先が正しくありません。');
  return new Promise((resolve, reject) => {
    const child = execFile(
      '/usr/bin/ssh',
      [
        '-T',
        '-o',
        'BatchMode=yes',
        '-o',
        'StrictHostKeyChecking=yes',
        '-o',
        'ConnectTimeout=4',
        '-o',
        'ConnectionAttempts=1',
        '-o',
        'ClearAllForwardings=yes',
        '-o',
        'ForwardAgent=no',
        '-o',
        'ForwardX11=no',
        '-o',
        'PermitLocalCommand=no',
        '-o',
        'ServerAliveInterval=10',
        '-o',
        'ServerAliveCountMax=2',
        '--',
        target,
        'exec "$HOME/.local/share/agent-office-peer/worker"',
      ],
      { timeout: message.op === 'question' ? 31 * 60 * 1000 : 12000, signal, maxBuffer: 2_500_000 },
      (err, stdout, stderr) => {
        if (err) {
          const code = /host key verification failed|host identification has changed/i.test(stderr)
            ? 'host'
            : /permission denied/i.test(stderr)
              ? 'login'
              : err.code === 127 || err.code === 1
                ? 'worker'
                : 'connect';
          reject(Error(code));
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(Error('worker'));
        }
      },
    );
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(message));
  });
}

function eligible({ run, role, imagePaths, schemaFile }, cfg) {
  const context = run.requestContext;
  return (
    cfg.mode === 'auto' &&
    run.kind === 'question' &&
    role.id === 'commander' &&
    role.provider === 'codex' &&
    !schemaFile &&
    run.project?.id === cfg.projectId &&
    run.workspace === cfg.localPath &&
    !run.continueFromRunId &&
    !run.questionContext &&
    !run.slackIntake &&
    !run.automationKey &&
    !run.candidateId &&
    !run.suggestionKey &&
    !run.attachments?.length &&
    !imagePaths?.length &&
    !run.userAdditions?.length &&
    !context?.historyRefs?.length &&
    !context?.outcome &&
    !context?.done &&
    !context?.scope
  );
}

function peerLoad(load) {
  if (!load || typeof load !== 'object') throw Error('worker');
  const result = {};
  for (const key of [
    'totalBytes',
    'freeBytes',
    'availableBytes',
    'cpuPercent',
    'diskFreeBytes',
    'swapOutPages',
  ])
    result[key] = Number.isFinite(load[key]) && load[key] >= 0 ? load[key] : null;
  result.pressure = ['normal', 'warning', 'critical'].includes(load.pressure)
    ? load.pressure
    : 'unknown';
  return result;
}

function blocked(summary) {
  return { verdict: 'blocked', summary, content: summary, checks: [], issues: [summary] };
}

function localAfterRefusal(load) {
  const issue = loadIssue(load, false);
  return issue
    ? { destination: 'waiting', reason: '会社Macは未着手です。このMacは' + issue }
    : { destination: 'local', reason: '会社Macで未着手を確認し、このMacに切り替えました。' };
}

export class MachinePool {
  constructor({ dataDir, projects, sample = sampleLoad, request = sshRequest, sleep = delay }) {
    this.file = join(dataDir, 'machines.json');
    this.projects = projects;
    this.sample = sample;
    this.request = request;
    this.sleep = sleep;
    this.config = off;
    this.last = null;
    try {
      const stored = JSON.parse(readFileSync(this.file, 'utf8'));
      const config = configuration(stored, projects);
      if (stored.localPath === config.localPath) this.config = config;
    } catch {
      // A missing, corrupt or obsolete permission must not result in a connection.
    }
  }

  save(input) {
    const config = configuration(input, this.projects);
    const tmp = this.file + '.' + randomUUID();
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    try {
      writeFileSync(tmp, JSON.stringify(config), { flag: 'wx', mode: 0o600 });
      renameSync(tmp, this.file);
    } finally {
      rmSync(tmp, { force: true });
    }
    this.config = config;
    this.cached = null;
    this.last = null;
    return this.status(true);
  }

  async probe(config, signal) {
    const started = Date.now();
    const localSample = this.sample().catch(() => null);
    const peer = {
      state: 'off',
      at: null,
      load: null,
      error: '',
      ready: false,
      busy: false,
      responseMs: null,
    };
    let remoteHead = null;
    if (config.mode !== 'off') {
      try {
        const data = await this.request(
          config.target,
          { op: 'status', version: protocol, remotePath: config.remotePath },
          signal,
        );
        if (
          data?.version !== protocol ||
          typeof data.busy !== 'boolean' ||
          typeof data.ready !== 'boolean'
        )
          throw Error('worker');
        Object.assign(peer, {
          state: 'online',
          responseMs: Math.max(0, Date.now() - started),
          at: iso(),
          load: peerLoad(data.load),
          ready: data.ready,
          busy: data.busy,
        });
        remoteHead = data.revision;
      } catch (error) {
        peer.state = 'offline';
        peer.error =
          {
            host: 'SSHのホスト鍵を確認してください。',
            login: 'SSHの鍵認証を確認してください。',
            worker: '会社Macの専用ワーカーとバージョンを確認してください。',
          }[error.message] || '電源・スリープ・ネットワーク・SSHの接続を確認してください。';
      }
    }
    const [head, load] = await Promise.all([
      peer.state === 'online' ? cleanRevision(config.localPath) : null,
      Date.now() - started > 2000 ? this.sample().catch(() => null) : localSample,
    ]);
    if (config.mode === 'auto' && peer.state === 'online') {
      if (!head) peer.error = 'このMacのGitの作業ツリーが未確認または変更中です';
      else if (remoteHead !== head)
        peer.error = '会社Macのフォルダ・未コミットの変更・コミットの一致を確認してください';
      else if (peer.ready) peer.error = loadIssue(peer.load, true);
    }
    // A sleep/resume cycle may invalidate both samples, even when SSH eventually succeeds.
    const stale = Date.now() - started > staleAfterMs;
    if (stale && peer.state === 'online') peer.state = 'stale';
    return { local: { at: iso(), load: stale ? null : load }, peer, head };
  }

  async status(force = false) {
    const config = this.config;
    if (force || !this.cached || Date.now() - this.cached.at >= 10000)
      this.cached = { at: Date.now(), promise: this.probe(config) };
    const { local, peer } = await this.cached.promise;
    if (this.config !== config) return this.status();
    const { mode, target, projectId, remotePath } = config;
    return { config: { mode, target, projectId, remotePath }, local, peer, last: this.last };
  }

  async confirmStop(config, id, record) {
    try {
      // A separate SSH request can reach the worker after the original channel was closed.
      const result = await this.request(
        config.target,
        { op: 'cancel', version: protocol, id },
        AbortSignal.timeout(10000),
      );
      if (result?.version === protocol && result.status === 'cancelled') {
        record('peer', '会社Macで停止を確認しました。');
        return;
      }
    } catch {}
    const reason =
      '会社Macでの停止を確認できません。再依頼する前に会社Macで実行状況を確認してください。';
    record('unknown', reason);
    throw Object.assign(Error(reason), { code: 'OFFICE_PEER_STOP_UNCONFIRMED' });
  }

  async run(options, localRunner) {
    const config = this.config;
    if (!eligible(options, config)) return localRunner(options);
    const { run, signal, onEvent, role } = options;
    const record = (destination, reason) => {
      const placement = { destination, reason, at: iso() };
      run.machine = placement;
      if (config === this.config) this.last = placement;
      const label = {
        local: 'このMac',
        peer: '会社Mac',
        waiting: '振り分け待ち',
        unknown: '要確認',
      }[destination];
      onEvent(label + '　' + reason);
    };
    let refused = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      signal.throwIfAborted();
      if (this.config !== config) break;
      // Never dispatch using the display cache.
      const { local, peer, head } = await this.probe(refused ? off : config, signal);
      signal.throwIfAborted();
      if (this.config !== config) break;
      const { destination, reason } = refused
        ? localAfterRefusal(local.load)
        : chooseMachine(local.load, peer);
      record(destination, reason);
      if (destination === 'local') return localRunner(options);
      if (destination === 'waiting') {
        if (attempt < 2) {
          await this.sleep(15000, undefined, { signal });
          continue;
        }
        const summary = '3回確認しましたが、実行先を確保できませんでした。' + reason;
        record('unknown', summary);
        return blocked(summary);
      }
      this.cached = null;
      try {
        const reply = await this.request(
          config.target,
          {
            version: protocol,
            op: 'question',
            id: run.id,
            remotePath: config.remotePath,
            revision: head,
            instruction: run.rootInstruction,
            model: role.model,
            effort: role.effort,
          },
          signal,
        );
        signal.throwIfAborted();
        if (reply?.version !== protocol) throw Error();
        if (reply.status === 'refused') {
          // The ID is reserved remotely. Re-evaluate only the local machine for this attempt.
          refused = true;
          attempt--;
          continue;
        }
        if (reply.status === 'failed') {
          const message =
            '会社MacのCodexで質問を完了できませんでした。ログインとモデルの利用可否を確認してください。';
          record('unknown', message);
          return blocked(message);
        }
        if (
          reply.status === 'changed' ||
          (reply.status === 'done' && (await cleanRevision(config.localPath)) !== head)
        ) {
          const reason =
            '回答中に作業ツリーまたはコミットの一致を確認できなくなったため、回答を採用しませんでした。';
          record('unknown', reason);
          return blocked(reason);
        }
        signal.throwIfAborted();
        if (reply.status !== 'done') throw Error();
        const result = validateResult(reply.result);
        const usage = {};
        for (const key of ['input_tokens', 'cached_input_tokens', 'output_tokens']) {
          const value = reply.usage?.[key];
          if (Number.isSafeInteger(value) && value >= 0) usage[key] = value;
        }
        if (Object.keys(usage).length) options.onUsage?.(usage);
        return result;
      } catch {
        if (signal.aborted) {
          await this.confirmStop(config, run.id, record);
          signal.throwIfAborted();
        }
        const reason = '会社Macでの完了を確認できません。二重実行を防ぐため再送していません。';
        record('unknown', reason);
        return blocked(reason);
      } finally {
        this.cached = null;
      }
    }
    return blocked('接続設定が変更されたため、質問を送信せずに停止しました。');
  }
}
