import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { deskArtifact, deskDetail } from '../lib/desk.mjs';
import { artifactButtons, runArtifacts } from '../public/artifacts.js';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64',
);
// Container metadata fixture. Playback/codec support requires a real player.
const mp4 = Buffer.from(
  '000000106674797069736f6d000000000000000866726565000000106d6f6f76000000087472616b000000096d64617400',
  'hex',
);
const guide = 'exports/example/guide.html';
function fixture(t, artifacts = [guide]) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'office-files-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const workspace = join(base, 'one'),
    folder = join(workspace, 'exports/example');
  mkdirSync(folder, { recursive: true });
  const run = {
    id: 'one',
    workspace,
    project: { id: 'project', path: workspace },
    status: 'completed',
    tasks: [{ roleId: 'builder', result: { artifacts } }],
  };
  function save(name, value) {
    writeFileSync(join(folder, name), value);
  }
  function detail() {
    return deskDetail(run, {
      runs: [run],
      busy: () => false,
      state: () => ({ blockedContinuationIds: [] }),
    });
  }
  function open() {
    return deskArtifact(run, null, detail().artifacts[0].id);
  }
  return { base, run, workspace, folder, save, detail, open };
}

test('未完了の旧質問で受付が後から用意した解説を履歴更新なしで開ける', (t) => {
  const { run, detail, workspace, save } = fixture(t);
  run.kind = 'question';
  run.status = 'needs_attention';
  run.tasks = [];
  run.agents = {
    commander: {
      result: {
        artifacts: [],
        content: '**図と動画（受付が仕上げる閲覧先）**\n\n`' + join(workspace, guide) + '`',
      },
    },
  };
  const before = JSON.stringify(run);
  const [entry] = detail().artifacts;
  assert.equal(entry.available, false);
  assert.equal(detail().final, null);
  assert.throws(() => deskArtifact(run, null, entry.id), { status: 404 });
  save(
    'guide.html',
    '<h1>別の教材</h1><video poster="diagram.png"><source src="./clip.mp4"></video><a href="notes.md">メモ</a>',
  );
  save('diagram.png', png);
  save('clip.mp4', mp4);
  save('notes.md', '# 解説');
  const data = deskArtifact(run, null, entry.id);
  assert.equal(data.assets.length, 3);
  assert.equal(data.assets.find((a) => a.video).video, mp4.toString('base64'));
  assert.equal(
    data.assets.find((a) => a.image).image,
    'data:image/png;base64,' + png.toString('base64'),
  );
  assert.equal(data.assets.find((a) => a.text).text, '# 解説');
  assert.equal(JSON.stringify(run), before);
  assert.throws(() => deskArtifact({ ...run, id: 'different' }, null, entry.id), { status: 404 });
  assert.throws(
    () => deskArtifact({ ...run, workspace: join(workspace, 'exports') }, null, entry.id),
    { status: 404 },
  );
  assert.throws(() => deskArtifact(run, null, 'notes.md'), { status: 404 });
});

test('明示登録、旧agents、重複排除と通常のMarkdown・画像・動画の単体表示', (t) => {
  const { save, run, detail } = fixture(t, [
    'exports/example/report.md',
    'exports/example/diagram.png',
  ]);
  save('report.md', '# Done');
  save('diagram.png', png);
  save('demo.mp4', mp4);
  run.agents = {
    commander: { result: { artifacts: ['exports/example/demo.mp4', 'exports/example/report.md'] } },
  };
  const files = detail().artifacts;
  assert.deepEqual(
    files.map((f) => f.label),
    ['report.md', 'diagram.png', 'demo.mp4'],
  );
  const [md, image, video] = files.map((f) => deskArtifact(run, null, f.id));
  assert.equal(md.text, '# Done');
  assert.ok(image.image);
  assert.ok(video.video);
  run.tasks = [];
  assert.equal(detail().artifacts.length, 2);
});

test('通常の本文、依頼、リンク、引用、コードブロック、案件外は許可を増やさない', (t) => {
  const { detail, run, workspace } = fixture(t, []);
  const dest = '**閲覧先**\n`' + guide + '`';
  run.instruction = dest;
  run.tasks[0].result.content = dest;
  for (const content of [
    guide,
    '[閲覧先](' + guide + ')',
    '> ' + dest,
    '```md\n' + dest + '\n```',
    dest.replace(guide, 'notes/other/guide.html'),
    dest.replace(guide, workspace + '-other/' + guide),
  ]) {
    run.agents = { commander: { result: { content } } };
    assert.deepEqual(detail().artifacts, []);
  }
});

test('解説は外部通信・フォーム・埋め込み・秘密・別フォルダ・リンク経由の読み取りを許可しない', (t) => {
  const { folder, base, save, open } = fixture(t);
  save('notes.md', 'allowed');
  save('notes2.md', 'unrelated');
  save('other.png', png);
  save('settings.md', 'not public');
  save('report.txt', 'password=example');
  save('config.json', '{}');
  save('bad.png', 'not png');
  writeFileSync(join(base, 'other.txt'), 'not public');
  symlinkSync(join(base, 'other.txt'), join(folder, 'alias.txt'));
  linkSync(join(base, 'other.txt'), join(folder, 'hard.txt'));
  symlinkSync(base, join(folder, 'linked'));
  writeFileSync(join(base, 'image.png'), png);
  save(
    'guide.html',
    `<style>@import "https://example.invalid/style";</style>
  <iframe src="/api/session"><a href="notes2.md">x</a></iframe>
  <script>window.letter.desk('submit'); fetch('/api/state')</script>
  <form action="file:///outside"><input autofocus onfocus="alert()"></form>
  <img src="linked/image.png"><img src="bad.png" onerror="alert()">
  <video src="//example.invalid/video.mp4"></video>
  <a href="https://example.invalid/">外部</a><a href="notes.md">資料</a>
  ${['other.png', '../other.txt', '%2e%2e/other.txt', 'settings.md', 'report.txt', 'config.json', 'alias.txt', 'hard.txt', '/other.txt', 'javascript:alert(1)'].map((n) => '<a href="' + n + '">file</a>').join('')}`,
  );
  const result = open();
  assert.deepEqual(result.assets, [{ label: 'notes.md', text: 'allowed' }]);
  assert.equal(result.guide.limited, true);
  assert.doesNotMatch(
    JSON.stringify(result),
    /onerror|example\.invalid|alert|file:|\/api\/|letter|iframe|script|form|unrelated|not public/,
  );
});

test('登録後の差し替え、危険な名前・内容、不正形式、容量超過を拒否する', (t) => {
  const { folder, run, save, detail, workspace } = fixture(t, []);
  run.tasks[0].result.artifacts = [
    '../info.md',
    '/info.md',
    'secret.txt',
    '.env.txt',
    'log/output.md',
    'attachments/x.png',
    'config.json',
    'a/./b.png',
    'report%20.md',
    'sources/a.md',
  ];
  assert.deepEqual(detail().artifacts, []);
  for (const [name, content] of [
    ['memo.md', 'api_key = demo'],
    ['bad.txt', Buffer.from([0xff])],
    ['fake.png', '<svg/>'],
    ['bad.mp4', 'text'],
    ['x.html', '<!DOCTYPE a SYSTEM "x"><html/>'],
  ]) {
    save(name, content);
    run.tasks[0].result.artifacts = ['exports/example/' + name];
    assert.throws(() => deskArtifact(run, null, detail().artifacts[0].id), { status: 404 });
  }
  for (const [name, limit] of [
    ['a.txt', 2],
    ['b.png', 5],
    ['c.mp4', 32],
  ]) {
    save(name, '');
    truncateSync(join(folder, name), limit * 1024 * 1024 + 1);
    run.tasks[0].result.artifacts = ['exports/example/' + name];
    const [entry] = detail().artifacts;
    assert.equal(entry.available, false);
    assert.throws(() => deskArtifact(run, null, entry.id), { status: 404 });
  }
  run.tasks[0].result.artifacts = [guide];
  save('guide.html', '<p>OK</p>');
  const [entry] = detail().artifacts;
  rmSync(join(workspace, guide));
  symlinkSync(join(folder, 'memo.md'), join(workspace, guide));
  assert.throws(() => deskArtifact(run, null, entry.id), { status: 404 });
});

test('案件直下のHTMLは登録済みメディアのみ。同梱点数は解説と合わせて30点まで', (t) => {
  const { workspace, run, save, open } = fixture(t, ['page.html']);
  writeFileSync(join(workspace, 'page.html'), '<img src="a.png">');
  writeFileSync(join(workspace, 'a.png'), png);
  assert.equal(open().assets.length, 0);
  run.tasks[0].result.artifacts.push('a.png');
  assert.equal(open().assets.length, 1);
  run.tasks[0].result.artifacts = [guide];
  save(
    'guide.html',
    Array.from({ length: 31 }, (_, n) => {
      save(n + '.png', png);
      return '<img src="' + n + '.png">';
    }).join(''),
  );
  const result = open();
  assert.equal(result.assets.length, 29);
  assert.equal(result.guide.limited, true);
});

test('HTMLと同梱メディアの合計が64MiBを超えると後続の動画は読み込まない', (t) => {
  const { folder, save, open } = fixture(t);
  const size = 32 * 1024 * 1024;
  const header = Buffer.from(mp4);
  header.writeUInt32BE(size - 40, 40);
  for (const name of ['first.mp4', 'next.mp4']) {
    save(name, header);
    truncateSync(join(folder, name), size);
  }
  save('guide.html', '<video src="first.mp4"></video><video src="next.mp4"></video>');
  const { guide, assets } = open();
  assert.deepEqual(
    assets.map((a) => a.label),
    ['first.mp4'],
  );
  assert.ok(guide.limited);
});

test('旧解説の章と選択条件をデータだけに変換し、未知の呼び出しは無効にする', (t) => {
  const { save, open } = fixture(t);
  save('clip.mp4', mp4);
  const html = `<video src="clip.mp4"></video><div class="chapters" data-step="7"></div>
    <select id="level"><option value="a">A</option><option value="b">B</option></select>
    <p id="message"></p><script>const chapters={7:[[0,'開始'],[4.8,'続き']]};
    function show(){const level=byId('level').value,on=level==='b';
    const reason={a:'待機'}[level];byId('message').textContent=reason||(on?'公開':'未公開');}
    byId('demo').onchange=show;show();</script>`;
  save('guide.html', html);
  const { guide } = open();
  assert.deepEqual(guide.root.children[0].chapters, [
    [0, '開始'],
    [4.8, '続き'],
  ]);
  assert.deepEqual(
    guide.cases.map((c) => c.changes[0][2]),
    ['待機', '公開'],
  );
  save('guide.html', html.replace('const level=', "fetch('/api/state');const level="));
  assert.equal(open().guide.cases, undefined);
  assert.equal(open().guide.limited, true);
});

// Minimal DOM doubles exercise Office's handlers, not the browser codec or layout.
function mockDocument(t) {
  const nodes = [];
  function createElement(tag) {
    const node = {
      tag,
      children: [],
      classList: { toggle: () => true },
      append(...s) {
        for (const child of s) if (typeof child === 'object') child.parentElement = this;
        this.children.push(...s);
      },
      closest(selector) {
        assert.equal(selector, '[hidden]');
        for (let el = this; el; el = el.parentElement) if (el.hidden) return el;
        return null;
      },
      prepend(s) {
        this.children.unshift(s);
      },
      get childElementCount() {
        return this.children.length;
      },
      replaceChildren(...s) {
        this.children = s;
      },
      setAttribute(k, v) {
        this[k] = v;
      },
      showModal() {
        this.open = true;
      },
      close() {
        this.open = false;
        this.onclose();
      },
      remove() {
        document.body.children = document.body.children.filter((child) => child !== this);
      },
      pause() {
        this.paused = true;
      },
      async play() {
        this.paused = false;
        this.onplay();
      },
    };
    nodes.push(node);
    return node;
  }
  const old = globalThis.document;
  globalThis.document = Object.assign(new EventTarget(), {
    createElement,
    body: createElement('body'),
    hidden: false,
  });
  t.after(() => {
    if (old) globalThis.document = old;
    else delete globalThis.document;
  });
  return nodes;
}

test('専用ビューで章移動、相互停止、条件切替、画像拡大、閉じた時のBlob解放', async (t) => {
  const { save, open } = fixture(t);
  save('demo.mp4', mp4);
  save('photo.png', png);
  save(
    'guide.html',
    `<video src="demo.mp4" data-chapters='[[4.5,"説明"]]'></video><video src="demo.mp4"></video><img src="photo.png"><select id="mode"><option value="a">A</option><option value="b">B</option></select><p data-show='{"mode":"b"}'>表示</p>`,
  );
  const nodes = mockDocument(t);
  const revoke = t.mock.method(URL, 'revokeObjectURL');
  const box = artifactButtons([{ id: 'one', label: 'guide.html', available: true }], open);
  box.children[1].onclick();
  await setImmediate();
  const [a, b] = nodes.filter((n) => n.tag === 'video');
  assert.ok(a.controls && b.controls && a.src.startsWith('blob:'));
  await b.play();
  nodes.find((n) => n.textContent === '0:04　説明').onclick();
  assert.equal(a.currentTime, 4.5);
  assert.equal(a.paused, false);
  assert.equal(b.paused, true);
  const panel = nodes.find((n) => n.className === 'artifact-guide');
  const note = nodes.find((n) => n.children.includes('表示'));
  assert.equal(note.hidden, true);
  nodes.find((n) => n.tag === 'select').value = 'b';
  panel.onchange();
  assert.equal(note.hidden, false);
  nodes.find((n) => n.className === 'artifact-picture').onclick();
  await setImmediate();
  assert.equal(a.paused, true);
  const zoom = nodes.filter((n) => n.className === 'artifact-picture').at(-1);
  zoom.onclick();
  assert.equal(zoom['aria-label'], '全体を表示');
  const [outer, inner] = nodes.filter((n) => n.tag === 'dialog');
  inner.close();
  await b.play();
  outer.close();
  assert.equal(b.paused, true);
  assert.deepEqual(
    revoke.mock.calls.map((c) => c.arguments[0]),
    [a.src],
  );
});

test('旧質問の詳細と未完成の解説を再読み込みし、非表示時に停止、終了時に解放する', async (t) => {
  const { run, detail, save } = fixture(t, []);
  run.kind = 'question';
  run.status = 'needs_attention';
  run.tasks = [{ roleId: 'commander', result: { content: '## 閲覧先\n`' + guide + '`' } }];
  const before = JSON.stringify(run);
  const nodes = mockDocument(t);
  const revoke = t.mock.method(URL, 'revokeObjectURL');
  const calls = [];
  const box = runArtifacts(run, async (url, method, body) => {
    calls.push([url, method, body]);
    if (calls.length === 1) throw Error('詳細を取得できません');
    if (url === '/api/desk/detail') return detail();
    return deskArtifact(run, null, body.artifactId);
  });
  assert.equal(box.children[0].textContent, '成果ファイルを確認中…');
  await setImmediate();
  assert.equal(box.children[0].textContent, '成果ファイルを再読み込み');
  await box.children[0].onclick();
  const [heading, select] = box.children[0].children;
  assert.equal(heading.textContent, '成果ファイル');
  assert.equal(select.textContent, '解説　guide.html（再確認）');
  select.onclick();
  await setImmediate();
  const [dialog] = document.body.children;
  const [header, body] = dialog.children;
  assert.match(body.children[0].textContent, /資料を開けません/);
  assert.equal(body.children[1].textContent, '再読み込み');
  save('guide.html', '<h1>操作案内</h1><video src="./demo.mp4"></video>');
  save('demo.mp4', mp4);
  body.children[1].onclick();
  assert.equal(body.children[0].textContent, '読み込み中…');
  await setImmediate();
  const runId = run.id;
  const getDetail = ['/api/desk/detail', 'POST', { runId }];
  const getFile = ['/api/desk/artifact', 'POST', { runId, artifactId: detail().artifacts[0].id }];
  assert.deepEqual(calls, [getDetail, getDetail, getFile, getFile]);
  assert.equal(body.children[0].className, 'artifact-guide');
  assert.ok(nodes.some((n) => n.tag === 'h1' && n.children.includes('操作案内')));
  const video = nodes.find((n) => n.tag === 'video');
  assert.match(video.src, /^blob:/);
  await video.play();
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(video.paused, false);
  document.hidden = true;
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(video.paused, true);
  assert.equal(getEventListeners(document, 'visibilitychange').length, 1);
  header.children[1].onclick();
  assert.equal(document.body.childElementCount, 0);
  assert.equal(getEventListeners(document, 'visibilitychange').length, 0);
  assert.deepEqual(
    revoke.mock.calls.map((c) => c.arguments[0]),
    [video.src],
  );
  assert.equal(JSON.stringify(run), before);
});

test('成果の取得中に閉じると、遅れて届いた動画を描画せずBlobも作らない', async (t) => {
  const { run, detail, save, open } = fixture(t, ['exports/example/demo.mp4']);
  save('demo.mp4', mp4);
  const nodes = mockDocument(t);
  const create = t.mock.method(URL, 'createObjectURL');
  const pending = Promise.withResolvers();
  const mutate = t.mock.fn(async (url) =>
    url === '/api/desk/detail' ? detail() : pending.promise,
  );
  const box = runArtifacts(run, mutate);
  await setImmediate();
  const select = box.children[0].children[1];
  assert.equal(select.textContent, '動画　demo.mp4');
  select.onclick();
  assert.equal(mutate.mock.calls[1].arguments[0], '/api/desk/artifact');
  const [dialog] = document.body.children;
  assert.equal(dialog.open, true);
  dialog.close();
  pending.resolve(open());
  await setImmediate();
  assert.equal(document.body.childElementCount, 0);
  assert.equal(getEventListeners(document, 'visibilitychange').length, 0);
  assert.equal(
    nodes.some((n) => n.tag === 'video'),
    false,
  );
  assert.equal(create.mock.callCount(), 0);
});

test('旧質問の「対象外の成果物」は登録しない', (t) => {
  const { run, detail } = fixture(t, []);
  run.kind = 'question';
  run.agents = { commander: { result: { content: '## 対象外の成果物\n`' + guide + '`' } } };
  assert.deepEqual(detail().artifacts, []);
});

test('明示登録があれば旧閲覧先から別の成果を補完しない', (t) => {
  const { run, detail } = fixture(t, ['exports/example/report.md']);
  run.kind = 'question';
  const content = '**図と動画（受付が仕上げる閲覧先）**\n\n`' + guide + '`';
  run.agents = { commander: { result: { content } } };
  assert.deepEqual(
    detail().artifacts.map((a) => a.label),
    ['report.md'],
  );
  run.tasks[0].result.artifacts = ['../outside.md'];
  assert.deepEqual(detail().artifacts, []);
});

test('liの終了タグを省略しても兄弟の項目を保持する', (t) => {
  const { save, open } = fixture(t);
  save('guide.html', '<ul><li>準備<li>実行</ul>');
  function findList(node) {
    return node.tag === 'ul' ? node : node.children?.map(findList).find(Boolean);
  }
  const list = findList(open().guide.root);
  assert.deepEqual(
    list.children.map((item) => [item.tag, ...item.children]),
    [
      ['li', '準備'],
      ['li', '実行'],
    ],
  );
});

for (const [name, sources] of [
  ['大文字のSOURCEとSRCを認識する', '<SOURCE SRC="shown.mp4">'],
  [
    'template内を除外しvideo直下のsourceを採用する',
    '<template><source src="draft.mp4"></template><source src="shown.mp4">',
  ],
]) {
  test(name, (t) => {
    const { save, open } = fixture(t);
    save('guide.html', `<video>${sources}</video>`);
    save('draft.mp4', mp4);
    save('shown.mp4', mp4);
    assert.deepEqual(open().assets, [{ label: 'shown.mp4', video: mp4.toString('base64') }]);
  });
}

const show = `data-show='{"mode":"a"}'`;
for (const [name, html, shouldPause] of [
  ['祖先が隠れると停止', `<section ${show}><video src="demo.mp4"></video></section>`, true],
  ['自身が隠れると停止', `<video ${show} src="demo.mp4"></video>`, true],
  ['表示中は再生を継続', `<section ${show}>説明</section><video src="demo.mp4"></video>`, false],
]) {
  test('動画のdata-show切替で' + name, async (t) => {
    const { save, open } = fixture(t);
    save('demo.mp4', mp4);
    save(
      'guide.html',
      `<main><select id="mode"><option value="a">A</option><option value="b">B</option></select>${html}</main>`,
    );
    const nodes = mockDocument(t);
    artifactButtons(
      [{ id: 'one', label: 'guide.html', available: true }],
      open,
    ).children[1].onclick();
    await setImmediate();
    try {
      const video = nodes.find((n) => n.tag === 'video');
      const select = nodes.find((n) => n.tag === 'select');
      const panel = nodes.find((n) => n.className === 'artifact-guide');
      const target =
        nodes.find((n) => n.tag === 'section') ??
        nodes.find((n) => n.className === 'artifact-player');
      select.value = 'a';
      panel.onchange();
      assert.equal(target.hidden, false);
      await video.play();
      assert.equal(video.paused, false);
      select.value = 'b';
      panel.onchange();
      assert.equal(target.hidden, true);
      assert.equal(video.paused, shouldPause);
    } finally {
      nodes.find((n) => n.tag === 'dialog').close();
    }
  });
}

test('明示登録したMarkdownの一般見出し # Basic Usage を開ける', (t) => {
  const { save, open } = fixture(t, ['exports/example/guide.md']);
  save('guide.md', '# Basic Usage');
  assert.equal(open().text, '# Basic Usage');
});

test('明示登録したMarkdownでもBasic認証情報は拒否する', (t) => {
  const { save, open } = fixture(t, ['exports/example/guide.md']);
  for (const text of [
    'Authorization: Basic ' + Buffer.from('demo:example').toString('base64'),
    '# Basic ' + Buffer.from('a:s').toString('base64'),
    '# Basic Usage\npassword=example',
  ]) {
    save('guide.md', text);
    assert.throws(open, { status: 404 });
  }
});
