import { projectForRun, projectTitle } from '../lib/project-view.mjs';

const palette = ['#62fecd', '#6dcfff', '#caa5ff', '#ffbf74', '#ff92bf', '#dcf685'];
export const neuron = `<svg class="neuron engineer-only" viewBox="0 0 88 82" aria-hidden="true" fill="none" stroke="currentColor">
  <path d="M44 41L22 14H8M22 14L23 3M44 41L14 39L6 49M14 39L7 30M44 41L32 60L16 66M32 60L38 77M44 41L68 56L73 76M68 56H84M44 41L62 18L81 13M62 18L56 4M44 41L72 34L82 38"/>
  <path d="M8 14h1M23 3h1M6 49h1M7 30h1M16 66h1M38 77h1M73 76h1M84 56h1M81 13h1M56 4h1M82 38h1" stroke-width="4" stroke-linecap="round"/>
  <circle cx="44" cy="41" r="14" fill="#0b232a"/><circle cx="44" cy="41" r="7" fill="currentColor"/>
</svg>`;

// Recent work provides context only. Only a currently executing task can light a link.
export function networkRows(state, projects, tasks, filter = '') {
  const groups = new Map();
  function group(id, label) {
    const key = id || label;
    if (!groups.has(key)) groups.set(key, { id, label, links: new Map() });
    return groups.get(key);
  }
  for (const t of tasks) {
    const { links } = group(t.projectId, t.label);
    if (t.working && t.roleId) links.set(t.roleId, (links.get(t.roleId) || 0) + 1);
  }
  if (filter && filter !== 'other') {
    const p = projects.find((p) => p.id === filter);
    if (p) group(p.id, projectTitle(p));
  }
  for (const r of state.runs) {
    if (!['completed', 'needs_attention'].includes(r.status)) continue;
    const p = projectForRun(r, projects);
    if (!p || (filter && p.id !== filter)) continue;
    if (groups.size >= 5 && !groups.has(p.id)) continue;
    const recorded = (r.tasks || []).filter((t) => t.status === 'done' && t.roleId);
    if (!recorded.length) continue;
    const item = group(p.id, projectTitle(p));
    if (item.recent) continue;
    item.recent = true;
    for (const t of recorded) if (!item.links.has(t.roleId)) item.links.set(t.roleId, 0);
  }
  return [...groups.values()].map(({ id, label, links }) => ({ id, label, links: [...links] }));
}

const text = (tag, label) => {
  const el = document.createElement(tag);
  el.textContent = label;
  return el;
};
const svg = (tag) => document.createElementNS('http://www.w3.org/2000/svg', tag);

export function renderNetwork(host, roles, groups, online) {
  const frame = text('section', '');
  frame.className = 'crew-map';
  const legend = text('header', '');
  legend.append(
    text('span', 'プロジェクト'),
    text('b', '稼働中'),
    text('span', '直近の担当'),
    text('span', 'AI社員'),
  );
  const board = text('div', '');
  const left = text('div', '');
  const right = text('div', '');
  const wires = svg('svg');
  wires.setAttribute('viewBox', '0 0 500 500');
  wires.setAttribute('preserveAspectRatio', 'none');
  wires.setAttribute('aria-hidden', 'true');
  board.style.setProperty('--rows', Math.max(roles.length, groups.length * 1.4, 4));
  const targets = roles.map((role, i) => {
    const connections = groups.flatMap((g) =>
      g.links.filter(([id, count]) => id === role.id && count),
    );
    const count = connections.reduce((a, [, n]) => a + n, 0);
    const n = text('div', '');
    n.classList.toggle('is-busy', !!count);
    n.append(
      text('strong', role.name),
      text('small', role.title),
      text('b', online ? (count ? count + '件' : '待機') : '—'),
    );
    right.append(n);
    return ((i + 0.5) * 500) / roles.length;
  });
  if (!groups.length) left.append(text('p', online ? '稼働履歴なし' : '未接続'));
  groups.forEach(({ label, links }, i) => {
    const color = palette[i % palette.length];
    const n = text('div', '');
    const count = links.reduce((a, [, x]) => a + x, 0);
    n.style.setProperty('--beam', color);
    n.classList.toggle('is-busy', !!count);
    n.append(text('strong', label), text('small', count ? '実行中 ' + count + '件' : '稼働なし'));
    left.append(n);
    const y = ((i + 0.5) * 500) / groups.length;
    for (const [id, running] of links) {
      const j = roles.findIndex((r) => r.id === id);
      if (j < 0) continue;
      const path = svg('path');
      const end = targets[j];
      path.setAttribute('d', `M0 ${y} H26 C218 ${y} 296 ${end} 474 ${end} H500`);
      path.setAttribute('pathLength', '100');
      path.setAttribute('stroke', color);
      const labelText =
        label + ' → ' + roles[j].name + (running ? '　実行中 ' + running + '件' : '　直近の担当');
      path.append(Object.assign(svg('title'), { textContent: labelText }));
      n.append(text('em', labelText));
      if (running) {
        path.classList.add('live-wire');
        const signal = path.cloneNode(false);
        signal.setAttribute('class', 'transmission');
        signal.style.animationDelay = -(j * 0.41) + 's';
        wires.append(path, signal);
      } else wires.prepend(path);
    }
  });
  board.append(left, wires, right);
  frame.append(legend, board);
  host.replaceChildren(frame);
}
