const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('bsub', {
  openMedia: () => ipcRenderer.invoke('dialog:openMedia'),
  openSubtitle: () => ipcRenderer.invoke('dialog:openSubtitle'),
  openProject: () => ipcRenderer.invoke('dialog:openProject'),
  saveFile: (opts) => ipcRenderer.invoke('dialog:saveFile', opts),
  writeFile: (p, text) => ipcRenderer.invoke('file:write', p, text),
  readFile: (p) => ipcRenderer.invoke('file:read', p),
  runCore: (args) => ipcRenderer.invoke('core:run', args),
  showItem: (p) => ipcRenderer.invoke('shell:showItem', p),
  paths: () => ipcRenderer.invoke('app:paths'),
  onOpenPath: (cb) => {
    ipcRenderer.removeAllListeners('open-path')
    ipcRenderer.on('open-path', (_e, payload) => cb(payload))
  },
  platform: process.platform,
})
