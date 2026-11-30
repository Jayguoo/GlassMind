const { contextBridge, ipcRenderer } = require('electron');
const platform = process.platform;

contextBridge.exposeInMainWorld('cue', {
  platform,
  settingsGet: () => ipcRenderer.invoke('settings:get'),
  settingsSet: (patch) => ipcRenderer.invoke('settings:set', patch),
  platformInfo: () => ipcRenderer.invoke('platform:info'),
  ollamaModels: (baseUrl) => ipcRenderer.invoke('ollama:models', baseUrl),
  ask: (payload) => ipcRenderer.send('ask', payload),
  captureToggle: () => ipcRenderer.invoke('capture:toggle').catch((err) => {
    console.error('[cue] captureToggle error', err);
    return false;
  }),
  captureState: () => ipcRenderer.invoke('capture:state'),
  micPcm: (arrayBuffer) => ipcRenderer.send('mic:pcm', arrayBuffer),
  systemPcm: (arrayBuffer) => ipcRenderer.send('system:pcm', arrayBuffer),
  setIgnoreMouse: (v) => ipcRenderer.send('mouse:ignore', v),
  dragStart: () => ipcRenderer.send('window:drag-start'),
  dragEnd: () => ipcRenderer.send('window:drag-end'),
  clearTranscript: () => ipcRenderer.invoke('transcript:clear'),
  getTranscript: () => ipcRenderer.invoke('transcript:get'),
  getInsights: () => ipcRenderer.invoke('insights:get'),
  openBubble: (name) => ipcRenderer.send('bubble:open', name), // 'transcript' | 'insights'
  toggleBubble: (name) => ipcRenderer.send('bubble:toggle', name),
  closeBubble: () => ipcRenderer.send('bubble:close'), // closes the calling bubble window
  googleStatus: () => ipcRenderer.invoke('google:status'),
  googleConnect: (id, secret) => ipcRenderer.invoke('google:connect', id, secret),
  googleDisconnect: () => ipcRenderer.invoke('google:disconnect'),
  googleEvents: () => ipcRenderer.invoke('google:events'),
  homeStatus: () => ipcRenderer.invoke('home:status'),
  sessionsList: () => ipcRenderer.invoke('sessions:list'),
  sessionGet: (id) => ipcRenderer.invoke('sessions:get', id),
  sessionDelete: (id) => ipcRenderer.invoke('sessions:delete', id),
  homeAction: (a) => ipcRenderer.send('home:action', a),
  openSettings: () => ipcRenderer.send('settings:open'),
  keybindsPause: (on) => ipcRenderer.send('keybinds:pause', on),
  openPane: (url) => ipcRenderer.send('open-pane', url),
  log: (msg) => ipcRenderer.send('log', msg),
  on: (channel, cb) => {
    const allowed = ['capture:state', 'llm:start', 'llm:token', 'llm:done', 'llm:error', 'status', 'transcript', 'stt:interim', 'stt:final', 'stt:status', 'vad:state', 'transcript:cleared', 'insight:start', 'insight:token', 'insight:done', 'insight:error', 'settings-reload', 'toggle-panel', 'clear-all', 'scroll-panel'];
    if (!allowed.includes(channel)) return;
    ipcRenderer.on(channel, (_e, data) => cb(data));
  }
});
