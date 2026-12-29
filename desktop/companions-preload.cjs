const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
  if (typeof callback !== 'function') throw new TypeError('callback');
  const listener = (_event, data) => callback(data);
  ipcRenderer.on(channel, listener);
  if (channel === 'pets:state') ipcRenderer.send('pets:ready');
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('pets', {
  onState: (callback) => subscribe('pets:state', callback),
  onAppearance(callback) {
    // A broadcast can arrive before the initial read resolves.
    let waiting = true;
    const off = subscribe('appearance:changed', (value) => {
      waiting = false;
      callback(value);
    });
    ipcRenderer
      .invoke('appearance:read')
      .then((value) => {
        if (waiting) callback(value);
      })
      .catch(() => {
        /* Keep the original office visible while the window loads. */
      });
    return () => {
      waiting = false;
      off();
    };
  },
  setAppearance: (value) => ipcRenderer.invoke('appearance:set', value),
  onMove: (callback) => subscribe('pets:move', callback),
  capture(value) {
    if (typeof value === 'boolean') ipcRenderer.send('pets:capture', value);
  },
  open(target, role) {
    if (target === 'work' && typeof role === 'string') return ipcRenderer.send('pets:role', role);
    if (['new', 'work', 'office', 'expedition', 'list', 'times', 'ideas'].includes(target))
      ipcRenderer.send('pets:open', target);
  },
  review: (id, kind) => ipcRenderer.send('pets:review', id, kind),
  automation: () => ipcRenderer.send('pets:automation'),
  drop: (role) => ipcRenderer.send('pets:drop', role),
  hide: () => ipcRenderer.send('pets:hide'),
});
