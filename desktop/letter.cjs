const path = require('node:path');
const { pathToFileURL } = require('node:url');

function letterBody(projects, input) {
  const project = projects.find((p) => p.available && p.id === input?.projectId);
  if (!project) throw Error('対象プロジェクトを選んでください。');
  const { kind, instruction } = input;
  if (
    !['question', 'ordinary'].includes(kind) ||
    typeof instruction !== 'string' ||
    !instruction.trim() ||
    instruction.length > 20000
  )
    throw Error('依頼内容を確認してください。');
  return { kind, projectId: project.id, workspace: project.path, instruction: instruction.trim() };
}
function createLetter({ origin, root, displayId, isQuitting, showFlow, registerAppearance }) {
  const { BrowserWindow, screen, ipcMain, app } = require('electron');
  const file = path.join(__dirname, 'letter.html');
  const url = pathToFileURL(file).href;
  let panel,
    projects = [],
    sending = false;
  function trusted(event) {
    return (
      panel &&
      !panel.isDestroyed() &&
      event.sender === panel.webContents &&
      event.senderFrame &&
      event.senderFrame === event.sender.mainFrame &&
      event.senderFrame.url === url
    );
  }
  ipcMain.handle('letter:flow', (event) => {
    if (!trusted(event) || !panel.isVisible()) throw Error('手紙を開いてください。');
    panel.hide();
    showFlow();
  });
  ipcMain.handle('letter:projects', async (event) => {
    if (!trusted(event)) throw Error('受付画面から操作してください');
    const response = await fetch(origin + '/api/projects', {
      redirect: 'error',
      signal: AbortSignal.timeout(4000),
    });
    if (!response.ok) throw Error('プロジェクトを読み込めません');
    const catalog = await response.json();
    if (!trusted(event)) return [];
    projects = catalog.projects.filter((p) => p.available);
    return projects.map(({ id, label }) => ({ id, label }));
  });
  ipcMain.handle('letter:send', async (event, input) => {
    if (!trusted(event) || sending) return { error: '送信できません。受付状況をご確認ください。' };
    sending = true;
    try {
      const body = letterBody(projects, input);
      const { submitToOffice } = await import(
        pathToFileURL(path.join(root, 'lib/office-client.mjs')).href
      );
      const { id } = await submitToOffice(origin, body);
      return { id };
    } catch (e) {
      return { error: e.message || '送信状況を確認してください。' };
    } finally {
      sending = false;
    }
  });
  async function post(route, body) {
    const options = { redirect: 'error', signal: AbortSignal.timeout(10000) };
    const session = await fetch(origin + '/api/session', options);
    if (!session.ok) throw Error('Officeの接続を確認してください。');
    const { token } = await session.json();
    const response = await fetch(origin + '/api/' + route, {
      ...options,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Office-Token': token },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    if (!response.ok) throw Error(result.error || 'Officeを更新してください。');
    return result;
  }
  ipcMain.handle('letter:desk', async (event, operation, input = {}) => {
    if (!trusted(event) || !panel.isVisible()) throw Error('手紙を開いてください。');
    if (!['list', 'detail', 'artifact', 'defer', 'receipt', 'submit'].includes(operation))
      throw Error('操作が不正です。');
    if (operation === 'submit') {
      if (sending) throw Error('送信中です。');
      sending = true;
      try {
        const { assertOfficeIntake } = await import(
          pathToFileURL(path.join(root, 'lib/office-boundary.mjs')).href
        );
        assertOfficeIntake();
        const { action, target, requestId, instruction } = input;
        const body = { action, target, requestId, instruction };
        if (action === 'start')
          Object.assign(
            body,
            letterBody(projects, { kind: 'ordinary', projectId: input.projectId, instruction }),
          );
        if (!['start', 'ask', 'answer', 'revise', 'investigate'].includes(action))
          throw Error('依頼種別が不正です。');
        return await post(
          ['ask', 'investigate'].includes(action) || (action === 'answer' && input.readOnly)
            ? 'questions'
            : 'runs',
          body,
        );
      } finally {
        sending = false;
      }
    }
    const data = await post('desk/' + operation, input);
    if (!trusted(event) || !panel.isVisible()) return {};
    if (operation === 'artifact' && data.url) {
      if (input.artifactId !== 'preview' || !/^http:\/\/127\.0\.0\.1:\d+\/$/.test(data.url))
        throw Error('プレビューを開けません。');
      await require('electron').shell.openExternal(data.url);
      return { opened: true };
    }
    return data;
  });
  function show(selection = { target: 'new' }) {
    const area = (
      screen.getAllDisplays().find((d) => d.id === displayId()) || screen.getPrimaryDisplay()
    ).workArea;
    const width = Math.min(510, area.width),
      height = Math.min(690, area.height);
    const bounds = {
      width,
      height,
      x:
        area.x +
        Math.max(
          0,
          Math.min(area.width - width, (screen.getCursorScreenPoint().x - width / 2) | 0),
        ),
      y: area.y + Math.max(0, area.height - height - 175),
    };
    if (!panel) {
      panel = new BrowserWindow({
        ...bounds,
        title: 'モカへの手紙',
        show: false,
        alwaysOnTop: true,
        resizable: false,
        minimizable: false,
        fullscreenable: false,
        backgroundColor: '#fffaf0',
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          preload: path.join(__dirname, 'letter-preload.cjs'),
        },
      });
      registerAppearance(panel.webContents, (target) => target === url);
      panel.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      for (const evt of ['will-navigate', 'will-frame-navigate', 'will-redirect'])
        panel.webContents.on(evt, (e) => e.preventDefault());
      panel.on('close', (e) => {
        if (!isQuitting()) {
          e.preventDefault();
          panel.webContents.send('letter:select', { target: 'close' });
          panel.hide();
        }
      });
      panel.on('closed', () => {
        panel = null;
      });
      const created = panel;
      created.loadFile(file).catch(() => created.destroy());
    } else panel.setBounds(bounds);
    panel.selection = selection;
    if (!panel.initialized) {
      panel.initialized = true;
      const created = panel;
      created.webContents.on('did-finish-load', () => {
        if (created.isVisible()) created.webContents.send('letter:select', created.selection);
      });
    } else if (!panel.webContents.isLoading()) panel.webContents.send('letter:select', selection);
    panel.show();
    panel.focus();
    app.focus({ steal: true });
  }
  show.close = () => panel?.destroy();
  return show;
}
module.exports = { createLetter, letterBody };
