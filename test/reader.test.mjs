import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { Readable } from 'node:stream';
import { marked } from 'marked';
import { projectReference, compactTitle } from '../public/reader.js';
import { isSafeExternalUrl } from '../desktop/navigation.cjs';
import { saveAttachments } from '../lib/attachments.mjs';

const parse = (text) => projectReference(marked.lexer(text)[0].tokens[0]);

test('日本語の句読点は本文に残し、URLのクエリや見出しは省略せずに保持する', () => {
  const url = 'https://docs.example.org/items?ref=' + 'a'.repeat(180) + '&page=2#details';
  const bare = parse(url + '。次に進む');
  assert.equal(bare.href, url);
  assert.equal(bare.value, url);
  assert.equal(bare.suffix, '。次に進む');
  assert.equal(bare.name, 'docs.example.org/items');
  const link = parse('[商品一覧](' + url + ')');
  assert.equal(link.name, '商品一覧');
  assert.equal(link.host, 'docs.example.org');
  assert.equal(link.href, url);
  assert.equal(compactTitle('資料を参照 ' + url + '。'), '資料を参照 docs.example.org/items。');
  assert.equal(compactTitle('[商品一覧](' + url + ')を確認'), '商品一覧を確認');
});
test('画像リンク、コード内のパスと外部の図は区別し、パスに開くURLを付けない', () => {
  assert.equal(parse('![構成図](https://img.example.org/diagram)').image, true);
  assert.equal(parse('`https://img.example.org/diagram.jpg?size=2`').image, true);
  assert.equal(parse('![一覧](screen.png)').name, '一覧');
  const path = parse('`docs/画面.webp`');
  assert.equal(path.name, '画面.webp');
  assert.equal(path.href, undefined);
  const file = parse('[該当の実装](/Users/example/src/main.js#L72)');
  assert.equal(file.name, '該当の実装');
  assert.equal(file.href, undefined);
  assert.equal(file.image, false);
  assert.equal(parse('![概要](sandbox:/mnt/data/flow.png)').href, undefined);
  assert.equal(parse('`GET /orders`'), undefined);
});
test('リンクの可否をMac版の外部URL制約と照合する', () => {
  for (const value of [
    'https://site.example/',
    'http://localhost:3000/',
    'http://[::1]:4317/',
    'http://127.0.0.1:4317/',
    'http://site.example/',
    'javascript:alert(1)',
    'data:image/png;base64,AAAA',
    'https://user:password@site.example/',
    'file:///example.png',
    '//example.org/test.png',
    'invalid',
  ]) {
    const item = projectReference({ type: 'link', href: value, text: '資料' });
    assert.equal(!!item?.href, isSafeExternalUrl(value), value);
  }
  assert.equal(parse('[資料](http://example.org/foo)').value, 'http://example.org/foo');
});

test('履歴の詳細・成果・添付は認証が必要で、同じ成果を登録した別の依頼でもIDを共有しない', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'office-reader-'));
  const env = {
    OFFICE_DATA_DIR: dir,
    OFFICE_WORKSPACE_DIR: dir,
    OFFICE_CODEX_BIN: '/usr/bin/false',
    OFFICE_CLAUDE_BIN: '/usr/bin/false',
  };
  const old = { ...process.env };
  Object.assign(process.env, env);
  t.after(() => {
    for (const key of Object.keys(env)) {
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
    }
    rmSync(dir, { recursive: true, force: true });
  });
  let handler;
  t.mock.method(http, 'createServer', (fn) => {
    handler = fn;
    return { listen() {}, on() {} };
  });
  await import('../server.mjs');
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
  const runId = randomUUID(),
    otherId = randomUUID();
  const [image, doc] = saveAttachments(dir, runId, [
    { name: '画面.png', dataBase64: png },
    { name: 'note.txt', dataBase64: 'aGk=' },
  ]);
  mkdirSync(join(dir, 'archive'), { recursive: true });
  const save = (id, attachments) =>
    writeFileSync(
      join(dir, 'archive', id + '.json'),
      JSON.stringify({
        id,
        status: 'completed',
        kind: 'question',
        instruction: '説明',
        workspace: realpathSync(dir),
        project: { path: realpathSync(dir) },
        tasks: [{ roleId: 'commander', result: { artifacts: ['guide.html'] } }],
        attachments,
      }),
    );
  writeFileSync(join(dir, 'guide.html'), '<h1>閲覧</h1>');
  save(runId, [image, doc]);
  save(otherId, []);
  let token;
  async function request(url, body) {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    Object.assign(req, {
      method: body ? 'POST' : 'GET',
      url: '/api/' + url,
      headers: {
        host: '127.0.0.1:' + (process.env.PORT || 4317),
        'content-type': 'application/json',
        'x-office-token': token || '',
      },
    });
    let status, data;
    await handler(req, {
      setHeader() {},
      writeHead(code) {
        status = code;
      },
      end(value) {
        data = JSON.parse(value);
      },
    });
    return { status, data };
  }
  const preview = (id, attachmentId) => request('attachments/preview', { runId: id, attachmentId });
  const read = (runId, artifactId) => request('desk/artifact', { runId, artifactId });
  assert.equal((await preview(runId, image.id)).status, 403);
  assert.equal((await request('desk/detail', { runId })).status, 403);
  assert.equal((await read(runId, 'guide.html')).status, 403);
  token = (await request('session')).data.token;
  const detail = await request('desk/detail', { runId });
  assert.equal(detail.status, 200);
  const artifactId = detail.data.artifacts[0].id;
  const other = await request('desk/detail', { runId: otherId });
  assert.equal(other.status, 200);
  const otherArtifactId = other.data.artifacts[0].id;
  assert.notEqual(artifactId, otherArtifactId);
  const file = await read(runId, artifactId);
  assert.equal(file.status, 200);
  assert.equal(file.data.guide.root.children[0].children[0], '閲覧');
  assert.equal((await read(otherId, otherArtifactId)).status, 200);
  assert.equal((await read(otherId, artifactId)).status, 404);
  assert.equal((await read(runId, otherArtifactId)).status, 404);
  assert.equal((await read(runId, randomUUID())).status, 404);
  assert.equal((await read(runId, 'guide.html')).status, 404);
  assert.deepEqual(detail.data.images, [{ id: image.id, name: '画面.png' }]);
  assert.ok(!JSON.stringify(detail.data).includes(png));
  assert.equal((await preview(runId, image.id)).data.dataUrl, 'data:image/png;base64,' + png);
  assert.equal((await preview(otherId, image.id)).status, 404);
  assert.equal((await preview(runId, doc.id)).status, 404);
  assert.equal((await preview(runId, '../画面.png')).status, 404);
  save(runId, [{ ...image, sha256: 'invalid' }]);
  assert.equal((await preview(runId, image.id)).status, 400);
});
