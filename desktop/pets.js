'use strict';
// All SVG strings below are local artwork. Names from Office only go into text nodes.
const bridge = window.pets;
const stage = document.querySelector('main');
const menu = document.querySelector('aside');
const bubble = document.querySelector('#bubble');
const review = document.getElementById('review');
const timesReview = document.getElementById('times-review');
timesReview.onclick = () => bridge.open('times');
const dotReview = document.getElementById('dot-review');
const labelHeight = 67;
let needsReview = false;
const card = document.getElementById('review-card');
const counts = document.getElementById('counts');
counts.onclick = () => bridge.open('list');
const ideas = document.getElementById('ideas');
ideas.onclick = () => bridge.open('ideas');
const ongoing = document.getElementById('ongoing');
ongoing.onclick = () => {
  const item = recent?.items?.find((i) => i.status === 'running');
  if (item) bridge.review(item.runId, 'active');
};
let notice;
review.onclick = () => {
  if (notice) bridge.review(notice.id, notice.kind);
};
const dismissed = new Set(JSON.parse(localStorage.getItem('read-notices') || '[]'));
function noticeKey({ id, kind, generation }) {
  return id + ':' + kind + (generation ? ':' + generation : '');
}
let recent;
let engineer = false;
document.getElementById('read').onclick = () => {
  if (!notice) return;
  dismissed.add(noticeKey(notice));
  localStorage.setItem('read-notices', JSON.stringify([...dismissed].slice(-100)));
  alerts(recent);
  layout();
  hit();
};
dotReview.onclick = () => bridge.automation();
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const animals = {
  commander: ['bear', '#d98e53', '#52b199'],
  builder: ['squirrel', '#cf7041', '#669bc2'],
  researcher: ['fox', '#f28a4e', '#659d73'],
  designer: ['bunny', '#fff0db', '#e77783'],
  reviewer: ['owl', '#889bc8', '#fed27b'],
  reviewer2: ['owl', '#c793b2', '#76bba7'],
  planner: ['bear', '#b0c697', '#47827d'],
  architect: ['fox', '#b6a2d0', '#6a7ea0'],
  qa: ['bunny', '#bddfe7', '#5796ac'],
};
const paper =
  '<rect x="37" y="71" width="34" height="22" rx="3" fill="#fff9df"/><path d="M38 73L54 85L70 73" fill="none"/><circle cx="54" cy="83" r="3.5" fill="#f36f59"/>';
const laptop =
  '<path d="M32 71H76L72 93H36Z" fill="#8bb6c9"/><rect x="31" y="92" width="46" height="4" rx="2" fill="#dbeaf1"/><path d="M54 86q-9-6-4-8q2-1 4 1q3-3 5 0q2 3-5 7" fill="white" stroke="none"/>';
const honey =
  '<path d="M42 77Q34 93 46 96H62Q74 93 66 77Z" fill="#df8939"/><rect x="40" y="72" width="28" height="6" rx="3" fill="#a8613d"/><path d="M41 79Q43 75 51 77Q65 75 68 79Q70 86 63 83Q60 82 59 87Q55 94 52 85Q51 81 46 84Q38 85 41 79" fill="#ffcf46"/>';
const cup =
  '<path d="M62 78Q79 75 70 86L63 87M42 76H65Q66 96 54 95Q42 96 42 76" fill="#fff6dd"/><path d="M50 71q-5-3 0-7m8 7q-5-3 0-7" stroke="#faf4e7" fill="none" class="steam"/>';
const lens =
  '<path d="M63 74l-16 18" stroke-width="7"/><circle cx="68" cy="68" r="12" fill="#bcf3f5" fill-opacity=".85" stroke-width="4"/><path d="M62 67q1-5 6-5" stroke="white" fill="none"/>';
const pencil =
  '<path d="M41 92l4-10 31-23 6 8-31 23Z" fill="#ffb769"/><path d="M46 82l5 8M71 63l6 8M43 89l2 2"/>';
const report =
  '<g transform="rotate(9 55 83)"><rect x="42" y="66" width="26" height="30" rx="3" fill="#fff9e7"/><path d="M48 73h14M48 78h10" stroke="#b99980"/><path d="M49 86l4 4 8-8" fill="none" stroke-width="3" stroke="#41967e"/></g>';
function portrait(id) {
  const [animal, fur, cloth] = animals[id] || ['bear', '#dbb889', '#8ebf92'];
  const owl = animal === 'owl',
    fox = animal === 'fox',
    bunny = animal === 'bunny',
    squirrel = animal === 'squirrel';
  const ear = bunny
    ? '<path d="M26 40Q12 3 27 3Q38 3 40 34" /><path d="M29 30L26 13" stroke="#efac9c" stroke-width="6"/>'
    : fox || owl
      ? '<path d="M18 47Q11 26 16 18Q23 16 41 31"/><path d="M22 36L20 25L31 32" fill="#ffdbb8" stroke="none"/>'
      : '<circle cx="27" cy="34" r="12"/><circle cx="27" cy="34" r="6.5" fill="#824a3e" stroke="none"/>';
  const tool =
    id === 'builder'
      ? laptop
      : id === 'designer'
        ? pencil
        : id === 'researcher'
          ? lens
          : owl || id === 'qa'
            ? report
            : paper;
  const tail = squirrel
    ? '<path d="M73 88C108 99 116 41 92 46Q73 49 83 69Q91 80 73 79Z"/><path d="M86 85Q104 73 95 57" fill="none" stroke="#ffd797" stroke-width="5"/>'
    : fox
      ? '<path d="M75 92Q109 97 103 57Q76 69 75 92"/><path d="M89 67L103 57L102 75L96 71L93 74" stroke="none" fill="#fff1d2"/>'
      : '';
  return `<svg viewBox="0 0 110 108" aria-hidden="true" fill="${fur}" stroke="#50362f" stroke-width="2.6" stroke-linejoin="round" stroke-linecap="round">
  <ellipse cx="55" cy="101" rx="33" ry="5" fill="#261421" opacity=".18" stroke="none"/>
  <g class="float"><g class="tail">${tail}</g>
  <ellipse class="foot" cx="38" cy="95" rx="11" ry="7"/><ellipse class="foot back" cx="71" cy="95" rx="11" ry="7"/>
  <rect x="28" y="52" width="54" height="45" rx="21" fill="${cloth}"/>
  ${id === 'researcher' ? '<rect x="18" y="61" width="20" height="30" rx="7" fill="#a47142"/><path d="M19 72h10"/>' : ''}
  <g class="head">${ear}<g transform="translate(108 0) scale(-1 1)">${ear}</g>
  <path d="M17 54C17 36 32 25 54 25S91 36 91 54Q94 76 54 76Q14 76 17 54Z"/>
  <path d="M27 43Q30 35 43 33" stroke="#fffbef" opacity=".5" stroke-width="4" fill="none"/>
  ${fox || owl ? '<path d="M21 52Q28 34 54 50Q80 34 87 52Q91 72 54 73Q17 72 21 52" fill="#fff1d9" stroke="none"/>' : '<ellipse cx="54" cy="61" rx="15" ry="11" fill="#fff0d1" stroke="none"/>'}
  <g fill="#f1897e" stroke="none" opacity=".8"><ellipse cx="30" cy="61" rx="6" ry="3.6"/><ellipse cx="78" cy="61" rx="6" ry="3.6"/></g>
  <g class="gaze"><g class="eyes" fill="#392d32" stroke="none">${[38, 70].map((x) => `<ellipse cx="${x}" cy="53" rx="4" ry="5.4"/><circle cx="${x - 1}" cy="51" r="1.45" fill="white"/>`).join('')}</g></g>
  <path class="closed" d="M33 54q5 5 10 0M65 54q5 5 10 0" fill="none"/>
  ${owl ? '<path d="M49 58l5 7 5-7q-5-4-10 0" fill="#ffbd5a"/><g fill="none"><circle cx="38" cy="53" r="13"/><circle cx="70" cy="53" r="13"/><path d="M51 53h6"/></g>' : '<path d="M50 57Q54 55 58 57Q54 63 50 57" fill="#53342b"/><path d="M54 60q-3 7-7 2m7-2q3 7 7 2" fill="none" stroke-width="1.8"/>'}
  ${id === 'commander' ? '<g transform="rotate(-9 55 23)"><path d="M42 28L38 13L49 19L55 8L61 19L72 12L68 28Q55 25 42 28" fill="#ffca55"/><path d="M55 17l3 4-3 3-3-3" stroke="none" fill="#fff6bb"/></g>' : bunny ? '<path d="M71 33Q50 13 58 38Q60 46 72 37Q90 49 87 31Q86 23 71 33" fill="' + cloth + '"/><circle cx="72" cy="35" r="4" fill="#ffd074"/>' : squirrel ? '<path d="M31 35Q34 12 59 20Q76 22 78 35Q56 30 31 35" fill="' + cloth + '"/><path d="M29 35Q54 29 80 35" fill="none" stroke-width="5"/>' : ''}
  </g>
  <g class="prop rest">${id === 'commander' ? honey : cup}</g>
  <g class="prop job">${tool}</g><g class="prop break">${cup}</g>
  <ellipse class="paw" cx="34" cy="83" rx="7" ry="8"/><ellipse class="paw back" cx="74" cy="83" rx="7" ry="8"/>
  </g></svg>`;
}
// Original art in the same 100px frame as the Office residents. Only the SVG swaps.
const terminalBot = `<svg class="terminal-bot" viewBox="0 0 100 100" aria-hidden="true" fill="none" stroke-linejoin="round" stroke-linecap="round">
  <ellipse cx="50" cy="94" rx="35" ry="4" fill="#07131b" opacity=".38"/>
  <g stroke="#08141b" stroke-width="2.5">
    <g class="foot"><path d="M31 76h14v15H23v-5l5-5h3z" fill="#627788"/><path d="M25 88h18" stroke="#acbfca" stroke-width="2"/></g>
    <g class="foot back"><path d="M69 76H55v15h22v-5l-5-5h-3z" fill="#627788"/><path d="M57 88h18" stroke="#acbfca" stroke-width="2"/></g>
    <g class="float">
      <path d="M26 54h48v22l-8 7H34l-8-7z" fill="#384953"/>
      <path d="M33 61h34v15H33z" fill="#101921" stroke="#7f99a5" stroke-width="1.4"/>
      <path d="m39 66 4 3-4 3m8 0h5m6-5v4m4-4v4" stroke="var(--accent)" stroke-width="2"/>
      <g class="paw"><rect x="15" y="59" width="13" height="19" rx="5" fill="#8ba2ae"/><path d="M19 66h5" stroke="var(--accent)"/></g>
      <g class="paw back"><rect x="72" y="59" width="13" height="19" rx="5" fill="#8ba2ae"/><path d="M76 66h5" stroke="var(--accent)"/></g>
      <g class="head">
        <path d="M34 22 29 10" stroke-width="5"/><path d="M34 22 29 10" stroke="#a4b4bc" stroke-width="2"/>
        <circle cx="28" cy="9" r="4.5" fill="var(--lamp)"/>
        <rect x="7" y="30" width="86" height="22" rx="6" fill="#516470"/>
        <path d="M11 37v8m78-8v8" stroke="var(--accent)" stroke-width="3"/>
        <path d="M16 25 24 17H76L84 25V54L76 62H24L16 54Z" fill="#869ea9"/>
        <path d="M18 27 25 20H75l7 7" stroke="#e4efec" stroke-width="2"/>
        <path d="M23 56h54l-4 4H27z" fill="#3c5262" stroke="none"/>
        <path d="M41 18h18l-3 5H44Z" fill="var(--accent)" stroke-width="1"/>
        <rect x="21" y="25" width="58" height="31" rx="9" fill="#0b1720" stroke="#283a41" stroke-width="3"/>
        <path d="M26 37v-4q0-4 5-4h20" stroke="#36585d" stroke-width="1.5"/>
        <g class="gaze" stroke="var(--accent)" stroke-width="4.4">
          <path class="eyes" d="M38 36v7m24-7v7"/>
          <path class="closed" d="M35 42h6m18 0h6" stroke-width="2"/>
          <path d="M46 45q4 4 8 0" stroke-width="2"/>
        </g>
        <path d="M28 46h3m38 0h3" stroke="#ffab69" stroke-width="2"/>
      </g>
    </g>
  </g>
</svg>`;
const residents = new Map();
const lead = 'commander';
const size = 100;
const clamp = (n, max) => Math.max(0, Math.min(n, max));
let roster = [],
  run = null,
  office = null,
  online = true,
  exploring = false,
  drag = null,
  target = null,
  speaking = null,
  timer,
  capture = false,
  pointer = null;
let team = localStorage.getItem('team') === 'all';
let positions = {};
try {
  positions = JSON.parse(localStorage.getItem('places') || '{}') || {};
} catch {}
const working = () => online && ['queued', 'running'].includes(run?.status);
const active = () =>
  exploring
    ? ['researcher']
    : working()
      ? run.tasks.filter((t) => ['working', 'running'].includes(t.status)).map((t) => t.roleId)
      : [];
const floor = () => innerHeight - size;
function save() {
  localStorage.setItem('places', JSON.stringify(positions));
}
function position(el, x, y) {
  el.style.left = clamp(x, innerWidth - el.offsetWidth) + 'px';
  el.style.top =
    clamp(
      el.classList.contains('pet') ? Math.max(labelHeight, y) : y,
      innerHeight - el.offsetHeight,
    ) + 'px';
}
function say(id, msg, timeout = 3000) {
  const p = residents.get(id);
  if (!p || !menu.hidden) return;
  speaking = id;
  clearTimeout(timer);
  bubble.hidden = false;
  bubble.textContent = msg;
  const x = p.el.offsetLeft + size / 2;
  const y = p.el.offsetTop;
  const below = y < bubble.offsetHeight + labelHeight + 8;
  bubble.classList.toggle('below', below);
  position(
    bubble,
    x - bubble.offsetWidth / 2,
    below ? y + size + 2 : y - bubble.offsetHeight - labelHeight - 2,
  );
  bubble.style.setProperty(
    '--tip',
    clamp(x - bubble.offsetLeft - 4, bubble.offsetWidth - 12) + 'px',
  );
  timer = setTimeout(() => {
    bubble.hidden = true;
    speaking = null;
  }, timeout);
}
function setCapture(value) {
  if (capture !== value) {
    capture = value;
    bridge.capture(value);
  }
}
function hit() {
  if (drag && !document.hidden) {
    setCapture(true);
    return;
  }
  if (!pointer || document.hidden) {
    setCapture(false);
    return;
  }
  const { x, y } = pointer;
  const node = document.elementFromPoint(x, y);
  const pet = node?.closest('.pet');
  // Ignore the transparent corners of the rectangular sprite.
  const bounds = pet?.getBoundingClientRect();
  const over = pet && Math.hypot(x - bounds.left - 50, y - bounds.top - 57) < 46;
  if (!menu.hidden && !node?.closest('aside') && !over && !dismiss) {
    dismiss = setTimeout(() => {
      dismiss = null;
      menu.hidden = true;
      hit();
    }, 650);
  }
  setCapture(Boolean(over || node?.closest('aside, #alerts button, .mail')));
}
function stop(p) {
  const { left, top } = p.el.getBoundingClientRect();
  p.motion?.cancel();
  p.motion = null;
  p.el.classList.remove('walk');
  position(p.el, left, top);
}
function travel(p, x, y, fall = false) {
  const initialX = p.el.getBoundingClientRect().left;
  stop(p);
  const dx = initialX - x,
    dy = p.el.offsetTop - y;
  position(p.el, x, y);
  if (reduced.matches || Math.hypot(dx, dy) < 2) return;
  p.el.classList.toggle('walk', !fall);
  const anim = p.el.animate(
    [{ transform: 'translate(' + dx + 'px,' + dy + 'px)' }, { transform: 'none' }],
    {
      duration: fall
        ? Math.min(900, Math.sqrt(Math.abs(dy)) * 34)
        : Math.min(1350, Math.abs(dx) * 5 + 250),
      easing: fall ? 'cubic-bezier(.42,0,.96,.68)' : 'ease-in-out',
    },
  );
  p.motion = anim;
  const follow = () => {
    if (p.motion === anim) {
      hit();
      requestAnimationFrame(follow);
    }
  };
  requestAnimationFrame(follow);
  anim.onfinish = () => {
    if (p.motion === anim) {
      p.motion = null;
      p.el.classList.remove('walk');
      hit();
    }
  };
}
function landing(p) {
  const x = p.el.offsetLeft + 50;
  return office && office.y >= size + labelHeight && x > office.x && x < office.x + office.width
    ? office.y - size
    : floor();
}
function move(data) {
  if (data.pointer) pointer = data.pointer;
  if (Object.hasOwn(data, 'office')) {
    office = data.office;
    for (const p of residents.values()) {
      if (p.perched && p !== drag?.p && landing(p) !== p.el.offsetTop) {
        p.perched = false;
        positions[p.id] = [p.el.offsetLeft, floor()];
        save();
        travel(p, p.el.offsetLeft, floor(), true);
      }
    }
  }
  if (pointer && !reduced.matches) {
    for (const { el } of residents.values()) {
      const x = pointer.x - el.offsetLeft - 50,
        y = pointer.y - el.offsetTop - 53;
      const d = Math.max(100, Math.hypot(x, y));
      el.style.setProperty('--gx', Math.round((x / d) * 2) + 'px');
      el.style.setProperty('--gy', Math.round((y / d) * 1.5) + 'px');
    }
  }
  hit();
}
const actions = {
  commander: '指揮中',
  builder: '実装中',
  researcher: '調査中',
  planner: '仕様整理中',
  architect: '設計中',
  designer: 'デザイン中',
  qa: 'テスト中',
  reviewer: 'レビュー中',
  reviewer2: 'レビュー中',
};
function status(p) {
  if (!online) return '接続確認中';
  if (recent?.mode === 'counts') return '件数のみ';
  const work = recent?.items?.filter((item) => item.roleId === p.id);
  if (work?.length) return work[0].workLabel + (work.length > 1 ? ' +' + (work.length - 1) : '');
  if (exploring && p.id === 'researcher') return '探検中';
  if (p.id === lead && notice?.kind === 'consultation')
    return notice.progress === 'あなたへの質問'
      ? 'お返事待ち'
      : notice.progress === '受付への確認依頼'
        ? '受付に相談'
        : '相談あり';
  if (p.id === lead && needsReview)
    return recent?.notices?.find((n) => n.id === run?.id)?.progress || '作業停止';
  if (run?.status === 'queued' && p.id === lead) return '開始待ち';
  if (p.id === lead && run?.parallelCount > 1) return run.parallelCount + '件進行中';
  if (active().includes(p.id)) return actions[p.id] || '作業中';
  if (working() && p.id === lead) return '進捗確認中';
  if (working() && run.tasks.some((t) => t.roleId === p.id && t.status === 'done'))
    return '担当分完了';
  if (working() && run.agents?.[p.id]?.assigned) return '出番待ち';
  return '待機中';
}
let previousCounts;
function renderCounts({ counts: c, memory: m, mode }) {
  const signature = JSON.stringify([online, engineer, mode, c, m]);
  if (signature === previousCounts) return;
  previousCounts = signature;
  counts.hidden = !online || !c;
  if (counts.hidden) {
    counts.textContent = '';
    return;
  }
  const pairs = c.questions
    ? [
        ['あなたへ', c.questions.personal],
        ['受付へ', c.questions.reception],
      ]
    : [['相談', c.waiting]];
  const other = c.questions && c.waiting - c.questions.personal - c.questions.reception;
  if (other > 0) pairs.push(['他の相談', other]);
  pairs.push(['進行中', c.active], ['成果', c.results]);
  const warning = c.storagePending ? '容量不足で保存待ち · 空きを確保してください' : '';
  const memory = m
    ? 'Mac 約 ' +
      m.used.toFixed(1) +
      ' / ' +
      m.total.toFixed(1) +
      ' GiB' +
      (m.office == null ? '' : '   ·   Office ' + m.office + ' MiB')
    : '';
  counts.title = warning
    ? 'Officeを開いたまま空き容量を確保すると、自動で保存を再試行します。'
    : '履歴と質問を開く';
  if (m)
    counts.title +=
      '\nMac は総量から空きを引いた目安（キャッシュ含む）。メモリ圧迫度とは異なります。\nOffice は Electron プロセスの常駐量の合計。共有分は重複し、別プロセスの Codex などは含みません。';
  if (!engineer) {
    counts.textContent = [warning, pairs.map((pair) => pair.join(' ')).join(' · '), memory]
      .filter(Boolean)
      .join('\n');
    return;
  }
  const heading = document.createElement('span');
  heading.className = 'desk-heading';
  heading.textContent =
    mode === 'counts' ? 'AGENT OFFICE  /  件数のみ' : 'AGENT OFFICE  /  作業状況';
  const summary = document.createElement('span');
  summary.className = 'desk-summary';
  for (const [name, value] of pairs) {
    const stat = document.createElement('span');
    const number = document.createElement('b');
    number.textContent = String(value).padStart(2, '0');
    stat.append(name, number);
    if (value > 0 && name === 'あなたへ') stat.className = 'personal';
    summary.append(stat);
  }
  counts.replaceChildren(heading, summary);
  if (warning) {
    const alert = document.createElement('strong');
    alert.textContent = warning;
    counts.prepend(alert);
  }
  if (m) {
    const meter = document.createElement('span');
    meter.className = 'desk-memory';
    meter.textContent = memory;
    if (m.total > 0) meter.style.setProperty('--usage', clamp((100 * m.used) / m.total, 100) + '%');
    counts.append(meter);
  }
}
function alerts(data) {
  recent = data;
  timesReview.hidden = !online || !data.counts?.times;
  if (!timesReview.hidden) timesReview.textContent = 'Slack投稿の確認　' + data.counts.times + '件';
  ideas.hidden = !online || !data.counts?.proposals;
  if (!ideas.hidden) ideas.textContent = 'モカの提案　' + data.counts.proposals + '件';
  renderCounts(data);
  const live = data.items?.find((i) => i.status === 'running');
  ongoing.hidden = !online || !live || data.mode !== 'work';
  if (!ongoing.hidden) {
    const name = data.roster?.find((r) => r.id === live.roleId)?.name || '担当';
    ongoing.textContent =
      live.projectLabel +
      ' · ' +
      live.requestLabel +
      ' #' +
      live.runId.slice(0, 6) +
      '　' +
      (live.progress === '担当が作業中' ? name + ' · ' + live.workLabel : live.progress);
  }
  // On first use, skip older history. New alerts stay until dismissed or resolved.
  const all = data.notices || [];
  let since = localStorage.getItem('notices-since');
  if (online && !since) {
    since = String(data.since || all.find((n) => n.id === run?.id)?.at || Date.now());
    localStorage.setItem('notices-since', since);
  }
  needsReview =
    online &&
    Boolean(
      ['needs_attention', 'failed'].includes(run?.status) ||
        all.some((n) => n.id === run?.id && n.kind === 'consultation'),
    );
  const pending = all.filter(
    (n) =>
      (n.kind === 'consultation' ||
        n.at >= Number(since) ||
        (n.kind !== 'results' && n.at >= new Date().setHours(0, 0, 0, 0))) &&
      !dismissed.has(noticeKey(n)),
  );
  notice = pending.find((n) => n.kind !== 'results') || pending[0];
  if (run?.status === 'needs_attention' && all.some((n) => n.id === run.id && n.kind === 'results'))
    needsReview = false;
  card.hidden = !online || !notice;
  if (!card.hidden) {
    const titles = {
      consultation: '回答待ち · 相談を開く',
      failed: '作業停止を確認',
      results: '成果を確認',
      attention: '確認が必要です',
    };
    const prompt =
      (notice.hint
        ? notice.from +
          ' · ' +
          notice.projectLabel +
          ' · ' +
          notice.requestLabel +
          ' #' +
          notice.id.slice(0, 6) +
          '\n' +
          notice.hint +
          '\n' +
          new Date(notice.at).toLocaleDateString('ja-JP', { month: 'numeric', day: 'numeric' }) +
          '　' +
          (notice.kind === 'results'
            ? '報告を読む'
            : notice.progress === 'あなたへの質問'
              ? 'あなたへ · 質問に答える'
              : notice.progress === '受付への確認依頼'
                ? '受付へ · 確認内容を見る'
                : '状況を見る')
        : notice.progress
          ? notice.projectLabel +
            ' · ' +
            notice.requestLabel +
            ' #' +
            notice.id.slice(0, 6) +
            '\n' +
            new Date(notice.at).toLocaleDateString('ja-JP', { month: 'numeric', day: 'numeric' }) +
            '　' +
            notice.progress
          : titles[notice.kind]) +
      (pending.length > 1 ? '（ほか' + (pending.length - 1) + '件）' : '');
    if (review.textContent !== prompt) review.textContent = prompt;
    card.classList.toggle('success', notice.kind === 'results');
  }
  const dotMessage = 'Dotの本人確認  ' + data.confirmations + '件';
  dotReview.hidden = !online || !(data.confirmations > 0);
  if (!dotReview.hidden && dotReview.textContent !== dotMessage) dotReview.textContent = dotMessage;
}
function showMenu(p) {
  stop(p);
  target = p;
  clearTimeout(dismiss);
  dismiss = null;
  bubble.hidden = true;
  menu.hidden = false;
  menu.querySelector('strong').textContent = p.name + ' · ' + p.title;
  menu.querySelector('small').textContent = status(p);
  menu.querySelector('[data-action=team]').textContent = team
    ? '仕事中の仲間だけ表示'
    : 'みんなを呼ぶ';
  const y = p.el.offsetTop;
  position(
    menu,
    p.el.offsetLeft - 46,
    y >= menu.offsetHeight + labelHeight ? y - menu.offsetHeight - labelHeight : y + size,
  );
  clearTimeout(p.click);
  p.double = false;
  setCapture(true);
}
let dismiss;
menu.onpointerenter = () => {
  clearTimeout(dismiss);
  dismiss = null;
};
menu.onclick = (e) => {
  const action = e.target.dataset.action;
  if (!action) return;
  menu.hidden = true;
  if (action === 'team') {
    team = !team;
    localStorage.setItem('team', team ? 'all' : 'auto');
    layout();
  } else if (action === 'reset') {
    positions = {};
    save();
    for (const p of residents.values()) {
      stop(p);
      p.perched = false;
    }
    layout();
  } else if (action === 'appearance') {
    bridge
      .setAppearance(engineer ? 'office' : 'engineer')
      .catch(() => say(lead, '表示設定を保存できませんでした。'));
  } else if (action === 'hide') bridge.hide();
  else if (action !== 'close')
    bridge.open(action === 'work' && exploring ? 'expedition' : action, target?.id);
  hit();
};
function create(id) {
  const el = document.createElement('button');
  el.className = 'pet';
  el.setAttribute('data-role', id);
  el.innerHTML =
    portrait(id) +
    terminalBot +
    '<span class="nameplate"><b></b><span></span><small></small></span>';
  if (id === lead) {
    const mail = document.createElement('span');
    mail.className = 'mail';
    mail.textContent = '✉';
    mail.title = '届いた相談を読む';
    mail.onpointerdown = (event) => event.stopPropagation();
    mail.onclick = (event) => {
      event.stopPropagation();
      if (notice?.kind === 'consultation') bridge.review(notice.id, notice.kind);
    };
    el.append(mail);
  }
  stage.append(el);
  const p = {
    el,
    id,
    roleLabel: el.querySelector('.nameplate span'),
    nameLabel: el.querySelector('.nameplate b'),
    stateLabel: el.querySelector('.nameplate small'),
  };
  residents.set(id, p);
  el.oncontextmenu = (e) => {
    e.preventDefault();
    showMenu(p);
  };
  el.onpointerdown = (e) => {
    if (e.button !== 0 || drag) return;
    menu.hidden = true;
    clearTimeout(p.click);
    stop(p);
    drag = { p, x: e.clientX, y: e.clientY, left: el.offsetLeft, top: el.offsetTop };
    el.setPointerCapture(e.pointerId);
    setCapture(true);
  };
  el.onpointermove = (e) => {
    if (drag?.p !== p) return;
    const dx = e.clientX - drag.x,
      dy = e.clientY - drag.y;
    if (Math.hypot(dx, dy) > 4) drag.moved = true;
    if (!drag.moved) return;
    bubble.hidden = true;
    el.classList.add('grab');
    position(el, drag.left + dx, drag.top + dy);
  };
  function release(cancelled) {
    if (drag?.p !== p) return;
    const { moved } = drag;
    drag = null;
    el.classList.remove('grab');
    if (moved) {
      p.double = false;
      const y = landing(p);
      p.perched = y !== floor() && Math.abs(el.offsetTop - y) < 36;
      if (p.perched) position(el, el.offsetLeft, y);
      if (
        !cancelled &&
        (pointer?.x < 0 || pointer?.y < 0 || pointer?.x >= innerWidth || pointer?.y >= innerHeight)
      ) {
        bridge.drop?.(id);
      } else positions[id] = [el.offsetLeft, el.offsetTop];
      save();
      layout();
    } else if (!cancelled) {
      if (p.double) {
        clearTimeout(p.click);
        p.double = false;
        bridge.open('office');
      } else {
        p.double = true;
        p.click = setTimeout(() => {
          p.double = false;
          bridge.open(id === lead ? 'new' : exploring ? 'expedition' : 'work', id);
        }, 290);
      }
    }
    hit();
  }
  el.onpointerup = (e) => {
    pointer = { x: e.clientX, y: e.clientY };
    release(false);
  };
  el.onlostpointercapture = () => release(true);
  return p;
}
function layout() {
  const busy = active();
  const assigned = working()
    ? Object.keys(run.agents || {}).filter((id) => run.agents[id].assigned)
    : [];
  const ids = [...new Set([lead, ...(team ? roster.map((r) => r.id) : []), ...assigned, ...busy])];
  for (const [id, p] of residents) {
    if (ids.includes(id) || p === drag?.p) continue;
    if (recent?.mode !== 'counts' && !reduced.matches && p.id === 'researcher') {
      const away = p.el.cloneNode(true);
      away.className = 'pet walk busy';
      away.disabled = true;
      away.style.pointerEvents = 'none';
      away.setAttribute('aria-hidden', 'true');
      stage.append(away);
      away.animate(
        [
          { transform: 'none' },
          { transform: 'translateX(' + (innerWidth - p.el.offsetLeft) + 'px)' },
        ],
        900,
      ).onfinish = () => away.remove();
    }
    if (target === p) menu.hidden = true;
    clearTimeout(p.click);
    p.el.remove();
    residents.delete(id);
  }
  const columns = Math.max(1, Math.floor((innerWidth - 20) / 104));
  ids.forEach((id, i) => {
    const existing = residents.get(id);
    const p = existing || create(id);
    const info = roster.find((r) => r.id === id) || run?.agents?.[id];
    p.name = info?.name || (id === lead ? 'モカ' : id);
    p.title = info?.title || '担当';
    const work = recent?.items?.filter((item) => item.roleId === id);
    const title = p.title.replace(/^PG2? · /, '');
    p.el.title =
      work
        ?.map(
          (item) =>
            item.projectLabel +
            ' · ' +
            item.requestLabel +
            ' #' +
            item.runId.slice(0, 6) +
            ' · ' +
            item.workLabel,
        )
        .join('\n') || '';
    if (p.roleLabel.textContent !== title) p.roleLabel.textContent = title;
    const activity = status(p);
    if (p.nameLabel.textContent !== p.name) p.nameLabel.textContent = p.name;
    if (p.stateLabel.textContent !== activity) p.stateLabel.textContent = activity;
    const hasMail = id === lead && online && notice?.kind === 'consultation';
    p.el.classList.toggle('has-mail', hasMail);
    p.el.classList.toggle('attention', id === lead && needsReview);
    p.el.setAttribute('aria-label', p.name + ' ' + p.title + ' ' + activity);
    const isBusy =
      busy.includes(id) || (id === lead && working() && run.status === 'running' && !needsReview);
    p.el.classList.toggle('busy', isBusy);
    if (
      !isBusy &&
      !p.el.classList.contains('attention') &&
      !reduced.matches &&
      (new Date().getHours() >= 22 || new Date().getHours() < 6)
    )
      p.el.classList.add('sleep');
    if (isBusy || p.el.classList.contains('attention')) p.el.classList.remove('sleep');
    else p.el.classList.remove('coffee');
    if (p.motion && isBusy && existing && p.el.classList.contains('walk')) stop(p);
    if (p === drag?.p || p.motion || p.perched) return;
    const saved = Object.hasOwn(positions, id) ? positions[id] : null;
    // During a run, a relocated commander gathers the team on the roomier side.
    const home = !team && positions[lead];
    const direction = home && home[0] < innerWidth / 2 ? 1 : -1;
    const origin = home ? clamp(home[0], innerWidth - size) : innerWidth - 125;
    const seats = home
      ? Math.max(1, 1 + Math.floor((direction === 1 ? innerWidth - size - origin : origin) / 104))
      : columns;
    const x = origin + direction * (i % seats) * 104;
    const row = Math.floor(i / seats);
    const y = home
      ? home[1] + (home[1] < innerHeight / 2 ? 1 : -1) * row * 175
      : floor() - row * 175;
    position(p.el, saved?.[0] ?? x, saved?.[1] ?? y);
    if (
      !existing &&
      id !== lead &&
      (working() || exploring) &&
      !team &&
      !saved &&
      !reduced.matches
    ) {
      const start = x < innerWidth / 2 ? -size - x : innerWidth - x;
      p.el.style.left = x + start + 'px';
      travel(p, x, y);
    }
  });
  hit();
}
// Deliver a letter when the actual assignee changes. Never infer success from idle time.
function deliver(from, to) {
  if (reduced.matches || !from || !to || from === to) return;
  const post = document.createElement('div');
  post.className = 'post';
  post.innerHTML =
    '<svg viewBox="28 63 52 42" stroke="#5d4034" stroke-width="2.3">' + paper + '</svg>';
  stage.append(post);
  const x = from.x + 23,
    y = from.y + 22,
    dx = to.x - from.x,
    dy = to.y - from.y;
  position(post, x, y);
  post.animate(
    [
      { opacity: 0, transform: 'scale(.4)' },
      {
        opacity: 1,
        transform: 'translate(' + dx / 2 + 'px,' + (dy / 2 - 55) + 'px) rotate(-15deg)',
      },
      { opacity: 0, transform: 'translate(' + dx + 'px,' + dy + 'px) scale(.65)' },
    ],
    { duration: 1050, easing: 'ease-in-out' },
  ).onfinish = () => post.remove();
}
function coords(id) {
  const el = residents.get(id)?.el;
  return el ? { x: el.offsetLeft, y: el.offsetTop } : null;
}
function update(data) {
  const lastNotice = notice && noticeKey(notice);
  const prev = run,
    previous = active()[0] || lead,
    source = coords(previous);
  const wasExploring = exploring;
  const wasBusy = working(),
    wasOnline = online;
  if (data.mode === 'counts' && recent?.mode !== 'counts') {
    menu.hidden = bubble.hidden = true;
    drag = null;
    stage.querySelectorAll('.walk:disabled').forEach((el) => el.remove());
  }
  online = data.online;
  exploring = online && Boolean(data.exploring);
  roster = data.roster;
  run = data.run;
  if (data.drop) {
    const { role, x, y } = data.drop;
    for (const p of residents.values()) {
      stop(p);
      p.perched = false;
    }
    positions[role] = [x - size / 2, y - size / 2];
    save();
    menu.hidden = bubble.hidden = true;
  }
  alerts(data);
  const next = active()[0] || lead;
  const finished = run && prev?.id === run.id && wasBusy && online && !working();
  layout();
  move(data);
  if (!menu.hidden && target) menu.querySelector('small').textContent = status(target);
  if (!online) {
    if (wasOnline && prev) say(lead, 'オフィスに接続中…');
    return;
  }
  if (data.mode === 'counts') return;
  if (notice?.kind === 'consultation' && notice.hint && lastNotice !== noticeKey(notice)) {
    say(
      lead,
      notice.projectLabel +
        ' · ' +
        notice.requestLabel +
        '\n' +
        (notice.progress === 'あなたへの質問'
          ? 'お返事をお願いします。'
          : notice.progress === '受付への確認依頼'
            ? '受付に確認したいことがあります。'
            : '作業が止まりました。') +
        '\n' +
        notice.hint,
      8500,
    );
  } else if (exploring && !wasExploring) say('researcher', '探検に行ってきます！');
  else if (!exploring && wasExploring && !working()) say(lead, '探検が終わりました');
  else if (working() && (previous !== next || !wasBusy || prev?.id !== run.id)) {
    if (previous !== next) deliver(source, coords(next));
    const task = data.items?.find((item) => item.roleId === next && item.status === 'running');
    const intro = {
      commander: '進め方を整理します',
      researcher: '資料を調べてきます',
      planner: '作業の手順をまとめます',
      designer: '画面の案を考えます',
      architect: '設計を整理します',
      builder: '実装に取りかかります',
      qa: '動作を確かめます',
      reviewer: '変更点を確認します',
      reviewer2: '別の視点から確認します',
    };
    const line =
      next === lead && task?.progress === '指揮官が回答中'
        ? '質問の答えを調べています'
        : intro[next] || '作業を始めます';
    say(next, (task ? task.projectLabel + ' · ' + task.requestLabel + '\n' : '') + line, 4800);
  } else if (finished) {
    if (previous !== lead) deliver(source, coords(lead));
    const msg = {
      completed: 'できました！ お疲れさま',
      needs_attention: '作業が止まりました',
      failed: '作業が止まりました',
      cancelled: '作業を中止しました',
    };
    if (!needsReview)
      say(
        lead,
        data.notices?.find((n) => n.id === run.id)?.hint ||
          msg[run.status] ||
          '作業状況を確認してください',
        8000,
      );
    if (run.status === 'completed') {
      const el = residents.get(lead).el;
      el.classList.add('reward');
      setTimeout(() => el.classList.remove('reward'), 4800);
    }
  }
}
// Keep the invisible area click-through even when a pet moves under a still cursor.
window.addEventListener('pointermove', (e) => {
  pointer = { x: e.clientX, y: e.clientY };
  hit();
});
function idle() {
  if (document.hidden || drag || !menu.hidden || reduced.matches) return;
  const night = new Date().getHours();
  const friends = [...residents.values()];
  for (const p of friends) {
    const busy = p.el.classList.contains('busy');
    p.el.classList.toggle(
      'sleep',
      !busy &&
        !p.el.classList.contains('attention') &&
        (night >= 22 || night < 6 || Math.random() < 0.12),
    );
    if (busy && Math.random() < 0.2) {
      p.el.classList.add('coffee');
      setTimeout(() => p.el.classList.remove('coffee'), 3200);
    }
  }
  const p = friends[Math.floor(Math.random() * friends.length)];
  if (
    !p ||
    p.perched ||
    p.motion ||
    speaking ||
    p.el.matches('.busy,.sleep,.attention,:hover') ||
    positions[p.id]
  )
    return;
  const x = p.el.offsetLeft,
    y = p.el.offsetTop;
  const dest = clamp(x + (x > innerWidth / 2 ? -1 : 1) * 115, innerWidth - size);
  if (
    friends.some(
      (other) =>
        other !== p &&
        Math.abs(other.el.offsetTop - y) < 95 &&
        Math.abs(other.el.offsetLeft - dest) < 100,
    )
  ) {
    if (!working() && friends.length > 1) {
      const friend = friends.find((other) => other !== p && !other.el.matches('.sleep,.busy'));
      if (friend) {
        p.el.classList.add('reward');
        friend.el.classList.add('reward');
        setTimeout(() => {
          p.el.classList.remove('reward');
          friend.el.classList.remove('reward');
        }, 1700);
      }
    }
    return;
  }
  travel(p, dest, y);
  const animation = p.motion;
  animation?.finished
    .then(() => {
      if (!p.el.isConnected || drag || working() || positions[p.id] || p.motion) return;
      travel(p, x, y);
    })
    .catch(() => {
      /* Dragging cancels the walk. */
    });
}
window.addEventListener('resize', () => {
  for (const p of residents.values()) stop(p);
  menu.hidden = bubble.hidden = true;
  layout();
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    drag?.p.el.classList.remove('grab');
    drag = null;
    menu.hidden = true;
  }
  hit();
});
setInterval(idle, 16000);
bridge.onAppearance((value) => {
  engineer = value === 'engineer';
  document.documentElement.dataset.appearance = engineer ? 'engineer' : 'office';
  menu.querySelector('[data-action=appearance]').textContent = engineer
    ? 'オフィス表示に戻す'
    : 'エンジニア表示にする';
  if (recent) renderCounts(recent);
  // Only paint has changed. Keep positions, drag, pending clicks and read state intact.
  hit();
});
bridge.onMove(move);
bridge.onState(update);
