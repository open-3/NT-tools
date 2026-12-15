import { contextBridge, ipcRenderer } from 'electron';

if (location.pathname.endsWith('/edge.html')) {
  contextBridge.exposeInMainWorld('pulseEdge', {
    get: () => ipcRenderer.invoke('pulse-edge:get'),
    onState: (cb: (state: unknown) => void) => ipcRenderer.on('pulse-edge:state', (_event, state) => cb(state)),
    act: (action: string, point?: { x: number; y: number }) => ipcRenderer.send('pulse-edge:action', action, point),
  });
}

contextBridge.exposeInMainWorld('pulse', {
  get: () => ipcRenderer.invoke('pulse:get'),
  state: () => ipcRenderer.invoke('pulse:state'),
  ack: (key: string) => ipcRenderer.send('pulse:ack', key),
  ackAll: () => ipcRenderer.send('pulse:ackAll'),
  ignore: (key: string, minutes: number) => ipcRenderer.send('pulse:ignore', key, minutes),
  itemMenu: (key: string, title: string) => ipcRenderer.send('pulse:itemMenu', key, title),
  mainMenu: () => ipcRenderer.send('pulse:mainMenu'),
  toolbox: () => ipcRenderer.send('pulse:toolbox'),
  tools: () => ipcRenderer.invoke('pulse:tools'),
  favoriteTool: (id: string) => ipcRenderer.invoke('pulse:favoriteTool', id),
  openTool: (id: string) => ipcRenderer.send('pulse:openTool', id),
  onToolPreferences: (cb: (preferences: unknown) => void) => {
    ipcRenderer.on('pulse:toolPreferences', (_event, preferences) => cb(preferences));
  },
  copyResult: (key: string) => ipcRenderer.invoke('pulse:copyResult', key),
  collapse: (v: boolean) => ipcRenderer.send('pulse:collapse', v),
  toggleTop: () => ipcRenderer.send('pulse:toggleTop'),
  hide: () => ipcRenderer.send('pulse:hide'),
  quit: () => ipcRenderer.send('pulse:quit'),
  setHeight: (h: number) => ipcRenderer.send('pulse:height', h),
  onUpdate: (cb: (s: any) => void) => {
    ipcRenderer.on('pulse:update', (_e, s) => cb(s));
  },
  onState: (cb: (s: any) => void) => {
    ipcRenderer.on('pulse:state', (_e, s) => cb(s));
  },
  onUpdateEvent: (cb: (s: any) => void) => {
    ipcRenderer.on('pulse:update-event', (_e, s) => cb(s));
  },
  updateNow: () => ipcRenderer.send('pulse:update-now'),
  updateRestart: () => ipcRenderer.send('pulse:update-restart'),
});
