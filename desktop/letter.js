'use strict';
window.OfficeMarkdown?.mountAppearance();
const field = (selector) => document.querySelector(selector);
const form = field('form'),
  project = field('#project'),
  message = field('#message'),
  statusLine = field('output'),
  submit = field('[type=submit]');
const kind = () => field('input[name=kind]:checked').value;
let review = null,
  busy = false,
  ready = false,
  received = null;

const templates = {
  question: '知りたいこと　\n対象・背景　\n',
  ordinary: 'やってほしいこと　\n対象・背景　\n完了の目安　\n',
};
function incomplete() {
  return (
    !message.value.trim() || Object.values(templates).some((t) => t.trim() === message.value.trim())
  );
}
function statusMessage(value, error = false) {
  statusLine.textContent = value;
  statusLine.dataset.error = String(error);
}
function edit(keepStatus = false) {
  if (busy) return;
  review = null;
  field('#fields').hidden = false;
  field('#preview').hidden = field('#back').hidden = true;
  field('#track').hidden = !received;
  const question = kind() === 'question';
  submit.textContent = '内容を確認';
  submit.disabled = !ready || !project.value || incomplete();
  field('#message-title').textContent = question ? '質問内容' : '依頼内容';
  message.placeholder = question
    ? '例　検索結果が遅い原因を、コードをもとに説明して'
    : '例　検索中に読み込み表示を追加して、二重送信できないことを確認して';
  field('#meter').textContent = message.value.length.toLocaleString('ja-JP') + ' / 20,000 字';
  field('#template').disabled = !!message.value;
  if (ready && !keepStatus)
    statusMessage(
      question
        ? 'ファイルは変更しません。⌘ + Enter で確認画面へ。'
        : '案件のファイルを変更する場合があります。⌘ + Enter で確認画面へ。',
    );
}
async function load() {
  field('#retry').hidden = true;
  statusMessage('案件を読み込んでいます…');
  try {
    const items = await window.letter.projects();
    if (!items.length) throw Error();
    for (const p of items) project.add(new Option(p.label, p.id));
    ready = true;
    project.disabled = false;
    edit();
    project.focus();
  } catch {
    field('#retry').hidden = false;
    statusMessage('利用できる案件がありません。Officeで接続と案件登録を確認してください。', true);
  }
}
submit.onclick = (event) => {
  if (event.detail > 1) event.preventDefault();
};
form.oninput = () => {
  received = null;
  edit();
};
field('#retry').onclick = load;
field('#template').onclick = () => {
  if (message.value || review || busy) return;
  message.value = templates[kind()];
  form.oninput();
  message.focus();
  message.setSelectionRange(message.value.indexOf('\n'), message.value.indexOf('\n'));
};
field('#back').onclick = () => {
  edit();
  message.focus();
};
field('#close').onclick = () => window.close();
document.addEventListener('keydown', (e) => {
  if (e.isComposing || busy) return;
  if (e.key === 'Escape') {
    if (!form.hidden && review) field('#back').click();
    else window.close();
  }
  if (
    !form.hidden &&
    !review &&
    !submit.disabled &&
    e.key === 'Enter' &&
    (e.metaKey || e.ctrlKey)
  ) {
    e.preventDefault();
    if (!e.repeat) form.requestSubmit();
  }
});
form.onsubmit = async (e) => {
  e.preventDefault();
  if (!ready || busy || !project.value || incomplete()) return;
  const data = { projectId: project.value, kind: kind(), instruction: message.value.trim() };
  const label = project.selectedOptions[0].textContent;
  if (review !== JSON.stringify(data)) {
    review = JSON.stringify(data);
    field('#fields').hidden = field('#track').hidden = true;
    field('#preview').hidden = field('#back').hidden = false;
    field('#address').textContent =
      label +
      '　／　' +
      (data.kind === 'question' ? '質問だけ（読み取り専用）' : '作業を依頼（変更可）');
    field('#body-preview').textContent = data.instruction;
    statusMessage('まだ送信していません。案件と内容をご確認ください。');
    submit.textContent = data.kind === 'question' ? 'モカに質問する' : 'この内容で依頼する';
    field('#preview').focus();
    return;
  }
  busy = field('#back').disabled = submit.disabled = true;
  statusMessage('届けています…');
  try {
    const result = await window.letter.send(data);
    if (!result.id) throw Error(result.error);
    received = result.id;
    message.value = '';
    statusMessage(label + ' で受け付けました。');
  } catch (error) {
    statusMessage(error.message + '　再送前に履歴をご確認ください。', true);
  } finally {
    busy = field('#back').disabled = false;
    edit(true);
  }
};
edit();
load();
