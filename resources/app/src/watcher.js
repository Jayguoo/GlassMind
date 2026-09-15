// Constant screen watching. A vision model of the user's choice (Ollama, Claude,
// GPT, ...) keeps a short text summary of what's on screen, so the answering
// model gets screen context without a full screenshot on every call.
// Only re-reads the screen when it actually changed, at most once per interval.
const { desktopCapturer, screen } = require('electron');
const { captureScreenshot } = require('./screen');
const { createLLM } = require('./llm');

const POLL_MS = 2000;
const CHANGE_THRESHOLD = 6; // mean per-channel difference (0–255) on a tiny thumbnail

const WATCH_SYSTEM =
  "You watch the user's screen during an interview or coding session. " +
  'Describe only what matters for helping them: any visible question or prompt text (verbatim), ' +
  'code or problem statements (verbatim where short), which app or site is open, and who is presenting. ' +
  'Plain text, at most 150 words. No preamble.';

function watcherSettings(settings) {
  const w = settings.watch || {};
  const provider = w.provider || 'ollama';
  const models = { ...settings.models };
  if (w.model) models[provider] = { fast: w.model, smart: w.model };
  return { ...settings, provider, smart: false, models };
}

async function primaryThumbnail() {
  const primary = screen.getPrimaryDisplay();
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 64, height: 36 } });
  const src = sources.find((s) => String(s.display_id) === String(primary.id)) || sources[0];
  return src && !src.thumbnail.isEmpty() ? src.thumbnail.toBitmap() : null;
}

function difference(a, b) {
  if (!a || !b || a.length !== b.length) return 255;
  let sum = 0;
  for (let i = 0; i < a.length; i += 4) {
    sum += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
  }
  return sum / ((a.length / 4) * 3);
}

function createWatcher({ getSettings, onSummary, onError }) {
  let timer = null;
  let busy = false;
  let lastThumb = null;
  let lastRun = 0;
  let summary = null;
  let reportedError = false;

  async function tick() {
    if (busy) return;
    const settings = getSettings();
    const w = settings.watch || {};
    if (w.mode !== 'constant') return;
    if (Date.now() - lastRun < Math.max(2, Number(w.intervalSec) || 10) * 1000) return;

    busy = true;
    try {
      const thumb = await primaryThumbnail();
      if (lastThumb && difference(thumb, lastThumb) < CHANGE_THRESHOLD) return;

      const image = await captureScreenshot();
      if (!image) return;
      const llm = createLLM(watcherSettings(settings));
      if (!llm.ready) throw new Error(`Watching: add your ${llm.provider} API key in Settings, or pick another watching provider.`);

      let text = '';
      await llm.stream({
        system: WATCH_SYSTEM,
        turns: [{ role: 'user', text: 'Describe what is on the screen now.' }],
        imageDataUrl: image,
        onToken: (t) => { text += t; }
      });
      lastThumb = thumb;
      lastRun = Date.now();
      reportedError = false;
      summary = { text: text.trim(), ts: Date.now(), provider: llm.provider, model: llm.model };
      onSummary(summary);
    } catch (e) {
      lastRun = Date.now(); // back off a full interval before retrying
      if (!reportedError) { reportedError = true; onError(e); }
    } finally {
      busy = false;
    }
  }

  return {
    start() { if (!timer) timer = setInterval(tick, POLL_MS); tick(); },
    stop() {
      if (timer) { clearInterval(timer); timer = null; }
      lastThumb = null; lastRun = 0; summary = null; reportedError = false;
    },
    getSummary() { return summary; }
  };
}

module.exports = { createWatcher };
