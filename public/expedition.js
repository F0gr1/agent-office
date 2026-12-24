export function mountExpedition({ mutate, draft, openRun, busy }) {
  const el = (suffix) => document.getElementById('expedition-' + suffix);
  const node = (tag, content) =>
    Object.assign(document.createElement(tag), { textContent: content });
  const button = (label, act) => {
    const b = node('button', label);
    b.type = 'button';
    b.className = 'secondary-button';
    b.addEventListener('click', act);
    return b;
  };
  let last,
    signature,
    savedMinutes,
    generation = 0,
    fetching = false;
  let runningRequest = false,
    updating = false;
  const draw = () => {
    const data = last;
    const ready = !!data,
      locations = data?.locations || [];
    const running = runningRequest || !!data?.running;
    el('register').querySelector('button').disabled = !ready || updating || running;
    el('schedule').querySelector('button').disabled = !locations.length || updating || running;
    el('run').disabled = !locations.length || updating || running || busy();
    el('stop').disabled = !ready || updating || (!data.enabled && !running);
    if (!data) return;
    if (savedMinutes !== data.minutes) {
      savedMinutes = data.minutes;
      el('minutes').value = data.minutes;
    }
    const stamp = (value) => new Date(value).toLocaleString('ja-JP');
    const info = [
      running ? '探検中' : busy() ? '依頼を実行中のため探検は待機します' : '待機中',
      data.enabled ? '定期実行 ' + data.minutes + '分ごと（Office稼働中）' : '定期実行オフ',
      data.nextAt ? '次回 ' + stamp(data.nextAt) : '',
      data.last
        ? '前回 ' + stamp(data.last.at) + ' · 候補 ' + data.last.count + ' 件'
        : '探検はまだ実行していません',
      ...(data.last?.warnings || []),
    ]
      .filter(Boolean)
      .join(' ／ ');
    if (el('status').textContent !== info) el('status').textContent = info;
    const key = JSON.stringify([locations, data.candidates, running, updating]);
    if (key === signature) return;
    signature = key;
    el('locations').replaceChildren();
    if (!locations.length) el('locations').append(node('li', '登録場所はありません。'));
    for (const location of locations) {
      const li = node('li', location.path + ' ');
      const remove = button('登録を解除', () => change('remove', { id: location.id }));
      remove.disabled = running || updating;
      li.append(remove);
      el('locations').append(li);
    }
    const host = el('candidates');
    host.replaceChildren();
    if (!data.candidates.length) host.append(node('p', '候補はまだありません。'));
    for (const item of data.candidates) {
      const card = document.createElement('article');
      card.append(
        node('h3', item.title),
        node(
          'p',
          item.status === 'pending' || typeof item.sourceLine !== 'string'
            ? '未判定 · 次の探検で指揮官に判定を依頼します。'
            : { accepted: '採用', skipped: '見送り', held: '保留' }[item.status] +
                ' · ' +
                item.reason,
        ),
        node('small', '出典：' + item.path + ' · ' + item.line + '行'),
      );
      if (item.runId) card.append(button('開始した依頼を見る', () => openRun(item.runId)));
      else if (item.present === false)
        card.append(node('small', '直近の探検では確認できませんでした。'));
      else if (
        item.status === 'accepted' &&
        typeof item.sourceLine === 'string' &&
        locations.some((l) => l.id === item.locationId)
      )
        card.append(button('通常依頼の下書きを作る', () => draft(item)));
      host.append(card);
    }
  };
  async function refresh() {
    if (fetching || document.hidden || document.body.dataset.page !== 'expedition') return;
    fetching = true;
    const seq = generation;
    try {
      const response = await fetch('/api/expedition', { cache: 'no-store' });
      if (!response.ok)
        throw Error('探検隊に接続できません。Officeの更新・接続を確認してください。');
      const data = await response.json();
      if (seq === generation) {
        last = data;
        draw();
      }
    } catch {
      if (seq === generation) {
        last = null;
        el('status').textContent =
          '探検隊の状態を取得できません。Officeの更新・接続を確認してください。';
        draw();
      }
    } finally {
      fetching = false;
    }
  }
  async function change(action, body = {}) {
    const run = action === 'run';
    if ((run && runningRequest) || (!run && updating)) return;
    if (run) runningRequest = true;
    else updating = true;
    generation++;
    draw();
    el('message').textContent = action === 'stop' ? '停止を要求しています…' : '';
    try {
      const data = await mutate('/api/expedition/' + action, 'POST', body);
      last = data;
      if (action === 'register') el('path').value = '';
      el('message').textContent =
        action === 'stop' ? (data.running ? '停止処理中です。' : '停止しました。') : '';
    } catch (error) {
      el('message').textContent = error.message;
    } finally {
      generation++;
      if (run) runningRequest = false;
      else updating = false;
      draw();
      await refresh();
    }
  }
  el('register').addEventListener('submit', (event) => {
    event.preventDefault();
    void change('register', { path: el('path').value.trim() });
  });
  el('schedule').addEventListener('submit', (event) => {
    event.preventDefault();
    void change('schedule', { minutes: Number(el('minutes').value) });
  });
  el('run').addEventListener('click', () => change('run'));
  el('stop').addEventListener('click', () => change('stop'));
  draw();
  return refresh;
}
