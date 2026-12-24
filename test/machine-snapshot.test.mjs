import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import fs from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { withSnapshot } from '../lib/machine-snapshot.mjs';

function fixture(t, format = 'sha1') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'snapshot-test-')));
  const workspace = join(root, 'repo');
  const temp = join(root, 'tmp');
  mkdirSync(workspace);
  mkdirSync(temp);
  const { TMPDIR, PATH } = process.env;
  process.env.TMPDIR = temp;
  t.after(() => {
    if (TMPDIR === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = TMPDIR;
    process.env.PATH = PATH;
    rmSync(root, { recursive: true, force: true });
  });
  const git = (args, input) =>
    execFileSync('git', args, {
      cwd: workspace,
      // Apple Git may create xcrun_db. Keep it outside the snapshot scratch directory.
      env: { PATH, TMPDIR: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
      input,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
      .toString()
      .trim();
  git(['init', '-q', '--template=', '--object-format=' + format]);
  const object = (type, data) =>
    git(['hash-object', '-w', '-t', type, '--stdin', '--literally'], data);
  const tree = (entries) =>
    object(
      'tree',
      Buffer.concat(
        entries.flatMap(([mode, name, id]) => [
          Buffer.from(mode + ' '),
          Buffer.from(name),
          Buffer.from([0]),
          Buffer.from(id, 'hex'),
        ]),
      ),
    );
  const commit = (entries) => {
    const who = 'Fixture <fixture@example.invalid> 1 +0000';
    return object(
      'commit',
      'tree ' + tree(entries) + '\nauthor ' + who + '\ncommitter ' + who + '\n\nfixture\n',
    );
  };
  const blob = (data) => object('blob', data);
  const controller = new AbortController();
  const snapshot = (id, callback) => withSnapshot(workspace, id, controller.signal, callback);
  const clean = () => assert.deepEqual(readdirSync(temp), []);
  const reject = async (id, expected) => {
    const callback = t.mock.fn();
    await assert.rejects(snapshot(id, callback), expected);
    assert.equal(callback.mock.callCount(), 0);
    clean();
  };
  const fakeGit = (code) => {
    writeFileSync(join(root, 'git'), '#!/usr/bin/env node\n' + code, { mode: 0o700 });
    process.env.PATH = root + ':' + PATH;
  };
  return {
    root,
    workspace,
    temp,
    git,
    tree,
    commit,
    blob,
    controller,
    snapshot,
    clean,
    reject,
    fakeGit,
  };
}

test('pins the original commit, ignores replacements, worktree guides, symlinks and gitlinks', async (t) => {
  const { root, workspace, git, commit, blob, snapshot, clean } = fixture(t);
  const original = blob('$Id$\r\noriginal\n');
  const changed = blob('changed');
  const other = commit([['100644', 'AGENTS.md', changed]]);
  const later = commit([]);
  const external = join(root, 'external');
  writeFileSync(external, 'private');
  const id = commit([
    ['100644', '.gitattributes', blob('AGENTS.md export-ignore ident text\n')],
    ['100644', '.gitignore', blob('AGENTS.local.md\n')],
    ['100644', 'AGENTS.md', original],
    ['120000', 'link', blob(external)],
    ['160000', 'submodule', other],
  ]);
  git(['update-ref', 'HEAD', other]);
  git(['update-ref', 'refs/replace/' + id, other]);
  git(['update-ref', 'refs/replace/' + original, changed]);
  writeFileSync(join(workspace, 'AGENTS.md'), 'dirty');
  writeFileSync(join(workspace, 'AGENTS.local.md'), 'ignored');
  writeFileSync(join(workspace, 'AGENTS.override.md'), 'untracked');
  symlinkSync(external, join(workspace, 'link'));
  mkdirSync(join(workspace, 'submodule'));
  writeFileSync(join(workspace, 'submodule', 'AGENTS.md'), 'submodule');
  const result = {};
  const callback = t.mock.fn(async (dir) => {
    assert.ok(isAbsolute(dir));
    assert.notEqual(dir, workspace);
    assert.deepEqual(readdirSync(dir).sort(), ['.gitattributes', '.gitignore', 'AGENTS.md']);
    assert.equal(readFileSync(join(dir, 'AGENTS.md'), 'utf8'), '$Id$\r\noriginal\n');
    git(['update-ref', 'HEAD', later, other]);
    assert.equal(readFileSync(join(dir, 'AGENTS.md'), 'utf8'), '$Id$\r\noriginal\n');
    return result;
  });
  assert.equal(await snapshot(id, callback), result);
  assert.equal(callback.mock.callCount(), 1);
  assert.equal(git(['rev-parse', 'HEAD']), later);
  assert.equal(readFileSync(join(workspace, 'AGENTS.md'), 'utf8'), 'dirty');
  assert.equal(readFileSync(external, 'utf8'), 'private');
  clean();
});

test('preserves SHA-256 paths, binary contents and executable bits in a private read-only tree', async (t) => {
  const { tree, commit, blob, snapshot, temp, clean } = fixture(t, 'sha256');
  const name = '\ufeff-資料 \t\n"\\.bin';
  const data = Buffer.alloc(512 * 1024 + 7, 0xff);
  data.set([0, 10, 13, 0]);
  const sub = tree([
    ['100644', 'empty', blob('')],
    ['100755', name, blob(data)],
  ]);
  const id = commit([['40000', 'dir', sub]]);
  await snapshot(id, async (dir) => {
    assert.equal(join(temp, readdirSync(temp)[0]), dir);
    const folder = join(dir, 'dir');
    const mode = (path) => statSync(path).mode & 0o777;
    assert.equal(mode(dir), 0o500);
    assert.equal(mode(folder), 0o500);
    assert.equal(mode(join(folder, 'empty')), 0o400);
    assert.equal(mode(join(folder, name)), 0o500);
    assert.equal(readFileSync(join(folder, 'empty')).length, 0);
    assert.deepEqual(readFileSync(join(folder, name)), data);
  });
  clean();
});

test('rejects invalid IDs, non-commits, missing objects and unsafe or colliding names before use', async (t) => {
  const { tree, commit, blob, reject, root } = fixture(t);
  const file = blob('data');
  const missing = 'a'.repeat(40);
  const entry = (name) => ['100644', name, file];
  for (const id of [
    'HEAD',
    file.slice(0, 39),
    file,
    tree([]),
    missing,
    commit([entry('a'), ['100644', 'b', missing]]),
    commit([['40000', 'dir', missing]]),
    commit([['100644', 'wrong', tree([])]]),
  ])
    await reject(id);
  for (const name of [
    '..',
    '.',
    '.GiT',
    '../escape',
    '/absolute',
    'a/b',
    '',
    Buffer.from([0xff]),
  ]) {
    await reject(commit([entry(name)]));
  }
  await reject(commit([entry('README'), entry('readme')]));
  await reject(commit([entry('café'), entry('cafe\u0301')]));
  await reject(
    commit([
      ['40000', 'A', tree([entry('one')])],
      ['40000', 'a', tree([entry('two')])],
    ]),
  );
  assert.equal(existsSync(join(root, 'escape')), false);
});

test('refuses a snapshot that would consume the disk reserve and removes partial files', async (t) => {
  const { commit, blob, reject } = fixture(t);
  const data = blob('same bytes');
  const id = commit([
    ['100644', 'first', data],
    ['100644', 'second', data],
  ]);
  // Only one directory and one file fit above the 1 GiB reserve.
  t.mock.method(fs, 'statfs', async () => ({ bsize: 4096, bavail: 1024 ** 3 / 4096 + 2 }));
  await reject(id, /空き容量/);
});

test('waits for callback rejection or cancellation before cleanup', async (t) => {
  const { commit, tree, blob, controller, snapshot, clean } = fixture(t);
  const id = commit([['40000', 'nested', tree([['100644', 'file', blob('ok')]])]]);
  const failure = new Error('callback failed');
  await assert.rejects(
    snapshot(id, async () => {
      throw failure;
    }),
    (error) => error === failure,
  );
  clean();
  await assert.rejects(
    snapshot(id, async (dir) => {
      controller.abort();
      await delay(10);
      assert.equal(readFileSync(join(dir, 'nested', 'file'), 'utf8'), 'ok');
      return 'late result';
    }),
    { name: 'AbortError' },
  );
  clean();
});

test('already aborted signals do not start a callback', async (t) => {
  const { commit, controller, reject } = fixture(t);
  controller.abort();
  await reject(commit([]), { name: 'AbortError' });
});

test('cancels a live Git read, waits for exit and removes the temporary directory', async (t) => {
  const { workspace, temp, controller, fakeGit, reject } = fixture(t);
  fakeGit(`
    require('node:fs').writeFileSync('started', String(process.pid));
    process.stdin.resume();
    setInterval(() => {}, 1000);
  `);
  const started = join(workspace, 'started');
  const cancellation = (async () => {
    try {
      for (let i = 0; i < 500 && !existsSync(started); i++) await delay(10);
      assert.ok(existsSync(started));
      const dir = join(temp, readdirSync(temp)[0]);
      assert.equal(statSync(dir).mode & 0o077, 0);
    } finally {
      controller.abort();
    }
  })();
  await Promise.all([cancellation, reject('a'.repeat(40), { name: 'AbortError' })]);
  const pid = Number(readFileSync(started));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('fails closed on truncated or mismatched Git output even if the process exits successfully', async (t) => {
  const { fakeGit, reject } = fixture(t);
  const id = 'b'.repeat(40);
  for (const output of ['commit 100\nshort', 'commit 4\nfake\n']) {
    fakeGit(
      'process.stdin.once("data", () => {process.stdout.write(' +
        JSON.stringify(id + ' ' + output) +
        '); process.stdin.destroy();});',
    );
    await reject(id, /途中で終了|一致しません/);
  }
});

test('rejects a failed Git exit even after receiving the complete tree', async (t) => {
  const { fakeGit, reject, commit, tree, git } = fixture(t);
  const id = commit([]);
  const response = git(['cat-file', '--batch'], id + '\n' + tree([]) + '\n') + '\n\n';
  fakeGit(`
    process.stdin.once('data', () => process.stdout.write(${JSON.stringify(response)}));
    process.stdin.on('end', () => { process.exitCode = 1; });
    process.stdin.resume();
  `);
  await reject(id, /Gitの読み出しに失敗/);
});
