import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';
import { resultEntries } from './recorded-tasks.mjs';
import { redactSlack } from './slack-connection.mjs';
import { parseGuide } from './guide.mjs';

const digest = (value) => createHash('sha256').update(value).digest('hex');

function sensitive(text) {
  return (
    redactSlack(text) !== text ||
    /-----BEGIN [^-\n]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|sk-|AKIA|ASIA)[\w-]{8,}|:\/\/[^\s/]+:[^\s/]+@|(?:password|passwd|token|api[_-]?key|secret|authorization)["']?\s*[:=]\s*["']?[^\s"']+/i.test(
      text,
    )
  );
}

const MiB = 1024 * 1024;
const images = new Map([
  ['.png', 'png'],
  ['.jpg', 'jpeg'],
  ['.jpeg', 'jpeg'],
  ['.webp', 'webp'],
]);
const documents = new Set(['.md', '.txt', '.json', '.csv', '.html', '.htm']);
const legacyHeadings = new Set([
  '閲覧先',
  '成果物',
  '解説ページ',
  '図と動画（受付が仕上げる閲覧先）',
  '図・動画付きの解説ページ（受付が仕上げる閲覧先）',
]);
const exportFolder = /^(?:outputs?|exports?|artifacts?|deliverables?|成果物)\/[^/]+\//i;
const denied =
  /secret|credential|passwd|password|token|api[-_]?key|private|config|settings|attachment|(?:^|[.\/_-])(?:env|logs?|keys?|auth|cookies?|sessions?|package|node_modules|sources|state|projects|codex-history|id_rsa|id_ed25519|backup|debug|dump|cache)(?:[.\/_-]|$)/i;

function allowed(file) {
  return (
    typeof file === 'string' &&
    file.length <= 500 &&
    !/[\x00-\x1f\x7f\\:%?#]/.test(file) &&
    !denied.test(file) &&
    file.split('/').every((part) => part && !part.startsWith('.') && part.trim() === part)
  );
}

// Older answers identified a planned deliverable under a dedicated heading.
// Do not infer access from inline mentions, Markdown links or quoted examples.
function* destinations(run, content) {
  if (typeof content !== 'string' || !run.workspace || run.project?.path !== run.workspace) return;
  let fence = '',
    heading = false;
  for (const line of content.split(/\r?\n/)) {
    const marker = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence) && line.trim() === marker) fence = '';
      heading = false;
      continue;
    }
    if (fence || !line.trim()) continue;
    const path = heading && line.match(/^`([^`]+)`\s*$/)?.[1];
    if (path) {
      const file = path.startsWith(run.workspace + '/')
        ? path.slice(run.workspace.length + 1)
        : path;
      if (exportFolder.test(file) && /\.(?:html?|png|jpe?g|webp|mp4|md)$/i.test(file)) yield file;
    }
    const title = line.length < 128 && line.match(/^(?:#{1,6}[ \t]+(.+?)|\*\*(.+?)\*\*)\s*$/);
    heading = title && legacyHeadings.has((title[1] || title[2]).replace(/[:：]$/, ''));
  }
}

function artifactFiles(run) {
  const files = new Set();
  const tasks = [
    ...resultEntries(run),
    { roleId: 'commander', result: run.agents?.commander?.result },
  ].filter(({ roleId, result }) => result && ['builder', 'commander'].includes(roleId));
  const declared = tasks.flatMap(({ result }) =>
    Array.isArray(result.artifacts) ? result.artifacts : [],
  );
  // Even a rejected declaration must not grant access to other files via prose.
  if (declared.length) {
    for (const file of declared) if (allowed(file)) files.add(file);
  } else {
    for (const { roleId, result } of tasks) {
      if (roleId !== 'commander') continue;
      for (const file of destinations(run, result.content)) if (allowed(file)) files.add(file);
    }
  }
  return [...files]
    .slice(0, 30)
    .map((file) => ({ id: digest(JSON.stringify([run.id, file])), label: basename(file), file }));
}

function validMedia(ext, b) {
  const ascii = (at, n) => b.toString('latin1', at, at + n);
  if (ext === '.png')
    return (
      b.length >= 45 &&
      ascii(0, 8) === '\x89PNG\r\n\x1a\n' &&
      ascii(12, 4) === 'IHDR' &&
      b.readUInt32BE(16) * b.readUInt32BE(20) > 0 &&
      b.readUInt32BE(16) * b.readUInt32BE(20) <= 64000000 &&
      ascii(b.length - 8, 4) === 'IEND'
    );
  if (ext === '.webp')
    return (
      ascii(0, 4) === 'RIFF' &&
      b.readUInt32LE(4) === b.length - 8 &&
      /^WEBPVP8[ LX]$/.test(ascii(8, 8))
    );
  if (ext !== '.mp4')
    return ascii(0, 3) === '\xff\xd8\xff' && ascii(b.length - 2, 2) === '\xff\xd9';
  if (ascii(4, 4) !== 'ftyp' || !/^(?:iso\w|mp4[12]|avc1|M4V |dash)$/.test(ascii(8, 4)))
    return false;
  let movie = false,
    payload = false,
    boxes = 0;
  for (let i = 0; i < b.length; ) {
    if (++boxes > 10000) return false;
    const length = b.readUInt32BE(i) || b.length - i;
    if (length < 8 || i + length > b.length) return false;
    const type = ascii(i + 4, 4);
    if (type === 'moov' && length >= 16) movie = true;
    if (type === 'mdat' && length > 8) payload = true;
    i += length;
  }
  return movie && payload;
}

function sensitiveDocument(text, ext) {
  if (ext === '.md') {
    // A heading such as "Basic Usage" is prose. Preserve Basic credentials
    // (base64 of user:password) and scan the rest of the heading as usual.
    text = text.replace(
      /^( {0,3}#{1,6}[ \t]+)Basic(?=[ \t]+([a-z]+)(?![\w.\-+/=]))/gim,
      (match, prefix, word) => (Buffer.from(word, 'base64').includes(0x3a) ? match : prefix),
    );
  }
  return sensitive(text);
}

// Open only after checking containment. Re-check the actual descriptor and path
// before and after the bounded read, including intervening directory changes.
function read(run, file, budget) {
  const ext = extname(file).toLowerCase();
  const mime = images.get(ext);
  const limit = mime ? 5 : ext === '.mp4' ? 32 : documents.has(ext) ? 2 : 0;
  if (
    !limit ||
    !allowed(file) ||
    !run.workspace ||
    !isAbsolute(run.workspace) ||
    run.workspace === '/' ||
    (run.project && run.project.path !== run.workspace)
  )
    return;
  let fd;
  try {
    const path = join(run.workspace, file);
    if (realpathSync(run.workspace) !== run.workspace || realpathSync(path) !== path) return;
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    function matches() {
      if (realpathSync(path) !== path) return false;
      const s = statSync(path);
      return (
        s.isFile() &&
        s.nlink === 1 &&
        s.dev === info.dev &&
        s.ino === info.ino &&
        s.size === info.size &&
        s.ctimeMs === info.ctimeMs
      );
    }
    if (!info.isFile() || info.nlink !== 1 || info.size > limit * MiB || !matches()) return;
    if (!budget) return true;
    if (info.size > budget.left || budget.count >= 30) return;
    budget.left -= info.size;
    budget.count++;
    const bytes = Buffer.alloc(info.size);
    if (readSync(fd, bytes) !== info.size || !matches()) return;
    if (mime || ext === '.mp4') {
      if (!validMedia(ext, bytes)) return;
      const encoded = bytes.toString('base64');
      return mime ? { image: 'data:image/' + mime + ';base64,' + encoded } : { video: encoded };
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (text.includes('\0') || sensitiveDocument(text, ext)) return;
    return { text };
  } catch {
    return;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function artifactList(run) {
  return artifactFiles(run).map(({ id, label, file }) => ({
    id,
    label,
    available: !!read(run, file),
  }));
}

export function readArtifact(run, id) {
  const entries = artifactFiles(run);
  const entry = entries.find((item) => item.id === id);
  if (!entry) return;
  const budget = { left: 64 * MiB, count: 0 };
  const data = read(run, entry.file, budget);
  if (!data || !/\.html?$/i.test(entry.file)) return data;
  const assets = [],
    ids = new Map();
  function resource(name, kind) {
    name = name?.replace(/^\.\//, '');
    if (!allowed(name)) return;
    const ext = extname(name).toLowerCase();
    if (
      kind === 'image'
        ? !images.has(ext)
        : kind === 'video'
          ? ext !== '.mp4'
          : !images.has(ext) && !['.mp4', '.md', '.txt'].includes(ext)
    )
      return;
    const file = join(dirname(entry.file), name);
    const declared = entries.some((item) => item.file === file);
    if (ids.has(file)) return ids.get(file);
    // A plain link cannot add media. It can point to an already loaded
    // image/video, a registered file or a sibling document in the export.
    if (
      !declared &&
      (!exportFolder.test(entry.file) ||
        (kind === 'link' && (name.includes('/') || !['.md', '.txt'].includes(ext))))
    )
      return;
    if (ids.size >= 29) return;
    ids.set(file, undefined);
    const value = read(run, file, budget);
    if (!value) return;
    const key = assets.push({ label: name, ...value }) - 1;
    ids.set(file, key);
    return key;
  }
  try {
    return { guide: parseGuide(data.text, resource), assets };
  } catch {
    return;
  }
}
