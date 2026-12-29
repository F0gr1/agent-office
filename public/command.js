import { states, swapSummary } from './machines.js';
import { neuralMesh } from './neural.js';

const mib = (bytes) =>
  Number.isSafeInteger(bytes) && bytes >= 0
    ? Math.floor(bytes / 1024 ** 2).toLocaleString('ja-JP') + ' MiB'
    : '—';

// A missing measurement has no gauge. It must never be mistaken for an idle Mac.
export function telemetry(machine, peer = false) {
  const connected = peer ? machine?.state === 'online' : !!machine?.load;
  const load = connected ? machine.load : null;
  const free = load?.availableBytes ?? load?.freeBytes;
  const capacity = load?.totalBytes;
  const valid =
    Number.isFinite(free) &&
    free >= 0 &&
    Number.isFinite(capacity) &&
    capacity > 0 &&
    free <= capacity;
  const cpu = load?.cpuPercent;
  const pressure = { normal: '通常', warning: '注意', critical: '逼迫' }[load?.pressure];
  return {
    connected,
    status: !machine
      ? '未取得'
      : peer
        ? states[machine.state] || '状態不明'
        : connected
          ? '稼働中'
          : '未計測',
    cpu: Number.isFinite(cpu) && cpu >= 0 && cpu <= 100 ? Math.round(cpu) : null,
    memory: valid ? (free / capacity) * 100 : null,
    available: valid ? mib(free) : '—',
    capacity: valid
      ? (capacity / 1024 ** 3).toLocaleString('ja-JP', { maximumFractionDigits: 1 }) + ' GiB'
      : '—',
    swap: mib(load?.swapFreeBytes),
    pressure: pressure || '未取得',
    alert: ['warning', 'critical'].includes(load?.pressure),
  };
}

export function overview(activity, queue, roles = []) {
  if (!activity) return ['オフィス未接続', '稼働状況の取得を待っています'];
  const working = roles.filter((r) => activity.working.has(r.id)).map((r) => r.name);
  const details = [];
  if (activity.running) details.push('依頼 ' + activity.running + '件');
  if (queue?.running) details.push('PRレビュー ' + queue.running + '件');
  if (working.length || details.length) {
    const names =
      working.slice(0, 3).join('、') +
      (working.length > 3 ? ' ほか' + (working.length - 3) + '人' : '');
    return [
      names ? names + 'が作業中' : 'チームが作業中',
      details.length ? details.join(' ／ ') : '担当者が作業を進めています',
    ];
  }
  if (activity.personal) return ['回答待ち', 'あなたへの質問 ' + activity.personal + '件'];
  if (activity.reception) return ['受付の確認待ち', '受付への確認 ' + activity.reception + '件'];
  if (activity.queued || queue?.waiting)
    return [
      '開始待ち',
      [
        activity.queued && '依頼 ' + activity.queued + '件',
        queue?.waiting && 'PRレビュー ' + queue.waiting + '件',
      ]
        .filter(Boolean)
        .join(' ／ '),
    ];
  return ['待機中', '実行中の依頼はありません'];
}

export function networkState(activity, queue) {
  if (!activity) return 'offline';
  if (activity.working.size || activity.running || queue?.running) return 'active';
  return activity.personal || activity.reception ? 'pending' : 'idle';
}

export function memorySummary(machines) {
  const { peer, peerReviewMinimumMiB: minimum, config } = machines || {};
  if (peer?.state !== 'online') return '';
  const free = peer.load?.availableBytes;
  if (
    !Number.isSafeInteger(free) ||
    free < 0 ||
    !Number.isSafeInteger(peer.load.totalBytes) ||
    peer.load.totalBytes <= 0 ||
    free > peer.load.totalBytes
  )
    return '';
  const available = Math.floor(free / 1024 ** 2);
  const head = (config?.peerName || 'サブ') + ' 空き ' + available.toLocaleString('ja-JP') + ' MiB';
  if (!Number.isSafeInteger(minimum) || minimum <= 0 || config?.mode !== 'auto') return head;
  return head + (available < minimum ? '（PR基準まであと' + (minimum - available) + ' MiB）' : '');
}

export function routingSummary({ config, peer } = {}) {
  if (!config) return ['状態未取得', '負荷を確認できていません。'];
  const name = config.peerName || 'サブ';
  if (config.mode === 'off') return ['手元のみ', '新規質問の自動振り分けはオフです。'];
  if (!peer || peer.state !== 'online')
    return ['接続を確認', peer?.error || states[peer?.state] || '最新の接続状態を取得できません。'];
  if (config.mode === 'monitor') return ['監視のみ', name + 'の負荷だけを確認しています。'];
  if (peer.busy) return ['実行中', name + 'が作業中です。'];
  if (peer.error) return ['振り分け不可', peer.error];
  if (!peer.ready) return ['準備待ち', name + 'のCodexとGitの状態を確認してください。'];
  return ['準備完了', '許可された案件の新規質問を、負荷や依頼内容に応じて振り分けます。'];
}

function station(peer = false) {
  const panel = document.createElement('section');
  panel.className = 'instrument';
  // Only static artwork and controls. All names and readings use textContent.
  panel.innerHTML = `
    <div class="machine-id engineer-only">${peer ? '02　/　SSH' : '01　/　LOCAL'}</div>
    <div class="unit-name"><strong></strong><small></small></div>
    <div class="gauge">CPU <b></b><i></i></div>
    <div class="gauge">空きメモリ <b></b><i></i></div>
    <div class="pressure engineer-only">物理メモリ <strong></strong></div>
    <div class="pressure engineer-only">スワップ空き <strong></strong></div>
    <div class="pressure ram-pressure">メモリ圧力 <strong></strong></div>`;
  const meters = panel.querySelectorAll('.gauge');
  function draw(meter, value, label) {
    meter.querySelector('b').textContent = label;
    meter.classList.toggle('unknown', value === null);
    meter.style.setProperty('--level', (value ?? 0) + '%');
  }
  return {
    panel,
    render(name, data) {
      panel.classList.toggle('linked', data.connected);
      panel.classList.toggle('caution', data.alert);
      panel.querySelector('.unit-name strong').textContent = name;
      panel.querySelector('small').textContent = data.status;
      draw(meters[0], data.cpu, data.cpu === null ? '—' : data.cpu + '%');
      draw(meters[1], data.memory, data.available);
      const fields = panel.querySelectorAll('.pressure strong');
      [data.capacity, data.swap, data.pressure].forEach((v, i) => (fields[i].textContent = v));
    },
  };
}

export function needsYourReply(job) {
  return job.kind === 'consultation' && job.progress === 'あなたへの質問';
}

export function questionTargets(activity) {
  return [
    activity?.jobs.find(needsYourReply)?.id,
    activity?.jobs.find((j) => j.kind === 'consultation' && j.progress === '受付への確認依頼')?.id,
  ];
}

function mountInbox(open) {
  const list = document.getElementById('pending-list');
  const count = document.querySelector('#console-inbox small');
  let previous;
  return (activity) => {
    const jobs = activity?.jobs.filter((j) => j.target === 'consultation');
    const key = JSON.stringify(jobs ?? null);
    if (key === previous) return;
    previous = key;
    const focused = list.contains(document.activeElement) && document.activeElement.dataset.id;
    count.textContent = jobs
      ? '要回答 ' + activity.personal + '件 / 全' + jobs.length + '件'
      : '未取得';
    list.replaceChildren();
    if (!jobs?.length) {
      const empty = document.createElement('p');
      empty.textContent = jobs
        ? '確認待ちの質問や報告はありません'
        : '接続後に確認待ちを表示します';
      list.append(empty);
      return;
    }
    for (const job of jobs) {
      const row = document.createElement('button');
      row.type = 'button';
      row.dataset.id = job.id;
      const personal = needsYourReply(job);
      row.classList.toggle('for-you', personal);
      const who = document.createElement('span');
      who.textContent = [job.projectLabel, job.from].filter(Boolean).join('  /  ');
      const tag = document.createElement('b');
      tag.textContent = personal
        ? '要回答'
        : job.kind === 'results'
          ? '報告・返信不要'
          : job.progress;
      const question = document.createElement('strong');
      question.textContent = job.detail || job.requestLabel;
      row.append(tag, who, question);
      row.onclick = () => open('consultation', job.id);
      list.append(row);
      if (job.id === focused) row.focus({ preventScroll: true });
    }
  };
}

export function mountCommand(open) {
  const deck = document.getElementById('command');
  const main = station();
  const peer = station(true);
  const scene = deck.querySelector('.cortex-view');
  scene.before(main.panel);
  scene.after(peer.panel);
  scene.querySelector('.neural-map').innerHTML = neuralMesh();
  const renderInbox = mountInbox(open);
  const counters = deck.querySelectorAll('.unit-counts b');
  const label = deck.querySelector('.unit-link');
  const links = deck.querySelectorAll('.unit-counts button');
  const routing = deck.querySelector('.unit-routing');
  const clock = new Intl.DateTimeFormat('ja-JP', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZone: 'Asia/Tokyo',
  });
  let previous;
  return {
    show(page) {
      if (page === 'office') document.querySelector('.hero').after(deck);
      if (page === 'flow') document.getElementById('flow-map').before(deck);
      deck.hidden = page !== 'office' && page !== 'flow';
    },
    update(machines, activity, queue, roles) {
      renderInbox(activity);
      scene.dataset.state = networkState(activity, queue);
      const local = telemetry(machines?.local);
      const remote = telemetry(machines?.peer, true);
      const config = machines?.config;
      const counts = [
        activity?.running,
        activity?.queued,
        activity?.personal,
        activity?.reception,
        queue?.waiting,
      ];
      const targets = questionTargets(activity);
      const signal = !activity
        ? 'Office 未接続'
        : !config
          ? '負荷未取得'
          : config.mode === 'off'
            ? '手元のみ'
            : !remote.connected
              ? 'SSH 未接続'
              : config.mode === 'monitor'
                ? '負荷を監視中'
                : 'SSH 接続中';
      const at = machines?.local?.at;
      const [headline, subtitle] = overview(activity, queue, roles);
      const free = memorySummary(machines);
      const response = remote.connected ? machines.peer.responseMs : null;
      const swap = remote.connected ? swapSummary(machines.peer.load) : '';
      const [readiness, reason] = routingSummary(machines || {});
      const signature = JSON.stringify([
        at,
        headline,
        subtitle,
        free,
        response,
        swap,
        config?.mode,
        readiness,
        reason,
        machines?.peerReviewMinimumMiB,
        local,
        remote,
        config?.localName,
        config?.peerName,
        signal,
        counts,
        targets,
      ]);
      if (signature === previous) return;
      previous = signature;
      main.render(config?.localName || 'メイン', local);
      peer.render(config?.peerName || 'サブ', remote);
      scene.querySelector('h2').textContent = headline;
      scene.querySelector('p').textContent = subtitle;
      const measured =
        Number.isFinite(Date.parse(at)) && local.connected ? clock.format(new Date(at)) : '—';
      const timing =
        Number.isFinite(response) && response >= 0 ? response.toLocaleString('ja-JP') + ' ms' : '—';
      routing.querySelector('.peer-free').textContent = free;
      routing.querySelector('strong').textContent = readiness;
      routing.querySelector('.unit-reason').textContent = reason;
      const threshold =
        remote.connected && config?.mode === 'auto' && machines?.peerReviewMinimumMiB
          ? 'PRは空きメモリ' +
            machines.peerReviewMinimumMiB +
            ' MiB以上が目安です。開始前に負荷を再確認します。'
          : '';
      routing.querySelector('.unit-sample').textContent = [
        '負荷計測 ' + measured,
        'SSH応答（計測込み） ' + timing,
        swap,
        threshold,
      ]
        .filter(Boolean)
        .join('　');
      routing.classList.toggle(
        'warn',
        config?.mode === 'auto' &&
          (!remote.connected || !machines.peer.ready || Boolean(machines.peer.error)),
      );
      deck.classList.toggle('connected', remote.connected && config?.mode === 'auto');
      label.textContent = signal;
      links.forEach((button, i) => {
        const id = targets[i];
        button.disabled = !id;
        button.onclick = id ? () => open('consultation', id) : null;
      });
      counters.forEach((el, i) => {
        el.textContent = counts[i] == null ? '—' : String(counts[i]).padStart(2, '0');
      });
    },
  };
}
