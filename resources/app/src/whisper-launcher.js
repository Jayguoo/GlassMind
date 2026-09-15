// Starts the local whisper.cpp server (start-whisper.bat) when cue launches, so
// transcription works the moment you start listening. Only starts it when the
// server isn't already up, and only stops the copy cue itself started.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { resolveLocalSttUrl } = require('./stt');

let child = null;
let starting = null; // in-flight ensureWhisper promise, so launch/listen/watchdog never double-start
let watchdog = null;

// Appends to %APPDATA%\cue\whisper-launcher.log so intermittent failures can be diagnosed.
let logFile = null;
function log(...parts) {
  const line = `[${new Date().toISOString()}] ${parts.join(' ')}`;
  console.log('[whisper]', ...parts);
  try {
    if (!logFile) {
      let dir = os.tmpdir();
      try { dir = require('electron').app.getPath('userData'); } catch { /* plain node (tests) */ }
      logFile = path.join(dir, 'whisper-launcher.log');
    }
    fs.appendFileSync(logFile, line + os.EOL);
  } catch { /* logging must never break startup */ }
}

function usesLocalWhisper(settings) {
  const choice = settings.sttProvider || 'auto';
  return !!settings.sttBaseUrl && (choice === 'auto' || choice === 'local');
}

// Explicit path from Settings, else the whisper-server folder next to cue's folder
// (…\pp\cue-0.2.2-win → …\pp\whisper-server\start-whisper.bat).
function findStartScript(settings) {
  const candidates = [
    settings.sttStartScript,
    process.resourcesPath && path.resolve(process.resourcesPath, '..', '..', 'whisper-server', 'start-whisper.bat'),
    path.resolve(__dirname, '..', '..', '..', '..', 'whisper-server', 'start-whisper.bat')
  ].filter(Boolean);
  return candidates.find((p) => { try { return fs.existsSync(p); } catch { return false; } }) || null;
}

async function isUp(settings) {
  const url = resolveLocalSttUrl(settings.sttBaseUrl);
  if (!url) return false;
  try {
    // Any HTTP answer means the server is listening; only a connection error means it's down.
    await fetch(new URL(url).origin + '/', { signal: AbortSignal.timeout(1500) });
    return true;
  } catch {
    return false;
  }
}

// Returns { status: 'disabled' | 'running' | 'started' | 'missing' | 'failed', message? }
function ensureWhisper(settings, opts) {
  if (!starting) starting = doEnsure(settings, opts).finally(() => { starting = null; });
  return starting;
}

async function doEnsure(settings, { waitMs = 30000 } = {}) {
  if (!usesLocalWhisper(settings)) return { status: 'disabled' };
  if (await isUp(settings)) return { status: 'running' };
  if (child && child.exitCode === null) return waitUntilUp(settings, waitMs);

  const script = findStartScript(settings);
  if (!script) {
    log('start script not found; settings path =', settings.sttStartScript || '(auto)');
    return { status: 'missing', message: 'Local speech-to-text server is not running and start-whisper.bat was not found. Set its path in Settings → 🔑 Keys → Local speech-to-text.' };
  }
  // stdin is ignored so the script's trailing `pause` exits instead of hanging.
  const proc = spawn('cmd.exe', ['/d', '/c', script], {
    cwd: path.dirname(script),
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe']
  });
  child = proc;
  let stderrTail = '';
  proc.stderr.on('data', (c) => { stderrTail = (stderrTail + c).slice(-600); });
  proc.on('error', (e) => log('failed to start:', e.message));
  proc.on('exit', (code) => {
    log('exited with code', code, stderrTail ? '| last output: ' + stderrTail.replace(/\s+/g, ' ').trim() : '');
    if (child === proc) child = null;
  });
  log('starting', script, 'pid', proc.pid);
  const result = await waitUntilUp(settings, waitMs);
  log('start result:', result.status);
  return result;
}

// Keeps whisper alive while cue runs: covers a whisper that crashed or was closed,
// and the quick-restart race where the previous cue's whisper answered our launch
// check and then shut down with that cue.
function startWatchdog(getSettings, onEvent) {
  if (watchdog) return;
  watchdog = setInterval(async () => {
    const settings = getSettings();
    if (!usesLocalWhisper(settings) || starting) return;
    if (await isUp(settings)) return;
    log('watchdog: server down, restarting');
    const r = await ensureWhisper(settings);
    if (onEvent) onEvent(r);
  }, 5000);
}

async function waitUntilUp(settings, waitMs) {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (await isUp(settings)) return { status: 'started' };
    if (!child) break; // script exited early
    await new Promise((r) => setTimeout(r, 500));
  }
  return { status: 'failed', message: 'Local speech-to-text server did not start. Run start-whisper.bat by hand to see the error.' };
}

// Stop only the server cue launched (cmd.exe and whisper-server.exe under it).
// Synchronous so the kill finishes before cue exits: an async kill could still be
// running when cue is reopened, letting the new cue adopt a server that's about to die.
function stopWhisper() {
  if (watchdog) { clearInterval(watchdog); watchdog = null; }
  if (!child || child.exitCode !== null) return;
  const pid = child.pid;
  child = null;
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
    else process.kill(pid);
    log('stopped pid', pid);
  } catch (e) {
    log('stop failed for pid', pid, e.message);
  }
}

module.exports = { ensureWhisper, stopWhisper, startWatchdog };
