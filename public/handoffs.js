// Use only links recorded on the receiving task. A finished report alone has no destination.
export function handoffs(run) {
  const tasks = new Map();
  const items = [];
  for (const task of run?.tasks || []) {
    const assigned = run.dispatch?.assignments?.find((item) => item.roleId === task.roleId);
    if (
      assigned &&
      task.roleId !== 'commander' &&
      !items.some((item) => item.kind === 'request' && item.to === task.roleId)
    ) {
      items.push({
        id: task.id + '/request',
        kind: 'request',
        from: 'commander',
        to: task.roleId,
        taskId: task.id,
        summary: assigned.instruction || task.instruction,
      });
    }
    for (const ref of task.inputRefs || []) {
      const source = tasks.get(ref.taskId);
      if ((ref.runId && ref.runId !== run.id) || !source?.result || source.roleId === task.roleId)
        continue;
      items.push({
        id: source.id + '/' + task.id,
        kind: 'report',
        from: source.roleId,
        to: task.roleId,
        taskId: task.id,
        summary: source.result.summary,
      });
    }
    tasks.set(task.id, task);
  }
  return items;
}

export function mountHandoffs(host, { role, avatars, selectTask }) {
  let signature,
    previousRun,
    seen = new Set();
  const props = {
    momo: '🍯',
    nut: '🍯',
    leaf: '🌿',
    blue: '🫐',
    pink: '🌸',
    mint: '🍃',
    lilac: '🪶',
    gold: '🌰',
    ice: '❄️',
  };
  function reset() {
    previousRun = null;
    signature = null;
  }
  document.addEventListener('visibilitychange', reset);
  window.addEventListener('hashchange', reset);
  return (run, online) => {
    if (document.hidden || document.body.dataset.page !== 'handoffs') {
      reset();
      return;
    }
    const items = handoffs(run).slice(-5).reverse();
    const key = JSON.stringify([run?.id, items, online]);
    if (signature === key) return;
    signature = key;
    const focusedId = host.contains(document.activeElement)
      ? document.activeElement.dataset.handoffId
      : null;
    const list = document.createDocumentFragment();
    for (const item of items) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'handoff';
      button.dataset.handoffId = item.id;
      const from = role(item.from),
        to = role(item.to);
      const route = document.createElement('span');
      route.className = 'handoff-route';
      route.setAttribute('aria-hidden', 'true');
      for (const value of [from, null, to]) {
        const piece = document.createElement('span');
        if (value) piece.innerHTML = avatars[value.species] || avatars.momo;
        else {
          piece.className = 'parcel';
          piece.textContent = item.kind === 'request' ? '✉️' : props[from.species] || '📁';
        }
        route.append(piece);
      }
      const copy = document.createElement('span');
      const title = document.createElement('strong');
      title.textContent =
        from.name + ' → ' + to.name + ' · ' + (item.kind === 'request' ? '依頼' : '成果');
      const detail = document.createElement('small');
      detail.textContent = item.summary || '履歴を見る';
      copy.append(title, detail);
      button.append(route, copy);
      if (
        online &&
        previousRun === run?.id &&
        !seen.has(item.id) &&
        run?.status === 'running' &&
        document.documentElement.dataset.motion === 'on'
      ) {
        button.classList.add('delivering');
        button.addEventListener('animationend', () => button.classList.remove('delivering'), {
          once: true,
        });
      }
      button.addEventListener('click', () => selectTask(item.taskId));
      list.append(button);
    }
    if (!items.length)
      list.append(
        run
          ? 'この依頼には受け渡しの記録がありません。'
          : '依頼を選ぶと、担当者同士の受け渡しが表示されます。',
      );
    host.replaceChildren(list);
    if (focusedId)
      [...host.children]
        .find((button) => button.dataset.handoffId === focusedId)
        ?.focus({ preventScroll: true });
    previousRun = online ? run?.id : null;
    seen = new Set(items.map((item) => item.id));
  };
}
