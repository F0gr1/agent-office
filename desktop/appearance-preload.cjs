const { ipcRenderer, contextBridge } = require('electron');
contextBridge.exposeInMainWorld('officeAppearance', {
  read: () => ipcRenderer.invoke('appearance:read'),
  set: (value) => ipcRenderer.invoke('appearance:set', value),
  onChange(fn) {
    ipcRenderer.on('appearance:changed', (_event, value) => fn(value));
  },
});
