const { ipcRenderer, contextBridge } = require('electron');
contextBridge.exposeInMainWorld('letter', {
  onSelect: (callback) =>
    ipcRenderer.on('letter:select', (_event, selection) => callback(selection)),
  desk: (operation, input) => ipcRenderer.invoke('letter:desk', operation, input),
  projects: () => ipcRenderer.invoke('letter:projects'),
  send: (input) => ipcRenderer.invoke('letter:send', input),
});
