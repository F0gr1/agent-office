import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const invalid = {
  error:
    '作業を開始できません。登録済みの案件名または対応するGitHubのリンクを1案件分指定してください。',
};

// A project name, a link or a PR number is context, not permission to start work.
function asksForWork(text) {
  if (/^依頼[：:\s]/u.test(text)) return true;
  const plain = text.replace(/<[^>]*>|https?:\/\/\S+/gi, ' ').trim();
  if (
    /(?:しないで|しなくて|不要|やめて|どれ|どこ|何です|なに|どうな|教えて|ですか|ますか|って何|でしょうか)/u.test(
      plain,
    )
  )
    return false;
  if (
    /[?？]/.test(plain) &&
    !/(?:して|お願い|作って|直して|調べて|見て|まとめて)(?:くれる|もらえる|ほしい)?[?？]$/.test(
      plain,
    )
  )
    return false;
  return (
    /(?:お願い(?:します|いたします)?|して(?:ください|下さい|ほしい|欲しい|くれる|もらえる)?|作って|調べて|まとめて|直して|見て|頼む)(?=$|[\s、。！!？?])/u.test(
      plain,
    ) ||
    /^(?:レビュー|review|RV)(?:\s|$)/i.test(plain) ||
    /(?:のレビュー|を(?:作成|実行|整理|調査|確認|集計|要約|実装|修正|更新))$/.test(plain)
  );
}

function namedProjects(plain, entries) {
  const ids = new Set();
  for (const [name, id] of entries) {
    if (name.includes('/')) continue;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp('(?<![a-z0-9_-])' + escaped + '(?![a-z0-9_-])', 'i').test(plain)) ids.add(id);
  }
  return ids;
}

const prNumber = /(?:\bPR\s*#?\s*|\/pull\/)([1-9]\d{0,9})(?!\d)/i;

export function timesPrAnswer(text, times, notices, conversation = []) {
  // Only handle simple link requests here. Leave new subjects and compound questions to the commander.
  if (!notices.length) return;
  const entries = Object.entries(times.workProjects || {});
  const named = namedProjects(text, entries);
  const number = text.match(prNumber)?.[1];
  const previous = conversation.at(-1);
  if (number) {
    if (named.size > 1) return 'どの案件のPRか教えてください。';
    const alias = entries.find(
      ([name, id]) =>
        named.has(id) && !name.includes('/') && text.toLowerCase().startsWith(name.toLowerCase()),
    );
    const request = alias ? text.slice(alias[0].length).replace(/^\s*の?\s*/, '') : text;
    if (
      !/^PR\s*#?\s*\d+(?:\s*(?:って何|(?:(?:って|は|の)\s*)?(?:どれ|どこ|リンク|URL)(?:ですか|を教えて)?))?[？?。！!\s]*$/i.test(
        request,
      )
    )
      return;
  } else {
    if (
      !/^(?:は[？?]|(?:それの?|その|さっきの)?(?:PRの?)?(?:リンク|URL|どれ|どこ)(?:は|を教えて)?[？?。！!]*)$/i.test(
        text.replace(/\s/g, ''),
      )
    )
      return;
    if (previous) {
      const question = conversation.at(-2);
      if (
        previous.role === 'context' ||
        (previous.role === 'assistant' && question?.role === 'context')
      )
        return 'どのリンクか特定できません。案件名とPR番号を教えてください。';
      if (
        previous.role !== 'assistant' ||
        question?.role !== 'user' ||
        previous.turn !== question.turn
      )
        return;
    } else if (notices.length !== 1) return;
  }
  const choices = new Map();
  for (const row of notices) {
    const n = row.publishedText?.match(prNumber)?.[1];
    if (!n || (number && n !== number)) continue;
    if (!row.projectName) return;
    const project = entries.find(
      ([name]) => name.toLowerCase() === (row.projectAlias ?? row.projectName).toLowerCase(),
    )?.[1];
    if (named.size && !named.has(project)) continue;
    if (!project) return;
    const repos = entries.filter(([name, id]) => id === project && /^[\w.-]+\/[\w.-]+$/.test(name));
    if (repos.length !== 1)
      return 'リポジトリを特定できません。案件名とリポジトリ名を教えてください。';
    const repo = repos[0][0];
    choices.set(
      repo + '/' + n,
      row.projectName +
        ' の PR #' +
        n +
        ' はこちらです。\nhttps://github.com/' +
        repo +
        '/pull/' +
        n,
    );
  }
  // A past link can select among currently authorized public notices, never create a new one.
  if (!number && previous) return [...choices.values()].find((answer) => answer === previous.text);
  if (choices.size === 1) return [...choices.values()][0];
  if (choices.size > 1) return '候補が複数あります。案件名とPR番号を教えてください。';
}

// Keys are locally configured aliases or exact owner/repository pairs. Never accept a path from Slack.
export function timesTarget(text, times, fallbackId) {
  const entries = Object.entries(times?.workProjects ?? {});
  if (!entries.length || !text || /^質問[：:\s]/u.test(text)) return null;
  if (text.length > 19000)
    return { error: '長すぎるため未開始です。依頼を短くして再送してください。' };
  if (!asksForWork(text)) return null;
  const ids = new Set();
  const pulls = new Map();
  for (const [, repo, number] of text.matchAll(
    /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)(?:\/pull\/([1-9]\d{0,9})(?=[/?#|>\s]|$))?(?=[/?#|>\s]|$)/gi,
  )) {
    const entry = entries.find(([name]) => name.toLowerCase() === repo.toLowerCase());
    if (!entry) return invalid;
    ids.add(entry[1]);
    if (number) pulls.set(entry[0] + '/' + number, { repo: entry[0], number });
  }
  // Slack link labels and URL path fragments are not project selectors.
  const plain = text.replace(/<[^>]*>|https?:\/\/\S+/gi, ' ');
  for (const id of namedProjects(plain, entries)) ids.add(id);
  if (ids.size > 1 || pulls.size > 1) return invalid;
  if (!ids.size) {
    if (/github\.com\/|レビュー|\bPR\s*#?\d+|\bRV\b/i.test(text)) return invalid;
    if (
      !/^依頼[：:\s]|(?:作成|実行|整理|調査|確認|集計|要約|実装|修正)(?:を)?(?:して|お願い)|(?:作って|調べて|まとめて)(?:ください|[。！!\s]|$)/u.test(
        text,
      )
    )
      return null;
    ids.add(fallbackId);
  }
  const [projectId] = ids;
  const [pull] = pulls.values();
  const readOnly = Boolean(
    pull || /レビュー|\breview\b|\bRV\b|読み取り専用|変更しないで|編集しないで|[?？]$/i.test(text),
  );
  return { projectId, readOnly, ...(pull ? { pull } : {}) };
}

// Fetch the PR on this Mac. The sandboxed reviewer may have neither network access nor the head locally.
export async function pullAttachments({ repo, number }, run = execute) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^[1-9]\d{0,9}$/.test(number))
    throw Error('PR指定が不正です');
  const gh = async (action, ...args) => {
    const { stdout } = await run(
      'gh',
      ['pr', action, number, '--repo', 'github.com/' + repo, ...args],
      {
        timeout: 20000,
        maxBuffer: 100 * 1024,
        env: { ...process.env, GH_PROMPT_DISABLED: '1' },
      },
    );
    return stdout;
  };
  const meta = await gh(
    'view',
    '--json',
    'title,body,baseRefName,baseRefOid,headRefName,headRefOid',
  );
  const diff = await gh('diff', '--color', 'never');
  const after = JSON.parse(await gh('view', '--json', 'headRefOid,baseRefOid'));
  const before = JSON.parse(meta);
  if (
    !diff.trim() ||
    !after.headRefOid ||
    !after.baseRefOid ||
    after.headRefOid !== before.headRefOid ||
    after.baseRefOid !== before.baseRefOid
  )
    throw Error('PRの差分を確認できません');
  return [meta, diff].map((data, i) => ({
    name: 'PR-' + number + (i ? '-diff.txt' : '.json'),
    dataBase64: Buffer.from(data).toString('base64'),
  }));
}
