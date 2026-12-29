import { liveTasks, projectTitle } from '../lib/project-view.mjs';
import { readingTools, compactTitle, hasReferences } from './reader.js';
import { markdown } from './markdown.js';
import { networkRows, renderNetwork } from './crew.js';

const el = (tag, label, cls) => {
  const node = document.createElement(tag);
  if (label) node.textContent = label;
  if (cls) node.className = cls;
  return node;
};
const date = (value) =>
  Number.isFinite(Date.parse(value))
    ? new Date(value).toLocaleString('ja-JP', {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      })
    : '';
const action = (label, fn) => {
  const button = el('button', label);
  button.type = 'button';
  button.onclick = fn;
  return button;
};

export function mountProjectBoard({ state, connected, mutate, openTask, stopping }) {
  const $ = (id) => document.getElementById(id);
  const project = $('board-project'),
    favorites = $('board-favorites');
  const live = $('board-live'),
    crew = $('board-crew'),
    jobs = $('board-jobs');
  const history = $('board-history'),
    records = $('board-records'),
    more = $('board-more');
  const tabs = document.querySelectorAll('.board-tabs button');
  const form = history.querySelector('form'),
    query = form.querySelector('input'),
    kind = form.querySelector('select');
  const status = history.querySelector('[role=status]');
  const reader = $('board-reader'),
    article = reader.querySelector('article');
  let visible = false,
    projects = [],
    viewKey,
    rows = [],
    unreadable = 0,
    limit = 25,
    searchId = 0,
    readId = 0;
  const matches = (r) =>
    !project.value || (project.value === 'other' ? !r.projectId : r.projectId === project.value);

  function setProjects(values) {
    const current = project.value;
    projects = values;
    project.replaceChildren(
      new Option('すべての案件', ''),
      ...projects.map((p) => new Option(projectTitle(p), p.id)),
      new Option('未登録の案件', 'other'),
    );
    project.value = projects.some((p) => p.id === current) || current === 'other' ? current : '';
    favorites.replaceChildren();
    for (const title of ['Bridge', 'PIA', 'Mira Clip']) {
      const p = projects.find((p) => projectTitle(p).split('（')[0] === title);
      if (!p) continue;
      const button = action(title, () => {
        project.value = project.value === p.id ? '' : p.id;
        changeProject();
      });
      button.dataset.project = p.id;
      favorites.append(button);
    }
    changeProject();
  }
  function changeProject() {
    for (const b of favorites.children)
      b.setAttribute('aria-pressed', String(project.value === b.dataset.project));
    limit = 25;
    if (!history.hidden && !form.hasAttribute('aria-busy') && rows.length) renderList();
    update();
  }
  project.onchange = changeProject;

  function update() {
    if (!visible || live.hidden) return;
    const current = state(),
      online = connected();
    const tasks = online ? liveTasks(current, projects, stopping).filter(matches) : [];
    const roles = current.roles.map(({ id, name, title, species }) => ({
      id,
      name,
      title,
      species,
    }));
    const error = current.reviewQueue?.error;
    const groups = online ? networkRows(current, projects, tasks, project.value) : [];
    const key = JSON.stringify([tasks, roles, online, error, project.value, groups]);
    if (key === viewKey) return;
    viewKey = key;
    renderNetwork(crew, roles, groups, online);
    jobs.replaceChildren();
    if (!online) {
      jobs.append(el('p', 'Officeとの接続を確認しています。'));
      return;
    }
    if (error) jobs.append(el('p', 'PRレビューの状態を確認できません。' + error));
    if (!tasks.length)
      jobs.append(
        el('p', '現在進行中のタスクはありません。'),
        action('過去の解説・履歴を読む →', () => tabs[1].click()),
      );
    const jobGroups = new Map();
    for (const task of tasks) {
      const groupId = task.projectId || task.label;
      if (!jobGroups.has(groupId)) jobGroups.set(groupId, []);
      jobGroups.get(groupId).push(task);
    }
    for (const group of jobGroups.values()) {
      const header = el('h2', group[0].label);
      header.append(el('small', group.length + '件'));
      jobs.append(header);
      for (const t of group) {
        const row = t.reviewId ? el('div') : action('', () => openTask(t));
        row.className = 'board-job' + (t.working ? ' is-busy' : '');
        const text = el('div');
        text.append(el('strong', t.reviewId ? t.title : t.detail || t.title));
        if (t.detail && t.detail !== t.title)
          text.append(el('small', t.reviewId ? t.detail : t.title));
        const dest = { local: 'ローカル', peer: 'SSH', waiting: '振り分け待ち' }[t.destination];
        row.append(
          el('b', t.status),
          text,
          el('span', [t.owner, dest, date(t.startedAt)].filter(Boolean).join(' · ')),
        );
        jobs.append(row);
      }
    }
  }

  function renderList() {
    const matching = rows.filter((r) => matches(r) && (!kind.value || r.kind === kind.value));
    status.textContent =
      '保存済み ' +
      matching.length +
      '件　新しい順' +
      (unreadable ? '　読み込めない履歴 ' + unreadable + '件' : '');
    records.replaceChildren();
    if (!matching.length) records.append(el('p', '条件に合う履歴がありません。'));
    for (const r of matching.slice(0, limit)) {
      const row = action('', () => read(r));
      row.append(
        el('small', [date(r.createdAt), r.label, r.progress].filter(Boolean).join('　·　')),
        el('strong', compactTitle(r.title) || '無題の依頼'),
      );
      if (r.summary) row.append(el('span', compactTitle(r.summary)));
      records.append(row);
    }
    more.hidden = limit >= matching.length;
  }

  async function search() {
    const id = ++searchId;
    form.setAttribute('aria-busy', 'true');
    rows = [];
    more.hidden = true;
    records.replaceChildren();
    status.textContent = '保存済みの履歴を検索しています…';
    try {
      const data = await mutate('/api/desk/list', 'POST', {
        history: true,
        projectView: true,
        query: query.value.trim(),
      });
      if (id !== searchId) return;
      if (!Array.isArray(data.runs)) throw Error();
      rows = data.runs;
      unreadable = data.unreadable;
      limit = 25;
      renderList();
    } catch {
      if (id === searchId)
        status.textContent = '履歴を取得できません。接続後に再検索してください。';
    } finally {
      if (id === searchId) form.removeAttribute('aria-busy');
    }
  }

  let tools;
  function resetReader() {
    tools?.dispose();
    tools = null;
    $('board-zoom').close();
    for (const node of reader.querySelectorAll('.reader-tools, .reader-sources')) {
      node.replaceChildren();
      node.hidden = true;
    }
    article.hidden = false;
    article.replaceChildren();
  }
  reader.onclose = () => {
    if (!reader.open) resetReader();
  };
  async function read(record) {
    const id = ++readId;
    resetReader();
    reader.querySelector('strong').textContent = [record.label, date(record.createdAt)].join(
      '　/　',
    );
    article.replaceChildren(el('p', '回答を読み込んでいます…'));
    reader.showModal();
    article.scrollTop = 0;
    try {
      const d = await mutate('/api/desk/detail', 'POST', { runId: record.id });
      if (id !== readId || !reader.open) return;
      const tasks = d.tasks.filter((t) => t.content || t.summary || t.question);
      const lead = tasks.findLast((t) => t.role === 'commander');
      const answer =
        d.final || lead?.content || lead?.summary || d.recordedQuestion || d.recordedError;
      tools = readingTools({ reader, article, runId: record.id, detail: d, mutate });
      const question = d.additions.at(-1) || d.original || record.title;
      const title = compactTitle(question);
      article.replaceChildren(
        el('small', d.progress),
        el('h2', title.length > 155 ? title.slice(0, 154) + '…' : title),
      );
      if (
        d.additions.length ||
        title !== question ||
        title.length > 155 ||
        hasReferences(question)
      ) {
        const prior = el('details');
        prior.append(
          el('summary', d.additions.length ? '元の依頼と追加のやりとり' : '依頼の全文'),
          tools.render([d.original, ...d.additions].join('\n\n'), '依頼'),
        );
        article.append(prior);
      }
      if (lead?.summary && lead.summary !== answer) {
        const summary = el('div', '', 'reader-summary');
        summary.append(el('b', '要点'), tools.render(lead.summary, '要点'));
        article.append(summary);
      }
      const body = tools.render(answer || '指揮官の回答はまだありません。', '回答');
      article.append(el('h3', d.status === 'completed' ? '回答・解説' : '記録された内容'), body);
      for (const t of tasks) {
        if (t === lead && (!d.final || d.final === t.content)) continue;
        const task = el('details');
        task.append(el('summary', t.name + '　' + compactTitle(t.summary || '担当の報告')));
        const report = t.content || t.question || t.summary;
        if (hasReferences(report)) task.append(tools.render(report, t.name));
        else
          task.ontoggle = () => {
            if (task.open && task.childElementCount === 1) task.append(markdown(report));
          };
        article.append(task);
      }
      tools.finish(body);
    } catch {
      if (id === readId)
        article.replaceChildren(el('p', '回答を読み込めませんでした。履歴を再検索してください。'));
    }
  }

  form.onsubmit = (e) => {
    e.preventDefault();
    void search();
  };
  kind.onchange = () => {
    limit = 25;
    if (rows.length) renderList();
  };
  more.onclick = () => {
    limit += 25;
    renderList();
  };
  reader.querySelector('button').onclick = () => reader.close();
  tabs.forEach(
    (tab, i) =>
      (tab.onclick = () => {
        tabs.forEach((b) => b.setAttribute('aria-pressed', String(b === tab)));
        live.hidden = i !== 0;
        history.hidden = !live.hidden;
        if (live.hidden) void search();
        else update();
      }),
  );
  setProjects([]);
  return {
    setProjects,
    update,
    show(page) {
      visible = page === 'projects';
      if (!visible && reader.open) reader.close();
      if (visible && !history.hidden) void search();
      else update();
    },
  };
}
