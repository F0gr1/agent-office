import { artifactButtons } from './artifacts.js';
import { markdown } from './markdown.js';

const imageName = /\.(?:png|jpe?g|webp|gif|svg|avif|heic)$/i;
const basename = (path) => path.split('/').pop();
const shorten = (text, n = 48) => (text.length > n ? text.slice(0, n - 1) + '…' : text);
export const hasReferences = (text) =>
  /!?\[[^\]\n]*\]\(|!\[|https?:\/\/|www\.|\.(?:png|jpe?g|webp|gif|svg|avif|heic)\b/i.test(text);

// Mirror the desktop browser policy. Only the explicit "open" action gets an href.
export function projectReference(token) {
  let value = token.href ?? token.text;
  if (!value || /[\x00-\x1f\x7f\\]/.test(value)) return;
  const bare = token.type === 'link' && token.raw === value;
  const suffix = bare ? value.match(/[。、，）】」』！？].*$/u)?.[0] || '' : '';
  if (suffix) value = value.slice(0, -suffix.length);
  const label = token.href && token.text !== token.href ? token.text : '';
  if (/^https?:\/\/[^\s/]/i.test(value)) {
    if (!token.href && /\s/.test(value)) return;
    if (!URL.canParse(value)) return;
    const url = new URL(value);
    if (url.username || url.password) return;
    const image = token.type === 'image' || imageName.test(url.pathname);
    const open =
      url.protocol === 'https:' || ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    return {
      value,
      suffix,
      image,
      host: url.host,
      href: open ? url.href : null,
      name:
        label ||
        (image && basename(url.pathname)) ||
        url.host + (url.pathname === '/' ? '' : url.pathname),
    };
  }
  if (/^(?!sandbox:\/mnt\/data\/)[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith('//')) return;
  const image = token.type === 'image' || imageName.test(value);
  if (!image && (token.type !== 'link' || !value.includes('/'))) return;
  return { value, suffix, image, name: label || basename(value) || value };
}

export function compactTitle(text) {
  return String(text || '')
    .replace(/!?\[([^\]\n]+)\]\((?:https?:\/\/|\/|\.\.?\/)[^\s)]+\)/gi, '$1')
    .replace(/https?:\/\/[^\s。、）】」』]+/gi, (value) => {
      if (!URL.canParse(value)) return value;
      const url = new URL(value);
      return url.host + (url.pathname === '/' ? '' : shorten(url.pathname, 28));
    });
}

function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
function button(text, click) {
  const node = el('button', text);
  node.type = 'button';
  node.onclick = click;
  return node;
}

function addAddress(card, item) {
  const actions = el('div', '', 'source-actions');
  const url = !!item.host;
  if (item.href) {
    const open = el('a', item.image ? 'ブラウザーで画像を開く ↗' : '開く ↗');
    open.href = item.href;
    open.target = '_blank';
    open.rel = 'noopener noreferrer';
    actions.append(open);
  }
  const address = el('details');
  address.append(el('summary', url ? 'URL全文' : 'パスを表示'), el('bdi', item.value));
  const feedback = el('span');
  feedback.setAttribute('role', 'status');
  actions.append(
    button(url ? 'URLをコピー' : 'パスをコピー', async () => {
      try {
        await navigator.clipboard.writeText(item.value);
        feedback.textContent = 'コピーしました';
      } catch {
        address.open = true;
        feedback.textContent = '下の文字列を選択してコピーしてください';
      }
    }),
    feedback,
  );
  card.append(actions, address);
}

// A path mentioned in prose is not permission to read it. A local file the
// reader selects explicitly can be inspected for this view only.
function localImage(card) {
  const picker = el('input');
  picker.type = 'file';
  picker.accept = 'image/png,image/jpeg,image/webp';
  picker.hidden = true;
  const status = el('p');
  status.setAttribute('role', 'status');
  picker.onchange = () => {
    const file = picker.files[0];
    if (!file) return;
    picker.value = '';
    if (!picker.accept.split(',').includes(file.type) || file.size > 5 * 1024 * 1024) {
      status.textContent = '5MiB以下のPNG・JPEG・WebPを選んでください。';
      return;
    }
    const input = new FileReader();
    const failed = () => {
      status.textContent = 'この画像は表示できません。';
    };
    input.onerror = failed;
    input.onload = async () => {
      const image = el('img');
      image.src = input.result;
      try {
        await image.decode();
        if (card.isConnected) {
          status.textContent = '';
          zoomImage(image, '手元の画像　' + file.name);
        }
      } catch {
        failed();
      }
    };
    input.readAsDataURL(file);
  };
  card
    .querySelector('.source-actions')
    .append(button('手元の画像を選んで表示', () => picker.click()));
  card.append(picker, status);
}

function zoomImage(source, label) {
  const dialog = document.getElementById('board-zoom');
  const pane = el('div', '', 'zoom-pane');
  const image = el('img');
  image.src = source.src;
  image.alt = label;
  const controls = el('header');
  const ratio = el('output');
  function zoom(scale) {
    const width = image.getBoundingClientRect().width;
    const height = image.getBoundingClientRect().height;
    const x = (pane.scrollLeft + pane.clientWidth / 2) / Math.max(width, pane.clientWidth);
    const y = (pane.scrollTop + pane.clientHeight / 2) / Math.max(height, pane.clientHeight);
    if (!scale) image.removeAttribute('style');
    else {
      image.style.maxWidth = image.style.maxHeight = 'none';
      image.style.width = Math.min(image.naturalWidth * 8, Math.max(1, scale)) + 'px';
    }
    pane.scrollLeft = x * pane.scrollWidth - pane.clientWidth / 2;
    pane.scrollTop = y * pane.scrollHeight - pane.clientHeight / 2;
    ratio.textContent = Math.round((image.width / source.naturalWidth) * 100) + '%';
  }
  controls.append(
    el('strong', label),
    button('縮小', () => zoom(image.width / 1.5)),
    ratio,
    button('拡大', () => zoom(image.width * 1.5)),
    button('原寸', () => zoom(image.naturalWidth)),
    button('全体', () => zoom()),
    button('画像を閉じる', () => dialog.close()),
  );
  pane.append(image);
  dialog.replaceChildren(controls, pane);
  dialog.onclose = () => {
    if (!dialog.open) dialog.replaceChildren();
  };
  image.onload = () => zoom();
  dialog.showModal();
}

// One index per selected run. Text from an agent never becomes a file request:
// image bytes come exclusively from the IDs supplied by the detail endpoint.
export function readingTools({ reader, article, runId, detail, mutate }) {
  const toolbar = reader.querySelector('.reader-tools');
  const panel = reader.querySelector('.reader-sources');
  const items = new Map();
  function add(key, entry) {
    if (!items.has(key)) items.set(key, entry);
    const item = items.get(key);
    if (entry.image) item.image = true;
    return item;
  }
  for (const { id, name } of detail.images || [])
    add('attachment:' + id, { name, image: true, origin: '依頼時の添付', attachmentId: id });
  for (const { id, label, available } of detail.artifacts || [])
    if (imageName.test(label))
      add('artifact:' + id, {
        name: label,
        image: true,
        origin: '成果物・現在のファイル',
        artifactId: id,
        available,
      });
  const saved = [...items.values()];

  function reference(token, origin) {
    if (token.type === 'text') {
      if (!/\.(?:png|jpe?g|webp|gif|svg|avif|heic)\b/i.test(token.text)) return;
      const result = document.createDocumentFragment();
      let end = 0;
      for (const match of token.text.matchAll(
        /(?:^|[\s「（(：:])([^\s「（(：:、。]+?\.(?:png|jpe?g|webp|gif|svg|avif|heic))(?=$|[\s」）)、。,])/gi,
      )) {
        const chip = reference({ type: 'codespan', text: match[1] }, origin);
        if (!chip) continue;
        const start = match.index + match[0].length - match[1].length;
        result.append(token.text.slice(end, start), chip);
        end = start + match[1].length;
      }
      if (!end) return;
      result.append(token.text.slice(end));
      return result;
    }
    const entry = projectReference(token);
    if (!entry) return;
    const matching = !entry.host
      ? saved.filter((s) => s.name === entry.value.replace(/^\.\//, ''))
      : [];
    const item =
      matching.length === 1 ? matching[0] : add(entry.href || entry.value, { ...entry, origin });
    const chip = button(shorten(entry.name), () => show(item.image ? 'images' : 'links', item));
    chip.className = 'md-reference reader-chip';
    chip.prepend(el('span', entry.image ? '画像' : entry.host ? '↗' : 'ファイル'));
    chip.title = entry.value;
    const fragment = document.createDocumentFragment();
    fragment.append(chip, entry.suffix);
    return fragment;
  }

  async function thumbnail(target, item) {
    const missing = () =>
      target.replaceChildren(
        el('p', '画像を表示できません。保存先やファイルの状態を確認してください。'),
      );
    if (item.available === false) return missing();
    try {
      const data = item.attachmentId
        ? await mutate('/api/attachments/preview', 'POST', {
            runId,
            attachmentId: item.attachmentId,
          })
        : await mutate('/api/desk/artifact', 'POST', { runId, artifactId: item.artifactId });
      if (!target.isConnected || !reader.open) return;
      const src = data.dataUrl || data.image;
      if (!/^data:image\/(?:png|jpeg|webp);base64,/.test(src)) return missing();
      const img = el('img');
      img.alt = item.name;
      img.src = src;
      await img.decode();
      const preview = button('拡大表示', () => zoomImage(img, item.name));
      preview.prepend(img);
      target.replaceChildren(preview);
    } catch {
      missing();
    }
  }

  let scroll = 0;
  const tabs = new Map();
  const observer = new IntersectionObserver(
    (entries) => {
      for (const { target, isIntersecting } of entries) {
        if (!isIntersecting || !target.isConnected) continue;
        observer.unobserve(target);
        void thumbnail(target, target.item);
      }
    },
    { root: panel },
  );
  function show(page, selected) {
    if (!article.hidden) scroll = article.scrollTop;
    article.hidden = page !== 'body';
    panel.hidden = !article.hidden;
    for (const [name, tab] of tabs) tab.setAttribute('aria-pressed', String(page === name));
    observer.disconnect();
    panel.replaceChildren();
    if (!article.hidden) {
      // Apply only one scroll target after the previously hidden article has
      // its own scroll area again. Restoring the old offset can undo a jump.
      if (!selected) article.scrollTop = scroll;
      else
        requestAnimationFrame(() => {
          if (!selected.isConnected || article.hidden) return;
          selected.tabIndex = -1;
          selected.focus({ preventScroll: true });
          selected.scrollIntoView({ block: 'start', behavior: 'instant' });
        });
      return;
    }
    panel.scrollTop = 0;
    let focus;
    for (const item of items.values()) {
      if (item.image !== (page === 'images')) continue;
      const card = el('section', '', 'source-card');
      card.append(
        el('small', [item.origin, item.host].filter(Boolean).join('　/　')),
        el('h3', item.name),
      );
      if (item.attachmentId || item.artifactId) {
        const box = el('div', '画像を読み込んでいます…', 'source-thumbnail');
        box.item = item;
        card.append(box);
        observer.observe(box);
      } else {
        if (!item.host)
          card.append(
            el(
              'p',
              item.image
                ? 'この記録には画像の参照先だけが残っています。手元の画像は保存・送信せずに表示できます。'
                : 'ファイルの参照先です。パスをコピーして案件内で確認できます。',
            ),
          );
        else if (!item.href) card.append(el('p', '外部のHTTPサイトはコピーのみ利用できます。'));
        else if (item.image)
          card.append(el('p', '外部画像です。ブラウザーで開くと、このサイトに接続します。'));
        addAddress(card, item);
        if (item.image && !item.host) localImage(card);
      }
      panel.append(card);
      if (item === selected) focus = card;
    }
    if (focus) {
      focus.tabIndex = -1;
      focus.focus({ preventScroll: true });
      focus.scrollIntoView({ block: 'start', behavior: 'instant' });
    }
  }

  function finish(answer) {
    const files = artifactButtons(detail.artifacts, (artifactId) =>
      mutate('/api/desk/artifact', 'POST', { runId, artifactId }),
    );
    if (files.childElementCount) article.querySelector('h2')?.after(files);
    const headings = [...answer.querySelectorAll('h2,h3,h4,h5,h6')];
    const images = [...items.values()].filter((item) => item.image).length;
    if (items.size) {
      for (const [page, label, count] of [
        ['body', '本文', 1],
        ['links', 'リンク', items.size - images],
        ['images', '画像', images],
      ]) {
        if (!count) continue;
        const tab = button(page === 'body' ? label : label + ' ' + count, () => show(page));
        tabs.set(page, tab);
        tab.setAttribute('aria-pressed', String(page === 'body'));
        toolbar.append(tab);
      }
    }
    if (headings.length > 1) {
      const jump = el('select');
      jump.setAttribute('aria-label', '解説の目次');
      jump.add(new Option('目次から移動', ''));
      headings.forEach((heading, i) =>
        jump.add(new Option(shorten(heading.textContent, 35), String(i))),
      );
      jump.onchange = () => {
        if (!jump.value) return;
        const heading = headings[Number(jump.value)];
        jump.value = '';
        show('body', heading);
      };
      toolbar.append(jump);
    }
    toolbar.hidden = !toolbar.childElementCount;
  }
  return {
    render: (value, origin) => markdown(value, { reference: (token) => reference(token, origin) }),
    finish,
    dispose: () => observer.disconnect(),
  };
}
