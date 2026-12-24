// This form owns only the selected project's integration profile.
const groups = [
  [
    'Slackからの取込',
    [
      ['slack', '担当者宛ての未着手タスクを取り込む', 'checkbox'],
      ['channels', '許可チャンネルID（カンマ区切り）'],
      ['authors', '許可する依頼元のユーザーID（カンマ区切り）'],
      ['assignee', '本人のSlackユーザーID（Dotと共通）'],
    ],
  ],
  [
    'Dotの日報',
    [
      ['dot', '日報の本人欄を取り込む', 'checkbox'],
      ['dotChannel', 'Dot投稿チャンネルID'],
      ['dotSources', '原文チャンネルID（カンマ区切り）'],
      ['dotMember', '本人の氏名見出し（敬称を含む）'],
      ['dotUser', 'DotのユーザーID'],
      ['dotBot', 'DotのBot ID'],
      ['dotApp', 'DotのアプリID'],
      ['dotTeam', 'DotのワークスペースID'],
    ],
  ],
  [
    'Notionのタスク',
    [
      ['tasks', '未着手のページから依頼を開始する', 'checkbox'],
      ['taskSource', 'タスク用データソースID'],
      ['statusProp', 'ステータスの列名'],
      ['todo', '未着手の状態名'],
      ['doing', '着手中の状態名'],
      ['minutes', '巡回間隔（分）', 'number'],
      ['personProp', '担当者の列名（任意）'],
      ['personId', '担当者のNotionユーザーID'],
      ['projectProp', 'プロジェクトのセレクト列名（任意）'],
      ['projectValue', '対象プロジェクトの選択値'],
    ],
  ],
  [
    'バグ報告',
    [
      ['bugs', '報告をNotionにチケット登録する', 'checkbox'],
      ['bugSource', 'バグ用データソースID'],
    ],
  ],
  [
    '自動着手する業務',
    [['allowedTasks', '追加で許可する通常業務名（1行に1件・完全一致）', 'textarea']],
  ],
];
const stages = {
  waiting: '待機',
  syncing: '着手済み・Notion更新待ち',
  started: '着手済み',
  sending: 'チケット作成結果の照合待ち',
  ticketed: 'チケット登録済み',
  skipped: '対象外',
  attention: '要確認',
  confirmation: '本人確認待ち',
};
function element(tag, text) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  return node;
}
async function get(url) {
  const response = await fetch(url, { cache: 'no-store' });
  if (!response.ok || !response.headers.get('content-type')?.includes('application/json'))
    throw Error('ローカルOfficeのAPIに接続できません。通常のOfficeで開いてください。');
  return response.json();
}
export function mountAutomation(panel, mutate) {
  const picker = panel.querySelector('select'),
    form = panel.querySelector('form'),
    history = panel.querySelector('ul');
  const message = panel.querySelector('[role=status]'),
    info = panel.querySelector('[data-info]'),
    refresh = panel.querySelector('[data-refresh]');
  const draft = new Map();
  for (const [group, fields] of groups) {
    const fieldset = element('fieldset');
    fieldset.append(element('legend', group));
    for (const [name, label, type = 'text'] of fields) {
      const input = element(type === 'textarea' ? 'textarea' : 'input'),
        wrap = element('label');
      if (type !== 'textarea') input.type = type;
      if (type === 'number') {
        input.min = '1';
        input.max = '1440';
      }
      input.name = name;
      if (type === 'checkbox') wrap.append(input, document.createTextNode(label));
      else wrap.append(element('span', label), input);
      fieldset.append(wrap);
    }
    form.append(fieldset);
  }
  form.append(element('button', 'このプロジェクトの設定を保存'));
  let version = 0,
    selected = '',
    loaded = false,
    busy = false;
  function readForm() {
    const data = {};
    for (const [, fields] of groups)
      for (const [name, , type] of fields) {
        const input = form.elements.namedItem(name);
        data[name] =
          type === 'checkbox'
            ? input.checked
            : type === 'number'
              ? Number(input.value)
              : ['authors', 'channels', 'dotSources', 'allowedTasks'].includes(name)
                ? input.value
                    .split(name === 'allowedTasks' ? /\n/ : /[\s,、]+/)
                    .map((s) => s.trim())
                    .filter(Boolean)
                : input.value.trim();
      }
    return data;
  }
  function writeForm(data) {
    for (const [name, value] of Object.entries(data)) {
      const input = form.elements.namedItem(name);
      if (!input) continue;
      if (input.type === 'checkbox') input.checked = value;
      else
        input.value = Array.isArray(value)
          ? value.join(name === 'allowedTasks' ? '\n' : ', ')
          : value;
    }
  }
  function render(data) {
    info.textContent = [
      data.slackOnline ? 'Slack接続中' : 'Slack未接続',
      '接続設定の許可チャンネル ' + (data.slackChannels.join('、') || 'なし'),
      data.pathChanged && 'フォルダが変更されたか利用できないため停止中',
      data.poll && '前回の巡回 ' + new Date(data.poll.at).toLocaleString('ja-JP'),
      [
        ...data.config.channels,
        ...(data.config.dot ? [data.config.dotChannel, ...data.config.dotSources] : []),
      ].some((ch) => !data.slackChannels.includes(ch)) &&
        '接続設定に含まれないチャンネルがあります',
      data.poll?.error,
    ]
      .filter(Boolean)
      .join(' ／ ');
    history.replaceChildren();
    if (!data.rows.length) history.append(element('li', 'まだ処理履歴はありません。'));
    for (const row of data.rows) {
      const li = element('li');
      li.append(
        element(
          'strong',
          (row.action === 'bug' ? 'バグ報告' : 'タスク') + ' · ' + (stages[row.stage] || row.stage),
        ),
        element('div', row.title),
        element(
          'small',
          [
            row.dot ? 'Dot日報 · ' + row.dot.item.status : row.source,
            row.dot && '投稿 ' + row.dot.report.channel,
            row.dot?.item.links.length &&
              '原文 ' + row.dot.item.links.map((link) => link.channel).join('、'),
            row.runStatus === 'needs_attention' && 'Office要確認',
            row.error,
            row.reason,
            row.reportKey && '報告キー ' + row.reportKey,
          ]
            .filter(Boolean)
            .join(' ／ '),
        ),
      );
      for (const [url, label] of [
        [row.url, '元の報告・依頼'],
        [row.runId && '/?run=' + row.runId, 'Office依頼'],
        [row.ticketUrl, 'チケット'],
      ]) {
        if (!url) continue;
        const link = element('a', label);
        link.href = url;
        if (label !== 'Office依頼' && !url.startsWith('http://127.0.0.1:4317/')) {
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
        }
        li.append(' ', link);
      }
      if (row.dot) {
        const details = element('details');
        details.append(element('summary', '日報の取込履歴'));
        for (const event of row.dot.history) {
          details.append(
            element(
              'div',
              new Date(Number(event.ts) * 1000).toLocaleString('ja-JP') +
                ' · ' +
                event.channel +
                ' · ' +
                event.status +
                ' · ' +
                event.title,
            ),
          );
        }
        li.append(details);
      }
      if (row.confirmation) {
        li.setAttribute('data-confirm', '');
        li.append(element('div', '確認する業務　' + row.proposed));
        const button = element('button', '本人として確認し、再照合する');
        button.type = 'button';
        button.addEventListener('click', async () => {
          button.disabled = true;
          const id = data.projectId,
            request = version;
          try {
            const result = await mutate('/api/project-automation/confirm-dot', 'POST', {
              projectId: id,
              key: row.key,
              confirmation: row.confirmation,
            });
            if (selected === id && version === request && result.projectId === id) render(result);
          } catch (error) {
            if (selected === id && version === request) message.textContent = error.message;
            button.disabled = false;
          }
        });
        li.append(button);
      }
      history.append(li);
    }
  }
  async function load(id) {
    const n = ++version;
    selected = id;
    loaded = false;
    form.hidden = true;
    history.replaceChildren();
    info.textContent = '';
    if (!id) {
      message.textContent = '登録プロジェクトを選んでください。';
      return;
    }
    message.textContent = '読み込み中…';
    try {
      const d = await get('/api/project-automation?projectId=' + encodeURIComponent(id));
      if (n !== version || d.projectId !== id) return;
      render(d);
      writeForm(draft.get(id) || d.config);
      form.hidden = false;
      loaded = true;
      message.textContent = draft.has(id) ? '未保存の入力があります。' : '';
    } catch (e) {
      if (n === version) message.textContent = e.message;
    }
  }
  async function open(projectId) {
    if (busy) return;
    if (loaded && !projectId) return load(selected);
    const n = ++version;
    try {
      const d = await get('/api/projects');
      if (n !== version) return;
      picker.replaceChildren(
        new Option('プロジェクトを選択', ''),
        ...d.projects.map((p) => new Option(p.label, p.id)),
      );
      picker.value = projectId || selected || '';
      await load(picker.value);
      if (projectId && selected === projectId)
        history.querySelector('[data-confirm]')?.scrollIntoView({ block: 'center' });
    } catch (e) {
      if (n === version) message.textContent = e.message;
    }
  }
  picker.addEventListener('change', () => load(picker.value));
  form.addEventListener('input', () => {
    if (loaded) {
      draft.set(selected, readForm());
      message.textContent = '未保存の入力があります。';
    }
  });
  refresh.addEventListener('click', () => open());
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!loaded || busy) return;
    busy = true;
    form.inert = true;
    picker.disabled = true;
    refresh.disabled = true;
    const id = selected;
    try {
      const result = await mutate('/api/project-automation', 'POST', {
        projectId: id,
        config: readForm(),
      });
      if (result.projectId !== id) throw Error('保存先を確認できません');
      draft.delete(id);
      writeForm(result.config);
      render(result);
      message.textContent = '設定を保存しました。';
    } catch (e) {
      message.textContent = e.message;
    } finally {
      busy = false;
      form.inert = false;
      picker.disabled = false;
      refresh.disabled = false;
    }
  });
  return open;
}
