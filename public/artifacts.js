import { markdown } from './markdown.js';

function element(tag, text, cls) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
function button(label, click) {
  const b = element('button', label);
  b.type = 'button';
  b.onclick = click;
  return b;
}
function title(label) {
  const kind = /\.html?$/i.test(label)
    ? '解説'
    : /\.mp4$/i.test(label)
      ? '動画'
      : /\.(png|jpe?g|webp)$/i.test(label)
        ? '画像'
        : '資料';
  return kind + '　' + label;
}

export function artifactButtons(files, load) {
  const box = element('div', null, 'artifact-files');
  for (const file of files || []) {
    if (file.id === 'preview') continue;
    const b = button(title(file.label) + (file.available ? '' : '（再確認）'), () =>
      openFile(file.label, () => load(file.id)),
    );
    box.append(b);
  }
  if (box.childElementCount) box.prepend(element('strong', '成果ファイル'));
  return box;
}

export function runArtifacts(run, mutate) {
  const box = element('div');
  const show = async () => {
    box.replaceChildren(element('small', '成果ファイルを確認中…'));
    try {
      const runId = run.id;
      const { artifacts } = await mutate('/api/desk/detail', 'POST', { runId });
      box.replaceChildren(
        artifactButtons(artifacts, (artifactId) =>
          mutate('/api/desk/artifact', 'POST', { runId, artifactId }),
        ),
      );
    } catch {
      box.replaceChildren(button('成果ファイルを再読み込み', show));
    }
  };
  void show();
  return box;
}

function openFile(label, load) {
  const dialog = element('dialog', null, 'artifact-view');
  dialog.setAttribute('aria-label', title(label));
  const status = element('p', '読み込み中…');
  status.setAttribute('role', 'status');
  const header = element('div', null, 'artifact-title');
  header.append(
    element('strong', title(label)),
    button('閉じる', () => dialog.close()),
  );
  const body = element('div', null, 'artifact-body');
  body.append(status);
  dialog.append(header, body);
  document.body.append(dialog);
  const urls = new Map();
  const videos = [];
  const stop = (except) =>
    videos.forEach((v) => {
      if (v !== except) v.pause();
    });
  function pauseHidden() {
    if (document.hidden) stop();
  }
  document.addEventListener('visibilitychange', pauseHidden);
  dialog.onkeydown = (e) => e.stopPropagation();
  dialog.onclose = () => {
    document.removeEventListener('visibilitychange', pauseHidden);
    stop();
    for (const url of urls.values()) URL.revokeObjectURL(url);
    dialog.remove();
  };
  dialog.showModal();

  function player(file, poster, chapters) {
    const frame = element('div', null, 'artifact-player');
    const video = element('video');
    videos.push(video);
    video.controls = true;
    video.playsInline = true;
    video.preload = 'metadata';
    video.setAttribute('aria-label', file.label);
    if (poster?.image) video.poster = poster.image;
    video.onplay = () => stop(video);
    video.onerror = () =>
      frame.replaceChildren(
        element('p', 'この動画は再生できません。形式またはデータを確認してください。'),
      );
    if (!urls.has(file)) {
      const bytes = Uint8Array.fromBase64
        ? Uint8Array.fromBase64(file.video)
        : Uint8Array.from(atob(file.video), (c) => c.charCodeAt(0));
      urls.set(file, URL.createObjectURL(new Blob([bytes], { type: 'video/mp4' })));
    }
    video.src = urls.get(file);
    frame.append(video);
    if (chapters?.length) {
      const list = element('div', null, 'artifact-chapters');
      for (const [time, name] of chapters) {
        const stamp = Math.floor(time / 60) + ':' + String(Math.floor(time % 60)).padStart(2, '0');
        list.append(
          button(stamp + '　' + name, () => {
            video.currentTime = time;
            video.play().catch(() => video.focus());
          }),
        );
      }
      video.ontimeupdate = () => {
        const active = chapters.findLastIndex(([time]) => video.currentTime >= time);
        [...list.children].forEach((b, i) => b.setAttribute('aria-current', String(i === active)));
      };
      frame.append(list);
    }
    return frame;
  }
  function picture(file, inline, alt) {
    const img = element('img');
    img.src = file.image;
    img.alt = alt || file.label;
    const control = button('', () => {
      if (inline) return inspect(file);
      const full = img.classList.toggle('artifact-original');
      control.setAttribute('aria-label', full ? '全体を表示' : '原寸で表示');
    });
    control.className = 'artifact-picture';
    control.setAttribute('aria-label', file.label + ' を' + (inline ? '拡大' : '原寸で表示'));
    control.append(img);
    img.onerror = () => control.replaceWith(element('p', '画像を表示できません。'));
    return control;
  }
  function inspect(file) {
    stop();
    openFile(file.label, () => file);
  }
  function guideView(guide, assets) {
    const panel = element('div', null, 'artifact-guide');
    const nodes = new Map(),
      conditions = [];
    const note = element(
      'small',
      '専用表示では外部リンクや元のスクリプトを無効にしています。' +
        (guide.limited ? ' 一部の資料や操作を再現できませんでした。' : ''),
    );
    const files = element('div', null, 'artifact-files');
    for (const file of assets) files.append(button(title(file.label), () => inspect(file)));
    function render(item) {
      if (typeof item === 'string') return item;
      const file = assets[item.asset];
      let node;
      if (item.tag === 'img' || item.tag === 'video') {
        if (!file) node = element('p', (item.label || 'メディア') + ' を表示できません。');
        else if (item.tag === 'img') node = picture(file, true, item.label);
        else node = player(file, assets[item.poster], item.chapters);
      } else {
        if (file) node = button('', () => inspect(file));
        else if (item.jump)
          node = button('', () => nodes.get(item.jump)?.scrollIntoView({ block: 'start' }));
        else node = element(item.tag);
        for (const child of item.children) node.append(render(child));
        if (item.tag === 'option') {
          node.value = item.value;
          node.selected = item.selected;
        }
      }
      if (item.live) node.setAttribute('aria-live', 'polite');
      if (item.id) nodes.set(item.id, node);
      if (item.when) conditions.push([node, item.when]);
      node.hidden = item.hidden;
      return node;
    }
    panel.append(note, files, render(guide.root));
    for (const [id, node] of nodes) {
      if (
        node.tagName === 'SELECT' &&
        !guide.cases &&
        !conditions.some(([, when]) => Object.hasOwn(when, id))
      )
        node.disabled = true;
    }
    function update() {
      const matches = (when) =>
        Object.entries(when).every(([id, value]) => nodes.get(id)?.value === value);
      for (const [node, when] of conditions) node.hidden = !matches(when);
      const row = guide.cases?.find((c) => matches(c.when));
      for (const [id, property, value] of row?.changes || []) {
        const node = nodes.get(id);
        if (!node) continue;
        if (property === 'textContent') node.textContent = value;
        if (property === 'hidden') node.hidden = Boolean(value);
        if (property === 'sample') node.classList.toggle('artifact-sample', value);
      }
      for (const video of videos) {
        if (!video.paused && video.closest('[hidden]')) video.pause();
      }
    }
    panel.onchange = update;
    update();
    return panel;
  }

  async function display() {
    try {
      const data = await load();
      if (!dialog.open) return;
      const file = { label, ...data };
      if (data.guide) body.replaceChildren(guideView(data.guide, data.assets));
      else if (data.video) body.replaceChildren(player(file));
      else if (data.image) body.replaceChildren(picture(file, false));
      else if (typeof data.text === 'string')
        body.replaceChildren(
          /\.md$/i.test(label) ? markdown(data.text) : element('pre', data.text),
        );
      else throw Error();
    } catch {
      status.textContent = '資料を開けません。保存先、形式、容量、権限を確認してください。';
      body.replaceChildren(
        status,
        button('再読み込み', () => {
          body.replaceChildren(status);
          status.textContent = '読み込み中…';
          void display();
        }),
      );
    }
  }
  void display();
}
