import { markdown } from './markdown.js';

// A desk record contains the user's additions but only this run's AI messages.
// Never interleave those additions with invented earlier replies or timestamps.
export function deskMessages(data) {
  const entries = [];
  function add(name, kind, content, at, roleId) {
    if (content) entries.push({ name, kind, content, at, roleId });
  }
  add(
    'あなた',
    data.kind === 'question' ? '最初の質問' : '最初の指示',
    data.original,
    data.parent ? null : data.createdAt,
    'user',
  );
  data.additions.forEach((body, i) => add('あなた', '追加 ' + (i + 1), body, null, 'user'));
  for (const t of data.tasks) {
    add(t.name, '担当への依頼', t.instruction, t.startedAt, t.role);
    add(t.name, '社員からの確認', t.question, null, t.role);
    add(t.name, '担当からの報告', t.content || t.summary, null, t.role);
    add(t.name, '要約・指摘', t.notes?.join('\n\n'), null, t.role);
  }
  const question =
    data.recordedQuestion || (data.consultation?.explicit ? data.consultation.question : '');
  if (!data.tasks.some((t) => t.question === question))
    add(data.sender, '社員からの確認', question);
  if (data.final && !data.tasks.some((t) => (t.content || t.summary) === data.final))
    add('指揮官', '担当からの報告', data.final, null, 'commander');
  if (!data.final && !data.tasks.some((t) => t.content || t.summary))
    add(data.sender, '相談の詳細', data.consultation?.detail);
  if (
    !data.tasks.some(
      (t) =>
        t.content === data.recordedError ||
        t.summary === data.recordedError ||
        t.notes?.includes(data.recordedError),
    )
  )
    add('システム', '実行エラー', data.recordedError);
  return entries;
}

export function groupMessages(entries, { finalContent, filtered } = {}) {
  const chat = [],
    work = [];
  const final =
    finalContent &&
    entries.findLast((m) => m.kind === '担当からの報告' && m.content === finalContent);
  const question = entries.some((m) => m.kind === '社員からの確認');
  for (const message of entries) {
    if (!message.content) continue;
    if (
      message.kind === '担当への依頼' ||
      message.kind === '要約・指摘' ||
      (message.kind === '担当からの報告' && !filtered && (final || question) && message !== final)
    ) {
      work.push(message);
    } else chat.push(message);
  }
  return { chat, work, final };
}

export function chatThread(entries, options) {
  const el = (tag, cls, text = '') =>
    Object.assign(document.createElement(tag), { className: cls, textContent: text });
  const { chat, work, final } = groupMessages(entries, options);
  const thread = el('div', 'chat-thread');
  const message = (row) => {
    const own = row.roleId === 'user';
    const kind = row === final ? '最終回答' : row.kind;
    const card = el('article', 'chat-turn' + (own ? ' own-turn' : ''));
    if (row.taskId) card.dataset.taskId = row.taskId;
    card.tabIndex = -1;
    const meta = el('div', 'chat-meta');
    meta.append(
      el('b', 'chat-author', own ? 'あなた' : row.name || '担当者'),
      el('span', 'chat-kind', kind),
    );
    if (row.at)
      meta.append(
        el(
          'time',
          '',
          new Date(row.at).toLocaleString('ja-JP', {
            month: 'numeric',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
          }),
        ),
      );
    card.append(
      meta,
      markdown(
        typeof row.content === 'string' ? row.content : JSON.stringify(row.content, null, 2),
      ),
    );
    return card;
  };
  const previous = chat.filter((m) => m.roleId === 'user').slice(1, -1);
  for (const row of chat) {
    if (previous.length && row === previous[0]) {
      const history = el('details', 'chat-more');
      history.append(
        el('summary', '', '途中の追加指示・回答（' + previous.length + '件）'),
        ...previous.map(message),
      );
      thread.append(history);
    }
    if (row.roleId !== 'user' || !previous.includes(row)) thread.append(message(row));
  }
  if (options.openQuestion) {
    const button = el('button', 'chat-question', options.openLabel);
    button.type = 'button';
    button.onclick = options.openQuestion;
    thread.append(button);
  }
  if (work.length) {
    const records = el('details', 'chat-more');
    records.append(
      el('summary', '', '担当への指示・作業記録（' + work.length + '件）'),
      ...work.map(message),
    );
    thread.append(records);
  }
  return thread;
}
