'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const api = window.letter;
  const picker = $('picker'),
    report = $('report'),
    draft = $('draft'),
    action = $('action'),
    destination = $('destination');
  const states = {
    completed: '完了',
    cancelled: '中止',
    queued: '開始待ち',
    running: '進行中',
    needs_attention: '作業停止',
    failed: '停止',
    working: '作業中',
    blocked: '停止',
    done: '終了',
    verified: '確認済み',
    unverified: '未確認',
    awaiting_user: '回答待ち',
    consulting: '相談中',
    retrying: '再検証中',
    retry_failed: '再試行で未解決',
    resolved: '対応終了',
    exhausted: '相談上限',
    instructed: '方針決定',
  };
  const actions = {
    investigate: '提案を調査（読み取り専用）',
    ask: '追加質問（読み取り専用）',
    answer: 'モカに回答',
    revise: '修正を依頼',
    start: '通常依頼として着手',
  };
  const drafts = new Map();
  const pendingKey = 'desk.pending';
  let sequence = 0,
    tab,
    current,
    proposals,
    key,
    review,
    sending = false;
  const time = (value) => (value ? new Date(value).toLocaleString('ja-JP') : '');
  const feedback = (value) => {
    $('feedback').textContent = value;
  };
  const add = (parent, tag, value) => {
    const el = document.createElement(tag);
    el.textContent = value;
    parent.append(el);
    return el;
  };
  function rich(parent, body) {
    if (!body) return;
    if (window.OfficeMarkdown) parent.append(window.OfficeMarkdown.markdown(body));
    else add(parent, 'p', body);
  }
  function details(title, body, plain = false) {
    const block = add(report, 'details', '');
    add(block, 'summary', title);
    if (body) {
      if (plain) add(block, 'pre', body);
      else rich(block, body);
    }
    return block;
  }
  function expandReply() {
    $('compose').hidden = $('confirm').hidden = false;
    $('reply').hidden = true;
    if (current?.consultation) report.scrollTop = 0;
    draft.focus();
  }
  $('reply').onclick = expandReply;
  function editDraft() {
    review = null;
    $('confirmation').hidden = $('change').hidden = $('deliver').hidden = true;
    $('confirmation').replaceChildren();
    draft.hidden = false;
    $('confirm').hidden = $('compose').hidden;
    action.disabled = destination.disabled = false;
    $('confirm').disabled =
      !current ||
      sending ||
      !!current.blocked ||
      !draft.value.trim() ||
      (action.value === 'start' && !destination.value) ||
      !!localStorage.getItem(pendingKey);
  }
  function clearDetail() {
    document.querySelectorAll?.('.artifact-view[open]').forEach((view) => view.close());
    current = key = null;
    draft.value = '';
    action.replaceChildren();
    destination.hidden = true;
    report.replaceChildren();
    $('compose').hidden = $('reply').hidden = true;
    editDraft();
    $('confirm').hidden = true;
    feedback('');
  }
  function chooseAction() {
    key = JSON.stringify([
      current.target.runId || current.target.id,
      current.target.consultationId,
      action.value,
      action.value === 'start'
        ? [destination.value, current.target.revision]
        : action.value === 'investigate'
          ? current.target.revision
          : null,
    ]);
    draft.placeholder =
      action.value === 'revise' || (action.value === 'answer' && current.revision)
        ? '修正してほしい内容を入力'
        : action.value !== 'answer'
          ? '追加で聞きたいことや、次の依頼を入力'
          : current.findings
            ? '追加で調べたいことがあれば入力'
            : !current.consultation?.explicit
              ? '追加情報があれば入力'
              : current.progress === '受付への確認依頼'
                ? '受付で確認できた結果や、未確認の点を入力'
                : '上の質問への回答を入力。回答例は編集できます';
    draft.value =
      drafts.get(key) ??
      (action.value === 'investigate' ? current.instruction : current.title) ??
      '';
    editDraft();
    feedback(
      current.blocked ||
        (current.kind === 'question'
          ? '読み取り専用です。実装は「新規」から別の依頼を作成してください。'
          : ''),
    );
  }
  function actionLabel(id) {
    if (id === 'answer' && current?.revision) return '修正を依頼';
    if (id === 'answer' && current?.consultation?.explicit === false)
      return '追加情報を伝える（任意）';
    if (id === 'answer' && current?.findings) return '追加質問（任意・読み取り専用）';
    if (id === 'answer' && current?.progress === '受付への確認依頼')
      return '確認結果をモカに伝える';
    return actions[id];
  }
  function compose(options) {
    for (const id of options) action.add(new Option(actionLabel(id), id));
    if (!options.length) return;
    $('compose').hidden = false;
    chooseAction();
  }
  function renderFiles(data) {
    if (!data.artifacts?.length) return;
    const load = (artifactId) => api.desk('artifact', { runId: data.target.runId, artifactId });
    report.append(window.OfficeMarkdown.artifactButtons(data.artifacts, load));
    const preview = data.artifacts.find((file) => file.id === 'preview');
    if (preview)
      add(report, 'button', preview.label + ' を開く').onclick = async () => {
        const seq = sequence;
        try {
          await load(preview.id);
        } catch (e) {
          if (seq === sequence) feedback(e.message + ' 「更新」で再確認できます。');
        }
      };
  }
  function renderRecords(data) {
    add(report, 'h2', data.label + ' · ' + (data.progress || 'チャット')).className =
      'record-heading';
    renderFiles(data);
    const reception = data.progress === '受付への確認依頼';
    const { chatThread, deskMessages } = window.OfficeMarkdown;
    report.append(
      chatThread(deskMessages(data), {
        finalContent:
          data.final ||
          (data.status === 'completed' && data.kind === 'question'
            ? data.tasks.findLast((t) => t.role === 'commander')?.content
            : null),
        openQuestion:
          data.consultation?.explicit && !data.target.answered
            ? () => open('history', data.target.runId)
            : null,
        openLabel: reception ? '受付への確認内容を見る' : '質問の確認画面を開く',
      }),
    );
    if (data.parent)
      add(report, 'button', '継続元のやり取りを見る').onclick = () => open('records', data.parent);
    if (data.reference)
      add(report, 'button', '参照した依頼を見る').onclick = () => open('records', data.reference);
    if (!data.tasks.length && !data.final && !data.recordedQuestion && !data.recordedError)
      add(report, 'p', '担当の記録はまだありません。');
    add(report, 'small', time(data.createdAt) + ' · ' + data.target.runId.slice(0, 8)).className =
      'record-stamp';
  }
  function renderRun(data) {
    current = data;
    const { target, consultation: q } = data;
    add(report, 'h2', data.label + ' · ' + (data.progress || states[data.status] || data.status));
    const showContext =
      !target.answered &&
      data.decisionContext &&
      window.OfficeMarkdown?.decisionPanel &&
      ['needs_attention', 'failed', 'completed'].includes(data.status);
    const panel = (shown = []) =>
      window.OfficeMarkdown.decisionPanel(data.decisionContext, {
        addition: data.additions.at(-1),
        shown,
        rationale: q?.rationale,
        completed: data.status === 'completed',
      });
    const snippet = (s) => (s.length > 95 ? s.slice(0, 95) + '…' : s);
    if (data.revision) {
      const box = add(report, 'article', '');
      box.className = data.revision.repair ? 'repair' : 'report-only';
      add(box, 'strong', '返信不要 · ' + data.revision.summary);
      for (const issue of data.revision.issues) rich(box, issue);
      if (data.revision.repair && !data.blocked)
        add(box, 'button', '修正の続きの依頼文を入力欄に入れる').onclick = () => {
          action.value = target.consultationId ? 'answer' : 'revise';
          chooseAction();
          if (!draft.value.trim()) {
            draft.value = '前回の未解決の指摘を元の依頼範囲で修正し、再検証してください。';
            draft.oninput();
          }
          expandReply();
        };
    } else if (q) {
      const box = add(report, 'article', '');
      const reception = data.progress === '受付への確認依頼';
      const explicit = q.explicit !== false;
      const personal = explicit && data.progress === 'あなたへの質問' && !target.answered;
      if (personal) {
        box.className = 'needs-reply';
        add(box, 'span', '要回答').className = 'reply-flag';
      } else if (!explicit || reception) box.className = 'report-only';
      add(
        box,
        'strong',
        (data.sender || 'モカ') +
          ' から' +
          (reception
            ? '受付のCodexへ · 本人の返信は不要です'
            : explicit
              ? 'あなたへ · 回答してほしいこと'
              : 'の状況報告 · 質問なし'),
      );
      const promptText = q.question;
      if (promptText && window.OfficeMarkdown) {
        const prompt = add(box, 'div', '');
        prompt.className = 'question-body';
        rich(prompt, promptText);
      } else add(box, 'h3', promptText || '担当が処理を続けられませんでした。');
      const reason = q.rationale || data.decisionContext?.reason;
      if (reason && reason !== promptText && reason !== q.recommendation && reason.length <= 200) {
        add(box, 'strong', explicit ? '確認が必要な理由' : '停止した理由');
        rich(box, reason);
      }
      if (reception)
        add(box, 'p', '受付のCodexが確認する項目です。すでに結果をご存じの場合は補足できます。');
      else if (!explicit)
        add(
          box,
          'p',
          '具体的な質問は届いていません。再開する場合は、追加情報や変更した条件を教えてください。',
        );
      if (q.recommendation) {
        const example = add(box, 'div', '');
        example.className = 'answer-example';
        add(
          example,
          'strong',
          explicit && !reception ? '回答例（編集できます）' : '次の手順の提案',
        );
        rich(example, q.recommendation);
      }
      if (!data.blocked) {
        const answer = (suggestion) => {
          action.value = 'answer';
          chooseAction();
          if (suggestion && !draft.value.trim()) {
            draft.value = suggestion;
            draft.oninput();
          }
          expandReply();
        };
        if (q.recommendation && explicit && !reception)
          add(box, 'button', 'おすすめを回答欄に入れる').onclick = () => answer(q.recommendation);
        add(
          box,
          'button',
          reception ? '確認結果を書く' : explicit ? '自分の言葉で答える' : '追加情報を書く',
        ).onclick = () => answer();
      }
      if (showContext) {
        const context = panel([
          promptText,
          ...(promptText || '').split('\n'),
          q.recommendation,
          reason?.length <= 200 ? reason : '',
        ]);
        if (context.childElementCount) {
          const more = details('元の依頼・判断の根拠');
          more.append(context);
        }
      } else if (reason?.length > 200) details('判断の理由', reason);
      if (q.detail && ![promptText, reason, q.recommendation].includes(q.detail))
        details('相談の詳細', q.detail);
    } else if (data.findings) {
      const box = add(report, 'article', '');
      box.className = 'report-only';
      add(box, 'strong', (data.sender || 'モカ') + ' からの報告 · 返信不要');
      for (const item of data.findings) rich(box, item);
    } else if (data.stopReason) {
      const box = add(report, 'article', '');
      box.className = 'repair';
      add(box, 'strong', '停止した理由 · 質問は届いていません');
      rich(box, data.stopReason);
    }
    if (showContext && !q) {
      const context = panel([
        data.revision?.summary,
        ...(data.revision?.issues || data.findings || []),
        data.stopReason,
        data.final,
      ]);
      if (context.childElementCount) report.append(context);
    }
    if (data.work?.length) add(report, 'p', data.work.join('、'));
    if (!showContext && data.original)
      add(
        report,
        'p',
        (data.kind === 'question' ? '元の質問　' : '元の指示　') + snippet(data.original),
      );
    add(report, 'button', 'この依頼のチャットを見る').onclick = () => open('records', target.runId);
    if (!showContext && data.additions.length)
      add(report, 'p', '最新の追加　' + snippet(data.additions.at(-1)));
    add(
      report,
      'small',
      time(data.updatedAt || data.createdAt) + '　実行 ' + target.runId,
    ).className = 'record-stamp';
    if (target.answered)
      add(report, 'p', 'この相談には回答済みです。続きは新しい実行を選んでください。');
    if (!showContext || data.additions.length > 1)
      details(
        '元の依頼と追加のやりとり',
        [
          data.original,
          ...data.additions.map((v, i) => '追加 ' + (i + 1) + '　' + v),
          data.parent && '継続元 ' + data.parent,
          data.reference && '参照元 ' + data.reference,
        ]
          .filter(Boolean)
          .join('\n\n'),
      );
    if (data.parent)
      add(report, 'button', '継続元を見る').onclick = () => open('history', data.parent);
    if (data.reference)
      add(report, 'button', '参照した依頼を見る').onclick = () => open('history', data.reference);
    if (data.findings)
      details(
        '回答の全文',
        data.consultation?.detail || data.tasks.at(-1)?.content || data.tasks.at(-1)?.summary,
      );
    else if (data.final) details('最終回答', data.final).open = true;
    else if (!q)
      add(
        report,
        'p',
        data.tasks.length ? '途中の成果を表示しています。' : 'まだ成果はありません。',
      );
    renderFiles(data);
    if (data.tasks.length) add(report, 'h2', '担当ごとの成果と検証');
    for (const t of data.tasks) {
      const block = details(
        t.name + ' · ' + (t.attempt || 1) + '回目 · ' + (states[t.status] || t.status),
        [...new Set([time(t.startedAt), t.summary, t.content, ...t.checks])]
          .filter((v) => v && v !== data.final)
          .join('\n\n'),
      );
      for (const v of t.verification)
        add(
          block,
          'p',
          '【' +
            (v.status === 'failed' ? '失敗' : states[v.status]) +
            '】' +
            v.subject +
            '\n' +
            v.evidence,
        );
    }
    if (data.history.length) add(report, 'h2', '判断と再検証の履歴');
    for (const e of data.history) {
      const block = details(
        time(e.at) +
          ' · ' +
          e.role +
          ' · ' +
          (e.status === 'awaiting_user' ? data.progress : states[e.status] || e.status),
        [
          e.reason,
          e.summary,
          e.decision,
          e.outcome && '再試行 ' + e.outcome.attempt + '　' + e.outcome.summary,
        ]
          .filter(Boolean)
          .join('\n\n'),
      );
      for (const v of e.outcome?.verification || [])
        add(
          block,
          'p',
          '【' +
            (v.status === 'failed' ? '失敗' : states[v.status]) +
            '】' +
            v.subject +
            '　' +
            v.evidence,
        );
    }
    compose(
      target.answered
        ? data.kind === 'question'
          ? []
          : ['ask']
        : data.revision && target.consultationId
          ? ['ask', 'answer']
          : q || data.findings
            ? data.kind === 'question'
              ? ['answer']
              : ['answer', 'ask']
            : data.kind === 'question'
              ? ['ask']
              : ['ask', 'revise'],
    );
    if (
      !target.answered &&
      (q ||
        data.revision ||
        data.findings ||
        data.status === 'failed' ||
        data.status === 'needs_attention') &&
      !draft.value
    ) {
      $('compose').hidden = $('confirm').hidden = true;
      $('reply').hidden = !!data.blocked;
      $('reply').textContent =
        data.progress === '受付への確認依頼'
          ? '確認結果を伝える（任意）'
          : q?.explicit
            ? '回答を書く'
            : data.kind === 'question'
              ? '追加で質問する（任意）'
              : '追加で依頼・質問する（任意）';
    }
  }
  async function renderProposal(p, seq) {
    const target = { id: p.id, revision: p.revision };
    current = { ...p, target, original: p.title };
    if (p.evidence) {
      add(report, 'small', p.label + '　·　優先度 ' + p.priority + '　·　Officeの履歴から');
      add(report, 'h2', p.title);
    } else {
      add(report, 'h2', 'モカの提案 · 探検隊');
      add(report, 'p', p.title);
    }
    add(report, 'p', p.reason);
    if (p.evidence) {
      const sources = details('根拠の履歴 ' + p.evidence.length + '件');
      for (const entry of p.evidence)
        add(sources, 'button', time(entry.at) + ' · #' + entry.id.slice(0, 8)).onclick = () =>
          open('records', entry.id);
    }
    const button = add(report, 'button', p.deferred ? '提案に戻す' : 'あとで確認');
    button.onclick = async () => {
      button.disabled = true;
      try {
        await api.desk('defer', { target });
        if (seq === sequence) await open('ideas', p.id);
      } catch (e) {
        if (seq === sequence) feedback(e.message);
      }
    };
    if (p.evidence) {
      compose(['investigate']);
      return;
    }
    const projects = await api.projects();
    if (seq !== sequence) return;
    destination.hidden = false;
    destination.replaceChildren(new Option('案件を選択', ''));
    for (const p of projects) destination.add(new Option(p.label, p.id));
    if (!projects.length) current.blocked = 'Officeで対象案件の登録を確認してください。';
    compose(['start']);
  }
  async function select() {
    const seq = ++sequence;
    clearDetail();
    if (!picker.value) return feedback('対象を選んでください。');
    feedback('読み込み中…');
    try {
      if (tab === 'ideas')
        await renderProposal(
          proposals.find((p) => p.id === picker.value),
          seq,
        );
      else {
        const data = await api.desk('detail', { runId: picker.value });
        if (seq !== sequence || data.target.runId !== picker.value) return;
        feedback('');
        if (tab === 'records') renderRecords(data);
        else renderRun(data);
      }
      if (seq === sequence) {
        report.scrollTop = 0;
        if (!sending && tab !== 'records') await resolvePending(seq);
      }
    } catch (e) {
      if (seq === sequence) feedback(e.message + ' 「更新」で再確認してください。');
    }
  }
  async function resolvePending(seq) {
    const requestId = localStorage.getItem(pendingKey);
    if (!requestId) return;
    const { id } = await api.desk('receipt', { requestId });
    if (seq !== sequence || requestId !== localStorage.getItem(pendingKey)) return;
    localStorage.removeItem(pendingKey);
    if (current) editDraft();
    feedback(
      id
        ? '受付済みです。実行 ' + id + ' を開いてください。'
        : '未受付です。宛先と内容をもう一度確認してください。',
    );
    if (id) $('confirm').disabled = true;
    return id;
  }
  async function open(next, id, role) {
    const seq = ++sequence;
    clearDetail();
    picker.replaceChildren();
    const filters = $('filters');
    filters.hidden = true;
    filters.replaceChildren();
    if (next === 'records' && tab !== 'records') {
      $('keywords').value = '';
      $('category').value = '';
    }
    tab = next;
    $('lookup').hidden = tab !== 'records';
    edit();
    document.querySelector('form').hidden = tab !== 'new';
    $('desk').hidden = tab === 'new' || tab === 'close';
    $('refresh').hidden = tab === 'new';
    for (const name of ['new', 'history', 'records', 'ideas'])
      $(name).setAttribute('aria-current', String(tab === name));
    if ($('desk').hidden) return;
    feedback('履歴を確認中…');
    try {
      const list = await api.desk(
        'list',
        tab === 'records'
          ? { history: true, query: $('keywords').value, category: $('category').value }
          : {},
      );
      if (seq !== sequence) return;
      proposals = list.proposals;
      if (tab === 'records') {
        for (const r of list.runs)
          picker.add(
            new Option(
              (r.kind === 'question' ? '質問' : '依頼') +
                ' · ' +
                r.label +
                ' · ' +
                time(r.createdAt) +
                ' · ' +
                (r.title || '無題') +
                (r.archived ? ' · 保管済み' : ''),
              r.id,
            ),
          );
        if (list.unreadable) add(filters, 'span', list.unreadable + '件は読めませんでした');
        filters.hidden = false;
        add(filters, 'small', list.runs.length + '件 · 読み取り専用');
      } else if (tab === 'ideas') {
        if (list.unreadable) {
          add(filters, 'small', '一部の履歴を読み込めませんでした。');
          filters.hidden = false;
        }
        for (const p of proposals)
          picker.add(
            new Option(
              (p.deferred ? '保留 · ' : '') +
                (p.priority ? '優先度 ' + p.priority + ' · ' + p.label + ' · ' : '探検隊 · ') +
                p.title,
              p.id,
            ),
          );
      } else {
        const rows = list.runs.filter((r) => !role || r.roles.includes(role));
        const rank = (r) =>
          r.waiting && r.progress === 'あなたへの質問'
            ? -1
            : ['running', 'queued'].includes(r.status)
              ? 0
              : r.waiting
                ? 1
                : 2;
        rows.sort((a, b) => rank(a) - rank(b));
        const groups = [
          ['すべて', () => true],
          ['進行中', (r) => rank(r) === 0],
          ['要回答', (r) => rank(r) === -1],
          ['受付へ', (r) => r.waiting && r.progress === '受付への確認依頼'],
          [
            '停止・相談',
            (r) =>
              r.progress === '自動修正が停止' ||
              r.progress === '作業停止' ||
              (r.waiting && !['あなたへの質問', '受付への確認依頼'].includes(r.progress)),
          ],
          ['報告', (r) => ['指摘・未確認点', 'レビュー指摘あり'].includes(r.progress)],
        ];
        filters.hidden = false;
        for (const [label, match] of groups) {
          const group = rows.filter(match);
          const button = add(filters, 'button', label + ' ' + group.length);
          button.disabled = !group.length;
          if (label === '要回答' && group.length) button.className = 'needs-reply';
          button.setAttribute('aria-pressed', String(label === 'すべて'));
          button.onclick = () => {
            for (const b of filters.children) b.setAttribute('aria-pressed', String(b === button));
            picker.replaceChildren();
            populate(group);
            select();
          };
        }
        populate(rows);
        function populate(rows) {
          if (role && rows.length > 1) picker.add(new Option('担当案件を選択', ''));
          for (const r of rows)
            picker.add(
              new Option(
                (rank(r) === -1 ? '【要回答】' : '') +
                  (r.progress || states[r.status]) +
                  (['レビュー指摘あり', '自動修正が停止', '指摘・未確認点'].includes(r.progress)
                    ? '（返信不要）'
                    : '') +
                  ' · ' +
                  r.label +
                  ' · ' +
                  r.requestLabel +
                  ' #' +
                  r.id.slice(0, 6) +
                  ' · ' +
                  time(r.createdAt) +
                  (r.status === 'running' ? ' · ' + r.work.join('、') : ''),
                r.id,
              ),
            );
        }
      }
      if (id) {
        picker.value = id;
        if (picker.value !== id) {
          if (tab === 'ideas') return feedback('この提案は利用できません。');
          picker.add(new Option('指定した履歴 · ' + id, id));
          picker.value = id;
        }
      }
      if (!picker.options.length)
        return feedback(
          tab === 'ideas' ? '未着手の提案はありません。' : '該当する履歴はありません。',
        );
      await select();
    } catch (e) {
      if (seq === sequence) feedback(e.message + ' 「更新」で再確認してください。');
    }
  }
  function payload() {
    return {
      action: action.value,
      target: current.target,
      instruction: draft.value.trim(),
      readOnly: current.kind === 'question' || action.value === 'investigate',
      ...(action.value === 'start' ? { projectId: destination.value } : {}),
    };
  }
  draft.oninput = () => {
    drafts.set(key, draft.value);
    editDraft();
  };
  action.onchange = destination.onchange = chooseAction;
  picker.onchange = select;
  $('confirm').onclick = () => {
    if (!current || $('confirm').hidden || $('confirm').disabled || sending) return;
    review = payload();
    const preview = $('confirmation');
    preview.replaceChildren();
    add(preview, 'h2', '送信前の確認');
    add(
      preview,
      'strong',
      (review.action === 'start' ? destination.selectedOptions[0]?.textContent : current.label) ||
        '個別案件',
    );
    add(
      preview,
      'p',
      actionLabel(action.value) +
        (review.readOnly && action.value !== 'investigate' ? ' · 読み取り専用' : ''),
    );
    if (current.consultation?.explicit)
      add(preview, 'p', '質問　' + current.consultation.question).className = 'review-question';
    add(
      preview,
      'h3',
      review.action === 'answer' && current.consultation?.explicit ? 'あなたの回答' : '送信内容',
    );
    add(preview, 'p', review.instruction).className = 'review-text';
    if (review.action === 'answer')
      add(preview, 'p', '送信すると元の依頼を引き継いだ新しい実行が始まります。');
    if (review.action === 'investigate') {
      add(preview, 'p', '履歴の集計と日時を添付（原文は送信しません）');
      add(preview, 'p', '根拠　' + current.reason);
    }
    const origin = add(preview, 'details', '');
    add(origin, 'summary', '元の依頼と対象を確認');
    add(origin, 'small', current.target.runId || current.target.id);
    if (current.original) add(origin, 'p', current.original);
    preview.scrollTop = 0;
    action.disabled = destination.disabled = draft.hidden = $('confirm').hidden = true;
    $('confirmation').hidden = $('change').hidden = $('deliver').hidden = false;
    $('confirmation').focus();
  };
  $('change').onclick = () => {
    editDraft();
    draft.focus();
  };
  $('deliver').onclick = async (event) => {
    if (event?.detail > 1) return;
    if (
      sending ||
      !review ||
      !current ||
      JSON.stringify(payload()) !== JSON.stringify(review) ||
      localStorage.getItem(pendingKey)
    )
      return;
    const seq = sequence,
      requestId = crypto.randomUUID(),
      sentKey = key,
      body = review;
    localStorage.setItem(pendingKey, requestId);
    sending = true;
    review = null;
    $('deliver').disabled = true;
    feedback('受付を確認中…');
    let id;
    try {
      ({ id } = await api.desk('submit', { ...body, requestId }));
      if (!id) throw Error('受付結果が不明です。');
      localStorage.removeItem(pendingKey);
    } catch (e) {
      try {
        if (seq === sequence) id = await resolvePending(seq);
        if (!id && seq === sequence)
          feedback(e.message + ' 未受付です。対象を更新して再確認してください。');
      } catch {
        if (seq === sequence)
          feedback('受付を確認できません。「更新」で照合するまで再送できません。');
      }
    } finally {
      sending = false;
      $('deliver').disabled = false;
      if (id) drafts.delete(sentKey);
      if (seq === sequence && id) {
        await open('history', id);
        if (tab === 'history' && picker.value === id) feedback('受け付けました。実行 ' + id);
      } else if (current) {
        editDraft();
        if (seq !== sequence && localStorage.getItem(pendingKey))
          feedback('直前の受付状況を「更新」で照合してください。');
      }
    }
  };
  $('search-records').onclick = () => open('records');
  $('category').onchange = () => open('records');
  $('keywords').onkeydown = (e) => {
    if (e.key === 'Enter' && !e.isComposing) open('records');
  };
  $('track').onclick = () => {
    if (received) open('history', received);
  };
  $('show-flow').onclick = async () => {
    try {
      await api.showFlow();
    } catch {
      if (tab === 'new')
        statusMessage('稼働状況を開けません。Office の接続を確認してください。', true);
      else feedback('稼働状況を開けません。Office の接続を確認してください。');
    }
  };
  $('dismiss').onclick = () => window.close();
  $('refresh').onclick = () => open(tab, picker.value);
  for (const name of ['new', 'history', 'records', 'ideas']) {
    $(name).onclick = () => {
      const sameRun =
        (tab === 'records' && name === 'history') || (tab === 'history' && name === 'records');
      return open(name, sameRun ? picker.value : null);
    };
  }
  api.onSelect(({ target, id }) =>
    target === 'list'
      ? open('history', null, id)
      : ['new', 'close', 'ideas'].includes(target)
        ? open(target)
        : open('history', id),
  );
})();
