const labels = { incident: '障害の再発', pr: '開発の待ち', routine: '反復作業' };
const stamp = new Intl.DateTimeFormat('ja-JP', {
  timeZone: 'Asia/Tokyo',
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

function add(parent, tag, text = '', className) {
  const el = document.createElement(tag);
  el.textContent = text;
  if (className) el.className = className;
  parent.append(el);
  return el;
}
function link(parent, id, text) {
  const a = add(parent, 'a', text);
  a.href = '/?run=' + encodeURIComponent(id) + '#talk';
  a.target = '_blank';
  a.rel = 'noopener';
  return a;
}

export function mountSuggestions(mutate) {
  const list = document.getElementById('suggestion-list');
  const status = document.getElementById('suggestion-status');
  const feedback = document.getElementById('suggestion-feedback');
  const update = document.getElementById('suggestion-refresh');
  let signature,
    busy = false;
  function card(p, open) {
    const target = { id: p.id, revision: p.revision };
    const row = add(list, 'details');
    row.open = open;
    const summary = add(row, 'summary');
    add(
      summary,
      'span',
      p.deferred ? '保留中' : '優先度 ' + p.priority,
      'suggestion-mark',
    ).dataset.level = p.deferred ? '' : p.priority;
    add(summary, 'strong', p.title);
    add(summary, 'small', p.label + ' · ' + labels[p.kind]);
    add(row, 'p', p.reason);
    const refs = add(row, 'details');
    add(refs, 'summary', '根拠の履歴 ' + p.evidence.length + '件（日本時間）');
    for (const { id, at } of p.evidence)
      link(refs, id, stamp.format(new Date(at)) + ' · #' + id.slice(0, 8));
    const review = add(row, 'details');
    add(review, 'summary', '調査内容を確認');
    add(review, 'p', p.instruction);
    add(
      review,
      'p',
      '集計と根拠の日時を添え、元の案件で調査します。履歴の原文は送信しません。',
      'suggestion-note',
    );
    const send = add(review, 'button', '読み取り専用で調査を依頼', 'primary-button');
    const defer = add(row, 'button', p.deferred ? '提案に戻す' : 'あとで確認', 'text-button');
    defer.onclick = () =>
      act(async () => {
        await mutate('/api/desk/defer', 'POST', { target });
        feedback.textContent = p.deferred
          ? '提案に戻しました。'
          : '保留にしました。新しい根拠が加わると再び提案します。';
      });
    send.onclick = () =>
      act(async () => {
        const requestId = crypto.randomUUID();
        let id;
        try {
          ({ id } = await mutate('/api/questions', 'POST', {
            action: 'investigate',
            target,
            requestId,
            instruction: p.instruction,
          }));
        } catch (error) {
          const receipt = await mutate('/api/desk/receipt', 'POST', { requestId });
          if (!receipt.id) throw error;
          id = receipt.id;
        }
        feedback.textContent = '調査を依頼しました。';
        link(feedback, id, '進捗を開く');
      });
  }
  async function act(task) {
    if (busy) return;
    busy = true;
    list.inert = true;
    feedback.textContent = '確認しています…';
    try {
      await task();
    } catch (error) {
      feedback.textContent = error.message;
    } finally {
      list.inert = false;
      busy = false;
      await refresh();
      update.focus({ preventScroll: true });
    }
  }
  async function refresh() {
    if (busy || document.hidden || document.body.dataset.page !== 'office') return;
    busy = update.disabled = true;
    try {
      const { proposals, unreadable } = await mutate('/api/desk/list', 'POST', { ideasOnly: true });
      const active = proposals.filter((p) => !p.deferred).length;
      status.textContent =
        (active
          ? '優先順に' + active + '件 · 根拠は直近14日間のOffice履歴です。'
          : '直近14日間の履歴に、新しい提案はありません。') +
        (unreadable ? ' 一部の履歴を読み込めませんでした。' : '');
      const next = JSON.stringify(proposals.map((p) => p.revision));
      if (signature === next) return;
      const expanded = new Set(
        Array.from(list.children)
          .filter((el) => el.open)
          .map((el) => el.dataset.id),
      );
      list.replaceChildren();
      proposals.forEach((p, index) => {
        card(p, expanded.has(p.id) || (!signature && !p.deferred && index === 0));
        list.lastElementChild.dataset.id = p.id;
      });
      signature = next;
    } catch {
      status.textContent = '提案を取得できません。「更新」で再確認してください。';
      list.replaceChildren();
      signature = null;
    } finally {
      busy = update.disabled = false;
    }
  }
  update.onclick = refresh;
  window.setInterval(refresh, 30000);
  return refresh;
}
