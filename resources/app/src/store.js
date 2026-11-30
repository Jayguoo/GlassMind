// Simple JSON-file settings store (avoids native modules so `npm install` stays clean).
const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const FILE = path.join(app.getPath('userData'), 'cue-data.json');

const DEFAULTS = {
  provider: 'router',
  smart: false,
  apiKeys: { openai: '', anthropic: '', gemini: '', deepgram: '', ollama: '', router: '' },
  routerBaseUrl: 'http://127.0.0.1:20128/v1',
  // Ollama's OpenAI-compatible endpoint; change for a remote/tunnelled instance
  ollamaBaseUrl: 'http://localhost:11434/v1',
  // Optional OpenAI-compatible transcription server (e.g. a local Whisper).
  // When set it takes priority over the cloud STT providers.
  sttBaseUrl: '',
  sttModel: '',
  // start-whisper.bat to launch with cue; '' = look for ..\whisper-server next to cue's folder
  sttStartScript: '',
  // Listening engine: auto | local | openai | deepgram | gemini
  sttProvider: 'auto',
  showTranscript: false, // open the live transcript panel on launch
  openAtLogin: false,
  hideAllOnToggle: true,
  micDeviceId: '',
  googleClientId: '',
  googleClientSecret: '',
  sttLanguage: 'en',
  outputLanguage: 'English',
  keybinds: {
    toggleVisibility: 'CommandOrControl+\\', ask: 'CommandOrControl+Return', say: 'CommandOrControl+Shift+Return',
    leetcode: 'CommandOrControl+H', clear: 'CommandOrControl+R', toggleSession: 'CommandOrControl+Shift+\\',
    moveUp: 'CommandOrControl+Up', moveDown: 'CommandOrControl+Down', moveLeft: 'CommandOrControl+Left', moveRight: 'CommandOrControl+Right',
    scrollUp: 'CommandOrControl+Shift+Up', scrollDown: 'CommandOrControl+Shift+Down',
    home: 'CommandOrControl+Shift+H', quit: 'CommandOrControl+Shift+X'
  },
  // Live insights bubble: a card per interviewer question. provider '' = same as Understanding.
  insights: { enabled: true, provider: '', model: '' },
  // Watching: 'constant' keeps a live screen summary while capture is on.
  // model '' = the provider's fast model.
  watch: { mode: 'off', provider: 'router', model: '', intervalSec: 10, attachScreenshot: false },
  // Tab 2: Profile
  resumeText: '',
  jobDescription: '',
  // Tab 3: Interview Prep
  starStories: '',       // 3-5 behavioral STAR stories in plain English
  whyCompany: '',        // Why do you want to work here?
  whyLeaving: '',        // Why are you leaving your current job?
  workStyle: '',         // How you work, decision-making style, values
  // Tab 4: Q&A
  salaryTarget: '',      // e.g. "$150k-$180k base + equity"
  questionsToAsk: '',    // Questions to ask the interviewer
  // Window position
  windowX: null,
  windowY: null,
  models: {
    openai: { fast: 'gpt-4o-mini', smart: 'gpt-4o' },
    anthropic: { fast: 'claude-3-5-haiku-latest', smart: 'claude-3-5-sonnet-latest' },
    gemini: { fast: 'gemini-3.5-flash', smart: 'gemini-3.8-flash' },
    ollama: { fast: 'deepseek-v4.1-flash:cloud', smart: 'deepseek-v4.1-flash:cloud' },
    // Claude Code aliases resolve to the current model, so these don't rot.
    claude: { fast: 'haiku', smart: 'sonnet' },
    // Codex has no "latest" aliases — real IDs from `codex debug models`.
    codex: { fast: 'gpt-5.6-luna', smart: 'gpt-5.6-sol' },
    // 9router ids: cc/ = Claude, cx/ = Codex, gc/ = Gemini; SmartRouter is its auto combo.
    router: { fast: 'cc/claude-haiku-4-5-20251001', smart: 'cc/claude-sonnet-5' }
  }
};

let data = null;

function deepMerge(base, over) {
  const out = Array.isArray(base) ? base.slice() : { ...base };
  for (const k of Object.keys(over || {})) {
    if (over[k] && typeof over[k] === 'object' && !Array.isArray(over[k]) && typeof base[k] === 'object') {
      out[k] = deepMerge(base[k], over[k]);
    } else {
      out[k] = over[k];
    }
  }
  return out;
}

function load() {
  if (data) return data;
  try { data = deepMerge(DEFAULTS, JSON.parse(fs.readFileSync(FILE, 'utf8'))); }
  catch { data = deepMerge(DEFAULTS, {}); }
  return data;
}
function save() { try { fs.writeFileSync(FILE, JSON.stringify(data, null, 2)); } catch (e) { /* ignore */ } }

module.exports = {
  getSettings() { return load(); },
  setSettings(patch) { load(); data = deepMerge(data, patch || {}); save(); return data; }
};
