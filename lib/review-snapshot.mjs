import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { promisify } from 'node:util';
import { localGitOptions } from './machine-snapshot.mjs';
import { redactSlack } from './slack-connection.mjs';

const execute = promisify(execFile);
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const digest = (value) => createHash('sha256').update(value).digest('hex');

export function sensitive(text) {
  return (
    redactSlack(text) !== text ||
    /-----BEGIN [^-\n]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|sk-|AKIA|ASIA)[\w-]{8,}|:\/\/[^\s/]+:[^\s/]+@|(?:password|passwd|token|api[_-]?key|secret|authorization)["']?\s*[:=]\s*["']?[^\s"']+/i.test(
      text,
    )
  );
}

export function reviewRequest(body) {
  const { requestKey, projectId, repo, pr, baseRef, baseOid, headOid } = body ?? {};
  const target = { projectId, repo, pr, baseRef, baseOid, headOid };
  if (
    !body ||
    Object.keys(body).length !== 7 ||
    ![requestKey, projectId, repo, baseRef, baseOid, headOid].every((v) => typeof v === 'string') ||
    !/^[a-zA-Z0-9._:-]{1,160}$/.test(requestKey) ||
    !/^[\w.-]{1,128}$/.test(projectId) ||
    !/^[a-zA-Z0-9_-][\w.-]{0,99}\/[a-zA-Z0-9_-][\w.-]{0,99}$/.test(repo) ||
    !Number.isSafeInteger(pr) ||
    pr < 1 ||
    !/^[a-zA-Z0-9_][\w./-]{0,199}$/.test(baseRef) ||
    baseRef.includes('..') ||
    baseRef
      .split('/')
      .some(
        (part) => !part || part.startsWith('.') || part.endsWith('.') || part.endsWith('.lock'),
      ) ||
    !oid.test(baseOid) ||
    !oid.test(headOid) ||
    baseOid.length !== headOid.length ||
    sensitive(JSON.stringify(target))
  )
    throw Object.assign(
      Error('レビューの依頼キー、登録案件、PR、比較元と固定HEADを確認してください'),
      { status: 400 },
    );
  return { key: digest(requestKey), target };
}

export class ReviewIssue extends Error {
  constructor(message, wait = false) {
    super(message);
    this.wait = wait;
  }
}

// The only model input from Git is the bounded patch, kept in memory. Never check
// out the PR or expose its project configuration, hooks or working tree to Codex.
export async function reviewSnapshot(workspace, target, signal) {
  const { repo, pr, baseRef, baseOid, headOid } = target;
  const git = async (...args) => {
    try {
      const { stdout } = await execute(
        'git',
        [
          '--no-optional-locks',
          '--no-replace-objects',
          '--no-lazy-fetch',
          '-c',
          'core.fsmonitor=false',
          '-c',
          'core.hooksPath=/dev/null',
          ...args,
        ],
        {
          ...localGitOptions(workspace, signal),
          encoding: 'buffer',
          timeout: 5000,
          maxBuffer: 100 * 1024,
        },
      );
      return new TextDecoder('utf-8', { fatal: true }).decode(stdout);
    } catch (error) {
      signal.throwIfAborted();
      if (
        error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ||
        error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA'
      )
        throw new ReviewIssue('差分が100KiBを超えるか、UTF-8で読み取れません');
      throw new ReviewIssue('ローカルのGit資料を確認できません', true);
    }
  };
  const verify = async () => {
    const root = (await git('rev-parse', '--show-toplevel')).trimEnd();
    const origin = (await git('config', '--local', '--get-all', 'remote.origin.url')).trimEnd();
    const expected = ['https://github.com/', 'git@github.com:', 'ssh://git@github.com/'];
    if (
      realpathSync(root) !== realpathSync(workspace) ||
      !expected.some((prefix) => origin === prefix + repo || origin === prefix + repo + '.git')
    )
      throw new ReviewIssue('登録リポジトリとGitの参照元が一致しません');
    const base = 'refs/remotes/origin/' + baseRef;
    const head = 'refs/pull/' + pr + '/head';
    const lines = (
      await git(
        'for-each-ref',
        '--format=%(refname) %(objectname) %(objecttype) %(symref)',
        base,
        head,
      )
    ).split('\n');
    for (const [ref, id] of [
      [base, baseOid],
      [head, headOid],
    ]) {
      const line = lines.find((s) => s.startsWith(ref + ' '));
      if (!line) throw new ReviewIssue('PRまたは比較元のローカル参照を待っています', true);
      if (line !== ref + ' ' + id + ' commit ')
        throw new ReviewIssue('PRの固定HEADまたは比較元が変わりました');
    }
  };
  await verify();
  const mergeBase = (await git('merge-base', '--all', baseOid, headOid)).trim();
  if (!oid.test(mergeBase)) throw new ReviewIssue('共通祖先を一意に確認できません');
  const diff = (...args) =>
    git(
      '--attr-source=' + headOid,
      'diff-tree',
      '-r',
      '--no-commit-id',
      '--no-color',
      '--no-ext-diff',
      '--no-textconv',
      '--no-renames',
      '--ignore-submodules=none',
      ...args,
      mergeBase,
      headOid,
      '--',
    );
  const files = (await diff('--raw', '-z', '--no-abbrev')).split('\0');
  if (files.pop() !== '' || !files.length || files.length % 2)
    throw new ReviewIssue('空または不完全なPR差分です');
  for (let i = 0; i < files.length; i += 2) {
    if (
      !/^:(?:100644|100755|000000) (?:100644|100755|000000) [0-9a-f]+ [0-9a-f]+ [AMD]$/.test(
        files[i],
      ) ||
      /[\x00-\x1f]|(?:^|\/)(?:\.env(?:\.|$)|\.npmrc|\.netrc|\.ssh\/)|\.(?:p12|pem|key|log)$|credential|secret/i.test(
        files[i + 1],
      )
    )
      throw new ReviewIssue('秘密を含む可能性のあるファイルまたは未対応の変更です');
  }
  const patch = await diff('--patch', '--full-index', '--default-prefix', '--unified=4');
  if (
    patch.match(/^diff --git /gm)?.length !== files.length / 2 ||
    /^Binary files |^GIT binary patch|\0/m.test(patch) ||
    sensitive(patch)
  )
    throw new ReviewIssue('機密の疑い、バイナリまたは不完全な差分のため送信しません');
  return { patch, mergeBase, patchHash: digest(patch), verify };
}
