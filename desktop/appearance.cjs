const { readFileSync, writeFileSync, renameSync } = require('node:fs');
const { join } = require('node:path');

// Both windows are sandboxed and have different origins. Share only this preference.
function createAppearance(directory, ipc) {
  const file = join(directory, 'appearance.txt');
  let current = 'office';
  try {
    if (readFileSync(file, 'utf8').trim() === 'engineer') current = 'engineer';
  } catch {
    // First launch.
  }
  const windows = new Map();
  function register(contents, allowed) {
    windows.set(contents, allowed);
    contents.once('destroyed', () => windows.delete(contents));
  }
  function trusted({ sender, senderFrame }) {
    return (
      senderFrame && senderFrame === sender.mainFrame && windows.get(sender)?.(senderFrame.url)
    );
  }
  ipc.handle('appearance:read', (event) => {
    if (!trusted(event)) throw Error('表示設定を取得できません。');
    return current;
  });
  ipc.handle('appearance:set', (event, value) => {
    if (!trusted(event) || !['office', 'engineer'].includes(value))
      throw Error('表示設定が不正です。');
    if (value === current) return;
    writeFileSync(file + '.tmp', value, { mode: 0o600 });
    renameSync(file + '.tmp', file);
    current = value;
    for (const [contents, allowed] of windows) {
      if (!contents.isDestroyed() && allowed(contents.getURL()))
        contents.send('appearance:changed', current);
    }
  });
  return register;
}

module.exports = { createAppearance };
