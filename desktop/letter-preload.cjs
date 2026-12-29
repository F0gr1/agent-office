const { ipcRenderer, contextBridge } = require('electron');
contextBridge.exposeInMainWorld('letter', {
  showFlow: () => ipcRenderer.invoke('letter:flow'),
  onSelect: (callback) =>
    ipcRenderer.on('letter:select', (_event, selection) => callback(selection)),
  desk: (operation, input) => ipcRenderer.invoke('letter:desk', operation, input),
  projects: () => ipcRenderer.invoke('letter:projects'),
  send: (input) => ipcRenderer.invoke('letter:send', input),
});
contextBridge.exposeInMainWorld('officeAppearance', {
  read: () => ipcRenderer.invoke('appearance:read'),
  set: (value) => ipcRenderer.invoke('appearance:set', value),
  onChange(fn) {
    ipcRenderer.on('appearance:changed', (_event, value) => fn(value));
  },
});
