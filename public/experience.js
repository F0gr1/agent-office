import { runArtifacts } from './artifacts.js';
import { chatThread } from './chat.js';
import { markdown } from './markdown.js';
import {
  progress,
  isFindings,
  questionText,
  revisionReport,
  decisionContext,
} from '../lib/progress.mjs';
import { resultEntries } from './workflow.js';
import { reportNotes } from '../lib/recorded-tasks.mjs';
import { verificationGroups } from './verification.js';

export function selectionAfterUpdate(runs, selectedId, activeId) {
  if (runs.some((run) => run.id === selectedId)) return selectedId;
  return activeId || runs[0]?.id || null;
}

export function continuationBlocked(state, run) {
  if (!run || run.archived || ['queued', 'running'].includes(run.status)) return true;
  return state.blockedContinuationIds?.includes(run.id) ?? Boolean(state.activeRunId);
}

export function displayRunStatus(run, connected, runtimeAvailable, stopping) {
  if (!run) return connected && runtimeAvailable ? 'idle' : 'unknown';
  if (!['running', 'queued'].includes(run.status)) return run.status;
  if (!connected || !runtimeAvailable) return 'unknown';
  return stopping ? 'stopping' : run.status;
}

export function stoppingView(view, stopping) {
  if (!stopping) return view;
  return {
    ...view,
    headline: '停止を要求しました · 終了は未確認',
    consulting: false,
    groups: view.groups.map((group) =>
      group.map((item) =>
        item.status === 'active' ? { ...item, status: 'stopped', stateLabel: '停止要求中' } : item,
      ),
    ),
  };
}

export function finalResult(run) {
  if (run?.status !== 'completed') return null;
  return (
    resultEntries(run)
      .filter(
        (task) =>
          task.roleId === 'commander' &&
          (run.kind === 'question' ? task.result : task.result?.verdict === 'pass'),
      )
      .at(-1)?.result || null
  );
}
export function conversationEntries(run, filter = 'all') {
  if (!run) return [];
  const messages = [
    {
      id: 'input',
      roleId: 'user',
      kind: run.kind === 'question' ? '最初の質問' : '最初の指示',
      content: run.rootInstruction || run.instruction || '',
      at: run.continueFromRunId ? null : run.createdAt,
    },
  ];
  (run.userAdditions || []).forEach((content, index) =>
    messages.push({
      id: `addition-${index}`,
      roleId: 'user',
      kind: (run.kind === 'question' ? '追加の質問・回答 ' : '追加指示・回答 ') + (index + 1),
      content,
      at: null,
    }),
  );
  for (const task of resultEntries(run)) {
    if (task.promptInstruction || task.instruction)
      messages.push({
        id: `${task.id}-request`,
        taskId: task.id,
        roleId: task.roleId,
        kind: '担当への依頼',
        content: task.promptInstruction || task.instruction,
        at: task.startedAt,
      });
    if (task.result?.consultation?.question)
      messages.push({
        id: task.id + '-question',
        taskId: task.id,
        roleId: task.roleId,
        kind: '社員からの確認',
        content: task.result.consultation.question,
        at: task.finishedAt,
      });
    if (task.result || task.error)
      messages.push({
        id: `${task.id}-result`,
        taskId: task.id,
        roleId: task.roleId,
        kind: task.error ? '実行エラー' : '担当からの報告',
        content: task.result?.content || task.result?.summary || task.error,
        at: task.finishedAt,
      });
    const notes = reportNotes(task.result);
    if (notes.length)
      messages.push({
        id: task.id + '-notes',
        taskId: task.id,
        roleId: task.roleId,
        kind: '要約・指摘',
        content: notes.join('\n\n'),
        at: task.finishedAt,
      });
  }
  if (run.error && !messages.some((m) => m.content === run.error))
    messages.push({
      id: 'run-error',
      roleId: 'commander',
      kind: '実行エラー',
      content: run.error,
      at: run.updatedAt,
    });
  const question = questionText(run);
  if (question && !messages.some((m) => m.kind === '社員からの確認' && m.content === question))
    messages.push({
      id: 'consultation',
      roleId: run.escalation.sourceRole || 'commander',
      kind: '社員からの確認',
      content: question,
      at: run.escalation.updatedAt,
    });
  return messages.filter(
    (message) => filter === 'all' || message.roleId === 'user' || message.roleId === filter,
  );
}
export async function runServiceOperation(action, mutate, refresh) {
  let failure = null;
  try {
    await mutate(action);
  } catch (error) {
    failure = error;
  }
  await refresh();
  return failure;
}
const node = (tag, content, cls) => {
  const item = document.createElement(tag);
  if (content != null) item.textContent = String(content);
  if (cls) item.className = cls;
  return item;
};
const action = (label, fn, cls = 'secondary-button') => {
  const el = node('button', label, cls);
  el.type = 'button';
  el.addEventListener('click', fn);
  return el;
};
const valueText = (value) => (typeof value === 'string' ? value : JSON.stringify(value, null, 2));
const shortId = (run) => (run?.id ? run.id.slice(0, 8) : '');
const pages = [
  ['office', 'ホーム', 'M3 10L12 3 21 10V21H15V14H9V21H3Z'],
  ['projects', '案件・解説', 'M2 6V4H9L12 7H22V20H2ZM2 10H22'],
  ['flow', '稼働状況と流れ', 'M3 6H19L15 2M21 18H5L9 22M3 12H8L10 9 14 15 16 12H21'],
  ['new-task', '新しい依頼', 'M4 4H20V20H4ZM8 12H16M12 8V16'],
  ['expedition', '探検隊', 'M12 2A10 10 0 1 0 12 22A10 10 0 1 0 12 2ZM16 8L14 14 8 16 10 10Z'],
  ['work', '作業詳細', 'M3 4H21V20H3ZM7 9H17M7 13H14M7 17H10'],
  ['talk', 'チャット', 'M3 4H21V17H10L5 21V17H3ZM7 9H17M7 13H12'],
  ['consultation', '確認事項', 'M7 3H17L22 8V16L17 21H7L2 16V8ZM12 7V13M12 17V16'],
  ['handoffs', '受け渡し', 'M3 7H21L17 3M21 17H3L7 21'],
  ['results', '成果と確認', 'M20 12V20H4V4H15M8 11L12 15 21 5'],
  ['services', '作成したサービス', 'M12 2L22 8 12 14 2 8ZM2 12L12 18 22 12M2 16L12 22 22 16'],
];

export function renderReviewQueue(panel, queue, connected) {
  const labels = {
    waiting: '待機・未実行',
    preparing: '準備中',
    starting: '起動中',
    running: '実行中',
    review_pending: '指揮官完了・レビュー待機',
    cancelling: '取消中',
    completed: '完了',
    cancelled: '取消済み',
    failed: '失敗',
    needs_attention: '要確認',
  };
  const verdicts = { pass: '指摘なし', revise: '指摘あり', blocked: '判定保留' };
  const first = queue.items.find((item) => ['waiting', 'review_pending'].includes(item.status));
  panel.querySelector('#review-counts').textContent = [
    'PRレビュー',
    '実行中 ' + queue.running + '件',
    '待機 ' + queue.waiting + '件',
    queue.attention ? '要確認 ' + queue.attention + '件' : '',
    queue.error || first?.reason,
    connected ? '' : '切断中・前回の情報',
  ]
    .filter(Boolean)
    .join(' · ');
  const list = panel.querySelector('#review-items');
  list.replaceChildren(
    ...queue.items.map((item) => {
      const entry = node(
        'li',
        [
          item.repo + ' #' + item.pr,
          item.headOid.slice(0, 8),
          labels[item.status],
          item.status === 'running' ? (item.role === 'commander' ? '指揮官' : 'レビュワー') : '',
          item.reason,
          verdicts[item.verdict],
        ]
          .filter(Boolean)
          .join(' · '),
      );
      entry.value = item.sequence;
      return entry;
    }),
  );
  if (!queue.items.length)
    list.append(
      node('li', queue.error ? 'レビュー履歴を表示できません' : 'レビューの依頼はありません'),
    );
}

export function createExperience(api) {
  const main = document.querySelector('.main-content');
  const nav = document.querySelector('.rail-nav');
  nav.replaceChildren();
  pages.forEach(([id, label, shape]) => {
    const link = node('a', label);
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const path = document.createElementNS(svg.namespaceURI, 'path');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    path.setAttribute('d', shape);
    svg.append(path);
    link.prepend(svg);
    link.href = `#${id}`;
    link.dataset.pageLink = id;
    nav.append(link);
  });
  const servicesPage = node('section', null, 'experience-panel service-page');
  servicesPage.id = 'services';
  servicesPage.dataset.page = 'services';
  servicesPage.append(
    node('p', 'このMacのサービス', 'eyebrow small'),
    node('h1', '作成したサービス'),
    node('p', '独立したローカルサービスをここから起動して開けます。'),
  );
  const serviceCard = node('article', null, 'service-card');
  const serviceStatus = node('p', '状態を確認中');
  serviceStatus.setAttribute('role', 'status');
  const serviceActions = node('div', null, 'service-actions');
  serviceCard.append(
    node('h2', 'AI情報リーダー'),
    node('p', 'AI関連記事を集めて読む'),
    node('p', 'http://127.0.0.1:4318/'),
    serviceStatus,
    serviceActions,
  );
  servicesPage.append(serviceCard);
  document.querySelector('.main-footer').before(servicesPage);
  let serviceBusy = false;
  async function refreshService() {
    if (serviceBusy) return;
    try {
      const response = await fetch('/api/services', { cache: 'no-store' });
      if (!response.ok) throw new Error('Officeの状態を取得できません');
      const service = (await response.json()).services[0];
      serviceStatus.textContent = `${service.status === 'running' ? '起動中' : service.status === 'stopped' ? '停止' : '確認できません'} · ${service.owned ? 'Office管理' : 'Office管理外'} · 確認 ${new Date(service.checkedAt).toLocaleString('ja-JP')}${service.error ? ` · ${service.error}` : ''}`;
      serviceActions.replaceChildren();
      if (service.status === 'running') {
        const link = node('a', 'AI情報リーダーを開く', 'secondary-button');
        link.href = 'http://127.0.0.1:4318/';
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        serviceActions.append(link);
      }
      const operation = async (action) => {
        serviceBusy = true;
        serviceStatus.textContent = '操作中です';
        serviceActions.querySelectorAll('button').forEach((button) => (button.disabled = true));
        try {
          const error = await runServiceOperation(
            action,
            (value) => api.mutate(`/api/services/ai-reader/${value}`, 'POST', {}),
            refreshServiceAfter,
          );
          if (error)
            serviceStatus.textContent = `操作失敗: ${error.message} · ${serviceStatus.textContent}`;
        } catch (error) {
          serviceStatus.textContent = `確認できません: ${error.message}`;
        } finally {
          serviceBusy = false;
        }
      };
      if (service.status === 'stopped')
        serviceActions.append(action('起動', () => operation('start')));
      if (service.owned) {
        serviceActions.append(
          action('停止', () => operation('stop')),
          action('再起動', () => operation('restart')),
        );
      }
      serviceActions.append(action('状態を再確認', refreshService));
    } catch (error) {
      serviceStatus.textContent = `確認できません: ${error.message}`;
      serviceActions.replaceChildren(action('状態を再確認', refreshService));
    }
  }
  async function refreshServiceAfter() {
    const previous = serviceBusy;
    serviceBusy = false;
    await refreshService();
    serviceBusy = previous;
  }
  const brief = node('section', null, 'request-context');
  brief.setAttribute('aria-label', '現在の依頼');
  document.querySelector('.history-section').before(brief);
  const detail = document.querySelector('.detail-panel');
  main.insertBefore(detail, document.querySelector('.main-footer'));
  detail.dataset.page = 'work';
  document.querySelector('.hero').dataset.page = 'office';
  document.querySelector('.office-section').dataset.page = 'office';
  document.querySelector('#workflow').dataset.page = 'work';
  document.querySelector('#new-task').dataset.page = 'new-task';
  document.querySelector('.results-section').dataset.page = 'results';
  document.querySelector('.results-section').id = 'results';

  document.querySelector('#ceo-consultation').dataset.page = 'consultation';
  const status = node('section', null, 'live-status-card');
  status.dataset.page = 'office';
  document.querySelector('.office-section').before(status);
  const work = node('section', null, 'experience-panel');
  work.id = 'work';
  work.dataset.page = 'work';
  work.append(
    node('p', '現在の依頼', 'eyebrow small'),
    node('h1', '作業と担当'),
    node('p', '選ばれた担当の工程と理由、実際の作業を確認できます。'),
  );
  document.querySelector('#workflow').before(work);
  const workLayout = node('div', null, 'work-layout');
  workLayout.dataset.page = 'work';
  const workflow = document.querySelector('#workflow');
  workflow.before(workLayout);
  workLayout.append(workflow, detail);
  const talk = node('section', null, 'experience-panel');
  talk.id = 'talk';
  talk.dataset.page = 'talk';
  const heading = node('div', null, 'chat-heading');
  const caseLabel = node('p', null, 'eyebrow small');
  const title = node('div');
  title.append(caseLabel, node('h1', 'チャット'));
  const filterLabel = node('label', '表示する担当');
  filterLabel.htmlFor = 'talk-filter';
  heading.append(title, filterLabel);
  talk.append(heading);
  const filter = node('select');
  filter.id = 'talk-filter';
  filterLabel.append(filter);
  const messages = node('div', null, 'talk-messages');
  messages.setAttribute('aria-live', 'polite');
  talk.append(messages);
  const activity = document.querySelector('#activity');
  const log = node('details', null, 'chat-more');
  log.append(node('summary', '作業のタイムライン'));
  activity.before(talk);
  log.append(activity);
  talk.append(log);
  const final = node('section', null, 'final-result-card');
  document.querySelector('#run-results').before(final);
  const resultFilterLabel = node('label', '担当別の結果');
  resultFilterLabel.htmlFor = 'result-filter';
  const resultFilter = node('select');
  resultFilter.id = 'result-filter';
  resultFilterLabel.append(resultFilter);
  final.after(resultFilterLabel);
  const emptyConsult = node('section', null, 'experience-panel');
  emptyConsult.dataset.page = 'consultation';
  emptyConsult.append(node('h1', '確認事項'), node('p', '選択中の依頼に確認事項はありません。'));
  document.querySelector('#ceo-consultation').after(emptyConsult);
  let talkFilter = 'all',
    resultRole = 'all',
    page = '',
    last = '',
    resultSignature = '',
    talkSignature = '';
  filter.addEventListener('change', () => {
    talkFilter = filter.value;
    talkSignature = '';
    update();
  });
  resultFilter.addEventListener('change', () => {
    resultRole = resultFilter.value;
    applyResultsFilter();
  });
  function navigate(target) {
    if (!pages.some(([id]) => id === target)) target = 'office';
    if (location.hash !== `#${target}`) location.hash = target;
    applyPage(target);
    if (target === 'services') void refreshService();
  }
  function applyPage(target) {
    page = pages.some(([id]) => id === target) ? target : 'office';
    document.body.dataset.page = page;
    api.pageChanged?.(page);
    main
      .querySelectorAll('[data-page]')
      .forEach((el) => el.toggleAttribute('data-route-hidden', el.dataset.page !== page));
    nav.querySelectorAll('a').forEach((link) => {
      const selected = link.dataset.pageLink === page;
      link.classList.toggle('active', selected);
      if (selected) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    });
    document.querySelector('.topbar>span').textContent = pages.find(([id]) => id === page)[1];
    const heading = [
      ...main.querySelectorAll(`[data-page="${page}"] h1,[data-page="${page}"] h2`),
    ].find((el) => !el.closest('[hidden]'));
    heading?.setAttribute('tabindex', '-1');
    heading?.focus({ preventScroll: true });
    window.scrollTo({ top: 0, behavior: 'instant' });
  }
  window.addEventListener('hashchange', () => {
    if (document.querySelector('.settings-dialog[open]') || page === location.hash.slice(1)) return;
    applyPage(location.hash.slice(1));
    if (location.hash === '#services') void refreshService();
  });
  function applyResultsFilter() {
    document
      .querySelectorAll('#run-results .result-role')
      .forEach((el) => (el.hidden = resultRole !== 'all' && el.dataset.roleId !== resultRole));
    let empty = document.querySelector('#result-filter-empty');
    if (!empty) {
      empty = node('p', null, 'results-empty');
      empty.id = 'result-filter-empty';
      document.querySelector('#run-results').before(empty);
    }
    const run = api.run();
    const tasks = resultEntries(run).filter((task) => task.roleId === resultRole);
    empty.hidden = resultRole === 'all' || tasks.length > 0;
    empty.textContent =
      'この担当の結果はまだありません。未選定・開始前・未完了は担当の状態で確認できます。';
  }
  function update() {
    const run = api.run(),
      roles = api.roles(),
      online = api.connected();
    const answered = Boolean(run && api.answered(run));
    const label = run ? (run.project?.label || '個別案件') + ' ・ ' + shortId(run) : '';
    document.getElementById('handoff-project').textContent = label;
    emptyConsult.hidden =
      Boolean(run?.escalation) || ['failed', 'needs_attention'].includes(run?.status);
    const sig = JSON.stringify([
      answered,
      run?.id,
      run?.rootInstruction,
      run?.instruction,
      run?.userAdditions,
      run?.requestContext,
      run?.status,
      run?.stage,
      run?.escalation,
      run?.acceptance,
      online,
      api.stopping(),
      roles.map((role) => [role.id, api.agentStatus(run, role.id), api.agentMessage(run, role.id)]),
    ]);
    if (last !== sig) {
      last = sig;
      const opened = brief.querySelector('details')?.open;
      brief.replaceChildren(
        node('p', run ? `現在の依頼 / ${shortId(run)}` : '現在の依頼', 'eyebrow small'),
      );
      if (run) {
        brief.append(
          ...(run.project?.label ? [node('strong', run.project.label)] : []),
          node('p', run.rootInstruction || run.instruction, 'brief-input'),
        );
        const details = node('details');
        details.open = Boolean(opened);
        details.append(node('summary', '入力・対象・完了条件'));
        for (const [label, value] of [
          ['元の入力', run.rootInstruction || run.instruction],
          ['今回の追加', (run.userAdditions || []).join('\n')],
          ['ほしい成果', run.requestContext?.outcome],
          ['完了条件', run.requestContext?.done],
          ['作業範囲への希望', run.requestContext?.scope],
          ['対象', run.workspace],
        ]) {
          if (value)
            details.append(
              node('h4', label),
              label === '対象' ? node('p', value) : markdown(value),
            );
        }
        brief.append(
          details,
          node(
            'small',
            `${answered ? '回答済み' : api.status(displayRunStatus(run, online, true, api.stopping()), run)} · ${api.role(run.stage).name}`,
          ),
        );
        if (!answered && ['needs_attention', 'failed'].includes(run.status)) {
          const revision = revisionReport(run);
          brief.append(
            node(
              'strong',
              progress(run) + (isFindings(run) || revision ? ' · 返信不要' : ''),
              'brief-attention',
            ),
            node(
              'p',
              questionText(run) ||
                revision?.issues[0] ||
                decisionContext(run).reason ||
                '相談の記録を確認してください。',
            ),
            action(
              isFindings(run) || revision ? '指摘を読む' : '確認内容を見る',
              () => navigate('consultation'),
              'text-button',
            ),
          );
        }
      } else brief.append(node('p', '依頼はありません。'));
      const view = api.workflow();
      status.replaceChildren(node('div', null, 'status-copy'));
      status.firstChild.append(
        node(
          'strong',
          api.stopping()
            ? '停止完了を確認しています'
            : run?.status === 'completed'
              ? run.acceptance?.status === 'accepted'
                ? '成果を受け入れました'
                : 'AIの確認完了 · あなたの確認待ち'
              : answered
                ? '回答済み'
                : view.headline || (run ? api.status(run.status) : '依頼を待っています'),
        ),
      );
      const working = roles.filter((role) => api.agentStatus(run, role.id) === 'working');
      status.firstChild.append(
        node(
          'p',
          api.stopping()
            ? '停止を要求しました。処理が終了したとは、まだ判断できません。'
            : !online
              ? '接続を確認できません。現在の作業状況は未確認です。'
              : working.length
                ? working
                    .map((role) => `${role.name}：${api.agentMessage(run, role.id)}`)
                    .join(' ／ ')
                : answered
                  ? '続きは新しい実行で確認できます。'
                  : run?.status === 'needs_attention'
                    ? isFindings(run) || revisionReport(run)
                      ? 'モカからの報告です。返信は不要です。'
                      : progress(run) + ' · 「確認事項」で詳細を確認できます。'
                    : run?.status === 'completed' && run.acceptance?.status !== 'accepted'
                      ? '成果を開いて内容を確認してください。'
                      : run
                        ? '現在、作業中の担当はいません。'
                        : '必要な担当は、依頼後に指揮官が選びます。',
        ),
      );
      status.append(
        action(
          run && ['needs_attention', 'failed'].includes(run.status)
            ? answered
              ? '回答済みの記録を見る'
              : isFindings(run) || revisionReport(run)
                ? '報告を読む'
                : '確認事項を見る'
            : !online
              ? '接続設定を確認'
              : run
                ? '作業の詳細を見る'
                : '最初の依頼を作る',
          () =>
            !online
              ? document.getElementById('open-settings').click()
              : navigate(
                  run && ['needs_attention', 'failed'].includes(run.status)
                    ? 'consultation'
                    : run
                      ? 'work'
                      : 'new-task',
                ),
        ),
      );
    }
    const roleOptions = JSON.stringify(roles.map((role) => [role.id, role.name, role.title]));
    if (filter.dataset.options !== roleOptions) {
      filter.dataset.options = roleOptions;
      for (const select of [filter, resultFilter]) {
        select.replaceChildren(
          new Option('全体', 'all'),
          ...roles.map((role) => new Option(`${role.name} · ${role.title}`, role.id)),
        );
      }
      filter.value = talkFilter;
      resultFilter.value = resultRole;
    }
    const ts = JSON.stringify([
      run?.id,
      run?.rootInstruction,
      run?.userAdditions,
      run?.tasks,
      run?.agents,
      run?.requestContext?.historyRefs,
      run?.instruction,
      run?.project?.label,
      run?.status,
      run?.error,
      run?.escalation,
      answered,
      roleOptions,
      talkFilter,
    ]);
    if (ts !== talkSignature) {
      talkSignature = ts;
      const entries = conversationEntries(run, talkFilter);
      messages.replaceChildren();
      if (!entries.length) messages.append(node('p', 'まだ記録された入力・報告はありません。'));
      caseLabel.textContent = label;
      const waiting =
        !answered &&
        run?.status === 'needs_attention' &&
        run.escalation?.status === 'awaiting_user' &&
        entries.some((m) => m.kind === '社員からの確認' && m.content === questionText(run));
      if (entries.length)
        messages.append(
          chatThread(
            entries.map((message) => ({
              ...message,
              name: message.roleId === 'user' ? 'あなた' : api.role(message.roleId).name,
            })),
            {
              finalContent: finalResult(run)?.content,
              filtered: talkFilter !== 'all',
              openLabel:
                progress(run) === '受付への確認依頼'
                  ? '受付への確認内容を見る'
                  : '質問を確認して回答する',
              openQuestion: waiting ? () => navigate('consultation') : null,
            },
          ),
        );
      const refs = run?.requestContext?.historyRefs || [];
      const box = node('aside', null, 'history-reference');
      box.append(node('h3', '参照したCodex履歴'));
      refs.forEach((ref) => {
        box.append(node('strong', ref.title), node('p', `ID：${ref.id}`), node('p', ref.cwd));
      });
      box.append(
        node(
          'small',
          '履歴参照はタイトル・ID・フォルダーのみ。会話本文は未取得です。Officeの報告とCodexの元チャットは別の記録です。',
        ),
      );
      if (refs.length) messages.append(box);
    }
    const canContinue = api.canContinue();
    const fs = JSON.stringify([
      run?.id,
      run?.status,
      run?.tasks,
      run?.agents,
      run?.acceptance,
      canContinue,
    ]);
    if (fs !== resultSignature) {
      resultSignature = fs;
      final.replaceChildren(node('p', '最終成果', 'eyebrow small'));
      const result = finalResult(run);
      final.append(
        node('h3', run?.status === 'completed' ? '指揮官の最終結果' : '最終結果はまだありません'),
      );
      const reports = [...resultEntries(run).map((t) => t.result), run?.agents?.commander?.result];
      if (
        run &&
        reports.some(
          (report) => report?.artifacts?.length || /閲覧先|成果物|解説ページ/.test(report?.content),
        )
      )
        final.append(runArtifacts(run, api.mutate));
      if (result) {
        final.append(markdown(result.summary));
        final.append(
          node(
            'p',
            `依頼全体：${run.status === 'completed' ? '完了' : '未完了'}。担当の報告完了とユーザー受入は別の状態です。`,
            'acceptance-state',
          ),
        );
        const details = node('details');
        details.open = true;
        details.append(
          node('summary', '最終回答の全文を見る'),
          markdown(valueText(result.content)),
        );
        final.append(details);
        const groups = verificationGroups(result);
        for (const [key, label] of [
          ['verified', '確認済み（担当報告）'],
          ['unverified', '未確認'],
          ['failed', '確認失敗'],
        ]) {
          if (!groups[key].length) continue;
          final.append(node('h4', label));
          const list = node('ul');
          groups[key].forEach((item) =>
            list.append(node('li', `${item.subject}：${item.evidence}`)),
          );
          final.append(list);
        }
        for (const [key, label] of [
          ['checks', '確認報告（区分未記録）'],
          ['issues', '残る指摘'],
        ])
          if (result[key]?.length) {
            final.append(node('h4', label));
            const list = node('ul');
            result[key].forEach((item) => list.append(node('li', valueText(item))));
            final.append(list);
          }
      } else
        final.append(
          node(
            'p',
            run?.status === 'completed'
              ? '完了状態ですが、指揮官の最終回答を確認できません。担当結果と記録を確認してください。'
              : '担当の工程終了と、依頼全体の完了は別です。途中の結果は下から確認できます。',
          ),
        );
      final.append(
        node(
          'p',
          run?.acceptance?.status === 'accepted'
            ? `あなたの受け入れ：確認済み（${new Date(run.acceptance.acceptedAt).toLocaleString('ja-JP')}）`
            : 'あなたの受け入れ：未確認',
          'acceptance-state',
        ),
      );
      const accept = action('成果を受け入れる', async () => {
        accept.disabled = true;
        const msg = node('p', '保存しています…');
        msg.setAttribute('role', 'status');
        final.append(msg);
        try {
          await api.mutate(`/api/runs/${run.id}/accept`, 'POST', {});
          await api.refresh();
        } catch (error) {
          msg.textContent = error.message;
          accept.disabled = false;
        }
      });
      accept.disabled = run?.acceptance?.status === 'accepted';
      if (result && !run.archived) final.append(accept);
      const follow = action(
        run?.kind === 'question' ? '続けて質問する' : '修正・追加を依頼する',
        () => api.followup(),
      );
      follow.disabled = !canContinue;
      if (!follow.disabled) final.append(follow);
    }
    applyResultsFilter();
  }
  function selectTalk(id) {
    talkFilter = id;
    filter.value = id;
    talkSignature = '';
    update();
    navigate('talk');
  }
  function selectResults(id) {
    resultRole = id;
    resultFilter.value = id;
    applyResultsFilter();
    navigate('results');
  }
  function selectTalkTask(taskId) {
    talkFilter = 'all';
    filter.value = 'all';
    talkSignature = '';
    update();
    navigate('talk');
    const match = [...messages.querySelectorAll('[data-task-id]')].find(
      (item) => item.dataset.taskId === taskId,
    );
    if (match) {
      const group = match.closest('details');
      if (group) group.open = true;
      match.focus({ preventScroll: true });
      match.scrollIntoView({ block: 'center' });
    }
  }
  function selectResultsTask(taskId) {
    resultRole = 'all';
    resultFilter.value = 'all';
    applyResultsFilter();
    navigate('results');
    const match = [...document.querySelectorAll('#run-results [data-task-id]')].find(
      (item) => item.dataset.taskId === taskId,
    );
    if (match) {
      match.open = true;
      match.querySelector('summary')?.focus();
      match.scrollIntoView({ block: 'center' });
    }
  }
  applyPage(location.hash.slice(1));
  if (location.hash === '#services') void refreshService();
  return { update, navigate, selectTalk, selectResults, selectTalkTask, selectResultsTask };
}
