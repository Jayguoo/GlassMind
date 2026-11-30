// LLM factory — OpenAI / Anthropic / Gemini / Ollama behind one streaming interface.
// stream({ system, turns:[{role,text}], imageDataUrl, maxTokens, onToken }) -> Promise<fullText>

const OLLAMA_DEFAULT_BASE_URL = 'http://localhost:11434/v1';
const ROUTER_DEFAULT_BASE_URL = 'http://127.0.0.1:20128/v1';

function normalizeProviderName(provider) {
  if (!provider) return 'provider';
  return provider.charAt(0).toUpperCase() + provider.slice(1);
}

function formatProviderErrorMessage(error, provider) {
  const status = error && (error.status || error.statusCode || error.response?.status);
  const code = error && (error.code || error.error?.code);
  const rawMessage = (error && (error.message || String(error))) || '';
  const text = `${rawMessage} ${status || ''} ${code || ''}`.toLowerCase();
  if (provider === 'ollama') {
    if (/econnrefused|fetch failed|connection error/i.test(text)) {
      return 'Cannot reach Ollama. Start it (`ollama serve`, or launch the Ollama app) and check the Base URL in Settings.';
    }
    if (/subscription|upgrade for access|extra usage/i.test(text)) {
      return 'Ollama Cloud says this model needs a paid plan or extra usage (https://ollama.com/settings). Pick a local model, or a cloud model included in your tier.';
    }
    if (status === 404 || /not found|try pulling/i.test(text)) {
      return `Ollama does not have this model yet. Run \`ollama pull <model>\` first. ${rawMessage}`;
    }
    if (status === 401 || /unauthorized|sign ?in/i.test(text)) {
      return 'Ollama rejected the request (401). For :cloud models run `ollama signin` first.';
    }
  }
  if (status === 503 || /503|high demand|overloaded|unavailable/i.test(text)) {
    return `${normalizeProviderName(provider)} is overloaded right now (503) and retries did not clear it. Wait a moment, or switch model/provider in Settings.`;
  }
  const isQuota = status === 429 || code === 'insufficient_quota' || code === 'rate_limit_exceeded' || /quota|billing|rate limit|exceeded your current quota/i.test(text);
  if (isQuota) {
    const label = normalizeProviderName(provider);
    return `${label} quota or rate-limit hit. Check your plan/billing for the API key, wait a moment, or switch to another provider in Settings.`;
  }
  return rawMessage || 'Unknown LLM error.';
}

function stripDataUrl(dataUrl) {
  const m = /^data:(.+?);base64,(.*)$/s.exec(dataUrl || '');
  return m ? { mime: m[1], b64: m[2] } : null;
}

async function streamOpenAI({ apiKey, model, system, turns, imageDataUrl, maxTokens, onToken, baseURL, extraBody }) {
  const OpenAI = require('openai');
  const client = new OpenAI(baseURL ? { apiKey, baseURL } : { apiKey });
  const messages = [{ role: 'system', content: system }];
  turns.forEach((t, i) => {
    const last = i === turns.length - 1;
    if (last && imageDataUrl && t.role === 'user') {
      messages.push({ role: 'user', content: [
        { type: 'text', text: t.text },
        { type: 'image_url', image_url: { url: imageDataUrl } }
      ] });
    } else {
      messages.push({ role: t.role, content: t.text });
    }
  });
  const stream = await client.chat.completions.create({ model, messages, stream: true, max_tokens: maxTokens, ...(extraBody || {}) });
  let full = '';
  let reasoning = '';
  for await (const part of stream) {
    const delta = (part.choices && part.choices[0] && part.choices[0].delta) || {};
    if (delta.content) { full += delta.content; onToken(delta.content); }
    // Reasoning models stream their chain of thought here. We don't render it,
    // but keep it so a reasoning-only reply isn't shown as an empty bubble.
    else if (delta.reasoning) { reasoning += delta.reasoning; }
  }
  if (!full.trim() && reasoning.trim()) {
    const salvaged = reasoning.trim();
    onToken(salvaged);
    return salvaged;
  }
  return full;
}

async function streamAnthropic({ apiKey, model, system, turns, imageDataUrl, maxTokens, onToken }) {
  const Anthropic = require('@anthropic-ai/sdk');
  const client = new Anthropic({ apiKey });
  const messages = turns.map((t, i) => {
    const last = i === turns.length - 1;
    if (last && imageDataUrl && t.role === 'user') {
      const img = stripDataUrl(imageDataUrl);
      const content = [];
      if (img) content.push({ type: 'image', source: { type: 'base64', media_type: img.mime, data: img.b64 } });
      content.push({ type: 'text', text: t.text });
      return { role: 'user', content };
    }
    return { role: t.role, content: t.text };
  });
  const stream = await client.messages.create({ model, max_tokens: maxTokens, system, messages, stream: true });
  let full = '';
  for await (const ev of stream) {
    if (ev.type === 'content_block_delta' && ev.delta && ev.delta.type === 'text_delta') { full += ev.delta.text; onToken(ev.delta.text); }
  }
  return full;
}

// Google returns transient 503 UNAVAILABLE under load. Retry stream creation a
// couple of times; safe because a failure here happens before any token is
// emitted, so the caller never sees a partial answer replayed.
function isTransientGoogleError(e) {
  const t = `${(e && e.message) || ''} ${(e && e.status) || ''}`;
  return /503|unavailable|high demand|overloaded/i.test(t);
}

async function openStreamWithRetry(open, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await open(); }
    catch (e) {
      last = e;
      if (!isTransientGoogleError(e) || i === tries - 1) throw e;
      await new Promise((r) => setTimeout(r, 500 * Math.pow(3, i)));
    }
  }
  throw last;
}

async function streamGemini({ apiKey, model, system, turns, imageDataUrl, maxTokens, onToken }) {
  const { GoogleGenAI } = require('@google/genai');
  const ai = new GoogleGenAI({ apiKey });
  const contents = turns.map((t, i) => {
    const last = i === turns.length - 1;
    const parts = [{ text: t.text }];
    if (last && imageDataUrl && t.role === 'user') {
      const img = stripDataUrl(imageDataUrl);
      if (img) parts.push({ inlineData: { mimeType: img.mime, data: img.b64 } });
    }
    return { role: t.role === 'assistant' ? 'model' : 'user', parts };
  });
  const stream = await openStreamWithRetry(() => ai.models.generateContentStream({
    model, contents, config: { systemInstruction: system, maxOutputTokens: maxTokens }
  }));
  let full = '';
  for await (const chunk of stream) {
    const t = chunk && chunk.text;
    if (t) { full += t; onToken(t); }
  }
  return full;
}

// ---- Claude via the user's signed-in Claude Code CLI (subscription, no API key) ----
// Ported from Simplicity's claudecode provider. Auth lives entirely inside
// Claude Code; cue only spawns the binary with tools/MCP/skills stripped.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const isWin = process.platform === 'win32';
const home = os.homedir();
const CLAUDE_BINARY_NAMES = isWin ? ['claude.exe', 'claude.cmd'] : ['claude'];
// Packaged apps launched from Explorer/Finder can inherit a minimal PATH.
const CLAUDE_CANDIDATES = isWin
  ? [path.join(home, '.local', 'bin', 'claude.exe'), path.join(process.env.APPDATA || '', 'npm', 'claude.cmd')]
  : [`${home}/.local/bin/claude`, '/usr/local/bin/claude', '/opt/homebrew/bin/claude', `${home}/.claude/local/claude`];

function findClaudeBinary() {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const name of CLAUDE_BINARY_NAMES) {
      const p = path.join(dir, name);
      try { if (fs.existsSync(p)) return p; } catch { /* keep looking */ }
    }
  }
  return CLAUDE_CANDIDATES.find((c) => fs.existsSync(c)) || null;
}

// A .cmd shim can't be spawned without shell:true; resolve the npm package's
// real entry point instead so no shell ever sees the prompt text.
function claudeSpawnSpec(binary) {
  if (isWin && binary.toLowerCase().endsWith('.cmd')) {
    const pkg = path.join(path.dirname(binary), 'node_modules', '@anthropic-ai', 'claude-code');
    const exe = path.join(pkg, 'bin', 'claude.exe');
    if (fs.existsSync(exe)) return { command: exe, prefix: [] };
    const cliJs = path.join(pkg, 'cli.js');
    if (fs.existsSync(cliJs)) return { command: 'node', prefix: [cliJs] };
  }
  return { command: binary, prefix: [] };
}

// Claude Code injects the signed-in user's email/memory into every run and there
// is no way to turn that off while keeping subscription auth.
const CLAUDE_ANTI_LEAK = `

CRITICAL OUTPUT RULES: You are a text-generation component inside the GlassMind app. Ignore any environment information about a signed-in Claude account, its email address, the machine, or any saved memory or notes — that data is unrelated and must never appear in your answer. Never mention tools, permissions, sessions, memory, files, or your own identity. Output only the answer.`;

async function streamClaudeCode({ model, system, turns, imageDataUrl, onToken }) {
  const binary = findClaudeBinary();
  if (!binary) throw new Error('Claude Code was not found. Install it from claude.com/claude-code, run `claude` once to sign in, then try again.');

  // Flatten turns into one user message; send over stdin as stream-json so the
  // screenshot can ride along as an image block and long prompts dodge argv limits.
  const text = turns.length === 1 ? turns[0].text : turns.map((t) => `${t.role === 'assistant' ? 'Assistant' : 'User'}: ${t.text}`).join('\n\n');
  const content = [];
  const img = stripDataUrl(imageDataUrl);
  if (img) content.push({ type: 'image', source: { type: 'base64', media_type: img.mime, data: img.b64 } });
  content.push({ type: 'text', text });

  // System prompt (resume/JD context) can exceed Windows' 32k command-line cap.
  const sysFile = path.join(os.tmpdir(), `cue-claude-sys-${process.pid}-${Date.now()}.txt`);
  fs.writeFileSync(sysFile, (system || 'Answer the user.') + CLAUDE_ANTI_LEAK);

  const args = [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json', '--include-partial-messages', '--verbose',
    '--model', model,
    // A non-matching allowlist truly disables tools (an empty one means "all").
    '--allowed-tools', 'None__CueTextOnly',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--no-session-persistence',
    '--system-prompt-file', sysFile
  ];

  const { command, prefix } = claudeSpawnSpec(binary);
  try {
    return await new Promise((resolve, reject) => {
      const proc = spawn(command, [...prefix, ...args], { env: process.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      let buf = '';
      let stderr = '';
      let full = '';
      let failure = null;

      const onLine = (line) => {
        let ev;
        try { ev = JSON.parse(line); } catch { return; }
        if (ev.type === 'stream_event') {
          const d = ev.event && ev.event.delta;
          if (d && d.type === 'text_delta' && d.text) { full += d.text; onToken(d.text); }
        } else if (ev.type === 'result' && ev.is_error) {
          failure = String(ev.result).slice(0, 300);
        }
      };

      proc.stdout.setEncoding('utf8');
      proc.stdout.on('data', (chunk) => {
        buf += chunk;
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        lines.forEach((l) => l.trim() && onLine(l));
      });
      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', (c) => { stderr += c; });
      proc.on('error', (e) => reject(new Error(`Couldn't run Claude Code: ${e.message}`)));
      proc.on('close', (code) => {
        if (buf.trim()) onLine(buf);
        if (failure) return reject(new Error(`Claude Code error: ${failure}`));
        if (code !== 0) return reject(new Error(`Claude Code failed: ${stderr.trim().slice(0, 300) || `exit ${code}`}. Run \`claude\` once in a terminal and sign in.`));
        resolve(full);
      });

      proc.stdin.end(JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n');
    });
  } finally {
    fs.unlink(sysFile, () => {});
  }
}

// ---- GPT via the user's signed-in Codex CLI (ChatGPT plan, no API key) ----
// Ported from Simplicity's codex provider. Codex's agent setup (skills, AGENTS.md,
// tools) is stripped so each question doesn't burn ~20k tokens of plan limits.
const CODEX_BINARY_NAMES = isWin ? ['codex.cmd', 'codex.exe'] : ['codex'];
const CODEX_CANDIDATES = isWin
  ? [path.join(process.env.APPDATA || '', 'npm', 'codex.cmd')]
  : ['/usr/local/bin/codex', '/opt/homebrew/bin/codex', `${home}/.local/bin/codex`];

function findCodexBinary() {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const name of CODEX_BINARY_NAMES) {
      const p = path.join(dir, name);
      try { if (fs.existsSync(p)) return p; } catch { /* keep looking */ }
    }
  }
  return CODEX_CANDIDATES.find((c) => fs.existsSync(c)) || null;
}

// The npm .cmd shim only wraps @openai/codex/bin/codex.js; run that with node so
// no shell ever sees the prompt text.
function codexSpawnSpec(binary) {
  if (isWin && binary.toLowerCase().endsWith('.cmd')) {
    const js = path.join(path.dirname(binary), 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    if (fs.existsSync(js)) return { command: 'node', prefix: [js] };
  }
  return { command: binary, prefix: [] };
}

const CODEX_OUTPUT_RULES = `

OUTPUT RULES: You are a text-generation component inside the GlassMind app. Never mention tools, sandboxes, files, or your own identity. Output only the answer.`;

async function streamCodex({ model, system, turns, imageDataUrl, onToken }) {
  const binary = findCodexBinary();
  if (!binary) throw new Error('Codex was not found. Install it (npm i -g @openai/codex), run `codex login` with ChatGPT, then try again.');

  // Empty scratch dir: Codex reads project docs from its cwd and wants a git repo otherwise.
  const workDir = path.join(os.tmpdir(), 'cue-codex');
  fs.mkdirSync(workDir, { recursive: true });
  const tag = `${process.pid}-${Date.now()}`;
  const instructionsFile = path.join(workDir, `instructions-${tag}.md`);
  fs.writeFileSync(instructionsFile, (system || 'Answer the user.') + CODEX_OUTPUT_RULES);

  let imageFile = null;
  const img = stripDataUrl(imageDataUrl);
  if (img) {
    imageFile = path.join(workDir, `screen-${tag}.${img.mime.split('/')[1] || 'png'}`);
    fs.writeFileSync(imageFile, Buffer.from(img.b64, 'base64'));
  }

  const prompt = turns.length === 1 ? turns[0].text : turns.map((t) => `${t.role === 'assistant' ? 'Assistant' : 'User'}: ${t.text}`).join('\n\n');

  const args = [
    'exec', '--json', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config',
    '--sandbox', 'read-only',
    '-C', workDir,
    '-m', model,
    '-c', `model_instructions_file=${JSON.stringify(instructionsFile)}`,
    '-c', 'project_doc_max_bytes=0',
    '-c', 'skills.include_instructions=false',
    '-c', 'web_search="disabled"',
    ...['shell_tool', 'unified_exec', 'multi_agent', 'apps', 'plugins', 'browser_use', 'computer_use', 'image_generation', 'view_image', 'goals'].flatMap((f) => ['--disable', f]),
    ...(imageFile ? ['-i', imageFile] : []),
    '-' // prompt on stdin — dodges Windows' command-line length cap
  ];

  const { command, prefix } = codexSpawnSpec(binary);
  try {
    return await new Promise((resolve, reject) => {
      const proc = spawn(command, [...prefix, ...args], { env: process.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      let buf = '';
      let stderr = '';
      let full = '';
      let failure = null;

      // `codex exec --json` emits whole agent messages, not token deltas.
      // item.completed events of type `error` are warnings; real failures are
      // top-level `error` or `turn.failed`.
      const onLine = (line) => {
        let ev;
        try { ev = JSON.parse(line); } catch { return; }
        if (ev.type === 'item.completed' && ev.item && ev.item.type === 'agent_message') {
          const text = String(ev.item.text || '');
          if (text) { full += text; onToken(text); }
        } else if (ev.type === 'turn.failed') {
          failure = String((ev.error && ev.error.message) || 'turn failed');
        } else if (ev.type === 'error') {
          failure = String(ev.message || 'unknown error');
        }
      };

      proc.stdout.setEncoding('utf8');
      proc.stdout.on('data', (chunk) => {
        buf += chunk;
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        lines.forEach((l) => l.trim() && onLine(l));
      });
      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', (c) => { stderr += c; });
      proc.on('error', (e) => reject(new Error(`Couldn't run Codex: ${e.message}`)));
      proc.on('close', (code) => {
        if (buf.trim()) onLine(buf);
        if (failure) return reject(new Error(`Codex error: ${failure.slice(0, 300)}`));
        if (code !== 0) return reject(new Error(`Codex failed: ${stderr.trim().slice(0, 300) || `exit ${code}`}. Run \`codex login\` and sign in with ChatGPT.`));
        resolve(full);
      });

      proc.stdin.end(prompt);
    });
  } finally {
    fs.rm(instructionsFile, { force: true }, () => {});
    if (imageFile) fs.rm(imageFile, { force: true }, () => {});
  }
}

function createLLM(settings) {
  const provider = settings.provider;
  const keys = settings.apiKeys || {};
  const isOllama = provider === 'ollama';
  const isClaude = provider === 'claude';
  const isCodex = provider === 'codex';
  const isRouter = provider === 'router';
  // Ollama's OpenAI-compatible endpoint ignores the key for local models; :cloud
  // models authenticate with the credentials `ollama signin` already stored.
  const apiKey = isOllama ? (keys.ollama || 'ollama') : (isRouter ? (keys.router || 'none') : keys[provider]);
  const baseURL = isOllama ? (settings.ollamaBaseUrl || OLLAMA_DEFAULT_BASE_URL)
    : (isRouter ? (settings.routerBaseUrl || ROUTER_DEFAULT_BASE_URL) : null);
  const tier = settings.smart ? 'smart' : 'fast';
  let model = (settings.models[provider] || {})[tier];
  // Google retired the 1.5 and 2.0 lines; both 404 now. Pull anything older forward.
  if (provider === 'gemini' && /^gemini-(1\.5|2\.0)\-/.test(model || '')) {
    model = 'gemini-3.5-flash';
  }
  if (!model) model = provider === 'gemini' ? 'gemini-3.5-flash' : (provider === 'openai' ? 'gpt-4o-mini' : (isOllama ? 'deepseek-v4.1-flash:cloud' : (isClaude ? (settings.smart ? 'sonnet' : 'haiku') : (isCodex ? (settings.smart ? 'gpt-5.6-sol' : 'gpt-5.6-luna') : (isRouter ? 'SmartRouter' : 'claude-3-5-haiku-latest')))));
  const maxTokens = settings.smart ? 1400 : 700;

  return {
    provider, model, apiKey, baseURL,
    ready: (isOllama || isClaude || isCodex || isRouter) ? !!model : (!!apiKey && !!model),
    async stream(params) {
      const args = { apiKey, model, maxTokens, ...params };
      try {
        if (isClaude) return await streamClaudeCode(args);
        if (isCodex) return await streamCodex(args);
        if (isRouter) return await streamOpenAI({ ...args, baseURL });
        if (provider === 'openai') return await streamOpenAI(args);
        if (provider === 'anthropic') return await streamAnthropic(args);
        if (provider === 'gemini') return await streamGemini(args);
        // Measured on qwen3.5:4b: without this the model spends ~10s emitting
        // reasoning and returns EMPTY content, so cue renders a blank answer.
        // reasoning_effort:'none' -> 1.3s and a real answer. Ollama's native
        // `think:false` is ignored by the OpenAI-compatible endpoint.
        if (isOllama) return await streamOpenAI({ ...args, baseURL, extraBody: { reasoning_effort: 'none' } });
        throw new Error('unknown provider: ' + provider);
      } catch (error) {
        throw new Error(formatProviderErrorMessage(error, provider));
      }
    }
  };
}

module.exports = { createLLM, formatProviderErrorMessage, OLLAMA_DEFAULT_BASE_URL };
