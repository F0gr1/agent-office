import { mountCommand, needsYourReply } from './command.js';
import { networkRows, renderNetwork } from './crew.js';
import { liveTasks } from '../lib/project-view.mjs';
import { companionSnapshot } from '../lib/companion-snapshot.mjs';
import { decisionContext, questionText, isFindings, revisionReport } from '../lib/progress.mjs';
import { avatars } from './avatars.js';
import { roleDefaults } from './roles.js';
import { metrics, states } from './machines.js';

// The Office floor follows the selected run. This view covers all current runs.
export function flowActivity(state) {
  const { items, notices, counts } = companionSnapshot(state);
  const running = state.runs.filter((r) => r.status === 'running');
  const reviews = state.reviewQueue?.items || [];
  const working = new Set(
    running.flatMap((r) =>
      (r.tasks || []).filter((t) => ['working', 'running'].includes(t.status)).map((t) => t.roleId),
    ),
  );
  for (const row of reviews) if (row.status === 'running' && row.role) working.add(row.role);
  const byId = new Map(state.runs.map((r) => [r.id, r]));
  const jobs = [...new Set(items.map((i) => i.runId))].map((runId) => {
    const run = byId.get(runId);
    const group = items.filter((i) => i.runId === runId);
    return {
      id: runId,
      projectLabel: group[0].projectLabel,
      progress: group[0].progress,
      detail: group
        .map((i) => {
          const name = (run.roles || state.roles).find((role) => role.id === i.roleId)?.name;
          return [name, i.workLabel].filter(Boolean).join(' ');
        })
        .join('、'),
      destination: run.machine?.destination,
      target: 'work',
    };
  });
  for (const n of notices) {
    const run = byId.get(n.id);
    const revision = revisionReport(run);
    if (n.kind === 'results' && !isFindings(run) && !revision) continue;
    const title =
      revision?.issues[0] ||
      (run.escalation?.status === 'awaiting_user' && questionText(run)) ||
      decisionContext(run).reason ||
      n.hint ||
      n.requestLabel;
    jobs.push({
      ...n,
      detail: title.length > 90 ? title.slice(0, 90) + '…' : title,
      target: 'consultation',
    });
  }
  return {
    jobs,
    working,
    running: running.length,
    queued: counts.active - running.length,
    personal: counts.questions?.personal || 0,
    reception: counts.questions?.reception || 0,
  };
}

export function groupFlowJobs(jobs) {
  const questions = [],
    activity = [],
    reports = [];
  for (const job of jobs) {
    if (needsYourReply(job)) questions.push(job);
    else if (job.kind === 'results') reports.push(job);
    else activity.push(job);
  }
  return { questions, activity, reports };
}

function node(tag, value, className = '') {
  const el = document.createElement(tag);
  el.className = className;
  el.textContent = value;
  return el;
}
function path(steps) {
  const list = node('ol', '', 'flow-path');
  for (const [title, sub, body] of steps) {
    const item = node('li', '');
    item.append(node('strong', title), node('b', sub), node('span', body));
    list.append(item);
  }
  return list;
}

export function guide(kind, main, peer, scenario) {
  if (kind === 'pr' && scenario === 'sleep')
    return [
      ['Slack → Dot', 'メンション', '外部での検知・保存は Dot の設定と稼働状況に依存します。'],
      [main, 'スリープ中', 'ローカルの受付と新規の振り分けは停止します。'],
      [peer, '受付の代行なし', '単独では新しいレビューを受け付けません。'],
    ];
  if (kind === 'pr' && scenario === 'wait')
    return [
      [main, '受付済み', '版を記録し、待機列に保存します。'],
      ['両方の Mac', '空きメモリ不足', '実行条件を満たす Mac がないため、担当を起動しません。'],
      [main, '次の確認を待つ', '負荷を再確認します。同じ依頼を送り直す必要はありません。'],
    ];
  switch (kind) {
    case 'pr':
      return [
        ['Slack → Dot', 'レビュー依頼', 'メンションから対象のリポジトリと PR を特定します。'],
        [
          main,
          '差分を検査',
          '比較元と対象の版を確認し、受付順に保存。まずこの Mac で実行できるか確認します。',
        ],
        [
          scenario === 'peer' ? peer : main + ' または ' + peer,
          '観点の整理 → レビュー',
          '転送を許可した案件だけ、条件が揃えば SSH で差分と指示を送ります。',
        ],
        [main, '判定を保存', 'Dot から結果を参照できます。Slack への投稿は別の操作です。'],
      ];
    case 'ask':
      return [
        [main, '質問を受付', '指揮官が読み取り専用で回答します。'],
        [
          '自動振り分け',
          '対象と負荷を確認',
          '許可した新規の Codex 質問で、両方の作業ツリーがクリーンかつ同じ版なら比較します。',
        ],
        [
          main + ' または ' + peer,
          '質問に回答',
          '両方が利用できる場合は、空きメモリが多い方を選びます。同じなら手元を優先します。',
        ],
        [main, '履歴に保存', '会話の続き、添付や追加条件がある質問は手元で扱います。'],
      ];
    case 'dev':
      return [
        [main, '指揮官が受付', '目的と条件を読み、必要な担当とモデルを選びます。'],
        ['調査・設計', '進め方を決定', '案件に応じて仕様や画面、変更範囲を整理します。'],
        [
          '実装・検証',
          '修正とレビュー',
          '担当が変更し、テストやレビューの結果に応じて修正します。',
        ],
        [
          '報告・相談',
          '成果を確認',
          '判断が必要な場合は「確認事項」に質問と根拠が届きます。開発作業は手元で行います。',
        ],
      ];
    default:
      return [
        [
          'server.mjs',
          'new Office({ runner })',
          'Office を作るときに AI の呼び出し方を渡します。ここではまだ実行しません。',
        ],
        [
          'orchestrator.mjs',
          'this.runner(options)',
          '依頼を受け、run（依頼）や role（担当）などをまとめて関数を呼びます。',
        ],
        [
          'lib/machines.mjs',
          'machines.run',
          '対象と負荷から実行先を判断。手元で動かすときは渡された関数を呼びます。',
        ],
        [
          'lib/providers.mjs',
          'providerRunner()',
          '返された関数が role.provider を読み、Codex または Claude Code を起動します。',
        ],
      ];
  }
}

const clock = (at) => new Date(at).toLocaleTimeString('ja-JP');

export function mountFlow({ state, connected, open, selected, projects, stopping }) {
  const command = mountCommand(open);
  const map = document.getElementById('flow-map');
  const list = document.getElementById('flow-jobs');
  const inbox = document.getElementById('flow-questions');
  const site = document.getElementById('flow-site');
  const scenario = document.getElementById('flow-case');
  scenario.onchange = update;
  const picker = document.getElementById('attention-run');
  picker.onchange = () => {
    if (picker.value) open('consultation', picker.value);
  };
  const tabs = document.querySelectorAll('#flow [data-flow]');
  let kind = 'now',
    home = false,
    visible = false,
    consultation = false,
    optionsKey,
    machines,
    signature,
    jobKey;
  function update() {
    if (consultation) {
      const pending = flowActivity(state()).jobs.filter((j) => j.target === 'consultation');
      const key = JSON.stringify(pending);
      if (key !== optionsKey) {
        optionsKey = key;
        document.getElementById('attention-list').hidden = !pending.length;
        picker.replaceChildren(
          new Option('確認・報告を選択（' + pending.length + '件）', ''),
          ...pending.map(
            (j) =>
              new Option(
                [
                  needsYourReply(j) ? '【要回答】あなたへの質問' : j.progress,
                  j.projectLabel,
                  j.detail,
                ].join(' · '),
                j.id,
              ),
          ),
        );
      }
      picker.disabled = !connected();
      const id = selected()?.id;
      const value = pending.some((j) => j.id === id) ? id : '';
      if (picker.value !== value) picker.value = value;
    }
    if (!visible && !home) return;
    const current = state();
    const online = connected();
    const activity = online && (home || kind === 'now') ? flowActivity(current) : null;
    if (home || kind === 'now')
      command.update(
        online ? machines : null,
        activity,
        online ? current.reviewQueue : null,
        current.roles,
      );
    if (home) return;
    document.getElementById('command').hidden = kind !== 'now';
    site.hidden = !current.flowSite;
    if (current.flowSite && site.getAttribute('href') !== current.flowSite)
      site.href = current.flowSite;
    document.getElementById('flow-test').hidden = kind !== 'pr';
    const main = machines?.config.localName || 'メイン';
    const peer = machines?.config.peerName || 'サブ';
    list.hidden = kind !== 'now' || !online;
    inbox.hidden = list.hidden || !activity?.personal;
    if (kind !== 'now') {
      const key = JSON.stringify([kind, main, peer, scenario.value]);
      if (key === signature) return;
      signature = key;
      map.replaceChildren(
        node('p', '仕組みの説明 · 実行中の依頼には影響しません', 'flow-note'),
        path(guide(kind, main, peer, scenario.value)),
      );
      if (kind === 'pr')
        map.append(
          node(
            'p',
            peer +
              ' の PR レビューは、スワップの空きが 512 MiB 以上なら空きメモリ 150 MiB 以上、それ以外は 300 MiB 以上が必要です。メモリ圧力が正常、スワップ書き出し増分なし、CPU 使用率 85% 未満、各保存先に 1 GiB 以上の空きも確認します。両方で実行できない場合は待機します。',
          ),
        );
      if (kind === 'ask')
        map.append(
          node(
            'p',
            '例　両方が実行可能で、' +
              main +
              ' が 1,840 MiB、' +
              peer +
              ' が 2,048 MiB なら、' +
              peer +
              ' で実行します。新規質問の空きメモリ基準は PR レビューとは別です。',
          ),
        );
      return;
    }
    if (!online) {
      signature = null;
      map.replaceChildren(
        node('p', 'Office と接続できていないため、現在の稼働状況は不明です。', 'flow-note'),
      );
      return;
    }
    const { jobs, working } = activity;
    const queue = current.reviewQueue;
    const expedition = current.expeditionStatus;
    const lastTask = current.runs
      .flatMap((r) => r.tasks || [])
      .reduce(
        (a, t) =>
          t.roleId === 'commander' && t.model && (!a || t.startedAt > a.startedAt) ? t : a,
        null,
      );
    const model = lastTask ? [lastTask.model, lastTask.effort].filter(Boolean).join(' / ') : '';
    const graph = networkRows(current, projects(), liveTasks(current, projects(), stopping));
    const key = JSON.stringify([
      graph,
      kind,
      machines,
      current.roles.map((r) => [r.id, r.name, r.title, r.species]),
      [...working],
      queue,
      expedition,
      model,
    ]);
    if (key !== signature) {
      signature = key;
      const { local, peer: remote, last, config } = machines || {};
      const note =
        machines === null
          ? 'Mac の負荷を取得できませんでした'
          : !machines
            ? 'Mac の負荷を確認中…'
            : '負荷の計測 ' + clock(local.at) + ' · 表示中は15秒ごとに更新';
      const mode = { auto: '自動振り分け', monitor: '負荷のみ確認', off: '振り分けオフ' }[
        config?.mode
      ];
      const details = node('details', '', 'load-details');
      const previous = map.querySelector('.load-details');
      const focused = previous?.contains(document.activeElement);
      details.open = previous?.open || false;
      details.append(
        node('summary', 'CPU・メモリ・ディスクの詳細'),
        node('p', main + '　' + metrics(local?.load)),
        node(
          'p',
          peer +
            '　' +
            (remote?.state === 'online'
              ? metrics(remote.load)
              : states[remote?.state] || '状態不明'),
        ),
      );
      map.replaceChildren(
        node('p', [mode, note].filter(Boolean).join('　·　'), 'flow-note'),
        details,
      );
      if (focused) details.querySelector('summary').focus({ preventScroll: true });
      if (remote?.error) map.append(node('p', peer + '　' + remote.error, 'flow-warning'));
      if (last)
        map.append(
          node(
            'p',
            '直近の振り分け ' +
              clock(last.at) +
              '　' +
              ({ local: main, peer, waiting: '待機中' }[last.destination] || '要確認') +
              ' · ' +
              last.reason,
          ),
        );
      const team = node('ul', '', 'flow-team office-only');
      for (const role of current.roles) {
        const busy = working.has(role.id);
        const item = node('li', '', busy ? 'is-busy' : '');
        const figure = node('div', '');
        figure.setAttribute('aria-hidden', 'true');
        figure.innerHTML =
          avatars[role.species] || avatars[roleDefaults[role.id]?.species] || avatars.momo;
        item.append(
          figure,
          node('strong', role.name),
          node('small', role.title),
          node('span', busy ? '作業中' : '待機中'),
        );
        team.append(item);
      }
      const diagram = node('div', '', 'engineer-only');
      renderNetwork(diagram, current.roles, graph, true);
      map.append(node('h2', 'AI社員の担当状況'), team, diagram);
      const pr = node(
        'p',
        queue
          ? 'PRレビュー　実行中 ' +
              queue.running +
              '件　待機 ' +
              queue.waiting +
              '件　要確認 ' +
              queue.attention +
              '件'
          : 'PRレビューの情報はありません。',
        'flow-review',
      );
      for (const row of queue?.items || []) {
        if (
          ![
            'running',
            'waiting',
            'review_pending',
            'needs_attention',
            'starting',
            'preparing',
            'cancelling',
          ].includes(row.status)
        )
          continue;
        const location =
          row.status === 'running' && row.destination
            ? row.destination === 'peer'
              ? peer
              : main
            : '';
        const phase = {
          running: '実行中',
          waiting: '待機中',
          review_pending: 'レビュー待ち',
          needs_attention: '要確認',
          starting: '起動中',
          preparing: '準備中',
          cancelling: '中止中',
        }[row.status];
        pr.append(
          node(
            'span',
            [row.repo + ' #' + row.pr, phase, location, row.reason].filter(Boolean).join(' · '),
          ),
        );
      }
      if (queue?.error) pr.append(node('span', queue.error));
      if (expedition)
        pr.append(
          node(
            'span',
            '探検隊　' +
              (expedition.running ? '探検中' : expedition.enabled ? '定期実行オン' : 'オフ'),
          ),
        );
      if (model) pr.append(node('span', '直近の指揮官の起動指定　' + model));
      map.append(pr);
    }
    const next = JSON.stringify([jobs, main, peer]);
    if (next === jobKey) return;
    jobKey = next;
    const { questions, activity: ongoing, reports } = groupFlowJobs(jobs);
    const focused = document.activeElement;
    const focusId = (list.contains(focused) || inbox.contains(focused)) && focused.dataset.run;
    const expanded = list.querySelector('details')?.open;
    const jobButton = (job) => {
      const button = node('button', '');
      button.type = 'button';
      button.dataset.run = job.id;
      button.onclick = () => open(job.target, job.id);
      if (needsYourReply(job)) {
        const body = node('span', '');
        body.append(
          node('small', [job.projectLabel, job.from].filter(Boolean).join('　/　')),
          node('strong', job.detail || job.requestLabel),
        );
        button.append(node('b', '要回答'), body, node('em', '確認して回答 →'));
        return button;
      }
      const destination = { local: main, peer, waiting: '振り分け待ち', unknown: '実行先を要確認' }[
        job.destination
      ];
      button.append(
        node('strong', job.progress),
        node('span', [job.projectLabel, job.detail, destination].filter(Boolean).join(' · ')),
        node('b', job.kind === 'results' ? '報告を読む →' : '詳細 →'),
      );
      return button;
    };
    inbox.replaceChildren();
    if (questions.length) {
      const title = node('h2', 'あなたの回答が必要です（' + questions.length + '件）');
      title.id = 'flow-questions-title';
      inbox.append(title, ...questions.map(jobButton));
    }
    list.replaceChildren(node('h2', '進行中の依頼と確認事項'));
    list.append(
      node(
        'p',
        !jobs.length
          ? '進行中の依頼や確認事項はありません。'
          : '全案件の作業状況と受付側の確認、担当者からの報告です。' +
              (questions.length
                ? 'あなたへの質問は画面上部にあります。'
                : 'あなたの回答待ちはありません。'),
        'flow-note',
      ),
      ...ongoing.map(jobButton),
    );
    if (reports.length) {
      const details = node('details', '');
      details.open = Boolean(expanded);
      details.append(
        node('summary', '指摘・報告（返信不要）　' + reports.length + '件'),
        ...reports.map(jobButton),
      );
      list.append(details);
    }
    if (focusId)
      [...inbox.querySelectorAll('button'), ...list.querySelectorAll('button')]
        .find((button) => button.dataset.run === focusId)
        ?.focus({ preventScroll: true });
  }
  for (const button of tabs)
    button.onclick = () => {
      kind = button.dataset.flow;
      for (const tab of tabs) tab.setAttribute('aria-pressed', String(button === tab));
      update();
    };
  return {
    show(page) {
      if (page !== 'flow' && page !== 'office') machines = undefined;
      home = page === 'office';
      command.show(page);
      visible = page === 'flow';
      consultation = page === 'consultation';
      update();
    },
    machines(value) {
      machines = value;
      update();
    },
    update,
  };
}
