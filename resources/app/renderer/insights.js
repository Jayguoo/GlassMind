/* Live Insights bubble: one card per interviewer question, newest on top. */
(function () {
  const list = document.getElementById('list');
  const empty = document.getElementById('empty');
  const cards = new Map(); // id -> { el, raw }

  const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : '');

  // Model output: "TYPE: X" then "- point" lines. Render whatever has arrived so far.
  function render(card) {
    const lines = card.raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const typeLine = lines.find((l) => /^type\s*:/i.test(l));
    if (typeLine) card.el.querySelector('.type').textContent = typeLine.replace(/^type\s*:\s*/i, '');
    const points = lines.filter((l) => l !== typeLine).map((l) => l.replace(/^[-•*]\s*/, ''));
    const ul = card.el.querySelector('.points');
    ul.innerHTML = '';
    points.forEach((p) => { const li = document.createElement('li'); li.textContent = p; ul.appendChild(li); });
    card.el.querySelector('.thinking').classList.toggle('hidden', points.length > 0);
  }

  function addCard({ id, question, category, ts, text, error }) {
    empty.classList.add('hidden');
    list.querySelectorAll('.card.latest').forEach((el) => el.classList.remove('latest'));
    const el = document.createElement('div');
    el.className = 'card latest';
    el.innerHTML = '<div class="top"><span class="type"></span><span class="time"></span></div>' +
      '<div class="q"></div><ul class="points"></ul><div class="thinking">Thinking…</div><div class="err hidden"></div>';
    el.querySelector('.type').textContent = category && category !== 'general' ? cap(category) : 'Question';
    el.querySelector('.time').textContent = new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    el.querySelector('.q').textContent = '“' + question + '”';
    list.prepend(el);
    list.scrollTop = 0;
    const card = { el, raw: text || '' };
    cards.set(id, card);
    if (card.raw) render(card);
    if (error) showError(card, error);
    return card;
  }

  function showError(card, message) {
    card.el.querySelector('.thinking').classList.add('hidden');
    const err = card.el.querySelector('.err');
    err.textContent = message;
    err.classList.remove('hidden');
  }

  document.getElementById('close-btn').addEventListener('click', () => cue.closeBubble());
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') cue.closeBubble(); });

  cue.on('insight:start', (d) => addCard(d));
  cue.on('insight:token', ({ id, text }) => {
    const card = cards.get(id);
    if (!card) return;
    card.raw += text;
    render(card);
  });
  cue.on('insight:done', ({ id }) => {
    const card = cards.get(id);
    if (card && !card.raw.trim()) showError(card, 'No insight returned.');
  });
  cue.on('insight:error', ({ id, message }) => {
    const card = cards.get(id);
    if (card) showError(card, message);
  });
  cue.on('transcript:cleared', () => {
    cards.clear();
    list.querySelectorAll('.card').forEach((el) => el.remove());
    empty.classList.remove('hidden');
  });

  // Cards generated before this bubble was opened, oldest first so the newest ends on top.
  cue.getInsights().then((history) => history.forEach((item) => addCard(item)));
})();
