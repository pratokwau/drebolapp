const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('drebol', {
  // auth
  authState: () => ipcRenderer.invoke('auth:state'),
  authStart: (method) => ipcRenderer.invoke('auth:start', method),
  authCancel: () => ipcRenderer.invoke('auth:cancel'),
  logout: () => ipcRenderer.invoke('auth:logout'),
  onAuth: (cb) => ipcRenderer.on('auth:changed', (_e, s) => cb(s)),
  // subscription / vpn
  loadSubscription: (url) => ipcRenderer.invoke('sub:load', url),
  refreshSubscription: () => ipcRenderer.invoke('sub:refresh'),
  pingServers: () => ipcRenderer.invoke('vpn:ping'),
  connect: (tag) => ipcRenderer.invoke('vpn:connect', tag),
  disconnect: () => ipcRenderer.invoke('vpn:disconnect'),
  state: () => ipcRenderer.invoke('vpn:state'),
  savedUrl: () => ipcRenderer.invoke('sub:saved'),
  onStatus: (cb) => ipcRenderer.on('vpn:status', (_e, s) => cb(s)),
  onTraffic: (cb) => ipcRenderer.on('vpn:traffic', (_e, s) => cb(s)),
  // settings / updates
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSetting: (key, value) => ipcRenderer.invoke('settings:set', key, value),
  checkUpdate: () => ipcRenderer.invoke('update:check'),
  downloadUpdate: () => ipcRenderer.invoke('update:download'),
  onUpdateAvailable: (cb) => ipcRenderer.on('update:available', (_e, s) => cb(s)),
  // external links
  openLink: (name) => ipcRenderer.invoke('link:open', name),
});
