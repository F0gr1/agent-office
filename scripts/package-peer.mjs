import { execFileSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { protocol } from '../lib/machine-policy.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const out = join(root, 'outputs');
mkdirSync(out, { recursive: true });
const tmp = mkdtempSync(join(out, '.peer-'));
const name = 'AgentOffice-Peer';
const folder = join(tmp, name);
const installer = `#!/bin/zsh -f
set -eu
umask 077
cd "$(dirname "$0")"
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin"
dest="$HOME/.local/share/agent-office-peer"
if [[ -e "$dest/running" ]]; then
  echo 'ワーカーが処理中です。終了後にもう一度お試しください。'
  exit 1
fi
nodebin=''
for binary in "$(command -v node || true)" "$HOME"/.nvm/versions/node/*/bin/node(NOn); do
  if [[ -x "$binary" ]] && "$binary" -e 'process.exit(Number(process.versions.node.split(".")[0]) < 22 ? 1 : 0)'; then
    nodebin="$binary"
    break
  fi
done
if [[ -z "$nodebin" ]]; then
  echo 'Node.js 22以上が必要です。Node.jsを用意してから再実行してください。'
  exit 1
fi
mkdir -p "$dest/lib" "$dest/scripts"
cp lib/*.mjs "$dest/lib/"
cp scripts/machine-worker.mjs "$dest/scripts/"
cp result.schema.json worker "$dest/"
chmod 700 "$dest/worker"
ln -sfn "$nodebin" "$dest/node"
echo '{"op":"status","version":${protocol}}' | "$dest/worker" | "$nodebin" -e '
  const reply = JSON.parse(require("node:fs").readFileSync(0,"utf8"))
  if (!reply.load?.totalBytes) process.exit(1)
  console.log("導入と計測に成功しました。メモリ " + (reply.load.totalBytes / 2**30).toFixed(1) + " GB")
'
echo 'メインMacのAgent Officeで「負荷の確認のみ」を選び、SSH接続先を設定してください。'
`;
const launcher = `#!/bin/zsh -f
set -eu
umask 077
cd "$HOME/.local/share/agent-office-peer"
export PATH="$(dirname "$(readlink ./node)"):/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"
exec ./node scripts/machine-worker.mjs
`;

try {
  // Always stage from an allowlist, never from local Office data or the full repository.
  for (const file of [
    'lib/machine-load.mjs',
    'lib/machine-policy.mjs',
    'lib/machine-snapshot.mjs',
    'lib/machine-worker.mjs',
    'lib/activity.mjs',
    'lib/codex-runner.mjs',
    'lib/model-selection.mjs',
    'lib/model-selection-input.mjs',
    'lib/review-runner.mjs',
    'lib/review-snapshot.mjs',
    'lib/slack-redaction.mjs',
    'lib/project-roles.mjs',
    'lib/prompts.mjs',
    'scripts/machine-worker.mjs',
    'result.schema.json',
  ])
    cpSync(join(root, file), join(folder, file));
  writeFileSync(join(folder, 'install.command'), installer, { mode: 0o755 });
  writeFileSync(join(folder, 'worker'), launcher, { mode: 0o755 });
  const guide = readFileSync(join(root, 'README.md'), 'utf8').match(
    /^## 2台のMacで負荷を確認[^]*?(?=\n## )/m,
  )?.[0];
  if (!guide) throw Error('導入手順がありません');
  writeFileSync(join(folder, 'README.md'), guide);
  execFileSync('/usr/bin/zip', ['-qrX', name + '.zip', name], { cwd: tmp });
  const zip = join(out, name + '.zip');
  renameSync(join(tmp, name + '.zip'), zip);
  console.log(zip);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
