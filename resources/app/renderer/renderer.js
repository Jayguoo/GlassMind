/* cue renderer — UI state, mic capture, IPC, streaming render. */
(function () {
  const { icon } = window.ICONS;
  const cue = window.cue; // exposed by preload
  const $ = (s) => document.querySelector(s);
  const isWindows = cue.platform === 'win32';
  const isMac = cue.platform === 'darwin';

  // ---- paint icons -------------------------------------------------------
  $('.tb-hide .chev').innerHTML = icon('chevron-down', { size: 14 });
  $('#stop-btn').innerHTML = icon('stop-square', { size: 15 });
  document.querySelector('.act[data-mode="assist"] .ic').innerHTML = icon('sparkles', { size: 16 });
  document.querySelector('.act[data-mode="say"] .ic').innerHTML = icon('wand-sparkles', { size: 16 });
  document.querySelector('.act[data-mode="followup"] .ic').innerHTML = icon('message-circle', { size: 16 });
  document.querySelector('.act[data-mode="recap"] .ic').innerHTML = icon('refresh-cw', { size: 16 });
  $('#smart-toggle .ic').innerHTML = icon('zap', { size: 14 });
  $('#send-btn').innerHTML = icon('play', { size: 11 });
  const transcriptIC = document.querySelector('#transcript-toggle-btn .ic');
  if (transcriptIC) transcriptIC.innerHTML = icon('file-text', { size: 15 });
  const clearIC = document.querySelector('#clear-transcript-btn .ic');
  if (clearIC) clearIC.innerHTML = icon('trash-2', { size: 15 });

  // ---- state -------------------------------------------------------------
  let settings = null;
  let busy = false;
  let aiEl = null;       // current streaming <div class="ai-text">
  let caretEl = null;
  let responseCount = 0;
  const MAX_RESPONSES = 20;

  const messages = $('#messages');

  function esc(s) { return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

  // ---- markdown ----------------------------------------------------------
  // Re-runs on every animation frame while tokens stream, so it stays cheap and
  // tolerates half-written syntax: an unclosed fence, a bullet mid-word.

  const KEYWORDS = ['def','class','return','if','elif','else','for','while','do','in','is','not','and','or','import','from','as','with','try','except','finally','raise','yield','lambda','pass','break','continue','None','True','False','self','const','let','var','function','new','typeof','instanceof','async','await','throw','catch','switch','case','export','null','undefined','true','false','this','public','private','protected','static','void','int','long','float','double','bool','char','string','str','struct','enum','type','func','defer','package','interface','nil','fn','mut','impl','match','use','pub','template','namespace','using','std','print','println','printf','console'];

  // Split into typed segments, then escape each one — source text is never
  // pattern-matched as HTML, so it cannot become markup.
  function highlight(src, lang) {
    const hashComments = !/^(js|jsx|ts|tsx|java|c|h|cpp|cc|cs|go|rust|rs|json|swift|kt)$/.test(lang || '');
    const comment = hashComments ? '(\\/\\/[^\\n]*|#[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/)' : '(\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/)';
    const re = new RegExp([
      comment,
      '("(?:\\\\.|[^"\\\\])*"|\'(?:\\\\.|[^\'\\\\])*\'|`(?:\\\\.|[^`\\\\])*`)',
      '\\b(' + KEYWORDS.join('|') + ')\\b',
      '\\b(\\d[\\d_]*(?:\\.\\d+)?)\\b',
      '([A-Za-z_$][\\w$]*)(?=\\s*\\()'
    ].join('|'), 'g');
    const cls = ['cm', 'st', 'kw', 'nm', 'fn'];
    let out = '', last = 0, m;
    while ((m = re.exec(src))) {
      out += esc(src.slice(last, m.index));
      const g = m.slice(1).findIndex((x) => x !== undefined);
      out += '<span class="' + cls[g] + '">' + esc(m[0]) + '</span>';
      last = m.index + m[0].length;
    }
    return out + esc(src.slice(last));
  }

  const SENTINEL = '\u0000';

  function inline(s) {
    // Code spans come out first so their contents are never re-parsed as
    // emphasis: ** inside a code span stays literal.
    const spans = [];
    let t = esc(s).replace(/`([^`]+)`/g, (_, c) => SENTINEL + (spans.push(c) - 1) + SENTINEL);
    t = t
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=[\s.,;:)!?]|$)/g, '$1<em>$2</em>');
    return t.replace(new RegExp(SENTINEL + '(\\d+)' + SENTINEL, 'g'), (_, n) => '<code>' + spans[n] + '</code>');
  }

  function codeBlock(code) {
    const label = code.lang ? '<span class="code-lang">' + esc(code.lang) + '</span>' : '';
    return '<pre>' + label + '<code>' + highlight(code.lines.join('\n'), code.lang) + '</code></pre>';
  }

  function renderMarkdown(text) {
    const lines = String(text).split('\n');
    const lists = [];            // open <ul>/<ol>, outermost first
    let html = '', para = [], code = null;

    const closeLists = (fromIndent) => {
      while (lists.length && lists[lists.length - 1].indent >= fromIndent) {
        const l = lists.pop();
        html += (l.liOpen ? '</li>' : '') + '</' + l.tag + '>';
      }
    };
    const flushPara = () => { if (para.length) { html += '<p>' + inline(para.join(' ')) + '</p>'; para = []; } };
    const closeBlocks = () => { flushPara(); closeLists(0); };

    for (const raw of lines) {
      const fence = /^\s*```(.*)$/.exec(raw);
      if (fence) {
        if (code) { html += codeBlock(code); code = null; }
        else { closeBlocks(); code = { lang: fence[1].trim().toLowerCase().split(/\s+/)[0], lines: [] }; }
        continue;
      }
      if (code) { code.lines.push(raw); continue; }

      const line = raw.replace(/\s+$/, '');
      if (!line.trim()) { closeBlocks(); continue; }

      if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { closeBlocks(); html += '<hr>'; continue; }

      const h = /^\s*(#{1,6})\s+(.*)$/.exec(line);
      if (h) { closeBlocks(); const lvl = h[1].length <= 3 ? 3 : 4; html += '<h' + lvl + '>' + inline(h[2]) + '</h' + lvl + '>'; continue; }

      const q = /^\s*>\s?(.*)$/.exec(line);
      if (q) { closeBlocks(); html += '<blockquote>' + inline(q[1]) + '</blockquote>'; continue; }

      const li = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
      if (li) {
        flushPara();
        const indent = li[1].replace(/\t/g, '  ').length;
        const tag = /\d/.test(li[2]) ? 'ol' : 'ul';
        closeLists(indent + 1);
        let top = lists[lists.length - 1];
        if (top && top.indent === indent && top.tag !== tag) {
          html += (top.liOpen ? '</li>' : '') + '</' + lists.pop().tag + '>';
          top = lists[lists.length - 1];
        }
        if (!top || top.indent < indent) {
          html += '<' + tag + '>';                 // opens inside the parent's still-open <li>
          lists.push({ tag, indent, liOpen: false });
        } else if (top.liOpen) {
          html += '</li>';
          top.liOpen = false;
        }
        html += '<li>' + inline(li[3]);
        lists[lists.length - 1].liOpen = true;
        continue;
      }

      closeLists(0);
      para.push(line.trim());
    }

    flushPara();
    closeLists(0);
    if (code) html += codeBlock(code);
    return html;
  }

  // ---- streaming render --------------------------------------------------
  // Follow the tail as an answer grows past the panel, but let go the moment the
  // user scrolls up to re-read something, and take it back when they return to
  // the bottom themselves. Driven by wheel rather than scroll events so the
  // smooth scroll at the start of an answer is not mistaken for the user.
  let followTail = true;
  messages.addEventListener('wheel', (e) => { if (e.deltaY < 0) followTail = false; }, { passive: true });
  messages.addEventListener('scroll', () => {
    if (messages.scrollHeight - messages.scrollTop - messages.clientHeight < 24) followTail = true;
  }, { passive: true });
  function stickToBottom() { if (followTail) messages.scrollTop = messages.scrollHeight; }

  const CARET_HOSTS = /^(P|LI|H3|H4|BLOCKQUOTE)$/;
  let paintQueued = 0;

  function paintAi() {
    if (!aiEl) return;
    aiEl.innerHTML = renderMarkdown(aiEl.dataset.raw || '');
    if (caretEl) {
      const last = aiEl.lastElementChild;
      (last && CARET_HOSTS.test(last.tagName) ? last : aiEl).appendChild(caretEl);
    }
    stickToBottom();
  }

  function schedulePaint() {
    if (paintQueued) return;
    paintQueued = requestAnimationFrame(() => { paintQueued = 0; paintAi(); });
  }

  function clearMessages() { messages.innerHTML = ''; aiEl = null; caretEl = null; }

  function addUserBubble(text) {
    const b = document.createElement('div');
    b.className = 'user-bubble';
    b.textContent = text;
    messages.appendChild(b);
  }

  function startAi(small) {
    aiEl = document.createElement('div');
    aiEl.className = 'ai-text' + (small ? ' small' : '');
    aiEl.dataset.raw = '';
    caretEl = document.createElement('span');
    caretEl.className = 'ai-caret';
    aiEl.appendChild(caretEl);
    messages.appendChild(aiEl);
  }

  function appendToken(t) {
    if (!aiEl) startAi(false);
    aiEl.dataset.raw += t;
    schedulePaint();
  }

  function finalizeAi() {
    if (!aiEl) return;
    if (paintQueued) { cancelAnimationFrame(paintQueued); paintQueued = 0; }
    caretEl = null;
    paintAi();
    aiEl = null;
  }

  function setBusy(v) { busy = v; $('#send-btn').classList.toggle('busy', v); }

  // ---- transcript helpers ------------------------------------------------
  let transcriptOpen = false;
  let transcriptInterimEl = null;

  function appendTranscriptTurn(channel, text, isInterim) {
    const list = document.getElementById('transcript-list');
    if (!list) return;
    const ph = list.querySelector('.transcript-placeholder');
    if (ph) ph.remove();
    if (isInterim) {
      if (!transcriptInterimEl) {
        transcriptInterimEl = document.createElement('div');
        transcriptInterimEl.className = 'tc-turn tc-interim';
        list.appendChild(transcriptInterimEl);
      }
      transcriptInterimEl.textContent = (channel === 'them' ? 'Interviewer: ' : 'You: ') + text;
    } else {
      const div = document.createElement('div');
      div.className = 'tc-turn tc-' + channel;
      div.textContent = (channel === 'them' ? 'Interviewer: ' : 'You: ') + text;
      list.appendChild(div);
    }
    if (transcriptOpen) {
      const wrap = document.getElementById('transcript-wrap');
      if (wrap) wrap.scrollTop = wrap.scrollHeight;
    }
  }

  function updateTranscriptInterim(channel, text) {
    appendTranscriptTurn(channel, text, true);
  }

  function clearTranscriptInterim() {
    if (transcriptInterimEl) {
      transcriptInterimEl.remove();
      transcriptInterimEl = null;
    }
  }

  // ---- toast helper ------------------------------------------------------
  let toastTimer = null;
  function showToast(message, ms) {
    let el = document.getElementById('toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'toast';
      document.getElementById('app').appendChild(el);
    }
    el.textContent = message;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), ms);
  }

  // ---- actions -----------------------------------------------------------
  function runMode(mode, text) {
    if (busy) return;
    setBusy(true);
    cue.ask({ mode, text: text || '' });
  }

  // Only mode buttons ask the LLM — Transcript/Clear have no mode, and sending one
  // would set busy with no llm:done ever arriving, freezing every other button.
  document.querySelectorAll('.act[data-mode]').forEach((btn) => {
    btn.addEventListener('click', () => runMode(btn.dataset.mode, ''));
  });

  const input = $('#input');
  const placeholder = $('#placeholder');
  const composer = $('#composer');

  function syncPlaceholder() {
    placeholder.classList.toggle('hidden', input.value.length > 0 || document.activeElement === input);
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 140) + 'px';
  }
  input.addEventListener('input', syncPlaceholder);
  input.addEventListener('focus', () => { composer.classList.add('focused'); placeholder.classList.add('hidden'); });
  input.addEventListener('blur', () => { composer.classList.remove('focused'); syncPlaceholder(); });
  $('#input-area').addEventListener('click', () => input.focus());

  function send() {
    const text = input.value.trim();
    if (!text) { runMode('assist', ''); return; }
    input.value = ''; syncPlaceholder();
    runMode('ask', text);
  }
  $('#send-btn').addEventListener('click', send);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey) { e.preventDefault(); send(); }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); runMode('assist', ''); }
  });

  // Smart toggle
  const smartBtn = $('#smart-toggle');
  smartBtn.addEventListener('click', async () => {
    settings.smart = !settings.smart;
    smartBtn.classList.toggle('on', settings.smart);
    await cue.settingsSet({ smart: settings.smart });
  });

  // Hide / collapse
  $('#hide-btn').addEventListener('click', () => {
    const collapsed = $('#panel').classList.toggle('collapsed');
    $('#hide-btn').classList.toggle('collapsed', collapsed);
  });

  // Stop = start/stop listening. Kick off system-audio capture straight from the click so
  // the user-gesture is fresh for getDisplayMedia (loopback capture needs it).
  $('#stop-btn').addEventListener('click', async () => {
    const turningOn = !$('#stop-btn').classList.contains('active');
    if (turningOn) {
      await startSystemAudio();
    }
    await cue.captureToggle();
  });

  // Transcript toggle
  function setTranscriptOpen(open) {
    transcriptOpen = open;
    const wrap = document.getElementById('transcript-wrap');
    const btn = document.getElementById('transcript-toggle-btn');
    if (btn) btn.classList.toggle('on', open);
    if (!wrap) return;
    wrap.classList.toggle('hidden', !open);
    if (open) {
      const list = document.getElementById('transcript-list');
      if (list && !list.children.length) {
        const ph = document.createElement('div');
        ph.className = 'transcript-placeholder';
        ph.textContent = 'Nothing heard yet — start listening to begin.';
        list.appendChild(ph);
      }
      wrap.scrollTop = wrap.scrollHeight;
    }
  }
  const insightsBtn = document.getElementById('insights-btn');
  if (insightsBtn) insightsBtn.addEventListener('click', () => cue.toggleBubble('insights'));

  // Clicking the live transcript pops the conversation out into its own floating bubble.
  const transcriptWrapEl = document.getElementById('transcript-wrap');
  if (transcriptWrapEl) {
    transcriptWrapEl.title = 'Click to open the conversation in its own bubble';
    transcriptWrapEl.addEventListener('click', () => {
      if (window.getSelection && String(window.getSelection())) return; // let text selection work
      cue.openBubble('transcript');
    });
  }
  const transcriptToggleBtn = document.getElementById('transcript-toggle-btn');
  if (transcriptToggleBtn) {
    // The in-panel transcript is controlled by Settings → AI Roles → "Show live transcript in the panel".
    transcriptToggleBtn.addEventListener('click', () => cue.toggleBubble('transcript'));
  }

  // Clear transcript
  const clearTranscriptBtn = document.getElementById('clear-transcript-btn');
  if (clearTranscriptBtn) {
    clearTranscriptBtn.addEventListener('click', async () => {
      await cue.clearTranscript();
      clearMessages();
      // Also clear the floating interim bar
      if (interimEl) { interimEl.textContent = ''; interimEl.classList.remove('show'); }
      const list = document.getElementById('transcript-list');
      if (list) list.innerHTML = '';
      transcriptInterimEl = null;
      showToast('Transcript cleared', 3000);
    });
  }

  // ---- capture: mic (renderer side) — uses AudioWorklet (modern, off-main-thread) ----
  let audioCtx = null, micStream = null, micWorklet = null;
  async function startMic() {
    if (micStream) return;
    try {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          ...(settings && settings.micDeviceId ? { deviceId: { exact: settings.micDeviceId } } : {}),
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
          sampleRate: 16000
        }
      });
      cue.log('mic stream started');
      audioCtx = new AudioContext({ sampleRate: 16000 });

      // Use AudioWorklet for low-latency, off-main-thread processing
      try {
        await audioCtx.audioWorklet.addModule('audio-worklet-processor.js');
        const source = audioCtx.createMediaStreamSource(micStream);
        micWorklet = new AudioWorkletNode(audioCtx, 'cue-audio-processor');
        micWorklet.port.onmessage = (e) => {
          cue.micPcm(e.data);
        };
        source.connect(micWorklet);
        // Don't connect to destination — we just capture, don't play
        cue.log('mic AudioWorklet processor attached');
      } catch (workletErr) {
        // Fallback to ScriptProcessor if AudioWorklet fails (shouldn't happen in Electron 33+)
        cue.log('AudioWorklet failed, falling back to ScriptProcessor: ' + workletErr.message);
        const micNode = audioCtx.createMediaStreamSource(micStream);
        const micProc = audioCtx.createScriptProcessor(4096, 1, 1);
        const sink = audioCtx.createGain(); sink.gain.value = 0;
        micNode.connect(micProc); micProc.connect(sink); sink.connect(audioCtx.destination);
        micProc.onaudioprocess = (e) => {
          const f = e.inputBuffer.getChannelData(0);
          const out = new Int16Array(f.length);
          for (let i = 0; i < f.length; i++) { const s = Math.max(-1, Math.min(1, f[i])); out[i] = s < 0 ? s * 0x8000 : s * 0x7fff; }
          cue.micPcm(out.buffer);
        };
        micWorklet = { _legacy: true, proc: micProc, node: micNode, sink };
      }
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      cue.log('mic error: ' + message);
      showStatus('Microphone capture could not be started. Check your mic permissions and try again.');
    }
  }
  function stopMic() {
    if (micWorklet) {
      if (micWorklet._legacy) {
        micWorklet.proc.disconnect(); micWorklet.proc.onaudioprocess = null;
        micWorklet.node.disconnect(); micWorklet.sink.disconnect();
      } else {
        micWorklet.disconnect();
      }
      micWorklet = null;
    }
    if (audioCtx) { audioCtx.close(); audioCtx = null; }
    if (micStream) { micStream.getTracks().forEach((t) => t.stop()); micStream = null; }
  }

  // ---- capture: system/meeting audio (getDisplayMedia loopback, in cue's process) ----
  let sysStream = null, sysCtx = null, sysWorklet = null;
  async function startSystemAudio() {
    if (sysStream) return;
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
      cue.log('system audio unavailable: getDisplayMedia not supported');
      showStatus('Meeting audio capture is not available on this device build.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
      stream.getVideoTracks().forEach((t) => t.stop()); // we only want the audio
      const tracks = stream.getAudioTracks();
      if (!tracks.length) {
        cue.log('system audio: no loopback track on this platform');
        stream.getTracks().forEach((t) => t.stop());
        const msg = isWindows
          ? 'No system-audio loopback track detected. On Windows, make sure your default audio device is not set to exclusive mode. Go to Sound Settings → your playback device → Properties → Advanced → uncheck "Allow applications to take exclusive control".'
          : 'No system-audio loopback track was detected.';
        showStatus(msg);
        return;
      }
      sysStream = stream;
      sysCtx = new AudioContext({ sampleRate: 16000 });

      // Use AudioWorklet for system audio too
      try {
        await sysCtx.audioWorklet.addModule('audio-worklet-processor.js');
        const source = sysCtx.createMediaStreamSource(new MediaStream(tracks));
        sysWorklet = new AudioWorkletNode(sysCtx, 'cue-audio-processor');
        sysWorklet.port.onmessage = (e) => {
          cue.systemPcm(e.data);
        };
        source.connect(sysWorklet);
        cue.log('system audio: AudioWorklet capturing loopback');
      } catch (workletErr) {
        // Fallback to ScriptProcessor
        cue.log('system audio AudioWorklet failed, using ScriptProcessor: ' + workletErr.message);
        const sysNode = sysCtx.createMediaStreamSource(new MediaStream(tracks));
        const sysProc = sysCtx.createScriptProcessor(4096, 1, 1);
        const sink = sysCtx.createGain(); sink.gain.value = 0;
        sysNode.connect(sysProc); sysProc.connect(sink); sink.connect(sysCtx.destination);
        sysProc.onaudioprocess = (e) => {
          const f = e.inputBuffer.getChannelData(0);
          const out = new Int16Array(f.length);
          for (let i = 0; i < f.length; i++) { const s = Math.max(-1, Math.min(1, f[i])); out[i] = s < 0 ? s * 0x8000 : s * 0x7fff; }
          cue.systemPcm(out.buffer);
        };
        sysWorklet = { _legacy: true, proc: sysProc, node: sysNode, sink };
      }
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      cue.log('system audio error: ' + message);
      showStatus('Meeting audio could not be started. Grant screen/audio access to GlassMind and try again.');
    }
  }
  function stopSystemAudio() {
    if (sysWorklet) {
      if (sysWorklet._legacy) {
        sysWorklet.proc.disconnect(); sysWorklet.proc.onaudioprocess = null;
        sysWorklet.node.disconnect(); sysWorklet.sink.disconnect();
      } else {
        sysWorklet.disconnect();
      }
      sysWorklet = null;
    }
    if (sysCtx) { sysCtx.close(); sysCtx = null; }
    if (sysStream) { sysStream.getTracks().forEach((t) => t.stop()); sysStream = null; }
  }

  // The listening button in the toolbar is the only on/off indicator: green while listening.
  function setListeningButton(active) {
    const btn = $('#stop-btn');
    btn.classList.toggle('active', !!active);
    btn.title = active ? 'Listening — click to stop' : 'Start listening';
  }

  // ---- STT / VAD status helpers ------------------------------------------
  // Live dot states: 'off' | 'idle' | 'speaking' | 'transcribing'
  function setLiveDotState(dotState) {
    const dot = document.getElementById('live-dot');
    if (!dot) return;
    dot.classList.remove('off', 'idle', 'speaking', 'transcribing');
    dot.classList.add(dotState);
    const labels = {
      off:          'Not listening',
      idle:         'Listening — silence detected',
      speaking:     'Speech detected',
      transcribing: 'Transcribing…'
    };
    dot.title = labels[dotState] || '';
  }

  let sttState = 'disconnected';

  function updateSttStatus({ active, streaming } = {}) {
    const label = document.getElementById('stt-status');
    if (!label) return;
    if (active === false) {
      sttState = 'disconnected';
      label.textContent = 'off';
    } else if (active === true) {
      sttState = streaming ? 'connecting' : 'batch';
      label.textContent = sttState;
    }
    label.className = 'stt-status stt-' + sttState;
  }

  // ---- events from main --------------------------------------------------
  cue.on('capture:state', ({ active, streaming }) => {
    setListeningButton(active);
    // startSystemAudio() is called directly from the stop-button click handler
    // so that the getDisplayMedia request has a fresh user gesture.
    // Here we only start the mic (no gesture required) and stop everything on deactivate.
    if (active) { startMic(); } else { stopMic(); stopSystemAudio(); }
    updateSttStatus({ active, streaming });
  });

  // ---- real-time transcript display (interim + final) ----
  let interimEl = null;
  function getOrCreateInterimEl() {
    if (!interimEl) {
      interimEl = document.createElement('div');
      interimEl.className = 'interim-transcript';
      const panel = document.getElementById('panel');
      const actionRow = document.getElementById('action-row');
      panel.insertBefore(interimEl, actionRow);
    }
    return interimEl;
  }
  cue.on('stt:interim', ({ channel, text }) => {
    setLiveDotState('transcribing');
    const el = getOrCreateInterimEl();
    const label = channel === 'them' ? 'Interviewer' : 'You';
    el.textContent = `${label}: ${text}`;
    el.classList.add('show');
    updateTranscriptInterim(channel, text);
  });
  cue.on('stt:final', ({ channel, text }) => {
    setLiveDotState('idle');
    // Clear interim when we get a final
    if (interimEl) { interimEl.textContent = ''; interimEl.classList.remove('show'); }
    clearTranscriptInterim();
  });
  cue.on('stt:status', ({ channel, status }) => {
    cue.log(`[stt] ${channel} ${status}`);
    if (status === 'connected') {
      sttState = 'streaming';
      const label = document.getElementById('stt-status');
      if (label) { label.textContent = sttState; label.className = 'stt-status stt-streaming'; }
    }
  });
  cue.on('vad:state', ({ channel, speaking }) => {
    setLiveDotState(speaking ? 'speaking' : 'idle');
  });
  cue.on('llm:start', ({ userBubble, small, category }) => {
    responseCount++;
    if (responseCount > MAX_RESPONSES) {
      const oldest = messages.querySelector('.response-group');
      if (oldest) oldest.remove();
      responseCount = MAX_RESPONSES;
    }
    const group = document.createElement('div');
    group.className = 'response-group';
    const sep = document.createElement('div');
    sep.className = 'response-sep';
    sep.textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    group.appendChild(sep);
    if (userBubble) {
      const b = document.createElement('div');
      b.className = 'user-bubble';
      b.textContent = userBubble;
      group.appendChild(b);
    }
    if (category) {
      const pill = document.createElement('div');
      pill.className = 'category-pill';
      pill.textContent = category.charAt(0).toUpperCase() + category.slice(1);
      group.appendChild(pill);
    }
    aiEl = document.createElement('div');
    aiEl.className = 'ai-text' + (small ? ' small' : '');
    aiEl.dataset.raw = '';
    caretEl = document.createElement('span');
    caretEl.className = 'ai-caret';
    aiEl.appendChild(caretEl);
    group.appendChild(aiEl);
    messages.appendChild(group);
    followTail = true;
    sep.scrollIntoView({ behavior: 'smooth', block: 'start' });
    setBusy(true);
  });
  cue.on('llm:token', ({ text }) => appendToken(text));
  cue.on('llm:done', () => { finalizeAi(); setBusy(false); });
  cue.on('llm:error', ({ message }) => {
    if (!aiEl) startAi(true);
    aiEl.dataset.raw = message; finalizeAi(); setBusy(false);
  });
  cue.on('transcript', ({ channel, text }) => {
    appendTranscriptTurn(channel, text, false);
  });
  let statusTimer = null;
  function showStatus(message) {
    let el = document.getElementById('cue-status');
    if (!el) {
      el = document.createElement('div');
      el.id = 'cue-status';
      const panel = document.getElementById('panel');
      panel.insertBefore(el, document.getElementById('action-row'));
    }
    el.textContent = message;
    el.classList.add('show');
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => el.classList.remove('show'), 11000);
  }
  cue.on('status', ({ message }) => {
    cue.log('[status] ' + message);
    showStatus(message);
    if (sttState !== 'disconnected') {
      const lower = message.toLowerCase();
      if (lower.includes('error') || lower.includes(' off')) {
        sttState = 'error';
        const label = document.getElementById('stt-status');
        if (label) { label.textContent = sttState; label.className = 'stt-status stt-error'; }
      }
    }
  });

  // ---- prep status & smart tooltip helpers -------------------------------
  function updatePrepStatus() {
    if (!settings) return;
    const fields = {
      resume:  !!(settings.resumeText && settings.resumeText.trim()),
      jd:      !!(settings.jobDescription && settings.jobDescription.trim()),
      stories: !!(settings.starStories && settings.starStories.trim()),
      salary:  !!(settings.salaryTarget && settings.salaryTarget.trim())
    };
    document.querySelectorAll('#prep-status .prep-item').forEach((el) => {
      const loaded = fields[el.dataset.field];
      el.classList.toggle('loaded', loaded);
      el.classList.toggle('missing', !loaded);
      el.title = loaded
        ? el.textContent.trim() + ' loaded'
        : el.textContent.trim() + ' not set — add in Settings';
    });
  }

  function updateSmartTooltip() {
    if (!settings) return;
    const m = settings.models[settings.provider] || { fast: '', smart: '' };
    const fast = m.fast || 'fast model';
    const smart = m.smart || 'smart model';
    const btn = document.getElementById('smart-toggle');
    if (btn) btn.title = 'Fast: ' + fast + ' · Smart: ' + smart + ' (higher quality, ~2× slower)';
  }

  // ---- settings ----------------------------------------------------------
  const scrim = $('#settings-scrim');
  const STANDALONE = location.hash === '#settings';
  if (STANDALONE) document.body.classList.add('standalone');
  const KB_LABELS = {
    toggleVisibility: 'Show / hide GlassMind', ask: 'Assist (ask about screen & audio)', say: 'What should I say?', leetcode: 'Solve coding problem',
    clear: 'Clear conversation', toggleSession: 'Start / stop listening', moveUp: 'Move window up', moveDown: 'Move window down',
    moveLeft: 'Move window left', moveRight: 'Move window right', scrollUp: 'Scroll response up', scrollDown: 'Scroll response down',
    home: 'Open Home', quit: 'Quit GlassMind'
  };
  const KB_DEFAULTS = {
    toggleVisibility: 'CommandOrControl+\\', ask: 'CommandOrControl+Return', say: 'CommandOrControl+Shift+Return', leetcode: 'CommandOrControl+H',
    clear: 'CommandOrControl+R', toggleSession: 'CommandOrControl+Shift+\\', moveUp: 'CommandOrControl+Up', moveDown: 'CommandOrControl+Down',
    moveLeft: 'CommandOrControl+Left', moveRight: 'CommandOrControl+Right', scrollUp: 'CommandOrControl+Shift+Up', scrollDown: 'CommandOrControl+Shift+Down',
    home: 'CommandOrControl+Shift+H', quit: 'CommandOrControl+Shift+X'
  };
  const kbShow = (a) => a ? a.replace('CommandOrControl', 'Ctrl').replace('Return', 'Enter') : 'unset';
  function accelFromEvent(e) {
    if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return null;
    let k = e.key;
    if (k === 'Enter') k = 'Return'; else if (k === ' ') k = 'Space'; else if (k.startsWith('Arrow')) k = k.slice(5); else if (k.length === 1) k = k.toUpperCase();
    const mods = [];
    if (e.ctrlKey || e.metaKey) mods.push('CommandOrControl'); if (e.altKey) mods.push('Alt'); if (e.shiftKey) mods.push('Shift');
    return mods.length ? mods.concat(k).join('+') : null;
  }
  function renderKeybinds() {
    const list = $('#keybind-list'); list.innerHTML = '';
    for (const id of Object.keys(KB_LABELS)) {
      const row = document.createElement('div'); row.className = 'kb-row';
      const lab = document.createElement('span'); lab.textContent = KB_LABELS[id];
      const btn = document.createElement('button'); btn.type = 'button'; btn.className = 'kb-key'; btn.textContent = kbShow(settings.keybinds[id]);
      btn.addEventListener('click', () => {
        btn.classList.add('rec'); btn.textContent = 'press keys…'; cue.keybindsPause(true);
        const done = () => { btn.classList.remove('rec'); btn.textContent = kbShow(settings.keybinds[id]); document.removeEventListener('keydown', onKey, true); cue.keybindsPause(false); };
        const onKey = (e) => {
          e.preventDefault(); e.stopPropagation();
          if (e.key === 'Escape') return done();
          if (e.key === 'Backspace') { settings.keybinds[id] = ''; return done(); }
          const a = accelFromEvent(e); if (!a) return;
          settings.keybinds[id] = a; done();
        };
        document.addEventListener('keydown', onKey, true);
      });
      row.append(lab, btn); list.appendChild(row);
    }
  }
  $('#keybind-reset').addEventListener('click', () => { settings.keybinds = { ...KB_DEFAULTS }; renderKeybinds(); });

  async function refreshGoogle() {
    const g = await cue.googleStatus();
    $('#g-status').textContent = g.connected ? 'Connected' + (g.email ? ' as ' + g.email : '') : 'Not connected';
    $('#g-btn').textContent = g.connected ? 'Disconnect' : 'Connect Google';
    $('#g-btn').dataset.on = g.connected ? '1' : '';
  }
  $('#g-btn').addEventListener('click', async () => {
    const btn = $('#g-btn');
    if (btn.dataset.on) { await cue.googleDisconnect(); return refreshGoogle(); }
    btn.disabled = true; $('#g-status').textContent = 'Waiting for you to approve in your browser…';
    const r = await cue.googleConnect($('#g-id').value, $('#g-secret').value);
    btn.disabled = false;
    if (!r.ok) $('#g-status').textContent = 'Failed: ' + r.error; else await refreshGoogle();
    if (!r.ok) btn.textContent = 'Connect Google';
  });

  async function fillMics() {
    const sel = $('#mic-device');
    try {
      const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput' && d.deviceId !== 'default' && d.deviceId !== 'communications');
      sel.innerHTML = '<option value="">System default</option>' + devs.map((d, i) => '<option value="' + d.deviceId + '">' + (d.label || 'Microphone ' + (i + 1)).replace(/</g, '&lt;') + '</option>').join('');
      sel.value = settings.micDeviceId || '';
    } catch (e) { console.log('[mics] list failed:', e && e.message); }
  }
  let testStop = null;
  $('#mic-test').addEventListener('click', async () => {
    if (testStop) { testStop(); return; }
    try {
      const id = $('#mic-device').value;
      const stream = await navigator.mediaDevices.getUserMedia({ audio: id ? { deviceId: { exact: id } } : true });
      const ctx = new AudioContext(); const an = ctx.createAnalyser(); an.fftSize = 512;
      ctx.createMediaStreamSource(stream).connect(an);
      const buf = new Uint8Array(an.fftSize); const meter = $('#mic-meter'); const bar = $('#mic-meter-bar');
      meter.classList.remove('hidden'); $('#mic-test').textContent = 'Stop test';
      const t = setInterval(() => {
        an.getByteTimeDomainData(buf); let peak = 0;
        for (const v of buf) peak = Math.max(peak, Math.abs(v - 128));
        bar.style.width = Math.min(100, peak / 64 * 100) + '%';
      }, 60);
      testStop = () => { clearInterval(t); stream.getTracks().forEach((x) => x.stop()); ctx.close(); meter.classList.add('hidden'); $('#mic-test').textContent = 'Test microphone'; testStop = null; };
      fillMics(); // labels appear once permission is granted
    } catch (e) { showStatus('Microphone test failed: ' + (e.message || e)); }
  });

  cue.on('toggle-panel', () => $('#hide-btn').click());
  cue.on('clear-all', () => { const b = document.getElementById('clear-transcript-btn'); if (b) b.click(); });
  cue.on('scroll-panel', (d) => { messages.scrollBy({ top: d * 120, behavior: 'smooth' }); followTail = false; });

  function openSettings() { fillSettings(); scrim.classList.remove('hidden'); }
  async function closeSettings() { await saveSettings(); if (STANDALONE) window.close(); else scrim.classList.add('hidden'); }
  cue.on('settings-reload', async () => {
    if (STANDALONE) return;
    settings = await cue.settingsGet();
    setTranscriptOpen(!!settings.showTranscript);
    updatePrepStatus(); updateSmartTooltip(); smartBtn.classList.toggle('on', !!settings.smart);
  });
  $('#s-close').addEventListener('click', closeSettings);
  scrim.addEventListener('click', (e) => { if (e.target === scrim) closeSettings(); });

  // Tab switching
  document.querySelectorAll('.s-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      if (!tab.classList.contains('on')) {
        saveSettings().catch((err) => console.error('[cue] tab auto-save error', err));
      }
      document.querySelectorAll('.s-tab').forEach(t => t.classList.remove('on'));
      document.querySelectorAll('.s-tab-pane').forEach(p => p.classList.add('hidden'));
      tab.classList.add('on');
      const pane = document.querySelector(`.s-tab-pane[data-pane="${tab.dataset.tab}"]`);
      if (pane) pane.classList.remove('hidden');
    });
  });

  // ---- model picker ------------------------------------------------------
  const MODEL_OPTIONS = {
    openai: ['gpt-5.1', 'gpt-5-mini', 'gpt-4o', 'gpt-4o-mini'],
    anthropic: ['claude-fable-5-1', 'claude-opus-5', 'claude-sonnet-5', 'claude-haiku-4-5-20251001'],
    gemini: ['gemini-3.8-flash', 'gemini-3.5-flash', 'gemini-2.5-pro'],
    ollama: [], // filled from the local Ollama install
    claude: ['haiku', 'sonnet', 'opus', 'claude-opus-5', 'claude-opus-4-8'],
    codex: ['gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5'],
    router: ['SmartRouter', 'cc/claude-haiku-4-5-20251001', 'cc/claude-sonnet-5', 'cc/claude-opus-5', 'cx/gpt-5.6-luna', 'cx/gpt-5.6-sol', 'gc/gemini-2.5-flash']
  };
  const CUSTOM = '__custom__';

  // prefix: 'model-fast' | 'model-smart' | 'watch-model' → #<prefix>-select, #<prefix>, #<prefix>-custom
  function renderModelSelect(prefix, provider, value) {
    const select = $(`#${prefix}-select`);
    const input = $(`#${prefix}`);
    const options = MODEL_OPTIONS[provider] || [];
    select.innerHTML = '';
    options.forEach((id) => select.add(new Option(id, id)));
    select.add(new Option('Custom…', CUSTOM));
    input.value = value || '';
    const known = options.includes(input.value);
    select.value = known ? input.value : CUSTOM;
    $(`#${prefix}-custom`).classList.toggle('hidden', known);
  }

  function renderModelPickers() {
    const m = settings.models[settings.provider] || { fast: '', smart: '' };
    renderModelSelect('model-fast', settings.provider, m.fast);
    renderModelSelect('model-smart', settings.provider, m.smart);
  }

  function renderWatchModel(provider, model) {
    const fallback = (settings.models[provider] || {}).fast || '';
    renderModelSelect('watch-model', provider, model || fallback);
  }

  function renderInsightsModel(provider, model) {
    $('#insights-model-row').classList.toggle('hidden', !provider);
    if (!provider) { $('#insights-model-custom').classList.add('hidden'); $('#insights-model').value = ''; return; }
    renderModelSelect('insights-model', provider, model || (settings.models[provider] || {}).fast || '');
  }
  $('#insights-provider').addEventListener('change', (e) => renderInsightsModel(e.target.value, ''));

  ['model-fast', 'model-smart', 'watch-model', 'insights-model'].forEach((prefix) => {
    $(`#${prefix}-select`).addEventListener('change', (e) => {
      const custom = e.target.value === CUSTOM;
      $(`#${prefix}-custom`).classList.toggle('hidden', !custom);
      if (custom) $(`#${prefix}`).focus();
      else $(`#${prefix}`).value = e.target.value;
    });
  });

  $('#watch-provider').addEventListener('change', (e) => renderWatchModel(e.target.value, ''));

  async function loadOllamaModels() {
    const names = await cue.ollamaModels($('#ollama-base-url').value.trim() || settings.ollamaBaseUrl);
    MODEL_OPTIONS.ollama = names;
    // Keep whatever is currently chosen (including an unsaved pick) across the refresh.
    if (settings.provider === 'ollama') {
      renderModelSelect('model-fast', 'ollama', $('#model-fast').value);
      renderModelSelect('model-smart', 'ollama', $('#model-smart').value);
    }
    if ($('#watch-provider').value === 'ollama') renderModelSelect('watch-model', 'ollama', $('#watch-model').value);
    if ($('#insights-provider').value === 'ollama') renderModelSelect('insights-model', 'ollama', $('#insights-model').value);
  }

  function fillSettings() {
    settings.keybinds = { ...KB_DEFAULTS, ...(settings.keybinds || {}) };
    $('#open-at-login').checked = !!settings.openAtLogin;
    $('#hide-all').checked = settings.hideAllOnToggle !== false;
    $('#stt-language').value = settings.sttLanguage || 'en';
    $('#output-language').value = settings.outputLanguage || 'English';
    fillMics();
    renderKeybinds();
    $('#g-id').value = settings.googleClientId || '';
    $('#g-secret').value = settings.googleClientSecret || '';
    refreshGoogle();
    // Keys tab
    document.querySelectorAll('#provider-seg button').forEach((b) => b.classList.toggle('on', b.dataset.provider === settings.provider));
    $('#key-openai').value = settings.apiKeys.openai || '';
    $('#key-anthropic').value = settings.apiKeys.anthropic || '';
    $('#key-gemini').value = settings.apiKeys.gemini || '';
    $('#key-deepgram').value = settings.apiKeys.deepgram || '';
    $('#ollama-base-url').value = settings.ollamaBaseUrl || '';
    $('#key-router').value = settings.apiKeys.router || '';
    $('#router-base-url').value = settings.routerBaseUrl || '';
    $('#stt-base-url').value = settings.sttBaseUrl || '';
    $('#stt-model').value = settings.sttModel || '';
    $('#stt-start-script').value = settings.sttStartScript || '';
    renderModelPickers();
    // AI Roles tab
    const w = settings.watch || {};
    const um = settings.models[settings.provider] || {};
    $('#roles-understanding').textContent = `${settings.provider} · fast: ${um.fast || 'unset'} · smart: ${um.smart || 'unset'}`;
    $('#stt-provider').value = settings.sttProvider || 'auto';
    $('#show-transcript').checked = !!settings.showTranscript;
    const ins = settings.insights || {};
    $('#insights-enabled').checked = ins.enabled !== false;
    $('#insights-provider').value = ins.provider || '';
    renderInsightsModel(ins.provider || '', ins.model);
    $('#watch-mode').value = w.mode || 'off';
    $('#watch-provider').value = w.provider || 'ollama';
    renderWatchModel($('#watch-provider').value, w.model);
    $('#watch-interval').value = w.intervalSec || 10;
    $('#watch-attach').checked = !!w.attachScreenshot;
    loadOllamaModels();
    $('#s-status').textContent = statusText();
    // Profile tab
    $('#resume-text').value = settings.resumeText || '';
    $('#job-description').value = settings.jobDescription || '';
    // Interview Prep tab
    $('#star-stories').value = settings.starStories || '';
    $('#why-company').value = settings.whyCompany || '';
    $('#why-leaving').value = settings.whyLeaving || '';
    $('#work-style').value = settings.workStyle || '';
    // Q&A tab
    $('#salary-target').value = settings.salaryTarget || '';
    $('#questions-to-ask').value = settings.questionsToAsk || '';
  }

  function sttLabel() {
    const k = settings.apiKeys;
    const chosen = { local: 'local (offline)', openai: 'OpenAI', deepgram: 'Deepgram (streaming)', gemini: 'Gemini (batch)' }[settings.sttProvider];
    if (chosen) return chosen;
    // A local server short-circuits the cloud chain in src/stt.js, so say so here too.
    if (settings.sttBaseUrl) return 'local (offline)';
    return k.deepgram ? 'Deepgram (streaming)' : (k.openai ? 'OpenAI Realtime' : (k.gemini ? 'Gemini (batch)' : 'none'));
  }

  function statusText() {
    if (settings.provider === 'ollama') {
      const m = settings.models.ollama || { fast: '', smart: '' };
      const active = (settings.smart ? m.smart : m.fast) || 'unset';
      const offline = settings.sttBaseUrl ? ' · fully offline' : '';
      return `ollama · ${active} · STT: ${sttLabel()}${offline}`;
    }
    const stt = sttLabel();
    const ready = [
      settings.resumeText ? '✓ resume' : null,
      settings.jobDescription ? '✓ JD' : null,
      settings.starStories ? '✓ stories' : null,
      settings.salaryTarget ? '✓ salary' : null
    ].filter(Boolean);
    return `${settings.provider} · STT: ${stt}` + (ready.length ? ' · ' + ready.join(' · ') : '');
  }

  document.querySelectorAll('#provider-seg button').forEach((b) => b.addEventListener('click', () => {
    // Keep picks made for the provider we're leaving instead of dropping them.
    if (!settings.models[settings.provider]) settings.models[settings.provider] = {};
    settings.models[settings.provider].fast = $('#model-fast').value.trim();
    settings.models[settings.provider].smart = $('#model-smart').value.trim();
    settings.provider = b.dataset.provider;
    document.querySelectorAll('#provider-seg button').forEach((x) => x.classList.toggle('on', x === b));
    renderModelPickers();
    $('#s-status').textContent = statusText();
    updateSmartTooltip();
  }));

  async function saveSettings() {
    if (testStop) testStop();
    settings.openAtLogin = $('#open-at-login').checked;
    settings.hideAllOnToggle = $('#hide-all').checked;
    settings.micDeviceId = $('#mic-device').value;
    settings.sttLanguage = $('#stt-language').value;
    settings.outputLanguage = $('#output-language').value;
    // Keys
    settings.apiKeys.openai = $('#key-openai').value.trim();
    settings.apiKeys.anthropic = $('#key-anthropic').value.trim();
    settings.apiKeys.gemini = $('#key-gemini').value.trim();
    settings.apiKeys.deepgram = $('#key-deepgram').value.trim();
    settings.ollamaBaseUrl = $('#ollama-base-url').value.trim() || 'http://localhost:11434/v1';
    settings.apiKeys.router = $('#key-router').value.trim();
    settings.routerBaseUrl = $('#router-base-url').value.trim() || 'http://127.0.0.1:20128/v1';
    settings.sttBaseUrl = $('#stt-base-url').value.trim();
    settings.sttModel = $('#stt-model').value.trim();
    settings.sttStartScript = $('#stt-start-script').value.trim();
    if (!settings.models[settings.provider]) settings.models[settings.provider] = {};
    settings.models[settings.provider].fast = $('#model-fast').value.trim();
    settings.models[settings.provider].smart = $('#model-smart').value.trim();
    // AI Roles
    settings.sttProvider = $('#stt-provider').value;
    const showTranscript = $('#show-transcript').checked;
    if (showTranscript !== !!settings.showTranscript) setTranscriptOpen(showTranscript);
    settings.showTranscript = showTranscript;
    settings.insights = {
      enabled: $('#insights-enabled').checked,
      provider: $('#insights-provider').value,
      model: $('#insights-provider').value ? $('#insights-model').value.trim() : ''
    };
    settings.watch = {
      mode: $('#watch-mode').value,
      provider: $('#watch-provider').value,
      model: $('#watch-model').value.trim(),
      intervalSec: Math.max(2, parseInt($('#watch-interval').value, 10) || 10),
      attachScreenshot: $('#watch-attach').checked
    };
    // Profile
    settings.resumeText = $('#resume-text').value.trim();
    settings.jobDescription = $('#job-description').value.trim();
    // Interview Prep
    settings.starStories = $('#star-stories').value.trim();
    settings.whyCompany = $('#why-company').value.trim();
    settings.whyLeaving = $('#why-leaving').value.trim();
    settings.workStyle = $('#work-style').value.trim();
    // Q&A
    settings.salaryTarget = $('#salary-target').value.trim();
    settings.questionsToAsk = $('#questions-to-ask').value.trim();
    await cue.settingsSet(settings);
    updatePrepStatus();
    updateSmartTooltip();
  }

  // ---- global keys -------------------------------------------------------
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !scrim.classList.contains('hidden')) closeSettings();
    if ((e.metaKey || e.ctrlKey) && e.key === ',') { e.preventDefault(); cue.openSettings(); }
  });

  // ---- click-through: only the UI blocks the mouse; empty gaps pass to your screen ----
  let ignoring = null;
  let draggingWindow = false;
  function setIgnore(v) { if (STANDALONE) return; if (v !== ignoring) { ignoring = v; cue.setIgnoreMouse(v); } }
  document.addEventListener('mousemove', (e) => {
    if (draggingWindow) return; // the window moves under the cursor; never go click-through mid-drag
    const el = document.elementFromPoint(e.clientX, e.clientY);
    const overUI = !!(el && el.closest && el.closest('#toolbar, #panel-wrap, #settings-scrim, #onboard-scrim'));
    setIgnore(!overUI);
  });
  setIgnore(true); // start fully click-through; hovering the panel re-enables it

  // ---- window drag: press anywhere on the toolbar that isn't a button ----
  const toolbarEl = $('#toolbar');
  toolbarEl.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('button')) return;
    e.preventDefault();
    setIgnore(false);
    draggingWindow = true;
    toolbarEl.classList.add('dragging');
    toolbarEl.setPointerCapture(e.pointerId); // keep getting pointerup even if the cursor outruns the window
    cue.dragStart();
  });
  function endWindowDrag() {
    if (!draggingWindow) return;
    draggingWindow = false;
    toolbarEl.classList.remove('dragging');
    cue.dragEnd();
  }
  toolbarEl.addEventListener('pointerup', endWindowDrag);
  toolbarEl.addEventListener('pointercancel', endWindowDrag);
  toolbarEl.addEventListener('lostpointercapture', endWindowDrag);
  window.addEventListener('blur', endWindowDrag);

  // ---- onboarding / first-run tutorial -----------------------------------
  const obScrim = $('#onboard-scrim');
  const permissionHelp = isWindows
    ? 'GlassMind needs permission to see and hear. Open Windows Privacy & security settings, allow <strong>Microphone</strong> and <strong>Screen recording</strong> for GlassMind, then come back here.'
    : 'GlassMind needs two macOS permissions. Click each button, turn <strong>GlassMind</strong> ON in the window that opens, then come back here.';
  const permissionButtons = isWindows
    ? [
        { label: 'Open Microphone settings', action: () => cue.openPane('ms-settings:privacy-microphone') },
        { label: 'Open Screen recording settings', action: () => cue.openPane('ms-settings:privacy-screenrecorder') }
      ]
    : [
        { label: 'Open Microphone settings', action: () => cue.openPane('x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone') },
        { label: 'Open Screen Recording settings', action: () => cue.openPane('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture') }
      ];
  const assistShortcut = isWindows ? '<span class="kbd">Ctrl</span> <span class="kbd">↵</span>' : '<span class="kbd">⌘</span> <span class="kbd">↵</span>';
  const solveShortcut = isWindows ? '<span class="kbd">Ctrl</span> <span class="kbd">H</span>' : '<span class="kbd">⌘</span> <span class="kbd">H</span>';
  const quitShortcut = isWindows ? '<span class="kbd">Ctrl</span><span class="kbd">⇧</span><span class="kbd">X</span>' : '<span class="kbd">⌘</span><span class="kbd">⇧</span><span class="kbd">X</span>';
  const OB_STEPS = [
    {
      icon: '👋',
      title: 'Welcome to GlassMind',
      body: 'GlassMind is a private AI copilot that floats over your screen. It can <strong>see your screen</strong>, <strong>hear your meetings</strong>, and help you answer questions or solve coding problems — while staying hidden from most screen shares.<br><br>This quick guide gets you running in about a minute.'
    },
    {
      icon: '🔐',
      title: 'Allow GlassMind to see & hear',
      body: permissionHelp + '<ul><li><strong>Microphone</strong> — to hear you</li><li><strong>Screen recording</strong> — to see your screen and hear meeting audio</li></ul>',
      buttons: permissionButtons
    },
    {
      icon: '🔑',
      title: 'Connect an AI provider',
      body: 'GlassMind uses <strong>your own</strong> API key — pick <span class="hl">OpenAI</span>, <span class="hl">Anthropic</span>, or <span class="hl">Google Gemini</span>. Get a key from your provider, then paste it into GlassMind\'s Settings.<br><br><strong>Tip:</strong> For the <em>best</em> real-time listening, add a <span class="hl">Deepgram</span> key (lowest latency streaming transcription). Otherwise, an OpenAI key enables streaming via the Realtime API, and Gemini/Whisper work as batch fallbacks.',
      buttons: [{ label: 'Open GlassMind Settings', action: () => { finishOnboard(); cue.openSettings(); } }]
    },
    {
      icon: '🫥',
      title: 'Stay hidden in Zoom',
      body: 'GlassMind is hidden from most screen shares automatically (Google Meet, Teams, QuickTime — nothing to do). <strong>Zoom needs one setting:</strong><br><br>Zoom → <span class="hl">Settings</span> → <span class="hl">Share Screen</span> → <span class="hl">Advanced</span> → <strong>Screen capture mode</strong> → choose <strong>“Advanced capture with window filtering.”</strong><br><br>Avoid “<strong>without</strong> window filtering” — that mode reveals GlassMind.'
    },
    {
      icon: '✨',
      title: 'You’re all set',
      body: 'How to use GlassMind:<ul><li>' + assistShortcut + ' — <strong>Assist</strong> with whatever\'s on screen or being said</li><li>' + solveShortcut + ' — solve a coding problem on screen</li><li>Click <strong>▢</strong> in the top bar to start listening to a meeting</li><li>Type a question and press <span class="kbd">↵</span></li></ul>Quit with ' + quitShortcut + '.'
    }
  ];
  let obIndex = 0;
  function renderOnboard() {
    const step = OB_STEPS[obIndex];
    $('#ob-icon').textContent = step.icon;
    $('#ob-title').textContent = step.title;
    $('#ob-body').innerHTML = step.body;
    const btns = $('#ob-buttons'); btns.innerHTML = '';
    (step.buttons || []).forEach((b) => { const el = document.createElement('button'); el.textContent = b.label; el.addEventListener('click', b.action); btns.appendChild(el); });
    const dots = $('#ob-dots'); dots.innerHTML = '';
    OB_STEPS.forEach((_, i) => { const d = document.createElement('span'); if (i === obIndex) d.className = 'on'; dots.appendChild(d); });
    $('#ob-back').style.visibility = obIndex === 0 ? 'hidden' : 'visible';
    $('#ob-next').textContent = obIndex === OB_STEPS.length - 1 ? 'Done' : 'Next';
    $('#ob-skip').style.visibility = obIndex === OB_STEPS.length - 1 ? 'hidden' : 'visible';
  }
  function showOnboard() { obIndex = 0; renderOnboard(); obScrim.classList.remove('hidden'); setIgnore(false); }
  async function finishOnboard() {
    obScrim.classList.add('hidden');
    if (settings && !settings.onboarded) { settings.onboarded = true; await cue.settingsSet({ onboarded: true }); }
  }
  $('#ob-next').addEventListener('click', () => { if (obIndex === OB_STEPS.length - 1) finishOnboard(); else { obIndex++; renderOnboard(); } });
  $('#ob-back').addEventListener('click', () => { if (obIndex > 0) { obIndex--; renderOnboard(); } });
  $('#ob-skip').addEventListener('click', finishOnboard);

  // ---- boot --------------------------------------------------------------
  (async function boot() {
    settings = await cue.settingsGet();
    const platformInfo = await cue.platformInfo();
    if (settings.showTranscript) setTranscriptOpen(true);

    // R4: shortcut hints
    const sayHintEl = document.getElementById('say-shortcut-hint');
    const assistHintEl = document.getElementById('assist-shortcut-hint');
    if (sayHintEl) sayHintEl.textContent = isWindows ? 'Ctrl+Shift+↵' : '⌘⇧↵';
    if (assistHintEl) assistHintEl.textContent = isWindows ? 'Ctrl+↵' : '⌘↵';

    // R5: prep status
    updatePrepStatus();
    // R6: smart tooltip
    updateSmartTooltip();
    // Fix 3: Adjust permission buttons based on actual Windows version.
    // ms-settings:privacy-screenrecorder only exists on Windows 11.
    // On Windows 10, screen capture needs no permission — so replace the button
    // with a more helpful note instead of an invalid settings link.
    if (isWindows && platformInfo.winBuild > 0 && platformInfo.winBuild < 22000) {
      // Windows 10: update the onboarding screen recording button to be more helpful
      const ob = OB_STEPS[1];
      ob.buttons = ob.buttons.filter((b) => !b.label.toLowerCase().includes('screen'));
      ob.body = 'GlassMind needs microphone permission to hear you. Click the button below to open Windows microphone settings and allow GlassMind.<br><br><strong>Screen capture works automatically on Windows 10</strong> — no additional permission needed.<ul><li><strong>Microphone</strong> — to hear you</li><li><strong>Screen recording</strong> — works automatically on Windows 10</li></ul>';
    }

    smartBtn.classList.toggle('on', !!settings.smart);
    syncPlaceholder();

    // Fix placeholder shortcut hint to match platform
    if (isWindows) {
      placeholder.innerHTML = 'Ask about your screen or conversation, or <span class="keycap">Ctrl</span><span class="keycap">⏎</span> for Assist';
    }

    const st = await cue.captureState();
    setListeningButton(st.active);
    if (STANDALONE) openSettings();
    else if (!settings.onboarded) showOnboard();
  })();
})();
