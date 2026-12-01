'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getConfig: () => ipcRenderer.invoke('config:get'),
  saveConfig: (patch) => ipcRenderer.invoke('config:save', patch),
  listDrives: () => ipcRenderer.invoke('drive:list'),
  getHistory: () => ipcRenderer.invoke('history:list'),
  openPath: (p) => ipcRenderer.invoke('shell:open', p),

  getFlow: () => ipcRenderer.invoke('flow:get'),
  saveFlow: (flow) => ipcRenderer.invoke('flow:save', flow),
  runFlow: (flow) => ipcRenderer.invoke('flow:run', flow),
  getPending: () => ipcRenderer.invoke('flow:pending'),
  pickFolder: () => ipcRenderer.invoke('dialog:pickFolder'),

  landingMeta: () => ipcRenderer.invoke('rules:meta'),
  previewLanding: (landing) => ipcRenderer.invoke('landing:preview', landing),
  canMove: (payload) => ipcRenderer.invoke('flow:canMove', payload),
  cancelFlow: () => ipcRenderer.invoke('flow:cancel'),
  checkPath: (payload) => ipcRenderer.invoke('path:check', payload),
  testImmich: (payload) => ipcRenderer.invoke('immich:test', payload),

  onFlowProgress: (cb) => ipcRenderer.on('flow:progress', (_e, d) => cb(d)),
  onDrivesChanged: (cb) => ipcRenderer.on('drives:changed', (_e, d) => cb(d)),
  onWindowShown: (cb) => ipcRenderer.on('window:shown', () => cb()),
  onAutoRun: (cb) => ipcRenderer.on('flow:auto', (_e, d) => cb(d)),
});
