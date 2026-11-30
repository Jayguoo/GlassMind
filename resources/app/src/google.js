const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { app, shell } = require('electron');

const FILE = path.join(app.getPath('userData'), 'google.json');
const SCOPE = 'https://www.googleapis.com/auth/calendar.readonly';
const b64u = (b) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function load() { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return null; } }
function save(t) { fs.writeFileSync(FILE, JSON.stringify(t)); }

async function tokenCall(params) {
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params)
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error_description || j.error || 'Google token error ' + r.status);
  return j;
}

function connect(clientId, clientSecret) {
  if (!clientId || !clientSecret) return Promise.reject(new Error('Enter your Google client ID and secret first.'));
  const verifier = b64u(crypto.randomBytes(32));
  const challenge = b64u(crypto.createHash('sha256').update(verifier).digest());
  const state = b64u(crypto.randomBytes(16));
  return new Promise((resolve, reject) => {
    let done = false;
    const server = http.createServer(async (req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname !== '/cb') { res.writeHead(404).end(); return; }
      const finish = (err, val) => { if (done) return; done = true; clearTimeout(timer); server.close(); err ? reject(err) : resolve(val); };
      const page = (m) => res.writeHead(200, { 'Content-Type': 'text/html' }).end('<body style="font:16px system-ui;background:#14161c;color:#fff;text-align:center;padding-top:80px">' + m + '</body>');
      if (u.searchParams.get('state') !== state || !u.searchParams.get('code')) { page('Sign-in failed. You can close this tab.'); return finish(new Error(u.searchParams.get('error') || 'Sign-in cancelled')); }
      try {
        const t = await tokenCall({
          code: u.searchParams.get('code'), client_id: clientId, client_secret: clientSecret, code_verifier: verifier,
          redirect_uri: 'http://127.0.0.1:' + server.address().port + '/cb', grant_type: 'authorization_code'
        });
        const tok = { access: t.access_token, refresh: t.refresh_token, exp: Date.now() + (t.expires_in - 60) * 1000, email: '' };
        const c = await fetch('https://www.googleapis.com/calendar/v3/calendars/primary', { headers: { Authorization: 'Bearer ' + tok.access } });
        if (c.ok) tok.email = (await c.json()).id || '';
        save(tok); page('GlassMind is connected to Google Calendar. You can close this tab.'); finish(null, { email: tok.email });
      } catch (e) { page('Sign-in failed: ' + String(e.message).replace(/</g, '&lt;')); finish(e); }
    });
    const timer = setTimeout(() => { if (!done) { done = true; server.close(); reject(new Error('Sign-in timed out')); } }, 180000);
    server.on('error', (e) => { if (!done) { done = true; clearTimeout(timer); reject(e); } });
    server.listen(0, '127.0.0.1', () => {
      const q = new URLSearchParams({
        client_id: clientId, redirect_uri: 'http://127.0.0.1:' + server.address().port + '/cb', response_type: 'code',
        scope: SCOPE, code_challenge: challenge, code_challenge_method: 'S256', state, access_type: 'offline', prompt: 'consent'
      });
      shell.openExternal('https://accounts.google.com/o/oauth2/v2/auth?' + q);
    });
  });
}

async function accessToken(clientId, clientSecret) {
  const tok = load();
  if (!tok || !tok.refresh) throw new Error('Not connected');
  if (tok.access && Date.now() < tok.exp) return tok.access;
  const t = await tokenCall({ client_id: clientId, client_secret: clientSecret, refresh_token: tok.refresh, grant_type: 'refresh_token' });
  tok.access = t.access_token; tok.exp = Date.now() + (t.expires_in - 60) * 1000; save(tok);
  return tok.access;
}

async function events(clientId, clientSecret) {
  const at = await accessToken(clientId, clientSecret);
  const q = new URLSearchParams({
    timeMin: new Date().toISOString(), timeMax: new Date(Date.now() + 7 * 864e5).toISOString(),
    singleEvents: 'true', orderBy: 'startTime', maxResults: '15'
  });
  const r = await fetch('https://www.googleapis.com/calendar/v3/calendars/primary/events?' + q, { headers: { Authorization: 'Bearer ' + at } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j.error && j.error.message) || 'Calendar error ' + r.status);
  return (j.items || []).filter((e) => e.status !== 'cancelled').map((e) => ({
    title: e.summary || '(no title)',
    start: Date.parse(e.start.dateTime || e.start.date), allDay: !e.start.dateTime,
    end: Date.parse(e.end.dateTime || e.end.date), link: e.hangoutLink || ''
  }));
}

function status() { const t = load(); return { connected: !!(t && t.refresh), email: (t && t.email) || '' }; }
function disconnect() { try { fs.unlinkSync(FILE); } catch (e) { if (e.code !== 'ENOENT') throw e; } }

module.exports = { connect, events, status, disconnect };
