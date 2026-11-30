// Speech-to-text factory. Decoupled from the LLM provider because Anthropic has
// no audio API — we transcribe with whatever audio-capable key is available, and
// fall back across providers. Returns { text, provider } or { text:'', error }.
const { pcmToWav } = require('./wav');

// Cloud OpenAI Whisper. Local servers go through transcribeLocal instead — the
// SDK insists on /v1/audio/transcriptions, which whisper.cpp does not serve.
async function transcribeOpenAI(apiKey, wav, model) {
  const OpenAI = require('openai');
  const toFile = OpenAI.toFile || require('openai/uploads').toFile;
  const client = new OpenAI({ apiKey });
  const file = await toFile(wav, 'audio.wav', { type: 'audio/wav' });
  const res = await client.audio.transcriptions.create({ file, model: model || 'whisper-1' });
  return (res.text || '').trim();
}

// Turn whatever the user typed in Settings into a POSTable endpoint. whisper.cpp's
// server takes /inference; OpenAI-compatible ones (Speaches, LocalAI) take
// /v1/audio/transcriptions. Accept a bare host, either prefix, or a full URL.
function resolveLocalSttUrl(baseUrl) {
  const raw = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!raw) return '';
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
  let u;
  try { u = new URL(withScheme); } catch { return ''; }
  if (!u.pathname || u.pathname === '/') u.pathname = '/inference';
  else if (/\/v\d+$/.test(u.pathname)) u.pathname += '/audio/transcriptions';
  return u.toString();
}

// Multipart POST straight to a local transcription server. Deliberately not the
// OpenAI SDK: this must work against whisper.cpp's plain /inference route, and
// audio never leaves the machine so there is no key to manage.
async function transcribeLocal(wav, url, model, language) {
  const form = new FormData();
  form.append('file', new Blob([wav], { type: 'audio/wav' }), 'audio.wav');
  form.append('response_format', 'json');
  form.append('temperature', '0');
  if (model) form.append('model', model);
  form.append('language', language || 'en'); // whisper.cpp: 'auto' detects
  const r = await fetch(url, { method: 'POST', body: form });
  if (!r.ok) {
    const detail = (await r.text().catch(() => '')).slice(0, 200);
    const err = new Error(`Local transcription server ${r.status}: ${detail || r.statusText}`);
    err.status = r.status;
    throw err;
  }
  const body = await r.text();
  try {
    const json = JSON.parse(body);
    return String(json.text || (json.segments || []).map((s) => s.text || '').join(' ') || '').trim();
  } catch (e) {
    return body.trim(); // some servers answer text/plain
  }
}

// gemini-3.5-transcribe puts its result in parts[].audioTranscription.text;
// ordinary chat models use parts[].text. Accept either shape.
function extractTranscript(res) {
  if (!res) return '';
  const direct = (typeof res.text === 'string' ? res.text : '') || '';
  if (direct.trim()) return direct.trim();
  const parts = (((res.candidates || [])[0] || {}).content || {}).parts || [];
  return parts
    .map((p) => (p && p.audioTranscription && p.audioTranscription.text) || (p && p.text) || '')
    .join(' ')
    .trim();
}

// Gemini returns 503 UNAVAILABLE under load. It is explicitly transient, so a
// couple of short backoffs recover the utterance instead of losing it.
function isTransient(e) {
  const t = `${(e && e.message) || ''} ${(e && e.status) || ''}`;
  return /503|unavailable|high demand|overloaded/i.test(t);
}

async function withRetry(fn, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); }
    catch (e) {
      last = e;
      if (!isTransient(e) || i === tries - 1) throw e;
      await new Promise((r) => setTimeout(r, 400 * Math.pow(3, i)));
    }
  }
  throw last;
}

// The bundled @google/genai (0.3.0) predates gemini-3.5-transcribe and drops the
// audioTranscription field during deserialization — parts comes back as [{}], so
// res.text is always empty. Call the REST endpoint directly instead; the payload
// is a plain JSON body and Electron's main process has global fetch.
const GEMINI_STT_MODEL = 'gemini-3.5-transcribe';

async function transcribeGemini(apiKey, wav) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_STT_MODEL}:generateContent`;
  const body = JSON.stringify({
    contents: [{ role: 'user', parts: [
      { text: 'Transcribe this audio verbatim. Return only the spoken words with no commentary. If there is no clear speech, return an empty response.' },
      { inlineData: { mimeType: 'audio/wav', data: wav.toString('base64') } }
    ] }]
  });
  const res = await withRetry(async () => {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' },
      body
    });
    if (!r.ok) {
      const detail = await r.text().catch(() => '');
      const err = new Error(`Gemini transcription ${r.status}: ${summarizeApiError(detail)}`);
      err.status = r.status;
      err.retryAfterMs = parseRetryDelayMs(detail);
      if (r.status === 429) err.code = 'RESOURCE_EXHAUSTED';
      throw err;
    }
    return r.json();
  });
  return extractTranscript(res);
}

// A 429 body states the exact wait Google wants, as "Please retry in 15.6s" or a
// retryDelay field. It sits well past the start of the body, so parse the raw
// text — not the truncated error message — and clamp to something sane.
function parseRetryDelayMs(raw) {
  const text = typeof raw === 'string' ? raw : ((raw && raw.message) || '');
  const m = /retry in ([0-9.]+)\s*s/i.exec(text) || /"retryDelay"\s*:\s*"([0-9.]+)s"/i.exec(text);
  if (!m) return null;
  const ms = Math.round(parseFloat(m[1]) * 1000);
  return Number.isFinite(ms) ? Math.min(Math.max(ms, 2000), 60000) : null;
}

// Google nests the readable reason inside error.message; show that, not the JSON.
function summarizeApiError(detail) {
  try {
    const msg = JSON.parse(detail).error.message;
    if (msg) return String(msg).split(/\r?\n/)[0].slice(0, 200);
  } catch (e) { /* not JSON — fall through */ }
  return String(detail || '').slice(0, 200);
}

function createSTT(settings) {
  const keys = settings.apiKeys || {};
  const chain = [];
  // An explicit listening choice in Settings is the whole chain — no fallback.
  const choice = settings.sttProvider || 'auto';
  if (choice !== 'auto') {
    const url = resolveLocalSttUrl(settings.sttBaseUrl);
    if (choice === 'local' && url) chain.push({ p: 'local', fn: (wav) => transcribeLocal(wav, url, settings.sttModel, settings.sttLanguage) });
    if (choice === 'openai' && keys.openai) chain.push({ p: 'openai', fn: (wav) => transcribeOpenAI(keys.openai, wav, settings.sttModel) });
    if (choice === 'gemini' && keys.gemini) chain.push({ p: 'gemini', fn: (wav) => transcribeGemini(keys.gemini, wav) });
    // deepgram is streaming-only; batch has nothing to fall back to.
    return buildSTT(chain);
  }
  // A configured local server is the whole chain, never merely the first link:
  // falling back to a cloud provider would ship the audio the user chose to keep
  // on this machine. If it is down, transcription fails loudly instead.
  const localUrl = resolveLocalSttUrl(settings.sttBaseUrl);
  if (localUrl) {
    chain.push({ p: 'local', fn: (wav) => transcribeLocal(wav, localUrl, settings.sttModel, settings.sttLanguage) });
    return buildSTT(chain);
  }
  if (keys.openai) chain.push({ p: 'openai', fn: (wav) => transcribeOpenAI(keys.openai, wav, settings.sttModel) });
  if (keys.gemini) chain.push({ p: 'gemini', fn: (wav) => transcribeGemini(keys.gemini, wav) });
  return buildSTT(chain);
}

function buildSTT(chain) {
  let disabledUntil = 0;
  let lastProvider = null;

  return {
    available: chain.length > 0,
    providers: chain.map((c) => c.p),
    async transcribe(pcm) {
      if (!chain.length || !pcm || pcm.length < 3200) return { text: '' };
      const now = Date.now();
      if (disabledUntil && now < disabledUntil) {
        const secs = Math.ceil((disabledUntil - now) / 1000);
        return { text: '', error: { provider: lastProvider, message: `${lastProvider || 'Provider'} rate limit reached; retrying in ${secs}s.` } };
      }
      const wav = pcmToWav(pcm, 16000, 1);
      let lastErr = null;
      for (const c of chain) {
        try {
          const text = await c.fn(wav);
          disabledUntil = 0;
          lastProvider = c.p;
          return { text, provider: c.p };
        } catch (e) {
          lastErr = { status: e && e.status, code: e && e.code, message: (e && e.message) || String(e), provider: c.p };
          if ((e && e.status === 429) || (e && e.code === 'RESOURCE_EXHAUSTED')) {
            lastProvider = c.p;
            disabledUntil = now + ((e && e.retryAfterMs) || parseRetryDelayMs(e && e.message) || 30000);
            break;
          }
        }
      }
      return { text: '', error: lastErr };
    }
  };
}

module.exports = { createSTT, transcribeGemini, resolveLocalSttUrl };
