export const states = {
  off: 'オフ',
  checking: '確認中',
  online: '接続中',
  offline: '接続できません',
  stale: '情報が古くなっています',
};
const pressures = { normal: '通常', warning: '注意', critical: '逼迫', unknown: '不明' };

function time(at) {
  return at
    ? ' · ' +
        new Date(at).toLocaleString('ja-JP', {
          month: 'numeric',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        })
    : '';
}

function gb(bytes) {
  return Number.isFinite(bytes) ? (bytes / 1024 ** 3).toFixed(1) + ' GB' : '—';
}

export function swapSummary(load) {
  const bytes = load?.swapFreeBytes;
  const free =
    Number.isSafeInteger(bytes) && bytes >= 0
      ? Math.floor(bytes / 1024 ** 2).toLocaleString('ja-JP') + ' MiB'
      : '未計測';
  const pages = load?.swapOutPages;
  const activity = pages === 0 ? 'なし' : pages > 0 ? 'あり' : '未計測';
  return `スワップ空き ${free} · 書き出し ${activity}`;
}

export function metrics(load) {
  if (!load) return '負荷は未取得です';
  const cpu = Number.isFinite(load.cpuPercent) ? Math.round(load.cpuPercent) + '%' : '—';
  const free = load.availableBytes ?? load.freeBytes;
  const memory =
    Number.isFinite(free) && free < 1024 ** 3 ? Math.floor(free / 1024 ** 2) + ' MiB' : gb(free);
  return `メモリ空き ${memory} / ${gb(load.totalBytes)}（圧力 ${pressures[load.pressure]}）\nCPU ${cpu} · ディスク空き ${gb(load.diskFreeBytes)}\n${swapSummary(load)}`;
}

export function mountMachines(mutate, onSnapshot = () => {}) {
  const el = (key) => document.getElementById('machine-' + key);
  const mode = el('mode');
  const target = el('target');
  const project = el('project');
  const path = el('path');
  const fields = el('form').querySelector('fieldset');
  const check = el('check');
  const feedback = el('feedback');
  let saved, timer, pending;
  let dirty = false;

  function syncMode() {
    const auto = mode.value === 'auto';
    el('permission').hidden = !auto;
    project.required = path.required = auto;
    target.required = mode.value !== 'off';
  }

  function setProjects(projects) {
    const selected = dirty ? project.value : saved?.projectId || '';
    project.replaceChildren(
      new Option(
        projects.some((item) => item.available !== false)
          ? 'プロジェクトを選択'
          : '利用可能なプロジェクトがありません',
        '',
      ),
      ...projects
        .filter((item) => item.available !== false)
        .map((item) => new Option(item.label, item.id)),
    );
    project.value = selected;
    if (!project.value) project.value = '';
  }

  function render({ config, local, peer, last }) {
    saved = config;
    const destinations = {
      local: config.localName || 'メイン',
      peer: config.peerName || 'サブ',
      waiting: '待機中',
      unknown: '要確認',
    };
    for (const label of document.querySelectorAll('#machines [data-machine]'))
      label.textContent = destinations[label.dataset.machine];
    if (!dirty) {
      el('local-name').value = destinations.local;
      el('peer-name').value = destinations.peer;
      mode.value = config.mode;
      target.value = config.target || '';
      project.value = config.projectId;
      if (!project.value) project.value = '';
      path.value = config.remotePath || '';
      syncMode();
    }
    const active = mode.querySelector(`option[value="${config.mode}"]`).textContent;
    el('current').textContent = config.mode === 'off' ? active : active + ' · ' + config.target;
    el('local-state').textContent = (local.load ? '稼働中' : '未計測') + time(local.at);
    el('local-load').textContent = metrics(local.load);
    const work =
      peer.state !== 'online' || config.mode === 'monitor'
        ? ''
        : peer.busy
          ? ' · 実行中'
          : peer.error
            ? ' · 振り分け不可'
            : peer.ready
              ? ' · 準備完了'
              : ' · Codex・Gitを確認してください';
    el('peer-state').textContent = states[peer.state] + work + time(peer.at);
    el('peer-load').textContent =
      peer.state === 'off' ? '接続設定から負荷の確認を開始できます。' : metrics(peer.load);
    el('response').textContent =
      peer.state === 'online' && Number.isFinite(peer.responseMs)
        ? '負荷確認の応答時間　' +
          peer.responseMs.toLocaleString('ja-JP') +
          ' ms（SSH接続・計測込み）'
        : '';
    el('peer-error').textContent = peer.error || '';
    el('last').textContent = last
      ? `直近の振り分け　${destinations[last.destination]}${time(last.at)}　${last.reason}`
      : '起動または設定変更後の振り分けはありません。';
    el('error').textContent = '';
  }

  async function request(action, body = {}) {
    if (pending && (pending.action !== 'status' || action === 'status')) return;
    const current = { action };
    pending = current;
    if (action !== 'status') {
      check.disabled = fields.disabled = true;
      feedback.textContent = action === 'config' ? '保存中…' : '保存済みの設定で確認中…';
    }
    try {
      const data = await mutate('/api/machines/' + action, 'POST', body);
      if (pending !== current) return;
      if (action === 'config') dirty = false;
      render(data);
      onSnapshot(data);
      if (action === 'config') feedback.textContent = '設定を保存しました。';
      if (action === 'check')
        feedback.textContent =
          '保存済みの設定で状態を確認しました。' + (dirty ? '未保存の変更があります。' : '');
    } catch (error) {
      if (pending !== current) return;
      if (action === 'status') {
        onSnapshot(null);
        el('response').textContent = '';
        el('peer-state').textContent = '最新の状態は不明です';
        el('peer-load').textContent = '';
        el('error').textContent = '最新の状態を取得できません。' + error.message;
      } else feedback.textContent = error.message;
    } finally {
      if (pending === current) {
        pending = null;
        fields.disabled = !saved;
        check.disabled = false;
      }
    }
  }

  fields.oninput = () => {
    dirty = true;
    feedback.textContent = '未保存の変更があります。';
  };
  mode.onchange = syncMode;
  el('form').onsubmit = (event) => {
    event.preventDefault();
    const auto = mode.value === 'auto';
    void request('config', {
      localName: el('local-name').value.trim(),
      peerName: el('peer-name').value.trim(),
      target: target.value.trim(),
      mode: mode.value,
      projectId: auto ? project.value : '',
      remotePath: auto ? path.value.trim() : '',
    });
  };
  check.onclick = () => void request('check');
  let home = false;
  function poll() {
    clearInterval(timer);
    if (!home || document.hidden) return;
    void request('status');
    timer = setInterval(() => void request('status'), 15000);
  }
  document.addEventListener('visibilitychange', poll);
  return {
    setProjects,
    setVisible(visible) {
      home = visible;
      poll();
    },
  };
}
