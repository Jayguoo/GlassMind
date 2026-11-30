// Live insights: when the interviewer finishes a question, generate a short
// insight card (question type, what to use from your background, how to shape
// the answer) without the user pressing anything. Runs on its own provider/model.
const { createLLM } = require('./llm');
const { buildInterviewContext, detectCategory } = require('./interview-context');
const { formatTranscript, transcriptBudget } = require('./prompts');

const fs = require('fs');
const os = require('os');
const path = require('path');

const SETTLE_MS = 1500; // interviewer silence before we treat the question as finished
const MIN_QUESTION_CHARS = 12;
const QUESTION_WINDOW_MS = 60000; // how far back to look for the start of the question

// %APPDATA%\glassmind\insights.log — why a card was or wasn't made.
let logFile = null;
function log(...parts) {
  console.log('[insights]', ...parts);
  try {
    if (!logFile) {
      let dir = os.tmpdir();
      try { dir = require('electron').app.getPath('userData'); } catch { /* plain node (tests) */ }
      logFile = path.join(dir, 'insights.log');
    }
    fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${parts.join(' ')}${os.EOL}`);
  } catch { /* never break insights over logging */ }
}

// A "?" anywhere, or a question opener at the start of any sentence
// (speech-to-text often drops the question mark).
const QUESTION_RE = /\?|(^|[.!,]\s*|\bso\s+|\bokay\s+|\balright\s+|\band\s+|\bnow\s+)(tell me|walk me through|describe|explain|talk (me )?about|give me an example|share|what|why|how|when|where|which|who|can you|could you|would you|do you|did you|have you|are you|is there|if you)\b/i;

const INSIGHT_SYSTEM =
  'You are GlassMind, giving a candidate a glanceable hint during a live interview while they listen. ' +
  'Always respond in clear, natural English. ' +
  'The interviewer just asked the question below. Reply in exactly this format, nothing else:\n' +
  'TYPE: <Behavioral | Technical | Motivation | Situational | Experience | Compensation | Coding | Clarifying | Other>\n' +
  '- <what they are really testing, ≤12 words>\n' +
  '- <which of the candidate\'s stories, projects or facts to use, ≤16 words>\n' +
  '- <how to structure the answer or a key point to hit, ≤16 words>\n' +
  'Optionally one more "- " line with a pitfall to avoid. Be specific to the candidate\'s background; never generic.';

function insightSettings(settings) {
  const cfg = settings.insights || {};
  if (!cfg.provider) return settings; // same as Understanding
  const models = { ...settings.models };
  if (cfg.model) models[cfg.provider] = { fast: cfg.model, smart: cfg.model };
  return { ...settings, provider: cfg.provider, smart: false, models };
}

function createInsights({ getSettings, getTranscript, getLiveTranscript, getScreenSummary, send }) {
  let settleTimer = null;
  let busy = false;
  let pending = false;
  // Timestamp of the last turn already turned into an insight. (Timestamps, not
  // indices: the transcript is capped and drops old turns from the front.)
  let processedTs = 0;
  let nextId = 1;
  const history = []; // { id, question, category, text, ts, error }

  function currentQuestion() {
    const transcript = getTranscript();
    // Everything the interviewer said since the last insight (within the last
    // minute). Batch whisper delivers ~1s fragments, so a single question is
    // often 5+ turns — joining them all is what keeps "So tell me" attached.
    const cutoff = Math.max(processedTs, Date.now() - QUESTION_WINDOW_MS);
    const spoken = transcript.filter((t) => t.ts > cutoff && t.channel === 'them').map((t) => t.text.trim()).join(' ');
    // Split into sentences and start at the first one that is a question, so
    // leading small talk ("Great to meet you.") isn't quoted.
    const sentences = spoken.split(/(?<=[.!?])\s+/).filter(Boolean);
    const first = sentences.findIndex((s) => QUESTION_RE.test(s));
    const last = transcript[transcript.length - 1];
    return {
      text: first === -1 ? '' : sentences.slice(first).join(' ').trim(),
      heard: spoken,
      lastTs: last ? last.ts : 0
    };
  }

  async function generate() {
    if (busy) { pending = true; return; }
    const settings = getSettings();
    if (!(settings.insights || {}).enabled) return;
    const { text: question, heard, lastTs } = currentQuestion();
    if (!heard) return;
    if (question.length < MIN_QUESTION_CHARS) {
      log('no question detected in:', JSON.stringify(heard.slice(-160)));
      return;
    }
    processedTs = lastTs;
    log('question detected:', JSON.stringify(question.slice(0, 160)));

    busy = true;
    // Everything on the transcript right now, not just committed lines.
    const transcript = getLiveTranscript ? getLiveTranscript() : getTranscript();
    const item = { id: nextId++, question, category: detectCategory(transcript), text: '', ts: Date.now(), error: null };
    history.push(item);
    if (history.length > 50) history.shift();
    send('insight:start', { id: item.id, question: item.question, category: item.category, ts: item.ts });

    try {
      const llm = createLLM(insightSettings(settings));
      if (!llm.ready) throw new Error(`Live insights: add your ${llm.provider} API key in Settings, or pick another insights provider.`);
      const context = buildInterviewContext(settings, 'assist', transcript);
      const convo = formatTranscript(transcript, transcriptBudget(llm.provider));
      const screen = getScreenSummary();
      let prompt = `Full conversation so far:\n${convo}\n\nQuestion just asked:\n"${question}"`;
      if (screen && screen.text) prompt = `What is on the screen:\n${screen.text}\n\n` + prompt;
      await llm.stream({
        system: context ? context + '\n\n' + INSIGHT_SYSTEM : INSIGHT_SYSTEM,
        turns: [{ role: 'user', text: prompt }],
        onToken: (t) => { item.text += t; send('insight:token', { id: item.id, text: t }); }
      });
      send('insight:done', { id: item.id });
    } catch (e) {
      item.error = e && e.message ? e.message : String(e);
      log('generation failed:', item.error);
      send('insight:error', { id: item.id, message: item.error });
    } finally {
      busy = false;
      if (pending) { pending = false; generate(); }
    }
  }

  return {
    // Call for every final transcript turn.
    onTurn(turn) {
      if (!(getSettings().insights || {}).enabled) return;
      clearTimeout(settleTimer);
      // Interviewer spoke: wait for them to stop. Candidate spoke: they're done asking.
      settleTimer = setTimeout(generate, turn.channel === 'them' ? SETTLE_MS : 0);
    },
    getHistory() { return history.slice(); },
    reset() {
      clearTimeout(settleTimer);
      history.length = 0;
      processedTs = 0;
      pending = false;
    }
  };
}

module.exports = { createInsights };
