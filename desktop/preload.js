'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('alarm', {
  getConfig: () => ipcRenderer.invoke('config:get'),
  setConfig: (serverUrl, apiKey) => ipcRenderer.invoke('config:set', { serverUrl, apiKey }),
  api: (method, path, body) => ipcRenderer.invoke('api', { method, path, body }),
  addFace: (name) => ipcRenderer.invoke('faces:add', { name }),
  downloadClips: (items) => ipcRenderer.invoke('download:clips', { items }),
  downloadRange: (cameraId, start, end, fileName) => ipcRenderer.invoke('download:range', { cameraId, start, end, fileName }),
  downloadSnapshot: (cameraId, fileName) => ipcRenderer.invoke('download:snapshot', { cameraId, fileName }),
  showInFolder: (p) => ipcRenderer.invoke('shell:show', p),
  onDownloadProgress: (fn) => {
    const h = (_e, data) => fn(data);
    ipcRenderer.on('download:progress', h);
    return () => ipcRenderer.removeListener('download:progress', h);
  },
});
