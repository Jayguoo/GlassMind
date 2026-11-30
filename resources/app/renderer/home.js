(() => {
  const $ = (s) => document.querySelector(s);
  let capturing = false;

  const fmt = (ms) => new Date(ms).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const dur = (a, b) => { const m = Math.max(1, Math.round((b - a) / 60000)); return m + ' min'; };
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

  function setToggle() {
    const b = $('#toggle');
    b.textContent = capturing ? 'Stop listening' : 'Start listening';
    b.classList.toggle('live', capturing);
  }

  function setStatus(id, ok, text) {
    $('#d-' + id).className = 'dot ' + (ok ? 'ok' : 'bad');
    $('#v-' + id).textContent = text;
  }

  async function refreshStatus() {
    const s = await cue.homeStatus();
    capturing = s.capturing; setToggle();
    $('#greet').textContent = new Date().getHours() < 12 ? 'Good morning' : (new Date().getHours() < 18 ? 'Good afternoon' : 'Good evening');
    setStatus('ai', s.ai.ready, s.ai.provider + ' · ' + (s.ai.model || 'unset'));
    setStatus('stt', s.stt.up, s.stt.label);
    if (s.gateway) setStatus('gw', s.gateway.up, s.gateway.up ? '9router online' : '9router offline');
    else { $('#d-gw').className = 'dot'; $('#v-gw').textContent = 'not used'; }
  }

  async function refreshList() {
    const list = await cue.sessionsList();
    const box = $('#list'); box.textContent = '';
    if (!list.length) { box.appendChild(el('div', 'empty', 'No sessions yet. Start listening and your conversation is saved here when you stop.')); return; }
    list.forEach((s) => {
      const row = el('div', 'sess');
      const t = el('div', 't'); t.append(el('div', '', s.title), el('div', '', fmt(s.startedAt) + ' · ' + dur(s.startedAt, s.endedAt) + ' · ' + s.count + ' lines'));
      const x = el('button', 'x', '✕'); x.title = 'Delete';
      x.addEventListener('click', async (e) => { e.stopPropagation(); await cue.sessionDelete(s.id); refreshList(); });
      row.append(t, x);
      row.addEventListener('click', () => openSession(s.id));
      box.appendChild(row);
    });
  }

  async function refreshCal() {
    const g = await cue.googleStatus();
    $('#cal-view').classList.toggle('hidden', !g.connected);
    if (!g.connected) return;
    const r = await cue.googleEvents(); const box = $('#cal'); box.textContent = '';
    if (!r.ok) { box.appendChild(el('div', 'empty', r.error)); return; }
    if (!r.events.length) { box.appendChild(el('div', 'empty', 'Nothing in the next 7 days.')); return; }
    r.events.forEach((e) => {
      const row = el('div', 'ev');
      row.append(el('span', 'w', e.allDay ? new Date(e.start).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }) : fmt(e.start)), el('span', 'n', e.title));
      if (/^https:\/\//.test(e.link)) { const a = el('a', '', 'Join'); a.addEventListener('click', () => cue.openPane(e.link)); row.appendChild(a); }
      box.appendChild(row);
    });
  }

  async function openSession(id) {
    const s = await cue.sessionGet(id);
    if (!s) return;
    const d = $('#detail'); d.textContent = '';
    d.appendChild(el('h2', '', fmt(s.startedAt)));
    s.turns.forEach((t) => {
      const m = el('div', 'msg ' + (t.channel === 'you' ? 'you' : 'them'));
      m.append(el('small', '', t.channel === 'you' ? 'You' : 'Them'), document.createTextNode(t.text));
      d.appendChild(m);
    });
    $('#list-view').classList.add('hidden'); $('#detail-view').classList.remove('hidden');
  }

  $('#back').addEventListener('click', () => { $('#detail-view').classList.add('hidden'); $('#list-view').classList.remove('hidden'); });
  $('#toggle').addEventListener('click', async () => { await cue.captureToggle(); setTimeout(() => { refreshStatus(); refreshList(); }, 300); });
  $('#overlay').addEventListener('click', () => cue.homeAction('overlay'));
  $('#settings').addEventListener('click', () => cue.homeAction('settings'));
  $('#min').addEventListener('click', () => cue.homeAction('minimize'));
  $('#close').addEventListener('click', () => cue.homeAction('close'));
  cue.on('capture:state', () => { refreshStatus(); setTimeout(refreshList, 300); });

  refreshStatus(); refreshList(); refreshCal();
  setInterval(refreshStatus, 10000); setInterval(refreshCal, 300000);
  window.addEventListener('focus', () => { refreshStatus(); refreshList(); refreshCal(); });
})();
