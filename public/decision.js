import { markdown } from './markdown.js';

// Only private detail panes render the original request and the recorded evidence.
export function decisionPanel(
  context,
  { addition, shown = [], rationale, completed = false } = {},
) {
  const el = (tag, value = '') =>
    Object.assign(document.createElement(tag), { textContent: value });
  const panel = el('section');
  panel.className = 'decision-panel';
  panel.setAttribute('aria-label', '依頼の背景と判断の根拠');
  const seen = new Set(shown.filter(Boolean).map((v) => v.trim()));
  function row(label, value) {
    const body = value?.trim();
    if (!body || seen.has(body)) return;
    seen.add(body);
    const block = el('div');
    block.append(el('h3', label));
    if (body.length > 200) {
      const whole = el('details');
      whole.append(el('summary', '全文を読む'), markdown(body));
      block.append(el('p', body.slice(0, 180) + '…'), whole);
    } else block.append(markdown(body));
    panel.append(block);
  }
  row('元の依頼', context.request);
  row('今回の追加指示', addition);
  row(completed ? '結論' : '現時点の結論', context.conclusion);
  const reason = context.reason || rationale;
  if (!reason || !reason.split('\n').every((line) => seen.has(line))) row('判断の理由', reason);
  const evidence = context.evidence.filter((line) => !seen.has(line));
  if (evidence.length) {
    const block = el('div');
    block.append(el('h3', '判断の根拠・検証結果'));
    const list = el('ul');
    for (const line of evidence.slice(0, 2)) list.append(el('li', line));
    block.append(list);
    if (evidence.length > 2) {
      const more = el('details');
      const rest = el('ul');
      for (const line of evidence.slice(2)) rest.append(el('li', line));
      more.append(el('summary', '残りの根拠を見る（' + (evidence.length - 2) + '件）'), rest);
      block.append(more);
    }
    panel.append(block);
  } else if (!completed && !context.reason && !rationale) {
    row('判断の根拠', '理由や検証結果の記録はありません。');
  }
  return panel;
}
