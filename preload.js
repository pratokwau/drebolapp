const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('drebol', {
  loadSubscription: (url) => ipcRenderer.invoke('sub:load', url),
  connect: (tag) => ipcRenderer.invoke('vpn:connect', tag),
  disconnect: () => ipcRenderer.invoke('vpn:disconnect'),
  state: () => ipcRenderer.invoke('vpn:state'),
  savedUrl: () => ipcRenderer.invoke('sub:saved'),
  onStatus: (cb) => ipcRenderer.on('vpn:status', (_e, s) => cb(s)),
});
