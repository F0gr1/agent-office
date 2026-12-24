'use strict';
const form = document.querySelector('form'),
  project = document.querySelector('#project'),
  kind = document.querySelector('#kind'),
  message = document.querySelector('textarea'),
  statusLine = document.querySelector('output'),
  submit = document.querySelector('[type=submit]');
let review = null,
  busy = false;
function edit() {
  review = null;
  submit.textContent = '内容を確認';
  statusLine.textContent =
    kind.value === 'question'
      ? 'モカが読み取り専用で回答します。'
      : 'モカが担当とモデルを選びます。作業を始める前に宛先を確認できます。';
}
async function load() {
  try {
    const items = await window.letter.projects();
    for (const p of items) project.add(new Option(p.label, p.id));
    if (!items.length) throw Error();
    edit();
    submit.disabled = false;
    project.focus();
  } catch {
    statusLine.textContent =
      '利用できる案件がありません。Officeで接続と案件登録を確認してください。';
  }
}
form.oninput = edit;
document.querySelector('#close').onclick = () => window.close();
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !e.isComposing) window.close();
});
form.onsubmit = async (e) => {
  e.preventDefault();
  if (busy || !message.value.trim()) return;
  const data = { projectId: project.value, kind: kind.value, instruction: message.value.trim() };
  const label = project.selectedOptions[0].textContent;
  if (review !== JSON.stringify(data)) {
    review = JSON.stringify(data);
    statusLine.textContent =
      '送信先　' +
      label +
      '　／　' +
      (data.kind === 'question' ? '読み取り専用の質問' : '作業を依頼');
    submit.textContent = data.kind === 'question' ? 'モカに質問する' : 'この内容で依頼する';
    return;
  }
  busy = project.disabled = message.disabled = kind.disabled = submit.disabled = true;
  statusLine.textContent = '届けています…';
  try {
    const result = await window.letter.send(data);
    if (!result.id) throw Error(result.error);
    message.value = '';
    edit();
    statusLine.textContent =
      label + ' で受け付けました。進捗は社員の名札、結果は右上の通知で確認できます。';
  } catch (error) {
    edit();
    statusLine.textContent = error.message + '　再送前に履歴をご確認ください。';
  } finally {
    busy = project.disabled = message.disabled = kind.disabled = submit.disabled = false;
  }
};
load();
