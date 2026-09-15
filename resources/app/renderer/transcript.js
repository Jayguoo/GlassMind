/* Floating conversation bubble: the live transcript as chat bubbles. */
(function () {
  const list = document.getElementById('list');
  const empty = document.getElementById('empty');
  const jump = document.getElementById('jump');
  const live = document.getElementById('live');
  const turns = [];
  let interimEl = null;
  let liveTimer = null;

  // Only auto-scroll when the user is already at the bottom, so reading back isn't yanked away.
  const nearBottom = () => list.scrollHeight - list.scrollTop - list.clientHeight < 40;
  function afterAppend(wasAtBottom) {
    if (wasAtBottom) list.scrollTop = list.scrollHeight;
    else jump.classList.remove('hidden');
  }

  function bubble(channel, text, ts) {
    const msg = document.createElement('div');
    msg.className = 'msg ' + (channel === 'them' ? 'them' : 'you');
    const who = document.createElement('div');
    who.className = 'who';
    who.textContent = (channel === 'them' ? 'Interviewer' : 'You') + (ts ? ' · ' + new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '');
    const body = document.createElement('div');
    body.className = 'text';
    body.textContent = text;
    msg.append(who, body);
    return msg;
  }

  function addTurn(turn) {
    const atBottom = nearBottom();
    empty.classList.add('hidden');
    // Consecutive lines from the same speaker merge into one bubble.
    const last = turns[turns.length - 1];
    if (last && last.channel === turn.channel && turn.ts - last.ts < 8000 && last.el) {
      last.text += ' ' + turn.text;
      last.ts = turn.ts;
      last.el.querySelector('.text').textContent = last.text;
    } else {
      const el = bubble(turn.channel, turn.text, turn.ts);
      list.insertBefore(el, interimEl);
      turns.push({ ...turn, el });
    }
    afterAppend(atBottom);
  }

  function setInterim(channel, text) {
    const atBottom = nearBottom();
    empty.classList.add('hidden');
    if (interimEl) interimEl.remove();
    interimEl = bubble(channel, text, null);
    interimEl.classList.add('interim');
    list.appendChild(interimEl);
    afterAppend(atBottom);
  }

  function clearInterim() {
    if (interimEl) { interimEl.remove(); interimEl = null; }
  }

  function pulseLive() {
    live.classList.add('on');
    clearTimeout(liveTimer);
    liveTimer = setTimeout(() => live.classList.remove('on'), 4000);
  }

  list.addEventListener('scroll', () => { if (nearBottom()) jump.classList.add('hidden'); });
  jump.addEventListener('click', () => { list.scrollTop = list.scrollHeight; jump.classList.add('hidden'); });
  document.getElementById('close-btn').addEventListener('click', () => cue.closeBubble());
  document.getElementById('copy-btn').addEventListener('click', async () => {
    const text = turns.map((t) => (t.channel === 'them' ? 'Interviewer: ' : 'You: ') + t.text).join('\n');
    try { await navigator.clipboard.writeText(text); } catch (e) { cue.log('copy failed: ' + e.message); }
    const btn = document.getElementById('copy-btn');
    btn.textContent = 'Copied';
    setTimeout(() => { btn.textContent = 'Copy'; }, 1500);
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') cue.closeBubble(); });

  cue.on('transcript', (turn) => { clearInterim(); addTurn(turn); pulseLive(); });
  cue.on('stt:interim', ({ channel, text }) => { setInterim(channel, text); pulseLive(); });
  cue.on('stt:final', () => clearInterim());
  cue.on('transcript:cleared', () => {
    turns.length = 0;
    clearInterim();
    list.querySelectorAll('.msg').forEach((el) => el.remove());
    empty.classList.remove('hidden');
  });

  cue.getTranscript().then((existing) => {
    existing.forEach(addTurn);
    list.scrollTop = list.scrollHeight;
  });
})();
