// Multi-user, sessions, access requests, approvals, worker, jobs.
// Run: npm test. Everything is local: in-memory databases, a mock Spotify on 127.0.0.1 (accounts + Web API),
// the fake LLM backend, no `claude`, no network. Each "browser" below is a cookie jar.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

Object.assign(process.env, {
  SONGS_DB: ':memory:', SONGS_REGISTRY_DB: ':memory:', LLM_BACKEND: 'fake', SONGS_AGENT: '0', IMPORT_MPRIS: '0',
  CLIENT_ID: 'test-client', REDIRECT_URI: 'http://127.0.0.1/callback', OWNER_SPOTIFY_ID: 'owner1',
  OWNER_PROXY_SECRET: 'owner-proxy-secret-for-tests', SONGS_WORKER_TOKEN: 'worker-token-for-tests',
  SESSION_SECRET: 'session-secret-for-tests', PUBLIC_URL: 'https://example.test/songs', SPOTIFY_USER_SLOTS: '50',
});
delete process.env.SONGS_NOTIFY_CMD;
delete process.env.BASE_PATH;

// ---------- mock Spotify ----------
const spotifyCalls = { exchanges: {}, refused: 0 };
const brokenUsers = new Set(['broken']);
function track(user, n) {
  const id = `${user}T${n}`;
  return { id, name: `Song ${n} of ${user}`, artists: [{ name: `Artist ${user}` }], album: { name: 'Album', images: [] }, external_urls: { spotify: `https://open.spotify.com/track/${id}` }, duration_ms: 180000 };
}
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', d => { body += d; });
  req.on('end', () => {
    const url = new URL(req.url, 'http://x');
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.method === 'POST' && url.pathname === '/api/token') {
      const f = new URLSearchParams(body);
      if (f.get('grant_type') === 'authorization_code') {
        const code = f.get('code');
        spotifyCalls.exchanges[code] = (spotifyCalls.exchanges[code] || 0) + 1;
        if (spotifyCalls.exchanges[code] > 1) return send(400, { error: 'invalid_grant' });     // codes work once
        if (!/^code-/.test(code) || !f.get('code_verifier')) return send(400, { error: 'invalid_request' });
        const user = code.slice(5).split('~')[0];
        return send(200, { access_token: `at-${user}`, refresh_token: `rt-${user}-1`, expires_in: 3600 });
      }
      const m = /^rt-(.+)-(\d+)$/.exec(f.get('refresh_token') || '');
      if (!m) return send(400, { error: 'invalid_grant' });
      return send(200, { access_token: `at-${m[1]}`, refresh_token: `rt-${m[1]}-${Number(m[2]) + 1}`, expires_in: 3600 });
    }
    const user = (req.headers.authorization || '').replace(/^Bearer at-/, '');
    if (!user) return send(401, { error: 'no token' });
    if (user === 'stranger') { spotifyCalls.refused++; return send(403, { error: { status: 403, message: 'User not registered in the Developer Dashboard' } }); }
    if (url.pathname === '/v1/me') return send(200, { id: user, display_name: `Person ${user}`, email: `${user}@example.com` });
    if (url.pathname === '/v1/me/tracks') {
      if (brokenUsers.has(user) && Number(url.searchParams.get('limit')) !== 1) return send(500, { error: 'boom' });
      const items = [1, 2, 3].map(n => ({ added_at: `2024-0${n}-01T00:00:00Z`, track: track(user, n) }));
      return send(200, { items: items.slice(0, Number(url.searchParams.get('limit')) || 50), total: items.length, next: null });
    }
    if (url.pathname === '/v1/me/player/recently-played') return send(200, { items: [{ played_at: '2026-12-01T10:00:00Z', track: track(user, 1) }] });
    send(404, { error: 'mock: no route' });
  });
});

let base, server, app, reg, database, jobs, notify;

test.before(async () => {
  await new Promise(r => mock.listen(0, '127.0.0.1', r));
  const m = `http://127.0.0.1:${mock.address().port}`;
  process.env.SPOTIFY_ACCOUNTS_BASE = m;
  process.env.SPOTIFY_API_BASE = m;
  database = require('../database');
  jobs = require('../jobs');
  notify = require('../notify');
  app = require('../server').createApp();
  reg = app.locals.registry;
  await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server.close(); mock.close(); });

// One code per login (Spotify codes are single-use); a replay of the same callback reuses it.
const codeFor = (user, state) => `code-${user}~${state.replace(/[^A-Za-z0-9]/g, '').slice(0, 8)}`;
const settle = () =>Promise.all([...app.locals.background]);

class Browser {
  constructor() { this.jar = new Map(); this.csrf = null; }
  clone() { const b = new Browser(); b.jar = new Map(this.jar); return b; }
  async req(method, p, { headers = {}, json, form } = {}) {
    const h = { ...headers };
    if (this.jar.size) h.cookie = [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ');
    let body;
    if (json !== undefined) { h['content-type'] = 'application/json'; body = JSON.stringify(json); }
    if (form) { h['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(form).toString(); }
    if (method !== 'GET' && this.csrf && !('x-csrf-token' in h) && !form) h['x-csrf-token'] = this.csrf;
    const r = await fetch(base + p, { method, headers: h, body, redirect: 'manual' });
    for (const c of r.headers.getSetCookie()) {
      const [kv] = c.split(';'); const i = kv.indexOf('=');
      const k = kv.slice(0, i), v = kv.slice(i + 1);
      if (!v || /Expires=Thu, 01 Jan 1970/i.test(c)) this.jar.delete(k); else this.jar.set(k, v);
    }
    return r;
  }
  async me() { const r = await this.req('GET', '/api/me'); const j = await r.json(); this.csrf = j.csrf; return j; }
  async json(method, p, opts) { const r = await this.req(method, p, opts); return { status: r.status, body: await r.json().catch(() => null) }; }
  async startLogin() {
    const r = await this.req('GET', '/login');
    assert.strictEqual(r.status, 302);
    const u = new URL(r.headers.get('location'));
    assert.strictEqual(u.searchParams.get('code_challenge_method'), 'S256');
    return u.searchParams.get('state');
  }
  callback(user, state) { return this.req('GET', `/callback?code=${codeFor(user, state)}&state=${encodeURIComponent(state)}`); }
  async login(user) {
    const state = await this.startLogin();
    const r = await this.callback(user, state);
    await settle();
    await this.me();
    return r;
  }
}

test('owner login by header: missing, wrong or unset secret refused; right secret gives an owner session; next= cannot leave the app', async () => {
  const b = new Browser();
  assert.strictEqual((await b.req('GET', '/owner-login')).status, 403);
  assert.strictEqual((await b.req('GET', '/owner-login', { headers: { 'x-songs-owner': 'wrong' } })).status, 403);
  assert.strictEqual((await b.req('GET', '/owner-login', { headers: { 'x-songs-owner': 'owner-proxy-secret-for-tests-and-more' } })).status, 403);
  const saved = process.env.OWNER_PROXY_SECRET;
  delete process.env.OWNER_PROXY_SECRET;
  assert.strictEqual((await b.req('GET', '/owner-login', { headers: { 'x-songs-owner': '' } })).status, 403, 'unset env: refused even with an empty header');
  process.env.OWNER_PROXY_SECRET = saved;
  assert.strictEqual((await b.me()).user, null);
  for (const evil of ['//evil.example/x', '/\\evil.example', 'https://evil.example/', '/owner/requests/1%0d%0aSet-Cookie:x']) {
    const r = await b.req('GET', `/owner-login?next=${encodeURIComponent(evil)}`, { headers: { 'x-songs-owner': saved } });
    assert.strictEqual(r.status, 302);
    assert.ok(['/', '/owner/requests/1%0d%0aSet-Cookie:x'].includes(r.headers.get('location')), `next ${evil} -> ${r.headers.get('location')}`);
    assert.ok(!/^\/\/|^https?:/.test(r.headers.get('location')));
  }
  const before = b.jar.get('ddms_sid');
  const r = await b.req('GET', '/owner-login?next=%2Fowner%2Frequests', { headers: { 'x-songs-owner': saved } });
  assert.strictEqual(r.headers.get('location'), '/owner/requests');
  assert.notStrictEqual(b.jar.get('ddms_sid'), before, 'a new session id at each login');
  const me = await b.me();
  assert.strictEqual(me.user.role, 'owner');
  assert.strictEqual(me.ask_enabled, true);
});

test('Spotify login stores the refresh token server side in the callback; the page never gets a token', async () => {
  const b = new Browser();
  const r = await b.login('ua');
  assert.strictEqual(r.headers.get('location'), '/');
  assert.ok(!/token/.test(r.headers.get('location')));
  assert.match(database.forUser('ua').kvGet('spotify_refresh_token'), /^rt-ua-\d+$/);
  const me = await b.me();
  assert.strictEqual(me.user.role, 'user');
  assert.strictEqual(me.ask_enabled, false);
  const lib = await b.json('GET', '/api/library');
  assert.strictEqual(lib.status, 200);
  assert.deepStrictEqual(lib.body.songs.map(s => s.id).sort(), ['spotify:uaT1', 'spotify:uaT2', 'spotify:uaT3'], 'first check ran for the new user');
});

test('a replayed or duplicated callback does not show an error and does not exchange the code twice', async () => {
  const b = new Browser();
  const state = await b.startLogin();
  const lost = b.clone();                                  // the first response never reaches the browser
  const first = await lost.callback('ub', state);
  assert.strictEqual(first.headers.get('location'), '/');
  const again = await b.callback('ub', state);             // the reload
  assert.strictEqual(again.headers.get('location'), '/', 'no #error on the replay');
  await settle();
  assert.strictEqual((await b.me()).user.role, 'user', 'the reloading browser is logged in');
  assert.strictEqual((await b.callback('ub', state)).headers.get('location'), '/', 'a third time, now with a session');
  assert.strictEqual(spotifyCalls.exchanges[codeFor('ub', state)], 1, 'the code went to Spotify once');
  // two at the same time
  const c = new Browser();
  const s2 = await c.startLogin();
  const [x, y] = await Promise.all([c.clone().callback('uc', s2), c.callback('uc', s2)]);
  assert.strictEqual(x.headers.get('location'), '/');
  assert.strictEqual(y.headers.get('location'), '/');
  assert.strictEqual(spotifyCalls.exchanges[codeFor('uc', s2)], 1);
  // another browser cannot use someone else's state
  const other = new Browser();
  const z = await other.callback('ub', state);
  assert.match(z.headers.get('location'), /#error=state_mismatch/);
  await settle();
});

test('user A cannot read or change user B\'s songs or notes', async () => {
  const a = new Browser(); await a.login('alice');
  const b = new Browser(); await b.login('bob');
  const note = await a.json('POST', '/api/songs/spotify%3AaliceT1/notes', { json: { body: 'alice private note', track_pos: '1:05' } });
  assert.strictEqual(note.status, 200);
  assert.strictEqual((await b.json('GET', '/api/songs/spotify%3AaliceT1')).status, 404);
  assert.strictEqual((await b.json('GET', '/api/songs/spotify%3AaliceT1/notes')).body.length, 0);
  assert.strictEqual((await b.json('POST', '/api/songs/spotify%3AaliceT1/notes', { json: { body: 'x' } })).status, 404);
  assert.strictEqual((await b.json('PUT', `/api/notes/${note.body.id}`, { json: { body: 'overwritten by bob' } })).status, 404);
  const bobLib = (await b.json('GET', '/api/library')).body.songs.map(s => s.id);
  assert.ok(bobLib.length && bobLib.every(id => id.startsWith('spotify:bob')), 'bob sees only his own songs');
  const lookFor = '?user=alice&spotify_id=alice&store=alice';
  assert.ok((await b.json('GET', `/api/library${lookFor}`)).body.songs.every(s => s.id.startsWith('spotify:bob')), 'no client-supplied user id is honoured');
  const aliceNotes = (await a.json('GET', '/api/songs/spotify%3AaliceT1')).body.notes;
  assert.deepStrictEqual(aliceNotes.map(n => n.body), ['alice private note']);
  assert.strictEqual(database.owner.getSong('spotify:aliceT1'), undefined, 'nothing landed in the owner database');
  // a request without the CSRF token is refused even with a valid session
  assert.strictEqual((await a.req('POST', '/api/songs/spotify%3AaliceT1/notes', { json: { body: 'y' }, headers: { 'x-csrf-token': 'nope' } })).status, 403);
});

test('a guest cannot call Ask, the agent tools, SQL, imports, worker or owner routes', async () => {
  const g = new Browser(); await g.login('guest1');
  const anon = new Browser(); await anon.me();
  for (const who of [g, anon]) {
    assert.strictEqual((await who.json('POST', '/api/playlists/prompt', { json: { prompt: 'anything' } })).status, who === g ? 403 : 403);
    assert.strictEqual((await who.json('POST', '/api/agent/sql', { json: { sql: 'SELECT * FROM songs' } })).status, 403);
    assert.strictEqual((await who.json('POST', '/api/agent/spotify', { json: { method: 'GET', path: '/v1/me' } })).status, 403);
    assert.strictEqual((await who.json('POST', '/api/import/local-history', { json: {} })).status, 403);
    assert.strictEqual((await who.json('POST', '/api/import/recently-played', { json: {} })).status, 403);
    assert.strictEqual((await who.json('GET', '/api/history-test')).status, 403);
    assert.strictEqual((await who.json('GET', '/api/worker/next-approval')).status, 403);
    assert.strictEqual((await who.json('POST', '/api/worker/approval/1', { json: { ok: true } })).status, 403);
    assert.strictEqual((await who.json('GET', '/api/owner/people')).status, 403);
    assert.strictEqual((await who.json('POST', '/api/owner/requests/1/approve', { json: {} })).status, 403);
    assert.strictEqual((await who.json('POST', '/api/owner/users/guest1/remove', { json: {} })).status, 403);
    const page = await who.req('GET', '/owner/requests/1');
    assert.strictEqual(page.status, 302);
    assert.match(page.headers.get('location'), /^\/owner-login\?next=%2Fowner%2Frequests%2F1$/);
    assert.strictEqual((await who.req('POST', '/owner/requests/1/approve', { form: { _csrf: who.csrf } })).status, 403);
  }
  assert.strictEqual((await anon.json('GET', '/api/library')).status, 401, 'no session, no library');
  // the auto groups work for a guest, without Claude
  const auto = await g.json('POST', '/api/playlists/auto', { json: {} });
  assert.strictEqual(auto.status, 200);
  assert.ok(!/claude|fake/.test(String(auto.body.named_by || '')), `named without the LLM: ${auto.body.named_by}`);
});

test('Spotify answering 403 (not on the allow-list) leads to the request form, not an error', async () => {
  const s = new Browser();
  const r = await s.login('stranger');
  assert.strictEqual(r.headers.get('location'), '/#request');
  const me = await s.me();
  assert.strictEqual(me.user, null);
  assert.ok(me.visitor, 'visitor state for the request form');
  assert.strictEqual((await s.json('GET', '/api/library')).status, 401);
  const made = await s.json('POST', '/api/access-requests', { json: { name: 'Stranger Danger', email: 'stranger@example.com', note: 'hi' }, headers: { 'x-forwarded-for': '10.0.0.9' } });
  assert.strictEqual(made.status, 201);
});

test('access requests: strict validation, rate limit per IP, pending cap, notification text cleaned', async () => {
  const v = new Browser(); await v.me();
  const ipH = ip => ({ 'x-forwarded-for': ip });
  for (const bad of [
    { name: '<script>alert(1)</script>', email: 'a@example.com' },
    { name: 'Robert"); DROP TABLE', email: 'a@example.com' },
    { name: 'A', email: 'a@example.com' },
    { name: 'Name 123', email: 'a@example.com' },
    { name: 'Good Name', email: 'not-an-email' },
    { name: 'Good Name', email: 'a@b.com, c@d.com' },
    { name: 'Good Name', email: 'a..b@example.com' },
    { name: 'Good Name', email: `${'a'.repeat(115)}@example.com` },
    { name: 'Good Name', email: 'a@example.com', note: 'x'.repeat(301) },
  ]) {
    const r = await v.json('POST', '/api/access-requests', { json: bad, headers: ipH('10.1.1.1') });
    assert.strictEqual(r.status, 400, JSON.stringify(bad));
    assert.ok(r.body.error.length > 10);
  }
  const ok = await v.json('POST', '/api/access-requests', { json: { name: 'Priyā Śarmā-O\'Neil', email: 'priya@example.com', note: '*bold* <b>x</b> [link](http://e.x)' }, headers: ipH('10.2.2.2') });
  assert.strictEqual(ok.status, 201, JSON.stringify(ok.body));
  const msg = notify.sent[notify.sent.length - 1];
  assert.match(msg, /Priyā Śarmā-O'Neil/);
  assert.match(msg, /https:\/\/example\.test\/songs\/owner\/requests\/\d+$/);
  assert.ok(!/[*<>[\]]/.test(msg.split('\n')[3]), `note line cleaned: ${msg.split('\n')[3]}`);
  // status by the token kept in the browser
  const st = await v.json('GET', '/api/access-requests/status', { headers: { 'x-request-token': ok.body.token } });
  assert.strictEqual(st.body.status, 'pending');
  assert.strictEqual((await v.json('GET', '/api/access-requests/status', { headers: { 'x-request-token': 'guess' } })).status, 404);
  // duplicate email
  assert.strictEqual((await v.json('POST', '/api/access-requests', { json: { name: 'Priya Again', email: 'PRIYA@example.com' }, headers: ipH('10.2.2.3') })).status, 409);
  // rate limit: 3 per IP per hour (the duplicate and the 400s above count only for their own IPs)
  const ip = ipH('10.3.3.3');
  for (let i = 0; i < 2; i++) assert.strictEqual((await v.json('POST', '/api/access-requests', { json: { name: `Rate Tester ${'abc'[i]}`, email: `rate${i}@example.com` }, headers: ip })).status, 201);
  assert.strictEqual((await v.json('POST', '/api/access-requests', { json: { name: 'Rate Tester Dup', email: 'rate0@example.com' }, headers: ip })).status, 409);
  const limited = await v.json('POST', '/api/access-requests', { json: { name: 'Rate Tester D', email: 'rate9@example.com' }, headers: ip });
  assert.strictEqual(limited.status, 429);
  // pending cap
  process.env.SONGS_MAX_PENDING = '2';
  assert.strictEqual((await v.json('POST', '/api/access-requests', { json: { name: 'Cap Tester', email: 'cap@example.com' }, headers: ipH('10.4.4.4') })).status, 503);
  delete process.env.SONGS_MAX_PENDING;
  // without the CSRF token
  assert.strictEqual((await v.req('POST', '/api/access-requests', { json: { name: 'No Token', email: 'nt@example.com' }, headers: { 'x-csrf-token': '' } })).status, 403);
});

async function ownerBrowser() {
  const o = new Browser();
  await o.req('GET', '/owner-login', { headers: { 'x-songs-owner': process.env.OWNER_PROXY_SECRET } });
  await o.me();
  return o;
}
async function newRequest(name, email, ip) {
  const v = new Browser(); await v.me();
  const r = await v.json('POST', '/api/access-requests', { json: { name, email }, headers: { 'x-forwarded-for': ip } });
  assert.strictEqual(r.status, 201, JSON.stringify(r.body));
  return { v, token: r.body.token, id: reg.requestByToken(r.body.token).id };
}

test('a GET never approves; Approve is a POST with the CSRF token; the owner page escapes what guests typed', async () => {
  const { id } = await newRequest('Mallory Evil', 'mallory@example.com', '10.5.5.5');
  reg.db.prepare('UPDATE access_requests SET note = ? WHERE id = ?').run('<img src=x onerror=alert(1)>', id);
  const o = await ownerBrowser();
  const page = await o.req('GET', `/owner/requests/${id}`);
  const html = await page.text();
  assert.strictEqual(page.status, 200);
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;') && !html.includes('<img src=x'), 'note escaped');
  for (const p of [`/owner/requests/${id}/approve`, `/owner/requests/${id}?approve=1`, `/api/owner/requests/${id}/approve`]) await o.req('GET', p);
  assert.strictEqual(reg.getRequest(id).status, 'pending', 'GETs changed nothing');
  assert.strictEqual((await o.req('POST', `/owner/requests/${id}/approve`, { form: { _csrf: 'forged' } })).status, 403);
  assert.strictEqual(reg.getRequest(id).status, 'pending');
  const csrf = /name="_csrf" value="([^"]+)"/.exec(html)[1];
  const done = await o.req('POST', `/owner/requests/${id}/approve`, { form: { _csrf: csrf } });
  assert.strictEqual(done.status, 303);
  assert.strictEqual(reg.getRequest(id).status, 'approved');
});

test('worker: loopback + token only, leases the oldest job, lease expires, ok -> active, fail -> failed, Try again requeues', async () => {
  const W = { 'x-worker-token': process.env.SONGS_WORKER_TOKEN };
  const w = new Browser();
  // drain anything earlier tests approved
  while ((await w.req('GET', '/api/worker/next-approval', { headers: W })).status === 200) { /* leased */ }
  const o = await ownerBrowser();
  const { id, v, token } = await newRequest('Worker Tester', 'worker@example.com', '10.6.6.6');
  assert.strictEqual((await o.json('POST', `/api/owner/requests/${id}/approve`, { json: {} })).body.status, 'approved');
  assert.strictEqual((await w.req('GET', '/api/worker/next-approval', { headers: { ...W, 'x-forwarded-for': '1.2.3.4' } })).status, 403, 'proxied: refused');
  assert.strictEqual((await w.req('GET', '/api/worker/next-approval', { headers: { 'x-worker-token': 'wrong' } })).status, 403);
  const job = await w.json('GET', '/api/worker/next-approval', { headers: W });
  assert.deepStrictEqual(job.body, { id, kind: 'add', name: 'Worker Tester', email: 'worker@example.com' });
  assert.strictEqual((await v.json('GET', '/api/access-requests/status', { headers: { 'x-request-token': token } })).body.status, 'adding');
  // a crashed worker: the lease runs out and the job comes back
  reg.db.prepare('UPDATE approval_jobs SET lease_until = 1 WHERE request_id = ?').run(id);
  const again = await w.json('GET', '/api/worker/next-approval', { headers: W });
  assert.strictEqual(again.body.id, id);
  const fail = await w.json('POST', `/api/worker/approval/${id}`, { headers: W, json: { ok: false, detail: 'Spotify form error' } });
  assert.strictEqual(fail.body.status, 'failed');
  assert.match(notify.sent[notify.sent.length - 1], /FAILED/);
  await o.json('POST', `/api/owner/requests/${id}/retry`, { json: {} });
  assert.strictEqual(reg.getRequest(id).status, 'approved');
  await w.json('GET', '/api/worker/next-approval', { headers: W });
  const ok = await w.json('POST', `/api/worker/approval/${id}`, { headers: W, json: { ok: true, detail: 'added' } });
  assert.strictEqual(ok.body.status, 'active');
  assert.match(notify.sent[notify.sent.length - 1], /is active/);
  // the CLI talks to the same endpoints (async: the server runs in this process)
  const cli = await new Promise(resolve => {
    const c = require('child_process').execFile(process.execPath, [path.join(__dirname, '..', 'bin', 'songs-approvals'), 'next'],
      { env: { ...process.env, SONGS_URL: base } }, (err, stdout, stderr) => resolve({ status: c.exitCode, out: stdout + stderr }));
  });
  assert.strictEqual(cli.status, 3, `no job -> exit 3: ${cli.out}`);
});

test('slots: no requests when the list is full, Approve refused when full, removal frees the place only when the worker is done', async () => {
  const W = { 'x-worker-token': process.env.SONGS_WORKER_TOKEN };
  const w = new Browser();
  while ((await w.req('GET', '/api/worker/next-approval', { headers: W })).status === 200) { /* drain */ }
  const used = reg.slots().used;
  process.env.SPOTIFY_USER_SLOTS = String(used + 1);
  const o = await ownerBrowser();
  const a = await newRequest('Slot Person A', 'slota@example.com', '10.7.7.1');
  const b = await newRequest('Slot Person B', 'slotb@example.com', '10.7.7.2');
  assert.strictEqual((await o.json('POST', `/api/owner/requests/${a.id}/approve`, { json: {} })).status, 200);
  assert.strictEqual(reg.slots().free, 0);
  const refused = await o.json('POST', `/api/owner/requests/${b.id}/approve`, { json: {} });
  assert.strictEqual(refused.status, 409);
  assert.match(refused.body.error, /places/);
  const v = new Browser(); const me = await v.me();
  assert.strictEqual(me.slots.free, 0, 'the public page can say it is full');
  assert.strictEqual((await v.json('POST', '/api/access-requests', { json: { name: 'Too Late', email: 'late@example.com' }, headers: { 'x-forwarded-for': '10.7.7.3' } })).status, 409);
  // A logs in (now on Spotify's list), then the owner removes A
  const job = await w.json('GET', '/api/worker/next-approval', { headers: W });
  await w.json('POST', `/api/worker/approval/${job.body.id}`, { headers: W, json: { ok: true } });
  const pa = new Browser(); await pa.login('slota');
  reg.db.prepare("UPDATE users SET email = 'slota@example.com' WHERE spotify_id = 'slota'").run();
  const rm = await o.json('POST', '/api/owner/users/slota/remove', { json: {} });
  assert.strictEqual(rm.body.status, 'removing');
  assert.strictEqual((await pa.json('GET', '/api/library')).status, 401, 'removed: their session stops at once');
  assert.strictEqual(reg.slots().free, 0, 'still counted until Spotify says it is done');
  const rj = await w.json('GET', '/api/worker/next-approval', { headers: W });
  assert.strictEqual(rj.body.kind, 'remove');
  await w.json('POST', `/api/worker/approval/${rj.body.id}`, { headers: W, json: { ok: true } });
  assert.strictEqual(reg.slots().free, 1);
  assert.ok(database.forUser('slota').songCount() > 0, 'their library is kept');
  const back = new Browser();
  assert.strictEqual((await back.login('slota')).headers.get('location'), '/#request', 'a removed person cannot log back in');
  process.env.SPOTIFY_USER_SLOTS = '50';
});

test('nightly and 30-minute jobs go over every login; one person failing does not stop the others', async () => {
  for (const u of ['ok1', 'broken', 'ok2']) await new Browser().login(u);
  const before = database.forUser('ok2').getAllSnapshots().length;
  const results = await jobs.nightly(reg);
  const by = Object.fromEntries(results.map(r => [r.id, r]));
  assert.strictEqual(by.broken.ok, false);
  assert.strictEqual(by.ok1.ok, true);
  assert.strictEqual(by.ok2.ok, true);
  assert.strictEqual(database.forUser('ok2').getAllSnapshots().length, before + 1);
  assert.strictEqual(reg.getUser('broken').last_check_ok, 0);
  assert.ok(!results.some(r => r.id === 'slota'), 'removed people are skipped');
  const recent = await jobs.recent(reg);
  assert.ok(recent.filter(r => r.ok).length >= 3);
});

test('the notifier runs the command without a shell, message as the last argument', async () => {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ddms-notify-')), 'argv.json');
  process.env.SONGS_NOTIFY_CMD = JSON.stringify([process.execPath, '-e', 'require("fs").writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(1)))', out]);
  await notify.requestCreated({ id: 7, name: 'A; rm -rf / $(x) `y`', email: 'e@example.com', note: '--flag "q"\nsecond line' });
  delete process.env.SONGS_NOTIFY_CMD;
  const argv = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.strictEqual(argv.length, 2, 'the output path, then exactly one message argument');
  assert.match(argv[1], /^Songs: new access request\n/);
  assert.match(argv[1], /Note: --flag "q" second line/);
  assert.ok(!argv[1].includes('`'));
});

test('security headers and cookie flags', async () => {
  const b = new Browser();
  const r = await b.req('GET', '/api/me');
  assert.match(r.headers.get('content-security-policy'), /script-src 'self'/);
  assert.strictEqual(r.headers.get('x-frame-options'), 'DENY');
  const set = r.headers.getSetCookie().join('\n');
  assert.match(set, /HttpOnly/);
  assert.match(set, /SameSite=Lax/);
  const https = await b.req('GET', '/login', { headers: { 'x-forwarded-proto': 'https' } });
  assert.match(https.headers.getSetCookie().join('\n'), /Secure/, 'Secure behind the https proxy');
});
