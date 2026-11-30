const { app, BrowserWindow, ipcMain, globalShortcut, screen, session, desktopCapturer, shell } = require('electron');
const path = require('path');
const os = require('os');
const store = require('./src/store');
const { captureScreenshot } = require('./src/screen');
const { createSTT } = require('./src/stt');
const { createLLM } = require('./src/llm');
const { MODES, transcriptBudget } = require('./src/prompts');
const { rms16 } = require('./src/wav');
const { createStreamingSTT } = require('./src/stt-streaming');
const { AdaptiveVAD, AudioRingBuffer } = require('./src/vad');
const { buildInterviewContext, detectCategory } = require('./src/interview-context');
const { createWatcher } = require('./src/watcher');
const { createInsights } = require('./src/insights');
const sessions = require('./src/sessions');
const { ensureWhisper, stopWhisper, startWatchdog } = require('./src/whisper-launcher');

let win = null;
const isMac = process.platform === 'darwin';
const isWindows = process.platform === 'win32';

// -------- Windows version helpers --------
// WDA_EXCLUDEFROMCAPTURE (setContentProtection) requires Windows 10 build 19041+.
// os.release() returns the NT kernel version e.g. "10.0.19041" or "10.0.22000" (Win11).
function getWindowsBuild() {
  if (!isWindows) return 0;
  const parts = os.release().split('.').map(Number);
  return parts[2] || 0; // third segment is the build number
}
const WIN_BUILD = getWindowsBuild();
const WIN_SUPPORTS_CONTENT_PROTECTION = !isWindows || WIN_BUILD >= 19041;

// -------- capture / transcript state --------
const state = { capturing: false, busy: false, transcribing: { you: false, them: false } };
let sttDisabled = false; // set when the key can't reach any speech model (stops retry spam)
const buffers = { you: [], them: [] };
const transcript = []; // { channel, text, ts } — capped at MAX_TRANSCRIPT_TURNS
const MAX_TRANSCRIPT_TURNS = 200; // ~30–40 minutes of conversation at normal pace
const RMS_GATE = 180;
let flushTimer = null;
let homeWin = null;
let settingsWin = null;
let sessionStart = 0;
const sessionTurns = [];
function saveSession() {
  if (!sessionStart) return;
  sessions.save({ startedAt: sessionStart, endedAt: Date.now(), turns: sessionTurns.splice(0) });
  sessionStart = 0;
}

// Batch (local whisper) segmentation: a line is cut when the speaker pauses, not on
// a fixed timer, and the words-so-far are shown while they keep talking.
const TICK_MS = 150;
const PAUSE_MS = 350;          // quiet that ends a line
const MAX_SEGMENT_MS = 6000;   // force a line out during a long monologue
const INTERIM_EVERY_MS = 700;  // live partial refresh while someone is talking
const PREROLL_MS = 300;        // audio kept before speech so the first word isn't clipped
const MIN_SPEECH_MS = 250;     // less real sound than this and whisper tends to invent words ("Ciao!")
const BYTES_PER_MS = 32;       // 16 kHz, 16-bit mono
const lastSpeechAt = { you: 0, them: 0 };
const segStart = { you: 0, them: 0 };
const lastInterimAt = { you: 0, them: 0 };

// -------- streaming STT state --------
let streamingSTT = { you: null, them: null }; // streaming STT instances per channel
let streamingMode = false; // true when using WebSocket streaming STT
const vad = {
  you: new AdaptiveVAD({
    onsetThreshold: 220,
    offsetThreshold: 130,
    silenceFrames: 18,       // ~540ms silence before end
    onSpeechStart: () => send('vad:state', { channel: 'you', speaking: true }),
    onSpeechEnd: (dur) => send('vad:state', { channel: 'you', speaking: false, durationMs: dur })
  }),
  them: new AdaptiveVAD({
    onsetThreshold: 200,
    offsetThreshold: 120,
    silenceFrames: 20,       // ~600ms for remote audio (more forgiving)
    onSpeechStart: () => send('vad:state', { channel: 'them', speaking: true }),
    onSpeechEnd: (dur) => send('vad:state', { channel: 'them', speaking: false, durationMs: dur })
  })
};
// Pre-speech ring buffers (300ms) so we never clip the start of a word
const ringBuffers = {
  you: new AudioRingBuffer(300, 16000),
  them: new AudioRingBuffer(300, 16000)
};

function pushTranscript(turn) {
  transcript.push(turn);
  if (state.capturing) sessionTurns.push(turn);
  if (transcript.length > MAX_TRANSCRIPT_TURNS) transcript.splice(0, transcript.length - MAX_TRANSCRIPT_TURNS);
  insights.onTurn(turn);
}

// -------- speaker separation --------
// "you" = mic (the candidate), "them" = system audio (the interviewer). Without
// headphones the mic also picks up the interviewer through the speakers, which
// would show up as a duplicate line labelled as the candidate. Mic lines are
// held briefly and dropped when they repeat what the interviewer just said.
const ECHO_HOLD_MS = 2500;   // wait for the interviewer's copy to be transcribed too
const ECHO_WINDOW_MS = 12000;
const pendingYou = [];

function speechWords(text) { return String(text).toLowerCase().match(/[a-z0-9']+/g) || []; }

// 100ms buckets in which the interviewer's audio was loud (last ~20s).
const themLoudBuckets = new Set();
function markThemLoud(now) {
  themLoudBuckets.add(Math.floor(now / 100));
  if (themLoudBuckets.size > 400) {
    const oldest = Math.floor((now - 20000) / 100);
    for (const b of themLoudBuckets) if (b < oldest) themLoudBuckets.delete(b);
  }
}
function themLoudFraction(startTs, endTs) {
  const a = Math.floor(startTs / 100), b = Math.floor(endTs / 100);
  if (b < a) return 0;
  let loud = 0;
  for (let i = a; i <= b; i++) if (themLoudBuckets.has(i)) loud++;
  return loud / (b - a + 1);
}

function isInterviewerEcho(turn) {
  const words = speechWords(turn.text);
  if (!words.length) return true;
  // A few words picked up while the interviewer's audio was playing are almost always
  // a leftover fragment of their speech (whisper often mishears these into junk).
  if (turn.startTs && words.length <= 3 && themLoudFraction(turn.startTs, turn.speechEndTs || turn.ts) >= 0.3) return true;
  const near = transcript.filter((t) => t.channel === 'them' && Math.abs(t.ts - turn.ts) < ECHO_WINDOW_MS);
  if (!near.length) return false;
  const heard = new Set(speechWords(near.map((t) => t.text).join(' ')));
  const hits = words.filter((w) => heard.has(w)).length;
  // Short lines ("yeah", "okay") only count as echo when every word matches.
  return words.length < 3 ? hits === words.length : hits / words.length >= 0.6;
}

// The interviewer's side has gone quiet and nothing of theirs is still being
// transcribed — so any echo of them is already on the transcript to compare against.
function interviewerSettled() {
  const unsentSpeech = buffers.them.length > 0 && lastSpeechAt.them >= segStart.them;
  return Date.now() - lastSpeechAt.them >= PAUSE_MS && !state.transcribing.them && !interimText.them && !unsentSpeech;
}

function releaseHeldMicLines() {
  const now = Date.now();
  const settled = interviewerSettled();
  while (pendingYou.length && (settled || now - pendingYou[0].ts >= ECHO_HOLD_MS)) {
    const turn = pendingYou.shift();
    if (isInterviewerEcho(turn)) { console.log('[speaker] dropped mic echo of interviewer:', turn.text); continue; }
    pushTranscript(turn);
    send('transcript', turn);
  }
}

// Latest not-yet-final words per channel (streaming engines only).
const interimText = { you: null, them: null };

// Everything on the transcript right now, for prompts: committed lines, mic lines
// still in the echo hold (minus echoes), and words still being spoken.
function liveTranscript() {
  const turns = transcript.concat(pendingYou.filter((t) => !isInterviewerEcho(t)));
  for (const ch of ['them', 'you']) {
    const it = interimText[ch];
    if (it && it.text.trim()) turns.push({ channel: ch, text: it.text.trim(), ts: it.ts, partial: true });
  }
  return turns.sort((a, b) => a.ts - b.ts);
}

function commitTurn(turn) {
  if (turn.channel === 'you') {
    pendingYou.push(turn);
    // Fast path: interviewer quiet → decide now instead of waiting out the hold.
    if (interviewerSettled()) return releaseHeldMicLines();
    setTimeout(releaseHeldMicLines, ECHO_HOLD_MS + 50);
    return;
  }
  pushTranscript(turn);
  send('transcript', turn);
  // Their line just landed, so held mic lines can be checked against it right away.
  if (pendingYou.length) setTimeout(releaseHeldMicLines, 0);
}

// -------- floating bubbles (conversation on the right, insights on the left) --------
const bubbles = {
  transcript: { win: null, file: 'transcript.html', side: 'right', channels: ['transcript', 'stt:interim', 'stt:final', 'transcript:cleared'] },
  insights: { win: null, file: 'insights.html', side: 'left', channels: ['insight:start', 'insight:token', 'insight:done', 'insight:error', 'transcript:cleared'] }
};

function send(channel, data) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, data);
  for (const b of Object.values(bubbles)) {
    if (b.win && !b.win.isDestroyed() && b.channels.includes(channel)) b.win.webContents.send(channel, data);
  }
}

function openBubble(name) {
  const b = bubbles[name];
  if (b.win && !b.win.isDestroyed()) { b.win.showInactive(); return; }
  const W = 360, H = 480;
  const { workArea } = screen.getPrimaryDisplay();
  let x = b.side === 'right' ? workArea.x + workArea.width - W - 16 : workArea.x + 16;
  let y = workArea.y + 80;
  if (win && !win.isDestroyed()) {
    const [mx, my] = win.getPosition();
    const [mw] = win.getSize();
    const fitsRight = mx + mw + W <= workArea.x + workArea.width;
    const fitsLeft = mx - W >= workArea.x;
    if (b.side === 'right') x = fitsRight ? mx + mw : Math.max(workArea.x, mx - W);
    else x = fitsLeft ? mx - W : Math.min(workArea.x + workArea.width - W, mx + mw);
    y = my + 40;
  }
  const bw = new BrowserWindow({
    width: W, height: H, x, y,
    minWidth: 260, minHeight: 200,
    frame: false, transparent: true, hasShadow: false, resizable: true,
    skipTaskbar: true, alwaysOnTop: true, fullscreenable: false,
    ...(isWindows ? { type: 'toolbar' } : {}),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: false }
  });
  // Same screen-share hiding as the main panel.
  if (!process.env.CUE_NO_PROTECT && WIN_SUPPORTS_CONTENT_PROTECTION) bw.setContentProtection(true);
  bw.setAlwaysOnTop(true, 'screen-saver', 1);
  bw.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  bw.setTitle('Microsoft Edge Update');
  bw.loadFile(path.join(__dirname, 'renderer', b.file));
  bw.webContents.on('did-finish-load', () => {
    bw.setTitle('Microsoft Edge Update');
    bw.showInactive();
  });
  bw.on('closed', () => { if (b.win === bw) b.win = null; });
  b.win = bw;
}

const watcher = createWatcher({
  getSettings: () => store.getSettings(),
  onSummary: (s) => console.log(`[watch] ${s.provider}/${s.model}: ${s.text.slice(0, 120).replace(/\s+/g, ' ')}`),
  onError: (e) => send('status', { message: 'Screen watching error: ' + (e && e.message ? e.message : String(e)) })
});

const insights = createInsights({
  getSettings: () => store.getSettings(),
  getTranscript: () => transcript,
  getLiveTranscript: () => liveTranscript(),
  getScreenSummary: () => ((store.getSettings().watch || {}).mode === 'constant' && state.capturing ? watcher.getSummary() : null),
  send
});

function openHome() {
  if (homeWin && !homeWin.isDestroyed()) { homeWin.show(); homeWin.focus(); return; }
  homeWin = new BrowserWindow({
    width: 980, height: 640, minWidth: 760, minHeight: 480,
    frame: false, backgroundColor: '#09090b', show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: false }
  });
  if (!process.env.CUE_NO_PROTECT && WIN_SUPPORTS_CONTENT_PROTECTION) homeWin.setContentProtection(true);
  homeWin.loadFile(path.join(__dirname, 'renderer', 'home.html'));
  homeWin.once('ready-to-show', () => homeWin.show());
  homeWin.on('closed', () => { homeWin = null; });
}

function openSettingsWindow() {
  if (settingsWin && !settingsWin.isDestroyed()) { settingsWin.show(); settingsWin.focus(); return; }
  settingsWin = new BrowserWindow({
    width: 620, height: 720, minWidth: 480, minHeight: 480,
    frame: false, backgroundColor: '#09090b', show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: false }
  });
  if (!process.env.CUE_NO_PROTECT && WIN_SUPPORTS_CONTENT_PROTECTION) settingsWin.setContentProtection(true);
  settingsWin.loadFile(path.join(__dirname, 'renderer', 'index.html'), { hash: 'settings' });
  settingsWin.once('ready-to-show', () => settingsWin.show());
  settingsWin.on('closed', () => { settingsWin = null; send('settings-reload', {}); });
}

async function probe(url) {
  try { const r = await fetch(url, { signal: AbortSignal.timeout(1500) }); return r.status < 500; } catch { return false; }
}

async function homeStatus() {
  const s = store.getSettings();
  const llm = createLLM(s);
  const origin = (u) => String(u || '').replace(/\/v1\/?$/, '').replace(/\/inference\/?$/, '').replace(/\/$/, '');
  const sttUrl = s.sttBaseUrl ? origin(s.sttBaseUrl) : '';
  const stt = sttUrl
    ? { up: await probe(sttUrl + '/'), label: 'local whisper' }
    : { up: !!(s.apiKeys.deepgram || s.apiKeys.openai || s.apiKeys.gemini), label: (s.apiKeys.deepgram ? 'Deepgram' : s.apiKeys.openai ? 'OpenAI' : s.apiKeys.gemini ? 'Gemini' : 'not set up') };
  const gateway = s.provider === 'router' ? { up: await probe(origin(s.routerBaseUrl || 'http://127.0.0.1:20128/v1') + '/api/health') } : null;
  return { capturing: state.capturing, ai: { ready: llm.ready && (!gateway || gateway.up), provider: llm.provider, model: llm.model }, stt, gateway };
}

// -------- window --------
function createWindow() {
  const { workArea } = screen.getPrimaryDisplay();
  const W = 700, H = 600;

  const savedSettings = store.getSettings();
  let startX = Math.round(workArea.x + (workArea.width - W) / 2);
  let startY = workArea.y + 6;

  if (savedSettings.windowX !== null && savedSettings.windowY !== null) {
    const clampedX = Math.max(workArea.x - W + 100, Math.min(savedSettings.windowX, workArea.x + workArea.width - 100));
    const clampedY = Math.max(workArea.y, Math.min(savedSettings.windowY, workArea.y + workArea.height - 40));
    startX = clampedX;
    startY = clampedY;
  }

  const winOptions = {
    width: W,
    height: H,
    x: startX,
    y: startY,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: true,
    skipTaskbar: true,
    alwaysOnTop: true,
    fullscreenable: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  };

  // Fix 1: On Windows, set type:'toolbar' which sets WS_EX_TOOLWINDOW.
  // This removes the window from Alt+Tab AND the taskbar entirely.
  // On macOS, this is not needed (dock hiding + Mission Control handle it).
  if (isWindows) {
    winOptions.type = 'toolbar';
  }

  win = new BrowserWindow(winOptions);

  // Fix 2: Only call setContentProtection if the OS supports it.
  // On Windows, WDA_EXCLUDEFROMCAPTURE requires build 19041+ (Windows 10 May 2020 Update).
  // On older builds we skip it silently to avoid a no-op and send a warning to the renderer.
  const shouldProtect = !process.env.CUE_NO_PROTECT;
  if (shouldProtect) {
    if (WIN_SUPPORTS_CONTENT_PROTECTION) {
      win.setContentProtection(true);
    } else {
      // Will notify the renderer after it loads
      console.log(`[cue] Windows build ${WIN_BUILD} < 19041 — setContentProtection not supported. Window may appear in screen shares.`);
    }
  }

  win.setAlwaysOnTop(true, 'screen-saver', 1);
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  if (isMac && typeof win.setHiddenInMissionControl === 'function') win.setHiddenInMissionControl(true);

  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  let moveSaveTimer = null;
  win.on('moved', () => {
    clearTimeout(moveSaveTimer);
    moveSaveTimer = setTimeout(() => {
      if (win && !win.isDestroyed()) {
        const [x, y] = win.getPosition();
        store.setSettings({ windowX: x, windowY: y });
      }
    }, 500);
  });

  win.setTitle('Microsoft Edge Update'); // set before load

  win.webContents.on('did-finish-load', () => {
    win.showInactive();
    win.setTitle('Microsoft Edge Update');
    // Warn about missing content protection on old Windows builds
    if (isWindows && shouldProtect && !WIN_SUPPORTS_CONTENT_PROTECTION) {
      send('status', {
        message: `Heads up: your Windows version (build ${WIN_BUILD}) does not support screen-share hiding. Upgrade to Windows 10 build 19041+ or Windows 11 to enable invisibility in screen shares.`
      });
    }
  });
  win.webContents.on('render-process-gone', (_e, d) => console.log('[cue] renderer gone', JSON.stringify(d)));
}

// -------- STT flushing (batch mode fallback) --------
function flushChannel(channel) {
  if (state.transcribing[channel]) return;
  const chunks = buffers[channel];
  if (!chunks.length) return;
  const now = Date.now();
  let pcm = Buffer.concat(chunks);
  const durMs = pcm.length / BYTES_PER_MS;
  const hadSpeech = lastSpeechAt[channel] >= segStart[channel];

  if (!hadSpeech) {
    // Only silence so far: keep a short pre-roll and drop the rest.
    if (durMs > PREROLL_MS * 2) {
      buffers[channel] = [pcm.subarray(pcm.length - PREROLL_MS * BYTES_PER_MS)];
      segStart[channel] = now - PREROLL_MS;
    }
    return;
  }

  const paused = now - lastSpeechAt[channel] >= PAUSE_MS;
  if (paused || durMs >= MAX_SEGMENT_MS) {
    const span = { startTs: segStart[channel], speechEndTs: lastSpeechAt[channel] };
    buffers[channel] = [];
    segStart[channel] = now;
    if (loudMs(pcm) < MIN_SPEECH_MS) {
      // A click or breath, not speech — clear any live partial and skip transcription.
      if (interimText[channel]) { interimText[channel] = null; send('stt:final', { channel, text: '' }); }
      return;
    }
    transcribeSegment(channel, pcm, true, span);
  } else if (durMs >= 800 && now - lastInterimAt[channel] >= INTERIM_EVERY_MS) {
    lastInterimAt[channel] = now;
    transcribeSegment(channel, pcm, false, { startTs: segStart[channel], speechEndTs: lastSpeechAt[channel] });
  }
}

// Milliseconds of audio (in 50ms windows) loud enough to be speech.
function loudMs(pcm) {
  const win = 50 * BYTES_PER_MS;
  let loud = 0;
  for (let i = 0; i + win <= pcm.length; i += win) {
    if (rms16(pcm.subarray(i, i + win)) >= RMS_GATE) loud += 50;
  }
  return loud;
}

// whisper emits these for noise/silence; never show them as speech.
function cleanTranscript(text) {
  return String(text || '').replace(/\[[^\]]*\]|\([^)]*\)|\*[^*]*\*/g, ' ').replace(/\s+/g, ' ').trim();
}

async function transcribeSegment(channel, pcm, final, span) {
  state.transcribing[channel] = true;
  try {
    const settings = store.getSettings();
    const stt = createSTT(settings);
    if (!stt.available) {
      if (!sttDisabled) { sttDisabled = true; send('status', { message: 'No transcription configured. Set a local speech-to-text server URL in Settings to keep audio on this machine, or add an OpenAI/Gemini key. Screen/LeetCode features work without it.' }); }
      return;
    }
    const res = await stt.transcribe(pcm);
    if (res.error) {
      handleSttError(res.error, settings);
      return;
    }
    const text = cleanTranscript(res.text);
    if (final) {
      interimText[channel] = null;
      send('stt:final', { channel, text });
      if (text) commitTurn({ channel, text, ts: Date.now(), ...span });
    } else if (text) {
      // Don't flash the interviewer's words as a live "You" line when the mic hears the speakers.
      if (channel === 'you' && isInterviewerEcho({ channel, text, ts: Date.now(), ...span })) return;
      interimText[channel] = { text, ts: (interimText[channel] && interimText[channel].ts) || Date.now() };
      send('stt:interim', { channel, text });
    }
  } catch (e) {
    console.log('[stt] error', e && e.message);
  } finally {
    state.transcribing[channel] = false;
  }
}

function handleSttError(err, settings) {
  console.log('[stt] error', err.provider, err.status, err.code, err.message);
  if (sttDisabled) return;
  const noAccess = err.status === 403 || err.status === 401 || err.code === 'model_not_found';
  sttDisabled = true; // stop hammering the API every few seconds
  if (err.provider === 'local') {
    send('status', { message: 'Local transcription server unreachable at ' + (settings.sttBaseUrl || '(unset)') + ' — start it (start-whisper.bat) and reopen. GlassMind will not fall back to a cloud provider while a local server is configured.' });
  } else if (noAccess) {
    send('status', { message: 'Transcription off: your ' + err.provider + ' key has no access to a speech-to-text model (403). Screen + LeetCode still work. To enable listening: give the key Whisper/transcription access, or add a Gemini key in Settings and reopen.' });
  } else {
    send('status', { message: 'Transcription error (' + err.provider + '): ' + err.message });
  }
}

function startFlushLoop() {
  if (flushTimer) return;
  flushTimer = setInterval(() => { flushChannel('you'); flushChannel('them'); }, TICK_MS);
}
function stopFlushLoop() { if (flushTimer) { clearInterval(flushTimer); flushTimer = null; } }

// -------- streaming STT setup --------
function initStreamingSTT() {
  const settings = store.getSettings();
  const keys = settings.apiKeys || {};
  const choice = settings.sttProvider || 'auto';
  let streamSettings = settings;

  if (choice === 'auto') {
    // A local transcription server means audio stays on this machine, so never
    // open a cloud streaming socket — that would send it out anyway. Batch mode
    // against the local server is the whole point of setting sttBaseUrl.
    if (settings.sttBaseUrl) {
      streamingMode = false;
      return false;
    }

    // Check if we have a streaming-capable key
    if (!keys.deepgram && !keys.openai) {
      streamingMode = false;
      return false;
    }
  } else if (choice === 'deepgram' && keys.deepgram) {
    streamSettings = { ...settings, apiKeys: { ...keys, openai: '' } };
  } else if (choice === 'openai' && keys.openai) {
    // createStreamingSTT prefers Deepgram whenever its key exists.
    streamSettings = { ...settings, apiKeys: { ...keys, deepgram: '' } };
  } else {
    // local / gemini are batch-only; a chosen cloud engine without its key falls to batch's error.
    streamingMode = false;
    return false;
  }

  streamingMode = true;

  ['you', 'them'].forEach((channel) => {
    const sttInstance = createStreamingSTT(streamSettings, channel, {
      onTranscript: (ch, text) => {
        interimText[ch] = null;
        commitTurn({ channel: ch, text, ts: Date.now() });
        send('stt:final', { channel: ch, text });
      },
      onInterim: (ch, text) => {
        interimText[ch] = { text, ts: (interimText[ch] && interimText[ch].ts) || Date.now() };
        send('stt:interim', { channel: ch, text });
      },
      onError: (err) => {
        console.log('[streaming-stt] error', err.provider, err.message);
        // If streaming fails, disconnect cleanly then fall back to batch mode
        stopStreamingSTT(); // close WebSockets and clear keep-alive intervals
        if (!sttDisabled) {
          send('status', { message: `Streaming transcription (${err.provider}) error: ${err.message}. Falling back to batch mode.` });
        }
        streamingMode = false;
        startFlushLoop(); // activate batch fallback
      },
      onStatusChange: (ch, status) => {
        send('stt:status', { channel: ch, status });
        if (status === 'connected') {
          console.log(`[streaming-stt] ${ch} channel connected`);
        }
      }
    });

    if (sttInstance.type === 'streaming' && sttInstance.instance) {
      streamingSTT[channel] = sttInstance.instance;
      sttInstance.instance.connect();
    }
  });

  return streamingMode;
}

function stopStreamingSTT() {
  ['you', 'them'].forEach((channel) => {
    if (streamingSTT[channel]) {
      streamingSTT[channel].disconnect();
      streamingSTT[channel] = null;
    }
  });
  streamingMode = false;
}

// -------- audio routing (streaming or batch) --------
function routeAudio(channel, pcmBuffer) {
  const buf = Buffer.from(pcmBuffer);

  // Always run through VAD for speech state detection
  vad[channel].processChunk(buf);

  // Keep pre-speech buffer
  ringBuffers[channel].write(buf);

  const batch = !(streamingMode && streamingSTT[channel]);
  // Segment start must be stamped before this chunk's speech time, or its first word counts as silence.
  if (batch && !buffers[channel].length) segStart[channel] = Date.now();
  // When each side last made sound: drives pause detection and the echo fast path.
  if (rms16(buf) >= RMS_GATE) {
    lastSpeechAt[channel] = Date.now();
    if (channel === 'them') markThemLoud(lastSpeechAt.them);
  }

  if (!batch) {
    // Streaming mode: send raw PCM directly to the WebSocket
    streamingSTT[channel].sendAudio(pcmBuffer);
  } else {
    // Batch mode: accumulate; flushChannel cuts lines at pauses
    buffers[channel].push(buf);
  }
}

// -------- capture toggle --------
// Mic + system audio are both captured in the RENDERER (getUserMedia for the mic,
// getDisplayMedia loopback for system audio) so they run inside cue's own process
// and use cue's own Screen-Recording grant — no separate helper binary to authorize.
function setCapturing(active) {
  state.capturing = active;
  if (active) {
    if (!sessionStart) { sessionStart = Date.now(); sessionTurns.length = 0; }
    sttDisabled = false; // reset on re-enable
    // If whisper was closed since launch, bring it back; clear the error state once it's up.
    ensureWhisper(store.getSettings()).then((r) => {
      if (r.status === 'started') { sttDisabled = false; send('status', { message: 'Local speech-to-text is ready.' }); }
      else if (r.message) send('status', { message: r.message });
    });
    // Try streaming first, fall back to batch
    const streaming = initStreamingSTT();
    if (!streaming) {
      startFlushLoop();
    }
    console.log('[cue] capture started, mode:', streaming ? 'streaming' : 'batch');
    watcher.start();
    if ((store.getSettings().insights || {}).enabled) openBubble('insights');
  } else {
    saveSession();
    watcher.stop();
    stopFlushLoop();
    stopStreamingSTT();
    buffers.you = []; buffers.them = [];
    interimText.you = interimText.them = null;
    vad.you.reset(); vad.them.reset();
    ringBuffers.you.clear(); ringBuffers.them.clear();
  }
  send('capture:state', { active, streaming: streamingMode });
  return active;
}

// -------- feature runner --------
async function runFeature(mode, userText) {
  if (state.busy) return;
  const def = MODES[mode];
  if (!def) return;
  state.busy = true;
  try {
    const settings = store.getSettings();
    const llm = createLLM(settings);
    const userBubble = def.userBubble !== null ? def.userBubble : (mode === 'ask' ? userText : null);
    const category = mode !== 'leetcode' ? detectCategory(liveTranscript()) : null;
    send('llm:start', { userBubble, small: !!def.small, category });

    if (!llm.ready) {
      send('llm:error', { message: 'Add your ' + settings.provider + ' API key in Settings (gear icon) to start. Model: ' + (llm.model || 'unset') + '.' });
      return;
    }

    // With constant watching on, the watcher's summary stands in for the screenshot
    // unless the user also wants one attached (or no summary exists yet).
    const watchCfg = settings.watch || {};
    const screenSummary = watchCfg.mode === 'constant' && state.capturing ? watcher.getSummary() : null;

    let imageDataUrl = null;
    if (def.needsScreen && (!screenSummary || watchCfg.attachScreenshot)) {
      try { imageDataUrl = await captureScreenshot(); }
      catch (e) { send('status', { message: 'Screen capture needs permission — grant screen/audio access to GlassMind in your system settings.' }); }
    }

    // Snapshot the transcript as late as possible (after the screenshot) so the
    // answer sees everything said up to this moment.
    const convo = liveTranscript();
    const settingsForPrompt = store.getSettings();
    const contextBlock = buildInterviewContext(settingsForPrompt, mode, convo);
    let system = def.buildSystem ? def.buildSystem(contextBlock) : (def.system || '');
    const outLang = settingsForPrompt.outputLanguage || 'English';
    if (outLang !== 'English') system += `\n\nThe user chose ${outLang} as the output language. Write your entire answer in ${outLang}, overriding any earlier instruction about language.`;
    let built = def.build({ transcript: convo, transcriptBudget: transcriptBudget(settings.provider), userText: userText || '' });
    if (screenSummary && screenSummary.text) {
      const ago = Math.round((Date.now() - screenSummary.ts) / 1000);
      built = `What is on my screen (seen ${ago}s ago):\n${screenSummary.text}\n\n` + built;
    }
    await llm.stream({
      system,
      turns: [{ role: 'user', text: built }],
      imageDataUrl,
      onToken: (t) => send('llm:token', { text: t })
    });
    send('llm:done', {});
  } catch (e) {
    send('llm:error', { message: e && e.message ? e.message : String(e) });
  } finally {
    state.busy = false;
  }
}

// -------- IPC --------
ipcMain.handle('settings:get', () => store.getSettings());
ipcMain.handle('settings:set', (_e, patch) => {
  sttDisabled = false;
  const r = store.setSettings(patch);
  if (patch && patch.keybinds) registerShortcuts();
  if (patch && patch.openAtLogin !== undefined) app.setLoginItemSettings({ openAtLogin: !!patch.openAtLogin });
  return r;
});
ipcMain.on('settings:open', () => openSettingsWindow());
ipcMain.on('keybinds:pause', (_e, on) => { if (on) globalShortcut.unregisterAll(); else registerShortcuts(); });
// Installed Ollama models for the Settings picker (the renderer's CSP blocks fetch).
ipcMain.handle('ollama:models', async (_e, baseUrl) => {
  const root = String(baseUrl || 'http://localhost:11434/v1').replace(/\/v1\/?$/, '').replace(/\/$/, '');
  try {
    const res = await fetch(root + '/api/tags', { signal: AbortSignal.timeout(3000) });
    const json = await res.json();
    // Drop ":latest" so a saved "qwen3.5-cue" matches its "qwen3.5-cue:latest" tag.
    return (json.models || []).map((m) => String(m.name || '').replace(/:latest$/, '')).filter((n) => n && !/embed/i.test(n));
  } catch (e) {
    console.log('[ollama] model list unavailable:', e && e.message);
    return [];
  }
});
ipcMain.handle('capture:toggle', () => setCapturing(!state.capturing));
ipcMain.handle('capture:state', () => ({ active: state.capturing }));
ipcMain.handle('platform:info', () => ({
  platform: process.platform,
  winBuild: WIN_BUILD,
  winSupportsContentProtection: WIN_SUPPORTS_CONTENT_PROTECTION
}));
ipcMain.handle('transcript:clear', () => {
  transcript.splice(0, transcript.length);
  pendingYou.length = 0;
  interimText.you = interimText.them = null;
  insights.reset();
  send('transcript:cleared', {});
  return { ok: true };
});
ipcMain.handle('home:status', homeStatus);
const google = require('./src/google');
ipcMain.handle('google:status', () => google.status());
ipcMain.handle('google:connect', async (_e, id, secret) => {
  try { store.setSettings({ googleClientId: String(id || '').trim(), googleClientSecret: String(secret || '').trim() }); return { ok: true, ...(await google.connect(String(id || '').trim(), String(secret || '').trim())) }; }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('google:disconnect', () => { google.disconnect(); return true; });
ipcMain.handle('google:events', async () => {
  const s = store.getSettings();
  try { return { ok: true, events: await google.events(s.googleClientId, s.googleClientSecret) }; }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('sessions:list', () => sessions.list());
ipcMain.handle('sessions:get', (_e, id) => sessions.get(String(id)));
ipcMain.handle('sessions:delete', (_e, id) => { sessions.remove(String(id)); return true; });
ipcMain.on('home:action', (e, action) => {
  if (!homeWin || e.sender !== homeWin.webContents) return;
  if (action === 'minimize') homeWin.minimize();
  else if (action === 'close') homeWin.close();
  else if (action === 'overlay') { if (win && !win.isDestroyed()) win.showInactive(); }
  else if (action === 'settings') openSettingsWindow();
});
ipcMain.handle('transcript:get', () => transcript.slice());
ipcMain.handle('insights:get', () => insights.getHistory());
ipcMain.on('bubble:open', (_e, name) => { if (bubbles[name]) openBubble(name); });
ipcMain.on('bubble:toggle', (_e, name) => {
  const b = bubbles[name];
  if (!b) return;
  if (b.win && !b.win.isDestroyed()) b.win.close();
  else openBubble(name);
});
ipcMain.on('bubble:close', (e) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  if (w && w !== win) w.close();
});
ipcMain.on('ask', (_e, payload) => runFeature(payload.mode, payload.text));
ipcMain.on('mic:pcm', (_e, arrayBuffer) => { if (state.capturing) routeAudio('you', arrayBuffer); });
ipcMain.on('system:pcm', (_e, arrayBuffer) => { if (state.capturing) routeAudio('them', arrayBuffer); });
ipcMain.on('mouse:ignore', (_e, v) => { if (win) win.setIgnoreMouseEvents(!!v, { forward: true }); });

// -------- window drag (replaces -webkit-app-region, which breaks click-through) --------
// Follows the OS cursor from the main process, so fast mouse moves can't "drop" the window.
let windowDrag = null;
function endWindowDrag() {
  if (!windowDrag) return;
  clearInterval(windowDrag.timer);
  windowDrag = null;
  if (win && !win.isDestroyed()) {
    const [x, y] = win.getPosition();
    store.setSettings({ windowX: x, windowY: y });
  }
}
ipcMain.on('window:drag-start', () => {
  if (!win || win.isDestroyed()) return;
  endWindowDrag();
  const cursor = screen.getCursorScreenPoint();
  const [x, y] = win.getPosition();
  const [width, height] = win.getSize(); // setBounds with a fixed size: plain setPosition can grow the window across DPI changes
  windowDrag = {
    offX: cursor.x - x, offY: cursor.y - y, width, height,
    timer: setInterval(() => {
      if (!win || win.isDestroyed()) return endWindowDrag();
      const p = screen.getCursorScreenPoint();
      win.setBounds({ x: p.x - windowDrag.offX, y: p.y - windowDrag.offY, width: windowDrag.width, height: windowDrag.height });
    }, 10)
  };
});
ipcMain.on('window:drag-end', endWindowDrag);
ipcMain.on('open-pane', (_e, url) => { shell.openExternal(url).catch(() => {}); });
ipcMain.on('log', (_e, msg) => console.log('[renderer]', msg));

// -------- shortcuts --------
function toggleVisibility() {
  if (!win || win.isDestroyed()) return;
  if (!store.getSettings().hideAllOnToggle) { send('toggle-panel', {}); return; }
  const show = !win.isVisible();
  for (const w of [win, homeWin, ...Object.values(bubbles).map((b) => b.win)]) {
    if (w && !w.isDestroyed()) { if (show) w.showInactive(); else w.hide(); }
  }
}
function nudge(dx, dy) {
  if (!win || win.isDestroyed()) return;
  const [x, y] = win.getPosition();
  win.setPosition(x + dx * 60, y + dy * 60);
  store.setSettings({ windowX: x + dx * 60, windowY: y + dy * 60 });
}
const SHORTCUT_ACTIONS = {
  toggleVisibility,
  ask: () => runFeature('assist', ''),
  say: () => runFeature('say', ''),
  leetcode: () => runFeature('leetcode', ''),
  clear: () => send('clear-all', {}),
  // executeJavaScript(…, true) = user gesture, which getDisplayMedia (system audio) needs.
  toggleSession: () => { if (win && !win.isDestroyed()) win.webContents.executeJavaScript("(document.getElementById('stop-btn')||{click(){}}).click()", true).catch(() => {}); },
  moveUp: () => nudge(0, -1), moveDown: () => nudge(0, 1), moveLeft: () => nudge(-1, 0), moveRight: () => nudge(1, 0),
  scrollUp: () => send('scroll-panel', -1), scrollDown: () => send('scroll-panel', 1),
  home: openHome,
  quit: () => app.quit()
};
function registerShortcuts() {
  globalShortcut.unregisterAll();
  const kb = store.getSettings().keybinds || {};
  for (const [id, fn] of Object.entries(SHORTCUT_ACTIONS)) {
    if (!kb[id]) continue;
    try { if (!globalShortcut.register(kb[id], fn)) console.log('[cue] shortcut unavailable:', id, kb[id]); }
    catch (e) { console.log('[cue] bad shortcut:', id, kb[id]); }
  }
}

// -------- lifecycle --------
app.whenReady().then(() => {
  app.setName('MicrosoftEdgeUpdate');
  if (isWindows) {
    process.title = 'MicrosoftEdgeUpdate';
  }

  if (isMac && app.dock) app.dock.hide();

  const allowMedia = (permission) => permission === 'media' || permission === 'microphone' || permission === 'audioCapture' || permission === 'display-capture' || permission === 'screen';
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(allowMedia(permission)));
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => allowMedia(permission));

  // System-audio loopback for getDisplayMedia: hand back a screen source with 'loopback'
  // audio so the renderer can capture what's playing (Zoom/Meet) using cue's own grant.
  session.defaultSession.setDisplayMediaRequestHandler((_request, callback) => {
    desktopCapturer.getSources({ types: ['screen'] }).then((sources) => {
      if (!sources.length) return callback();
      const request = { video: sources[0] };
      if (isWindows) request.audio = true;
      else request.audio = 'loopback';
      callback(request);
    }).catch(() => callback());
  }, { useSystemPicker: false });

  createWindow();
  openHome();
  registerShortcuts();

  // Bring up local whisper now so transcription works the instant listening starts.
  ensureWhisper(store.getSettings()).then((r) => {
    console.log('[whisper]', r.status);
    if (r.message) send('status', { message: r.message });
  });
  startWatchdog(() => store.getSettings(), (r) => {
    if (r.status === 'started') { sttDisabled = false; send('status', { message: 'Local speech-to-text restarted.' }); }
    else if (r.message) send('status', { message: r.message });
  });

  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('will-quit', () => { saveSession(); globalShortcut.unregisterAll(); stopWhisper(); });
app.on('window-all-closed', () => app.quit());
