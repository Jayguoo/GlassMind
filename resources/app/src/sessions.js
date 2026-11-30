const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const MAX_SESSIONS = 100;
const file = () => path.join(app.getPath('userData'), 'sessions.json');

function load() {
  try { return JSON.parse(fs.readFileSync(file(), 'utf8')); } catch { return []; }
}
function write(list) {
  try { fs.writeFileSync(file(), JSON.stringify(list.slice(0, MAX_SESSIONS)), 'utf8'); } catch (e) { console.log('[sessions] save failed:', e.message); }
}

function save({ startedAt, endedAt, turns }) {
  const clean = turns.filter((t) => t && t.text).map((t) => ({ channel: t.channel, text: t.text, ts: t.ts }));
  if (!clean.length) return null;
  const firstThem = clean.find((t) => t.channel === 'them') || clean[0];
  const s = {
    id: String(endedAt),
    startedAt, endedAt,
    title: firstThem.text.length > 70 ? firstThem.text.slice(0, 67) + '…' : firstThem.text,
    turns: clean
  };
  write([s, ...load()]);
  return s.id;
}

const list = () => load().map(({ turns, ...rest }) => ({ ...rest, count: turns.length }));
const get = (id) => load().find((s) => s.id === id) || null;
const remove = (id) => { write(load().filter((s) => s.id !== id)); };

module.exports = { save, list, get, remove };
