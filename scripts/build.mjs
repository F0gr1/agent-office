import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { build } from 'esbuild';
// Bundle dependencies locally so the app needs no CDN or new server routes.
await build({
  entryPoints: [new URL('../public/main.js', import.meta.url).pathname],
  outfile: new URL('../public/app.js', import.meta.url).pathname,
  bundle: true,
  format: 'esm',
  target: ['es2022'],
  minify: true,
  legalComments: 'inline',
});

await build({
  entryPoints: [new URL('../public/letter-content.js', import.meta.url).pathname],
  outfile: new URL('../desktop/markdown.bundle.js', import.meta.url).pathname,
  bundle: true,
  format: 'iife',
  globalName: 'OfficeMarkdown',
  target: ['es2022'],
  minify: true,
});
const contentStyles = [
  'artifacts.css',
  'markdown.css',
  'decision.css',
  'appearance.css',
  'chat.css',
]
  .map((file) => readFileSync(new URL('../public/' + file, import.meta.url), 'utf8'))
  .join('\n');
// Keep the original Office styles intact when the developer console is disabled.
const engineer = (css) => `@scope (:root[data-appearance="engineer"]) {\n${css}\n}`;
const letterStyle = readFileSync(new URL('../desktop/console.css', import.meta.url), 'utf8');
writeFileSync(
  new URL('../desktop/markdown.css', import.meta.url),
  [contentStyles, engineer(letterStyle)].join('\n'),
);
const css = [
  'base.css',
  'settings-enhancements.css',
  'experience.css',
  'flow.css',
  'office.css',
  'project-board.css',
  'theme.css',
].map((name) => readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8'));
writeFileSync(
  new URL('../public/styles.css', import.meta.url),
  [
    ...css,
    contentStyles,
    engineer(readFileSync(new URL('../public/console.css', import.meta.url), 'utf8')),
  ].join('\n'),
);
const dist = new URL('../dist/', import.meta.url);
mkdirSync(dist, { recursive: true });
for (const name of ['index.html', 'app.js', 'styles.css', 'theme-init.js'])
  copyFileSync(new URL(`../public/${name}`, import.meta.url), new URL(name, dist));
