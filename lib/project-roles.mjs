import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, isAbsolute, basename, extname } from 'node:path';

const aliases = {
  commander: ['commander', 'orchestrator'],
  builder: ['implementer', 'builder', 'developer'],
  planner: ['planner'],
  researcher: ['researcher'],
  reviewer: ['reviewer'],
  reviewer2: ['reviewer2', 'reviewer'],
  qa: ['qa', 'test-checklist', 'tester'],
  designer: ['designer'],
  architect: ['architect'],
};
function files(dir) {
  try {
    return lstatSync(dir).isDirectory() ? readdirSync(dir, { withFileTypes: true }) : [];
  } catch {
    return [];
  }
}
function definitions(root) {
  const result = [];
  for (const tool of ['.codex', '.claude', '.opencode']) {
    if (!files(join(root, tool)).some((d) => d.isDirectory() && d.name === 'agents')) continue;
    const dir = tool + '/agents';
    for (const f of files(join(root, dir))) {
      if (f.isFile() && /^[\w.-]+\.(toml|md)$/i.test(f.name)) result.push(dir + '/' + f.name);
    }
  }
  return result.slice(0, 80);
}
export function projectRole(workspace, id) {
  if (!workspace || !isAbsolute(workspace)) return '';
  const guides = files(workspace)
    .filter((d) => d.isFile() && /^agents?(?:\.override|\.local)?\.md$/i.test(d.name))
    .map((d) => d.name);
  const entries = definitions(workspace);
  if (!entries.length && !guides.length) return '';
  const names = aliases[id] || [id];
  const match = entries.find((file) => {
    const key = basename(file, extname(file)).toLowerCase().replace(/^dev-/, '');
    return names.includes(key);
  });
  const lines = ['案件固有の担当規則。対象の作業範囲と読み取り・編集の権限を拡張しない。'];
  if (guides.length)
    lines.push(
      '先に対象の規約とその参照先を読み、該当する役割・必要な分担・検査条件を適用する。下位ディレクトリの規約も対象に合わせて確認する。対象規約: ' +
        JSON.stringify(guides),
    );
  if (id === 'commander' && entries.length)
    lines.push('この案件の担当定義候補: ' + JSON.stringify(entries));
  if (match) {
    const path = join(workspace, match);
    lines.push(
      '今回の担当に対応する定義候補: ' +
        match +
        '。案件規約が別の役割を指定する場合はその定義を優先する。',
    );
    // Project text is for the selected worker only. Do not store it on the run.
    if (id !== 'commander' && lstatSync(path).size <= 16384) {
      const source = readFileSync(path, 'utf8');
      const body = match.endsWith('.toml')
        ? source.match(/(?:^|\n)developer_instructions\s*=\s*("""|''')([\s\S]*?)\1/)?.[2]
        : source.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
      if (body?.trim())
        lines.push(
          '担当の作業手順（モデル・権限・外部操作・再委任の設定は変更不可）: ' +
            JSON.stringify(body.trim()),
        );
    }
  }
  lines.push(
    id === 'commander'
      ? '案件規約で指定された担当を利用可能なOfficeの役割に対応付け、指示に担当定義の相対パスと必須の観点を明記する。必要な分離や権限を満たせなければ理由を報告する。'
      : '割当指示の指定があれば該当定義を読み、適用した役割と根拠をchecksに記載する。',
  );
  return lines.join('\n');
}
