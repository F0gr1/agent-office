import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import fs, {
  chmod,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { buffer } from 'node:stream/consumers';

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// One request at a time. Only the header and trailing LF are line-oriented.
// Stream large blobs to disk and verify even the commit and tree against their IDs.
function batchReader(child, signal, { bavail, bsize }) {
  // Account for every copy, including identical blobs at different paths.
  let bytesLeft = bavail * bsize - 1024 ** 3;
  const output = child.stdout[Symbol.asyncIterator]();
  let pending = Buffer.alloc(0);
  async function fill() {
    signal.throwIfAborted();
    if (pending.length) return;
    const { value, done } = await output.next();
    if (done) throw new Error('Gitオブジェクトの出力が途中で終了しました。');
    pending = value;
  }

  async function* read(id, type) {
    signal.throwIfAborted();
    child.stdin.write(id + '\n');
    let header = '';
    for (;;) {
      await fill();
      const end = pending.indexOf(10);
      const length = end < 0 ? pending.length : end;
      if (header.length + length > 128) throw new Error('Gitの応答が不正です。');
      header += pending.toString('latin1', 0, length);
      pending = pending.subarray(length + 1);
      if (end >= 0) break;
    }
    const [oid, kind, size, extra] = header.split(' ');
    if (
      oid !== id ||
      kind !== type ||
      extra !== undefined ||
      !/^\d+$/.test(size) ||
      !Number.isSafeInteger(Number(size))
    ) {
      throw new Error('指定のGitオブジェクトを取得できません。');
    }
    if (type === 'blob') bytesLeft -= Math.ceil(Number(size) / bsize) * bsize;
    if (type === 'tree') bytesLeft -= bsize;
    if (!Number.isSafeInteger(bytesLeft) || bytesLeft < 0)
      throw new Error('一時資料の作成に必要な空き容量がありません。');
    const hash = createHash(id.length === 40 ? 'sha1' : 'sha256').update(type + ' ' + size + '\0');
    let remaining = Number(size);
    while (remaining) {
      await fill();
      const part = pending.subarray(0, remaining);
      pending = pending.subarray(part.length);
      remaining -= part.length;
      hash.update(part);
      yield part;
    }
    await fill();
    if (pending[0] !== 10 || hash.digest('hex') !== id) {
      throw new Error('Gitオブジェクトが指定の版と一致しません。');
    }
    pending = pending.subarray(1);
  }

  async function finish() {
    child.stdin.end();
    if (pending.length || !(await output.next()).done)
      throw new Error('Gitの余分な出力があります。');
  }
  return { read, finish };
}

async function copyTree(directory, id, read, signal) {
  const tree = await buffer(read(id, 'tree'));
  const names = new Set();
  // Raw tree entries are "<mode> <one name> NUL <binary object ID>".
  for (let pos = 0; pos < tree.length; ) {
    signal.throwIfAborted();
    const space = tree.indexOf(32, pos);
    const nul = tree.indexOf(0, pos);
    const next = nul + 1 + id.length / 2;
    if (space <= pos || nul <= space + 1 || next > tree.length)
      throw new Error('不正なGitツリーです。');
    const mode = tree.toString('latin1', pos, space);
    const name = utf8.decode(tree.subarray(space + 1, nul));
    const oid = tree.toString('hex', nul + 1, next);
    pos = next;
    const key = name.normalize('NFD').toLowerCase();
    if (
      name.includes('/') ||
      key === '.' ||
      key === '..' ||
      key.replace(/\p{Default_Ignorable_Code_Point}/gu, '') === '.git' ||
      names.has(key)
    ) {
      throw new Error('安全に再現できないファイル名です。');
    }
    names.add(key);
    if (mode === '120000' || mode === '160000') continue;
    const path = join(directory, name);
    if (mode === '40000') {
      await mkdir(path, { mode: 0o700 });
      await copyTree(path, oid, read, signal);
    } else if (mode === '100644' || mode === '100755') {
      await writeFile(path, read(oid, 'blob'), { flag: 'wx', mode: 0o600, signal });
      await chmod(path, mode === '100755' ? 0o500 : 0o400);
    } else {
      throw new Error('未対応のGitファイルモードです。');
    }
  }
  await chmod(directory, 0o500);
}

export function localGitOptions(workspace, signal) {
  return {
    cwd: workspace,
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ALLOW_PROTOCOL: '',
      GIT_TERMINAL_PROMPT: '0',
    },
    signal,
    killSignal: 'SIGKILL',
  };
}

async function materialize(workspace, revision, directory, signal) {
  const disk = await fs.statfs(directory);
  signal.throwIfAborted();
  const child = spawn(
    'git',
    ['--no-optional-locks', '--no-replace-objects', '--no-lazy-fetch', 'cat-file', '--batch'],
    {
      ...localGitOptions(workspace, signal),
      stdio: ['pipe', 'pipe', 'ignore'],
    },
  );
  let failure;
  const fail = (error) => {
    failure ??= error;
    child.kill('SIGKILL');
  };
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.stdout.on('error', fail);
  const closed = new Promise((resolve) => child.once('close', resolve));
  try {
    const { read, finish } = batchReader(child, signal, disk);
    const commit = await buffer(read(revision, 'commit'));
    const tree = commit.toString('latin1', 0, commit.indexOf(10));
    if (!/^tree [0-9a-f]+$/.test(tree) || tree.length !== revision.length + 5) {
      throw new Error('コミットのツリーが不正です。');
    }
    await copyTree(directory, tree.slice(5), read, signal);
    await finish();
    if ((await closed) !== 0 || failure)
      throw failure ?? new Error('Gitの読み出しに失敗しました。');
  } finally {
    // A rejected header can leave unread bytes in the paused stdout iterator.
    // ChildProcess "close" waits for the pipes even after the process exits.
    child.stdin.destroy();
    child.stdout.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
    signal.throwIfAborted();
  }
}

// Only directories need write permission to unlink their contents. Never chmod a link target.
async function unlock(directory) {
  const handle = await open(directory, constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await handle.chmod(0o700);
  } finally {
    await handle.close();
  }
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) await unlock(join(directory, entry.name));
  }
}

export async function withSnapshot(workspace, revision, signal, callback) {
  signal.throwIfAborted();
  if (
    !isAbsolute(workspace) ||
    typeof revision !== 'string' ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(revision)
  ) {
    throw new Error('参照元またはコミットIDが不正です。');
  }
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'office-snapshot-'));
  try {
    await materialize(workspace, revision.toLowerCase(), directory, signal);
    signal.throwIfAborted();
    const result = await callback(directory);
    signal.throwIfAborted();
    return result;
  } finally {
    await unlock(directory);
    await rm(directory, { recursive: true, force: true });
  }
}
