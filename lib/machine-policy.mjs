import { execFile } from 'node:child_process';
import { statfsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const MiB = 1024 ** 2;
export const protocol = 2;
export const staleAfterMs = 15000;

export function projectPath(value) {
  if (typeof value !== 'string' || value.length > 512 || /[\x00-\x1f\\]/.test(value)) return '';
  const path = value.trim().replace(/^~\//, '').replace(/\/$/, '');
  if (path.split('/').some((item) => !item || ['.', '..', '~'].includes(item))) return '';
  return path;
}

// Neither Mac pushes, pulls or copies a working tree. A failed check is never a match.
export async function cleanRevision(path) {
  if (!path) return null;
  try {
    const git = async (...args) => {
      const { stdout } = await execute(
        'git',
        ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args],
        {
          cwd: path,
          timeout: 4000,
          maxBuffer: 8192,
        },
      );
      return stdout.trim();
    };
    if ((await realpath(await git('rev-parse', '--show-toplevel'))) !== (await realpath(path)))
      return null;
    const head = await git('rev-parse', '--verify', 'HEAD');
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) return null;
    if (
      await git('status', '--porcelain=v1', '--untracked-files=normal', '--ignore-submodules=none')
    )
      return null;
    // A partial checkout can have the same clean HEAD but different files.
    if ((await git('config', '--type=bool', '--default=false', 'core.sparseCheckout')) !== 'false')
      return null;
    return (await git('rev-parse', '--verify', 'HEAD')) === head ? head : null;
  } catch {
    return null;
  }
}

export function loadIssue(load, remote) {
  if (
    !load ||
    !Number.isSafeInteger(load.totalBytes) ||
    load.totalBytes <= 0 ||
    !Number.isSafeInteger(load.availableBytes) ||
    load.availableBytes < 0 ||
    load.availableBytes > load.totalBytes ||
    !Number.isFinite(load.cpuPercent) ||
    load.cpuPercent < 0 ||
    load.cpuPercent > 100 ||
    !Number.isSafeInteger(load.diskFreeBytes) ||
    load.diskFreeBytes < 0 ||
    !['normal', 'warning', 'critical'].includes(load.pressure)
  )
    return '負荷を確認できません';
  if (load.pressure !== 'normal') return 'メモリ圧力が高いです';
  if (load.swapOutPages > 0) return 'スワップへの書き出しが増えています';
  // A normal Mac can have very little unused RAM. Only lower the reserve with both signals.
  const minimum = load.swapOutPages === 0 ? (remote ? 128 : 64) : remote ? 768 : 384;
  if (load.availableBytes < minimum * MiB) return '空きメモリが少なすぎます';
  if (load.cpuPercent >= 85) return 'CPU使用率が高いです';
  if (load.diskFreeBytes < 1024 * MiB) return 'ディスクの空きが1GB未満です';
  return '';
}

function checkReviewLoad(load, started, minimum, time) {
  if (
    !Number.isSafeInteger(started) ||
    started > time ||
    time - started >= staleAfterMs ||
    !Number.isSafeInteger(load?.swapOutPages) ||
    load.swapOutPages < 0 ||
    !Number.isSafeInteger(load.freeBytes) ||
    load.freeBytes !== load.availableBytes
  )
    return '最新の負荷とスワップ増分を確認できません';
  return (
    loadIssue(load, false) ||
    (load.availableBytes < minimum * MiB ? 'レビュー用の空きメモリが不足しています' : '')
  );
}

export function reviewLoadIssue(load, started, occupied, time = Date.now()) {
  return checkReviewLoad(load, started, occupied ? 1024 : 512, time);
}

// Swap is a fallback for the single peer slot, never part of reported free RAM.
export function peerReviewMinimumMiB(load) {
  return Number.isSafeInteger(load?.swapFreeBytes) && load.swapFreeBytes >= 512 * MiB ? 150 : 300;
}

export function peerReviewLoadIssue(load, started, time = Date.now()) {
  return checkReviewLoad(load, started, peerReviewMinimumMiB(load), time);
}

export function reviewDiskIssue(...paths) {
  try {
    for (const path of paths) {
      const { bavail, bsize, blocks } = statfsSync(path);
      if (
        ![bavail, bsize, blocks, bavail * bsize].every(Number.isSafeInteger) ||
        bavail > blocks ||
        bsize <= 0 ||
        bavail * bsize < 1024 ** 3
      )
        return '保存先の空き容量を確保できません';
    }
    return '';
  } catch {
    return '保存先の空き容量を確認できません';
  }
}

export const defaultNames = { localName: 'メイン', peerName: 'サブ' };

export function chooseMachine(local, peer, { localName, peerName } = defaultNames) {
  const here = loadIssue(local, false);
  const there =
    peer.state !== 'online'
      ? '通信できません'
      : peer.busy
        ? 'ほかの質問を処理中です'
        : !peer.ready
          ? 'CodexまたはGitが未準備です'
          : peer.error || loadIssue(peer.load, true);
  if (!Number.isSafeInteger(local?.diskFreeBytes) || local.diskFreeBytes < 256 * MiB)
    return {
      destination: 'waiting',
      reason: localName + 'に結果を保存できる空き容量を確認してください',
    };
  if (here && there)
    return {
      destination: 'waiting',
      reason: localName + 'は' + here + '。' + peerName + 'は' + there,
    };
  if (!there && (here || peer.load.availableBytes > local.availableBytes))
    return {
      destination: 'peer',
      reason: here ? localName + 'は' + here : peerName + 'の方が空きメモリが多いためです',
    };
  return {
    destination: 'local',
    reason: there ? peerName + 'は' + there : localName + 'に同等以上の空きメモリがあります',
  };
}
