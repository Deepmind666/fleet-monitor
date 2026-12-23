'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('fleet', {
  getConfig: () => ipcRenderer.invoke('config:get'),
  saveConfig: (patch) => ipcRenderer.invoke('config:save', patch),
  setAutoLaunch: (on) => ipcRenderer.invoke('config:autolaunch', on),
  getState: () => ipcRenderer.invoke('state:get'),
  pollNow: () => ipcRenderer.invoke('poll:now'),
  onState: (cb) => { const l = (_e, s) => cb(s); ipcRenderer.on('state:update', l); return () => ipcRenderer.removeListener('state:update', l); },
  onConfig: (cb) => { const l = (_e, c) => cb(c); ipcRenderer.on('config:changed', l); return () => ipcRenderer.removeListener('config:changed', l); },
  onWinState: (cb) => { const l = (_e, s) => cb(s); ipcRenderer.on('win:state', l); return () => ipcRenderer.removeListener('win:state', l); },
  testMachine: (m) => ipcRenderer.invoke('machine:test', m),
  diagMachine: (m) => ipcRenderer.invoke('machine:diag', m),
  getProcesses: (id) => ipcRenderer.invoke('processes:get', id),
  discover: () => ipcRenderer.invoke('tailscale:discover'),
  exportAgent: () => ipcRenderer.invoke('agent:export'),
  revealAgent: () => ipcRenderer.invoke('agent:reveal'),
  min: () => ipcRenderer.invoke('win:min'),
  max: () => ipcRenderer.invoke('win:max'),
  close: () => ipcRenderer.invoke('win:close'),
  getZoom: () => ipcRenderer.invoke('zoom:get'),
  setZoom: (z) => ipcRenderer.invoke('zoom:set', z),
});
