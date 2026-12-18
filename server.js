require('dotenv').config();
// Don't Drop My Songs, multi-user (2026-12-18).
//
// The app is reachable from the internet (nginx lets everyone reach /songs/), so the app itself is
// the gate. Every route is in one of these groups (the full table is in deploy/README.md):
//   public          the page, /api/me, Spotify login, the access-request form and its status
//   any logged-in   their own library: req.store is the session's own database, never a client value
//   owner only      Ask (it spends his Claude limits), imports, the approval pages, People
//   agent / worker  loopback only, with a one-run or configured token, never through the proxy
//
// Sessions: random id in a signed HttpOnly SameSite=Lax cookie, only its SHA-256 stored (registry.js).
// CSRF: every POST/PUT/DELETE carries X-CSRF-Token (or a _csrf form field) = HMAC(secret, session id).
const express = require('express');
const path = require('path');
const crypto = require('crypto');
const querystring = require('querystring');
const schedule = require('node-schedule');
const moment = require('moment');
const database = require('./database');
const { openRegistry } = require('./registry');
const spotify = require('./spotify');
const jobs = require('./jobs');
const notify = require('./notify');
const importers = require('./importers');
const playlists = require('./playlists');
const agent = require('./agent');
const pages = require('./owner-pages');

const LOOPBACK = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];
const SPOTIFY_ID_RE = database.SPOTIFY_ID_RE;
// A name is typed into Spotify's dashboard by a browser agent, so it must not be able to carry a
// sentence: at most 4 words of letters (any script, with combining marks), ' and -, single spaces,
// no dots, no digits, 2 to 60 characters. Same rule in deploy/desktop/approval_worker.py NAME_RE.
const NAME_RE = /^\p{L}[\p{L}\p{M}'\-]*(?: \p{L}[\p{L}\p{M}'\-]*){0,3}$/u;
const EMAIL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._%+-]{0,62}[A-Za-z0-9_%+-])?@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.[A-Za-z]{2,24}$/;
const REPLAY_MS = 10 * 60 * 1000;

// Rate-limit key: an IPv4 address as is, an IPv6 address by its /64 (one home or one server
// usually owns a whole /64, so per-address limits would be free to get around).
function ipKey(ip) {
  let s = String(ip || 'unknown').replace(/%.*$/, '').replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '');
  if (!s.includes(':')) return s;
  const [head, tail = ''] = s.split('::');
  const h = head ? head.split(':') : [], t = tail ? tail.split(':') : [];
  const full = s.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  s = full.slice(0, 4).map(x => (parseInt(x || '0', 16) || 0).toString(16)).join(':');
  return `${s}::/64`;
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb) && String(a) === String(b);
}

function createApp({ registry } = {}) {
  const app = express();
  const owner = database.owner;
  owner.initializeDatabase();
  const reg = registry || openRegistry();
  const BASE_PATH = (process.env.BASE_PATH || '').replace(/\/+$/, '');
  const COOKIE_PATH = BASE_PATH || '/';
  const REDIRECT_URI = process.env.REDIRECT_URI;
  const background = new Set();            // promises of work started by a request (tests await them)
  const inBackground = (label, fn) => {
    const p = Promise.resolve().then(fn).catch(e => console.error(`${label}:`, e.message)).finally(() => background.delete(p));
    background.add(p);
  };
  app.locals.background = background;
  app.locals.registry = reg;

  let SECRET = process.env.SESSION_SECRET;
  if (!SECRET) {
    SECRET = owner.kvGet('session_secret');
    if (!SECRET) { SECRET = crypto.randomBytes(32).toString('base64url'); owner.kvSet('session_secret', SECRET); }
  }
  const hmac = v => crypto.createHmac('sha256', SECRET).update(v).digest('base64url');
  const sign = v => `${v}.${hmac(v)}`;
  const unsign = s => {
    if (typeof s !== 'string') return null;
    const i = s.lastIndexOf('.');
    if (i < 1) return null;
    const v = s.slice(0, i);
    return safeEqual(s.slice(i + 1), hmac(v)) ? v : null;
  };
  // A malformed cookie (bad %-escape) is ignored, never a 500.
  const decode = v => { try { return decodeURIComponent(v); } catch { return ''; } };
  const cookies = req => Object.fromEntries(String(req.headers.cookie || '').split(';').map(c => c.trim()).filter(Boolean)
    .map(c => { const i = c.indexOf('='); return i < 0 ? [c, ''] : [c.slice(0, i), decode(c.slice(i + 1))]; }));
  const cookieOpts = (req, maxAge) => ({ httpOnly: true, sameSite: 'lax', secure: req.secure || process.env.COOKIE_SECURE === '1', path: COOKIE_PATH, ...(maxAge ? { maxAge } : {}) });
  const csrfFor = id => hmac(`csrf:${id}`);

  // nginx reaches the app through an SSH tunnel from 127.0.0.1: only then are X-Forwarded-* believed.
  app.set('trust proxy', 'loopback');
  app.disable('x-powered-by');

  // Spotify only accepts a 127.0.0.1 callback, and the browser keeps drafts per address:
  // send anyone who opens the localhost address to the 127.0.0.1 one so there is a single address.
  app.use((req, res, next) => {
    if (req.hostname === 'localhost') return res.redirect(307, 'http://127.0.0.1:' + (process.env.PORT || 51912) + req.originalUrl);
    next();
  });

  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; media-src https:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'same-origin',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    });
    if (/^\/(api|owner|login|callback|logout)/.test(req.path)) res.set('Cache-Control', 'no-store');
    next();
  });

  app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html' }));
  app.use(express.json({ limit: '200kb' }));
  app.use(express.urlencoded({ extended: false, limit: '20kb' }));

  // Who is asking: req.session (owner | user | visitor) and, for owner/user, req.store = their library.
  app.use((req, res, next) => {
    const c = cookies(req);
    req.sid = unsign(c.ddms_sid);
    req.session = req.sid ? reg.getSession(req.sid) : null;
    if (!req.session) req.sid = null;
    req.anon = unsign(c.ddms_anon);
    req.csrf = csrfFor(req.sid || req.anon || '-');
    next();
  });

  // CSRF on every state change. Agent and worker calls are token-authenticated and loopback-only instead.
  app.use((req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    if (req.path.startsWith('/api/worker/') || req.path.startsWith('/api/agent/')) return next();
    const sent = req.get('x-csrf-token') || (req.body && req.body._csrf) || '';
    if (!(req.sid || req.anon) || !safeEqual(sent, req.csrf)) return res.status(403).json({ error: 'This page is out of date. Reload it and try again.' });
    next();
  });

  const wrap = fn => async (req, res, next) => {
    try { await fn(req, res, next); } catch (e) {
      console.error(`${req.method} ${req.path}:`, e.message);
      if (res.headersSent) return;
      const status = e.status || (e.response && e.response.status) || 500;
      res.status(status >= 400 && status < 600 ? status : 500).json({ error: status >= 500 && !e.status ? 'Something went wrong on the server.' : e.message });
    }
  };
  const isMember = s => s && (s.role === 'owner' || s.role === 'user');
  function storeOf(s) {
    if (s.role === 'owner') return owner;
    return database.forUser(s.spotify_id);
  }
  const needUser = (req, res, next) => {
    if (!isMember(req.session)) return res.status(401).json({ error: 'Log in with Spotify first.' });
    try { req.store = storeOf(req.session); } catch (e) { return res.status(403).json({ error: 'No library for this login.' }); }
    next();
  };
  const needOwner = (req, res, next) => {
    if (!req.session || req.session.role !== 'owner') return res.status(403).json({ error: req.path === '/api/playlists/prompt' ? 'Ask is switched off for guests for now.' : 'Only the owner can do this.' });
    req.store = owner;
    next();
  };
  // Relative app paths only: "/owner/requests/3". Never "//host", a scheme, or a backslash.
  const safeNext = n => (typeof n === 'string' && /^\/(?![/\\])[A-Za-z0-9/_\-.?=&%#]*$/.test(n) && !n.includes('\\') ? n : '/');
  const ownerPage = (req, res, next) => {
    if (req.session && req.session.role === 'owner') return next();
    res.redirect(BASE_PATH + '/owner-login?next=' + encodeURIComponent(safeNext(req.originalUrl)));
  };

  function startSession(req, res, fields) {
    if (req.sid) reg.deleteSession(req.sid);           // a new id at every login: no fixation
    const sid = reg.createSession(fields);
    res.cookie('ddms_sid', sign(sid), cookieOpts(req, (fields.days || 30) * 864e5));
    req.sid = sid;
    return sid;
  }

  // ---------- public ----------

  app.get('/api/me', (req, res) => {
    if (!req.sid && !req.anon) {
      req.anon = crypto.randomBytes(18).toString('base64url');
      res.cookie('ddms_anon', sign(req.anon), cookieOpts(req, 365 * 864e5));
      req.csrf = csrfFor(req.anon);
    }
    const s = req.session;
    let user = null;
    if (isMember(s)) {
      const u = s.spotify_id ? reg.getUser(s.spotify_id) : null;
      user = { role: s.role, name: (u && u.display_name) || (s.role === 'owner' ? 'Owner' : s.spotify_id), via: s.via,
        spotify_connected: spotify.hasLogin(storeOf(s)) };
    }
    res.json({ user, csrf: req.csrf, visitor: s && s.role === 'visitor' ? (s.prefill || {}) : null, slots: reg.slots(), ask_enabled: !!(s && s.role === 'owner') });
  });

  app.post('/logout', (req, res) => {
    if (req.sid) reg.deleteSession(req.sid);
    res.clearCookie('ddms_sid', cookieOpts(req));
    res.json({ ok: true });
  });

  // Owner's way in without Spotify: nginx puts this one path behind the website's GitHub login and
  // adds X-Songs-Owner. nginx must also strip any X-Songs-Owner a client sends.
  app.get('/owner-login', (req, res) => {
    const want = process.env.OWNER_PROXY_SECRET;
    const got = req.get('x-songs-owner');
    if (!want || !got || !safeEqual(got, want)) return res.status(403).type('text').send('Owner login is only available through the website login.');
    const ownerId = process.env.OWNER_SPOTIFY_ID || owner.kvGet('owner_spotify_id') || null;
    // One day: this session is not tied to the website's GitHub session, so it must not outlive it by much.
    startSession(req, res, { spotify_id: ownerId, role: 'owner', via: 'owner-header', days: 1 });
    res.redirect(BASE_PATH + safeNext(req.query.next));
  });

  app.get('/login', (req, res) => {
    const state = crypto.randomBytes(16).toString('base64url');
    const nonce = crypto.randomBytes(24).toString('base64url');   // binds this login to this browser
    // playlist-modify-private: only used when someone presses "Push to Spotify" on a saved playlist.
    const scope = 'user-library-read user-read-private user-read-email user-read-recently-played playlist-modify-private';
    const params = { response_type: 'code', client_id: spotify.CLIENT_ID(), scope, redirect_uri: REDIRECT_URI, state, show_dialog: true };
    let verifier = null;
    if (!spotify.HAS_SECRET()) {
      verifier = crypto.randomBytes(48).toString('base64url');
      params.code_challenge_method = 'S256';
      params.code_challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    }
    try { reg.saveOauthState(state, nonce, verifier); } catch (e) {
      return res.status(e.status || 503).type('text').send(e.status ? e.message : 'Login is not available right now. Try again later.');
    }
    res.cookie('ddms_oauth', sign(nonce), cookieOpts(req, 15 * 60e3));
    res.redirect(spotify.ACCOUNTS() + '/authorize?' + querystring.stringify(params));
  });

  async function ownerSpotifyId() {
    if (process.env.OWNER_SPOTIFY_ID) return process.env.OWNER_SPOTIFY_ID;
    const known = owner.kvGet('owner_spotify_id');
    if (known) return known;
    // The account that holds the existing data/songs.db login is his: ask Spotify whose it is.
    if (spotify.hasLogin(owner)) {
      const t = await spotify.accessToken(owner);
      if (t) {
        try {
          const me = (await spotify.get('/v1/me', t)).data;
          if (me && SPOTIFY_ID_RE.test(me.id || '')) { owner.kvSet('owner_spotify_id', me.id); return me.id; }
        } catch (e) { console.error('owner id from the stored login:', e.message); }
      }
    }
    return null;
  }
  const refused = e => e && e.response && [401, 403].includes(e.response.status);

  // One code exchange per state. Returns what the browser should get; never throws.
  async function exchange(req, row, code) {
    try {
      const tokens = await spotify.exchangeCode(code, REDIRECT_URI, row.verifier);
      let me;
      try { me = (await spotify.get('/v1/me', tokens.access_token)).data; } catch (e) {
        if (refused(e)) return { ok: true, kind: 'visitor', prefill: {} };   // not on his Spotify app's list yet
        throw e;
      }
      if (!me || !SPOTIFY_ID_RE.test(me.id || '')) return { ok: false, error: 'invalid_account' };
      const prefill = { name: String(me.display_name || '').slice(0, 60), email: String(me.email || '').slice(0, 120) };
      let ownerId = await ownerSpotifyId();
      if (!ownerId && req.session && req.session.role === 'owner') { owner.kvSet('owner_spotify_id', me.id); ownerId = me.id; }
      if (ownerId && me.id === ownerId) {
        if (!owner.kvGet('owner_spotify_id')) owner.kvSet('owner_spotify_id', me.id);
        spotify.storeLogin(owner, tokens);
        reg.upsertUser({ spotify_id: me.id, role: 'owner', display_name: me.display_name, email: me.email });
        inBackground('owner recently-played after login', () => jobs.pollRecent(owner));
        return { ok: true, kind: 'owner', spotify_id: me.id };
      }
      const known = reg.getUser(me.id);
      if (known && known.status === 'removed') return { ok: true, kind: 'visitor', prefill: { ...prefill, removed: true } };
      try { await spotify.get('/v1/me/tracks?limit=1', tokens.access_token); } catch (e) {
        if (refused(e)) return { ok: true, kind: 'visitor', prefill };
        throw e;
      }
      const store = database.forUser(me.id);
      spotify.storeLogin(store, tokens);              // the refresh token is kept here, server side, now
      reg.upsertUser({ spotify_id: me.id, role: 'user', display_name: me.display_name, email: me.email });
      inBackground(`first check for ${me.id}`, async () => {
        if (!store.getLatestSnapshot()) {
          try { const s = await jobs.checkLikes(store); reg.setUserCheck(me.id, true, `${s.totalTracks} liked songs`); } catch (e) { reg.setUserCheck(me.id, false, e.message); throw e; }
        }
        await jobs.pollRecent(store);
      });
      return { ok: true, kind: 'user', spotify_id: me.id };
    } catch (e) {
      console.error('Spotify login failed:', e.message, e.response ? JSON.stringify(e.response.data) : '');
      return { ok: false, error: 'invalid_token' };
    }
  }

  function grant(req, res, result) {
    if (result.kind === 'visitor') {
      startSession(req, res, { role: 'visitor', via: 'spotify', prefill: result.prefill, days: 1 });
      return res.redirect(BASE_PATH + '/#request');
    }
    startSession(req, res, { spotify_id: result.spotify_id, role: result.kind, via: 'spotify' });
    res.redirect(BASE_PATH + '/');
  }

  // The callback is idempotent: a reload or a duplicate request of the same /callback?code&state
  // gets the result of the first exchange (Spotify codes work once) and never an error page when
  // that browser's login worked.
  const inflight = new Map();
  app.get('/callback', wrap(async (req, res) => {
    const home = BASE_PATH + '/';
    const member = isMember(req.session);
    const bounce = err => res.redirect(member ? home : home + '#' + querystring.stringify({ error: err }));
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const row = reg.getOauthState(state);
    if (!row || !reg.nonceMatches(row, unsign(cookies(req).ddms_oauth))) return bounce('state_mismatch');   // not started in this browser
    if (inflight.has(state)) await inflight.get(state);
    const now = reg.getOauthState(state);
    if (now.used_at) {
      const result = JSON.parse(now.result || 'null');
      if (Date.now() - now.used_at > REPLAY_MS) return bounce('login_expired');
      if (result && result.ok) {
        if (member && (result.kind === 'visitor' || req.session.spotify_id === result.spotify_id)) return res.redirect(home);
        return grant(req, res, result);
      }
      return bounce((result && result.error) || 'invalid_token');
    }
    if (req.query.error) {
      reg.finishOauthState(state, { ok: false, error: 'access_denied' });
      return bounce(req.query.error === 'access_denied' ? 'access_denied' : 'spotify_error');
    }
    const p = exchange(req, row, String(req.query.code || '')).then(r => { reg.finishOauthState(state, r); return r; });
    inflight.set(state, p);
    let result;
    try { result = await p; } finally { inflight.delete(state); }
    if (!result.ok) return bounce(result.error);
    grant(req, res, result);
  }));

  // ---------- access requests (public) ----------

  function validRequest(body) {
    const name = String(body.name ?? '').normalize('NFC').trim().replace(/\s+/g, ' ');
    const email = String(body.email ?? '').trim();
    const note = String(body.note ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim();
    const errors = {};
    if (!NAME_RE.test(name) || name.length < 2 || name.length > 60) errors.name = 'Use your full name as on Spotify: at most 4 words of letters, with apostrophes or hyphens if needed. No dots or digits, 2 to 60 characters.';
    if (email.length > 120 || !EMAIL_RE.test(email) || email.includes('..')) errors.email = 'Use the one email address of your Spotify account, like name@example.com.';
    if (note.length > 300) errors.note = 'The note can be at most 300 characters.';
    return { name, email, note, errors };
  }

  app.post('/api/access-requests', wrap(async (req, res) => {
    if (isMember(req.session)) return res.status(409).json({ error: 'You are already in.' });
    const v = validRequest(req.body || {});
    if (Object.keys(v.errors).length) return res.status(400).json({ error: Object.values(v.errors)[0], fields: v.errors });
    const p = req.session && req.session.role === 'visitor' ? (req.session.prefill || {}) : {};
    const verified = !!(p.email && p.email.toLowerCase() === v.email.toLowerCase());
    const { request, token } = reg.createRequest({ name: v.name, email: v.email, note: v.note, ip: ipKey(req.ip),
      spotify_id: null, verified },{ perIpPerHour: Number(process.env.SONGS_REQUESTS_PER_IP_HOUR || 3), maxPending: Number(process.env.SONGS_MAX_PENDING || 20) });
    notify.requestCreated(request);
    res.status(201).json({ token, status: request.status });
  }));

  app.get('/api/access-requests/status', (req, res) => {
    const r = reg.requestByToken(req.get('x-request-token') || '');
    if (!r) return res.status(404).json({ error: 'No request is known for this browser.' });
    res.json({ status: r.status, name: r.name, created_at: r.created_at, updated_at: r.updated_at });
  });

  // ---------- owner: approval pages (Telegram link target) ----------

  const reqId = v => (/^\d{1,9}$/.test(String(v)) ? Number(v) : null);
  app.get('/owner/requests', ownerPage, (req, res) => res.type('html').send(pages.listPage(BASE_PATH, reg.listRequests(), { slots: reg.slots() })));
  app.get('/owner/requests/:id', ownerPage, (req, res) => {
    const r = reg.getRequest(reqId(req.params.id));
    if (!r) return res.status(404).type('html').send(pages.listPage(BASE_PATH, reg.listRequests(), { slots: reg.slots() }));
    // ?done= is a code, never text: a crafted link cannot put words on his page.
    res.type('html').send(pages.requestPage(BASE_PATH, r, { csrf: req.csrf, slots: reg.slots(), job: reg.lastJob(r.id), flash: DONE_WORDS[req.query.done] || '' }));
  });

  const ACTIONS = { approve: id => reg.approve(id), decline: id => reg.decline(id), retry: id => reg.retry(id), remove: id => reg.removeRequest(id) };
  const DONE_WORDS = { approve: 'Approved. The worker adds them on Spotify next.', decline: 'Declined.', retry: 'Queued again for the worker.',
    remove: 'Access removed here. The worker takes them off Spotify\'s list next; the place frees up when it reports done.',
    refused: 'Not done: the request changed since this page was loaded, or all places on Spotify\'s list are used. Its status is above.' };
  app.post('/owner/requests/:id/:action', (req, res) => {
    if (!req.session || req.session.role !== 'owner') return res.status(403).type('text').send('Owner only.');
    const id = reqId(req.params.id), act = ACTIONS[req.params.action];
    if (!id || !act) return res.status(404).type('text').send('No such action.');
    let code = req.params.action;
    try { act(id); } catch (e) { console.error(`owner ${code} #${id}: ${e.message}`); code = 'refused'; }
    res.redirect(303, `${BASE_PATH}/owner/requests/${id}?done=${code}`);
  });

  // ---------- owner: People (JSON for the app's People section) ----------

  app.get('/api/owner/people', needOwner, wrap((req, res) => {
    const users = reg.listUsers().map(u => {
      let songs = null;
      try { songs = (u.role === 'owner' ? owner : database.forUser(u.spotify_id)).songCount(); } catch { /* unreadable: shown as unknown */ }
      return { spotify_id: u.spotify_id, role: u.role, status: u.status, display_name: u.display_name, email: u.email, request_id: u.request_id,
        last_login_at: u.last_login_at, last_check_at: u.last_check_at, last_check_ok: u.last_check_ok, last_check_detail: u.last_check_detail, songs };
    });
    const requests = reg.listRequests().map(r => ({ id: r.id, name: r.name, email: r.email, note: r.note, status: r.status, detail: r.detail,
      created_at: r.created_at, updated_at: r.updated_at, job: (j => (j ? { kind: j.kind, status: j.status } : null))(reg.lastJob(r.id)) }));
    res.json({ slots: reg.slots(), users, requests });
  }));
  app.post('/api/owner/requests/:id/:action', needOwner, wrap((req, res) => {
    const id = reqId(req.params.id), act = ACTIONS[req.params.action];
    if (!id || !act) return res.status(404).json({ error: 'no such action' });
    res.json(act(id));
  }));
  app.post('/api/owner/users/:id/remove', needOwner, wrap((req, res) => {
    if (!SPOTIFY_ID_RE.test(req.params.id)) return res.status(404).json({ error: 'no such guest' });
    res.json(reg.removeUser(req.params.id));
  }));

  // ---------- worker (the Chrome worker that edits Spotify's User Management) ----------

  function workerOnly(req, res, next) {
    const want = process.env.SONGS_WORKER_TOKEN;
    const proxied = req.get('x-forwarded-for') || req.get('x-real-ip') || req.get('forwarded');
    const local = !proxied && LOOPBACK.includes(req.socket.remoteAddress);
    if (!want || !local || !safeEqual(req.get('x-worker-token') || '', want)) return res.status(403).json({ error: 'worker endpoints are loopback-only and need the worker token' });
    next();
  }
  app.get('/api/worker/next-approval', workerOnly, wrap((req, res) => {
    const job = reg.leaseNextJob();
    if (!job) return res.status(204).end();
    res.json(job);
  }));
  app.post('/api/worker/approval/:id', workerOnly, wrap((req, res) => {
    const id = reqId(req.params.id);
    if (!id) return res.status(404).json({ error: 'no such request' });
    const b = req.body || {};
    if (typeof b.ok !== 'boolean') return res.status(400).json({ error: 'body must be {"ok": true|false, "detail": "..."}' });
    const { kind, request } = reg.finishJob(id, b.ok, b.detail);
    notify.jobFinished(kind, request, b.ok);
    res.json({ id: request.id, kind, status: request.status });
  }));

  // ---------- any logged-in person: their own library ----------

  app.get('/api/liked-tracks', needUser, wrap(async (req, res) => {
    const store = req.store;
    if (req.query.snapshot_id) {
      const tracks = store.getTracksForSnapshot(Number(req.query.snapshot_id));
      return res.json({ items: tracks, total: tracks.length });
    }
    const token = await spotify.accessToken(store);
    if (!token) return res.status(401).json({ error: 'No Spotify login is stored for you: log in with Spotify again.' });
    const allTracks = await spotify.fetchAllLikedTracks(token);
    if (store.isMoreThan24HoursSinceLastSnapshot() || !store.wasSnapshotTakenToday()) store.saveSnapshot(allTracks);
    res.json({ items: allTracks, total: allTracks.length });
  }));

  app.get('/api/snapshots', needUser, wrap((req, res) => res.json(req.store.getAllSnapshots())));

  app.get('/api/library', needUser, wrap((req, res) => {
    const songs = req.store.getLibrary({ source: typeof req.query.source === 'string' ? req.query.source : undefined });
    res.json({ songs, total: songs.length, listening: req.store.listenStats() });
  }));

  app.get('/api/dropped', needUser, wrap((req, res) => res.json(req.store.getDroppedSongs())));
  // Removed section: since when the archive has been watching, what each check found, and every
  // song that is gone from the likes with the two checks the removal fell between.
  app.get('/api/removed', needUser, wrap((req, res) => res.json({ ...req.store.getRemovalReport(), spotify_login_stored: spotify.hasLogin(req.store) })));

  app.get('/api/songs/:id', needUser, wrap((req, res) => {
    const store = req.store;
    const song = store.getSong(req.params.id);
    if (!song) return res.status(404).json({ error: 'no such song' });
    const events = store.getListenEvents().filter(e => e.song_id === song.id);
    res.json({ song, notes: store.getNotes(song.id), playlists: store.getPlaylistsForSong(song.id), plays: events.map(e => ({ played_at: e.played_at, listened_s: e.listened_s, origin: e.origin })) });
  }));

  // mm:ss / m:ss / seconds / '' -> seconds or null
  function parsePos(v) {
    if (v === undefined || v === null || v === '') return null;
    if (typeof v === 'number') return Math.max(0, Math.round(v));
    const m = String(v).trim().match(/^(\d+):([0-5]?\d)$/);
    if (m) return Number(m[1]) * 60 + Number(m[2]);
    if (/^\d+$/.test(String(v).trim())) return Number(v);
    throw Object.assign(new Error(`track position "${v}" is not mm:ss`), { status: 400 });
  }
  const noteBody = b => String((b && b.body) || '').trim().slice(0, 10000);

  app.get('/api/songs/:id/notes', needUser, wrap((req, res) => res.json(req.store.getNotes(req.params.id))));

  app.post('/api/songs/:id/notes', needUser, wrap((req, res) => {
    if (!req.store.getSong(req.params.id)) return res.status(404).json({ error: 'no such song' });
    const body = noteBody(req.body);
    if (!body) return res.status(400).json({ error: 'note is empty' });
    res.json(req.store.addNote(req.params.id, body, parsePos(req.body.track_pos)));
  }));

  app.put('/api/notes/:id', needUser, wrap((req, res) => {
    const n = req.store.getNote(Number(req.params.id));
    if (!n) return res.status(404).json({ error: 'no such note' });
    const body = noteBody(req.body);
    if (!body) return res.status(400).json({ error: 'note is empty (notes are never deleted from here)' });
    res.json(req.store.updateNote(n.id, body, parsePos(req.body.track_pos)));
  }));

  app.get('/api/listening/summary', needUser, wrap((req, res) => {
    const s = req.store;
    res.json({
      stats: s.listenStats(),
      last_mpris_import: req.session.role === 'owner' ? JSON.parse(s.kvGet('last_mpris_import') || 'null') : null,
      last_recently_played_poll: JSON.parse(s.kvGet('last_recently_played_poll') || 'null'),
      spotify_login_stored: spotify.hasLogin(s),
    });
  }));

  app.get('/api/listening/recent', needUser, wrap((req, res) => res.json({ plays: req.store.getRecentPlays(Math.min(Number(req.query.limit) || 200, 1000)), stats: req.store.listenStats() })));

  app.get('/api/playlists', needUser, wrap((req, res) => res.json(req.store.listPlaylists())));
  app.get('/api/playlists/:id', needUser, wrap((req, res) => {
    const p = req.store.getPlaylist(Number(req.params.id));
    if (!p) return res.status(404).json({ error: 'no such playlist' });
    res.json(p);
  }));

  app.get('/api/clusters', needUser, wrap((req, res) => {
    const store = req.store;
    const { summary, clusters } = playlists.previewClusters(store);
    res.json({ summary, clusters: clusters.map(c => ({ ...c, songs: c.songs.map(s => { const x = store.getSong(s.song_id); return { ...s, title: x.title, artist: x.artist }; }) })) });
  }));

  // Groups are worked out without an LLM. Only the owner's are named by Claude (his limits).
  app.post('/api/playlists/auto', needUser, wrap(async (req, res) => {
    const useLlm = req.session.role === 'owner' && req.body.use_llm !== false;
    res.json(await playlists.generateAutoPlaylists({ useLlm }, req.store));
  }));

  // Only ever called by a button press. Uses the login stored for this person, never a token from the page.
  app.post('/api/playlists/:id/push-spotify', needUser, wrap(async (req, res) => {
    const store = req.store;
    const p = store.getPlaylist(Number(req.params.id));
    if (!p) return res.status(404).json({ error: 'no such playlist' });
    if (p.spotify_playlist_id) return res.json({ already: true, spotify_playlist_id: p.spotify_playlist_id });
    const token = await spotify.accessToken(store);
    if (!token) return res.status(401).json({ error: 'log in with Spotify first' });
    const uris = p.items.filter(s => s.source === 'spotify').map(s => `spotify:track:${s.source_id}`);
    if (!uris.length) return res.status(400).json({ error: 'no Spotify songs in this playlist' });
    const H = { headers: { Authorization: `Bearer ${token}` }, timeout: 20000 };
    const me = await spotify.get('/v1/me', token);
    if (!SPOTIFY_ID_RE.test(me.data.id || '')) return res.status(502).json({ error: 'unexpected Spotify account id' });
    const created = await spotify.axios.post(`${spotify.API()}/v1/users/${encodeURIComponent(me.data.id)}/playlists`,
      { name: p.name, description: (p.description || '').slice(0, 300), public: false }, H);
    for (let i = 0; i < uris.length; i += 100) {
      await spotify.axios.post(`${spotify.API()}/v1/playlists/${encodeURIComponent(created.data.id)}/tracks`, { uris: uris.slice(i, i + 100) }, H);
    }
    store.setPlaylistSpotifyId(p.id, created.data.id);
    res.json({ spotify_playlist_id: created.data.id, url: created.data.external_urls && created.data.external_urls.spotify, pushed: uris.length,
      skipped_non_spotify: p.items.length - uris.length });
  }));

  // ---------- owner only ----------

  function importLocalHistory() {
    if (process.env.IMPORT_MPRIS === '0') return { skipped: 'IMPORT_MPRIS=0' };
    const out = importers.importMprisHistory();
    owner.kvSet('last_mpris_import', JSON.stringify({ at: moment().format(), ...out }));
    return out;
  }
  app.locals.importLocalHistory = importLocalHistory;

  app.post('/api/import/local-history', needOwner, wrap((req, res) => res.json(importLocalHistory())));
  app.post('/api/import/recently-played', needOwner, wrap(async (req, res) => {
    if (!spotify.hasLogin(owner)) return res.json({ skipped: 'no refresh token: log in with Spotify once' });
    res.json(await jobs.pollRecent(owner));
  }));

  app.post('/api/playlists/prompt', needOwner, wrap(async (req, res) => {
    const prompt = String(req.body.prompt || '').trim();
    if (!prompt) return res.status(400).json({ error: 'type what you want to hear' });
    res.json(await playlists.promptPlaylist(prompt.slice(0, 4000), { maxSongs: Math.min(Number(req.body.max_songs) || 25, 100) }));
  }));

  // Spotify's recently-played, all pages: a diagnostic, his login only.
  app.get('/api/history-test', needOwner, wrap(async (req, res) => {
    const token = await spotify.accessToken(owner);
    if (!token) return res.status(401).json({ error: 'no stored Spotify login' });
    let all = [];
    let next = '/v1/me/player/recently-played?limit=50';
    while (next) {
      const r = await spotify.get(next, token);
      if (!r.data.items || !r.data.items.length) break;
      all = [...all, ...r.data.items];
      next = r.data.next;
    }
    const oldest = all.length ? all[all.length - 1].played_at : null;
    res.json({ total_items: all.length, oldest_played_at: oldest, oldest_human: oldest ? moment(oldest).format('YYYY-MM-DD HH:mm:ss') : null, items_sample: all.slice(0, 5) });
  }));

  // ---------- tools for the playlist agent (agent.js): his archive and his Spotify only ----------
  // Only from this machine and only with the one-run token agent.js hands to its own child process.
  function agentOnly(req, res, next) {
    // Requests that came through the website's proxy carry X-Forwarded-For: never agent calls.
    const local = !req.get('x-forwarded-for') && LOOPBACK.includes(req.socket.remoteAddress);
    if (!local || !agent.checkToken(req.get('x-agent-token') || '')) return res.status(403).json({ error: 'agent tools are only available to a running playlist agent' });
    next();
  }
  app.post('/api/agent/sql', agentOnly, wrap(async (req, res) => res.json(await owner.agentQuery(req.body.sql))));

  // What the agent may do on Spotify (its input can include hostile web text, so these rules are the guard):
  //   GET anything;
  //   POST /v1/me/playlists or /v1/users/<id>/playlists: create a playlist, always private; its id is
  //        remembered for this run;
  //   POST /v1/playlists/<id>/tracks|items: append songs to any playlist (never replaces);
  //   PUT  /v1/playlists/<id> and /v1/playlists/<id>/tracks|items: ONLY on a playlist this run created
  //        (rename, reorder, replace its own work; public forced off).
  // Never DELETE, never PUT on his existing playlists, never his liked songs, follows, playback or account.
  const CREATE = [/^\/v1\/me\/playlists$/, /^\/v1\/users\/[^/]+\/playlists$/];
  const ONE_PLAYLIST = /^\/v1\/playlists\/([A-Za-z0-9]+)(?:\/(tracks|items))?$/;
  app.post('/api/agent/spotify', agentOnly, wrap(async (req, res) => {
    const method = String(req.body.method || 'GET').toUpperCase();
    const p = String(req.body.path || '');
    const runToken = req.get('x-agent-token');
    if (!p.startsWith('/v1/') || p.includes('..') || /[\s#]/.test(p)) return res.status(400).json({ error: 'path must start with /v1/' });
    const bare = p.split('?')[0];
    let body = req.body.body && typeof req.body.body === 'object' ? { ...req.body.body } : {};
    const creating = method === 'POST' && CREATE.some(r => r.test(bare));
    const m = ONE_PLAYLIST.exec(bare);
    if (method !== 'GET') {
      const appendOnly = method === 'POST' && m && m[2];
      const ownRun = method === 'PUT' && m && agent.createdBy(runToken, m[1]);
      if (!creating && !appendOnly && !ownRun) {
        return res.status(403).json({ error: `refused: ${method} ${bare}. Allowed: create a private playlist, add songs to a playlist, and change only playlists created in this run. Liked songs can never be changed.` });
      }
      if (creating || (ownRun && !m[2])) body = { ...body, public: false };     // never public
    }
    if (!spotify.hasLogin(owner)) return res.status(409).json({ error: 'He has not logged in with Spotify in this app yet.' });
    const access_token = await spotify.accessToken(owner);
    if (!access_token) return res.status(409).json({ error: 'Spotify login expired: he needs to press Login with Spotify again.' });
    try {
      const r = await spotify.axios({ method, url: spotify.API() + p, data: method === 'GET' ? undefined : body,
        headers: { Authorization: `Bearer ${access_token}`, 'Content-Type': 'application/json' }, timeout: 20000 });
      if (creating && r.data && r.data.id) agent.noteCreated(runToken, r.data.id);
      if (method !== 'GET') console.log(`agent Spotify write: ${method} ${bare} -> ${r.status}`);
      res.status(r.status).json(r.data || {});
    } catch (e) {
      res.status((e.response && e.response.status) || 502).json({ error: e.message, spotify: e.response && e.response.data });
    }
  }));

  app.use('/api', (req, res) => res.status(404).json({ error: 'no such endpoint' }));

  // Last stop for any error (bad JSON body, a body too large, a bug): a short message, never a
  // stack trace or a file path. JSON for /api, plain text elsewhere.
  app.use((err, req, res, next) => {   // eslint-disable-line no-unused-vars
    const status = Number(err.status || err.statusCode) >= 400 && Number(err.status || err.statusCode) < 600 ? Number(err.status || err.statusCode) : 500;
    if (status >= 500) console.error(`${req.method} ${req.path}:`, err.message);
    const msg = err.type === 'entity.parse.failed' ? 'The request body is not valid JSON.'
      : err.type === 'entity.too.large' ? 'The request is too large.'
        : status >= 500 ? 'Something went wrong on the server.' : 'The request was not understood.';
    if (res.headersSent) return;
    if (req.path.startsWith('/api/')) res.status(status).json({ error: msg });
    else res.status(status).type('text').send(msg);
  });
  return app;
}

function start() {
  const PORT = process.env.PORT || 51912;
  const app = createApp();
  const reg = app.locals.registry;
  // Nightly check of liked songs and the 30-minute plays poll, for every stored login, one at a time.
  schedule.scheduleJob('0 0 * * *', () => jobs.nightly(reg).catch(e => console.error('nightly:', e.message)));
  schedule.scheduleJob('*/30 * * * *', async () => {
    try { app.locals.importLocalHistory(); } catch (e) { console.error('mpris import:', e.message); }   // owner only
    await jobs.recent(reg).catch(e => console.error('recently-played:', e.message));
  });
  try { console.log('local listening history import:', JSON.stringify(app.locals.importLocalHistory())); } catch (e) { console.error('mpris import:', e.message); }
  app.listen(PORT, process.env.HOST || '0.0.0.0', () => {
    console.log(`Server is running on http://${process.env.HOST || '0.0.0.0'}:${PORT}`);
  });
}

if (require.main === module) start();

module.exports = { createApp, start, ipKey };
