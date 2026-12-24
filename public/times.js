export function mountTimes({ mutate, text }) {
  const panel = document.getElementById('times-panel'),
    list = document.getElementById('times-list'),
    feedback = document.getElementById('times-feedback');
  let last,
    latest = 0,
    busy = false;
  function button(label, action, item) {
    const el = text('button', label);
    el.type = 'button';
    el.onclick = async () => {
      if (busy) return;
      busy = true;
      latest++;
      for (const b of list.querySelectorAll('button')) b.disabled = true;
      feedback.textContent = '選択を保存しています…';
      try {
        const data = await mutate('/api/times', 'POST', {
          action,
          key: item.key,
          scope: item.scope ?? item.key,
        });
        feedback.textContent = {
          skip: '今回は投稿しません。',
          once: '今回の投稿を受け付けました。',
          always: item.label + ' の今回分と今後の自動投稿を受け付けました。',
          reset: item.label + ' は次回から毎回確認します。',
        }[action];
        render(data);
      } catch (e) {
        feedback.textContent = e.message;
        last = undefined;
      } finally {
        busy = false;
        for (const b of list.querySelectorAll('button')) b.disabled = false;
        void refresh();
      }
    };
    return el;
  }
  function render(data) {
    const signature = JSON.stringify(data);
    if (signature === last) return;
    last = signature;
    list.replaceChildren();
    panel.hidden = !data || !(data.pending.length || data.automatic.length || feedback.textContent);
    if (!data) return;
    const destination = '#' + data.channel + (data.thread ? ' の「Agent Office 用」スレッド' : '');
    if (data.pending.length) {
      list.append(
        text(
          'strong',
          'Slack  ' + destination + ' に投稿しますか？　' + data.pending.length + '件',
        ),
        text('p', '公開チャンネルには枠内の文面だけを送ります。'),
      );
      for (const item of data.pending) {
        const card = text('article', '');
        card.append(
          text('strong', item.label),
          text('p', item.task),
          text('div', item.text, 'times-preview'),
          button('今回だけ投稿', 'once', item),
          button('今回は投稿しない', 'skip', item),
        );
        const options = text('details', '');
        options.append(
          text('summary', 'この案件を自動投稿にする'),
          text(
            'p',
            '今回分と今後の「' +
              item.label +
              '」の完了を確認なしで投稿します。他の保留分は残ります。',
          ),
          button('今回から自動投稿', 'always', item),
        );
        card.append(options);
        list.append(card);
      }
    }
    for (const item of data.automatic) {
      const row = text('div', '', 'times-policy');
      row.append(
        text('span', destination + ' に自動投稿中 ・ ' + item.label),
        button('毎回確認に戻す', 'reset', item),
      );
      list.append(row);
    }
  }
  async function refresh(focus = false) {
    if (busy) return;
    const id = ++latest;
    try {
      const response = await fetch('/api/times', { cache: 'no-store' });
      if (!response.ok) throw Error();
      const data = await response.json();
      if (id !== latest) return;
      if (data && JSON.stringify(data) !== last && data.pending.length) feedback.textContent = '';
      render(data);
      if (focus && !panel.hidden) {
        panel.focus();
        panel.scrollIntoView({ block: 'start' });
      }
    } catch {
      if (focus || !panel.hidden) {
        panel.hidden = false;
        feedback.textContent = 'Slack投稿の確認一覧に接続できません。再接続を待っています。';
        last = undefined;
      }
    }
  }
  return refresh;
}
