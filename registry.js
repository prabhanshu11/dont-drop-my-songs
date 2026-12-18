// Who may use the app, and the state around logins. One small SQLite file, separate from every
// library: $SONGS_REGISTRY_DB, default data/registry.db (tests: ':memory:').
// Kept out of the owner's songs.db on purpose: the Ask agent can run SELECTs on songs.db, and
// people's names and emails must not be readable there.
//
//   users            one row per Spotify account that has logged in (owner included)
//   access_requests  "Ask for access" form: pending | approved | adding | active | declined | failed
//                    | removing | removed
//   approval_jobs    work for the browser worker that edits the Spotify dashboard's User Management:
//                    kind add | remove, status queued | leased | done | failed, lease 10 minutes
//   sessions         cookie sessions (only a SHA-256 of the session id is stored)
//   oauth_states     one row per "Log in with Spotify" press: PKCE verifier, the browser it belongs to,
//                    and the result, so a replayed callback is answered without a second exchange
//   request_attempts rate limit of the access form by IP
const { DatabaseSync } = require('node:sqlite');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const nowIso = () => new Date().toISOString();
const SLOT_STATUSES = ['approved', 'adding', 'active', 'removing'];   // occupy a place on Spotify's list
const OPEN_STATUSES = ['pending', ...SLOT_STATUSES];                  // one open request per email
const LEASE_MS = 10 * 60 * 1000;

function openRegistry(p = process.env.SONGS_REGISTRY_DB || path.join(__dirname, 'data', 'registry.db')) {
  if (p !== ':memory:') fs.mkdirSync(path.dirname(p), { recursive: true });
  const db = new DatabaseSync(p);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS users (
      spotify_id TEXT PRIMARY KEY,
      role TEXT NOT NULL,                     -- 'owner' | 'user'
      status TEXT NOT NULL,                   -- 'active' | 'removed'
      display_name TEXT,
      email TEXT,
      request_id INTEGER,
      created_at TEXT NOT NULL,
      last_login_at TEXT,
      last_check_at TEXT,
      last_check_ok INTEGER,
      last_check_detail TEXT
    );
    CREATE TABLE IF NOT EXISTS access_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token_hash TEXT UNIQUE,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      note TEXT,
      status TEXT NOT NULL,
      spotify_id TEXT,
      ip TEXT,
      verified INTEGER NOT NULL DEFAULT 0,    -- 1: sent right after a Spotify login with this same email
      detail TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS approval_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      request_id INTEGER NOT NULL REFERENCES access_requests(id),
      kind TEXT NOT NULL,                     -- 'add' | 'remove'
      status TEXT NOT NULL,                   -- 'queued' | 'leased' | 'done' | 'failed' | 'cancelled'
      lease_until INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0,
      detail TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      sid_hash TEXT PRIMARY KEY,
      spotify_id TEXT,
      role TEXT NOT NULL,                     -- 'owner' | 'user' | 'visitor' (logged in, not on Spotify's list)
      via TEXT NOT NULL,                      -- 'spotify' | 'owner-header'
      prefill TEXT,                           -- visitor: what Spotify told us, for the request form
      created_at TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS oauth_states (
      state TEXT PRIMARY KEY,
      nonce_hash TEXT NOT NULL,
      verifier TEXT,
      created_at INTEGER NOT NULL,
      used_at INTEGER,
      result TEXT
    );
    CREATE TABLE IF NOT EXISTS request_attempts (ip TEXT NOT NULL, at INTEGER NOT NULL);
  `);
  // Columns added after the first version of this file (a registry.db made before keeps working).
  try { db.exec('ALTER TABLE access_requests ADD COLUMN verified INTEGER NOT NULL DEFAULT 0'); } catch { /* already there */ }

  const one = (sql, ...a) => db.prepare(sql).get(...a);
  const all = (sql, ...a) => db.prepare(sql).all(...a);
  const run = (sql, ...a) => db.prepare(sql).run(...a);
  const tx = fn => { db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };
  const fail = (status, message) => Object.assign(new Error(message), { status });

  // ---------- users ----------
  const getUser = id => one('SELECT * FROM users WHERE spotify_id = ?', id);
  function upsertUser({ spotify_id, role, display_name, email }) {
    const t = nowIso();
    run(`INSERT INTO users (spotify_id, role, status, display_name, email, created_at, last_login_at)
         VALUES (?, ?, 'active', ?, ?, ?, ?)
         ON CONFLICT(spotify_id) DO UPDATE SET role = excluded.role, display_name = excluded.display_name,
           email = excluded.email, last_login_at = excluded.last_login_at`,
    spotify_id, role, display_name ?? null, email ?? null, t, t);
    // Link the access request this person made (same Spotify email), so People shows one line.
    if (email) {
      const r = one(`SELECT id FROM access_requests WHERE lower(email) = lower(?) AND status IN ('approved','adding','active')
                     ORDER BY id DESC LIMIT 1`, email);
      if (r) {   // the newest open request is theirs (after a removal and a new approval, the new one)
        run('UPDATE users SET request_id = ? WHERE spotify_id = ?', r.id, spotify_id);
        run("UPDATE access_requests SET spotify_id = ?, status = 'active', updated_at = ? WHERE id = ?", spotify_id, t, r.id);
      }
    }
    return getUser(spotify_id);
  }
  const activeUsers = () => all("SELECT * FROM users WHERE status = 'active' AND role = 'user' ORDER BY created_at");
  const listUsers = () => all('SELECT * FROM users ORDER BY role DESC, created_at');
  function setUserCheck(id, ok, detail) {
    run('UPDATE users SET last_check_at = ?, last_check_ok = ?, last_check_detail = ? WHERE spotify_id = ?', nowIso(), ok ? 1 : 0, String(detail || '').slice(0, 300), id);
  }

  // ---------- slots on Spotify's allow-list ----------
  function slots() {
    const total = Math.max(0, Number(process.env.SPOTIFY_USER_SLOTS ?? 5) || 0);
    const viaRequests = one(`SELECT COUNT(*) AS n FROM access_requests WHERE status IN (${SLOT_STATUSES.map(() => '?').join(',')})`, ...SLOT_STATUSES).n;
    // People he added on the dashboard himself (no request) also take a place while they are active.
    const manual = one("SELECT COUNT(*) AS n FROM users WHERE role = 'user' AND status = 'active' AND request_id IS NULL").n;
    const used = viaRequests + manual;
    return { total, used, free: Math.max(0, total - used) };
  }

  // ---------- access requests ----------
  const getRequest = id => one('SELECT * FROM access_requests WHERE id = ?', Number(id));
  const requestByToken = token => (token ? one('SELECT * FROM access_requests WHERE token_hash = ?', sha(token)) : null);
  const listRequests = () => all('SELECT * FROM access_requests ORDER BY id DESC');

  // ip = the rate-limit key (an IPv4 address or an IPv6 /64, see server.js ipKey).
  // verified = sent by someone who just logged in with Spotify and Spotify gave this same email: such a
  // request replaces an unverified PENDING one for the email (someone else may have filed it to block them).
  function createRequest({ name, email, note, ip, spotify_id, verified = false }, { perIpPerHour = 3, maxPending = 20 } = {}) {
    // Every attempt counts toward the limit, also the refused ones (outside the transaction on purpose).
    run('DELETE FROM request_attempts WHERE at < ?', Date.now() - 3600e3);
    const tries = one('SELECT COUNT(*) AS n FROM request_attempts WHERE ip = ?', ip).n;
    if (tries >= perIpPerHour) throw fail(429, 'Too many requests from this network in the last hour. Try again later.');
    run('INSERT INTO request_attempts (ip, at) VALUES (?, ?)', ip, Date.now());
    return tx(() => {
      if (slots().free <= 0) throw fail(409, 'All places are taken right now, so no new requests are accepted.');
      const pending = one("SELECT COUNT(*) AS n FROM access_requests WHERE status = 'pending'").n;
      if (pending >= maxPending) throw fail(503, 'Too many requests are already waiting. Try again in a few days.');
      const dup = one(`SELECT id, status, verified FROM access_requests WHERE lower(email) = lower(?) AND status IN (${OPEN_STATUSES.map(() => '?').join(',')})`, email, ...OPEN_STATUSES);
      if (dup && verified && dup.status === 'pending' && !dup.verified) {
        setRequestStatus(dup.id, 'declined', 'Replaced by a request sent from that Spotify account itself.');
        run("UPDATE approval_jobs SET status = 'cancelled', updated_at = ? WHERE request_id = ? AND status = 'queued'", nowIso(), dup.id);
      } else if (dup) throw fail(409, 'A request for this email is already open.');
      const token = crypto.randomBytes(24).toString('base64url');
      const t = nowIso();
      const r = run(`INSERT INTO access_requests (token_hash, name, email, note, status, spotify_id, ip, verified, created_at, updated_at)
                     VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`, sha(token), name, email, note || null, spotify_id || null, ip, verified ? 1 : 0, t, t);
      return { request: getRequest(Number(r.lastInsertRowid)), token };
    });
  }

  function setRequestStatus(id, status, detail) {
    run('UPDATE access_requests SET status = ?, detail = COALESCE(?, detail), updated_at = ? WHERE id = ?', status, detail ?? null, nowIso(), Number(id));
    return getRequest(id);
  }
  function queueJob(requestId, kind) {
    const t = nowIso();
    run("UPDATE approval_jobs SET status = 'cancelled', updated_at = ? WHERE request_id = ? AND status IN ('queued','leased')", t, requestId);
    run("INSERT INTO approval_jobs (request_id, kind, status, created_at, updated_at) VALUES (?, ?, 'queued', ?, ?)", requestId, kind, t, t);
  }

  // Owner actions. Each checks the current status, so a double press or a stale page does nothing harmful.
  function approve(id) {
    return tx(() => {
      const r = getRequest(id);
      if (!r) throw fail(404, 'no such request');
      if (!['pending', 'declined'].includes(r.status)) throw fail(409, `This request is ${r.status}, so it cannot be approved now.`);
      if (slots().free <= 0) throw fail(409, `All ${slots().total} places on Spotify's list are used. Remove someone first.`);
      queueJob(r.id, 'add');
      // Someone whose access was removed earlier and is approved again may log in again.
      run("UPDATE users SET status = 'active' WHERE role = 'user' AND status = 'removed' AND lower(email) = lower(?)", r.email);
      return setRequestStatus(r.id, 'approved');
    });
  }
  function decline(id) {
    return tx(() => {
      const r = getRequest(id);
      if (!r) throw fail(404, 'no such request');
      if (!['pending', 'approved'].includes(r.status)) throw fail(409, `This request is ${r.status}, so it cannot be declined now.`);
      run("UPDATE approval_jobs SET status = 'cancelled', updated_at = ? WHERE request_id = ? AND status = 'queued'", nowIso(), r.id);
      return setRequestStatus(r.id, 'declined');
    });
  }
  function retry(id) {
    return tx(() => {
      const r = getRequest(id);
      if (!r) throw fail(404, 'no such request');
      if (r.status === 'failed') {
        if (slots().free <= 0) throw fail(409, `All ${slots().total} places on Spotify's list are used.`);
        queueJob(r.id, 'add');
        return setRequestStatus(r.id, 'approved', '');
      }
      const job = one("SELECT * FROM approval_jobs WHERE request_id = ? ORDER BY id DESC LIMIT 1", r.id);
      if (r.status === 'removing' && job && job.status === 'failed') { queueJob(r.id, 'remove'); return getRequest(r.id); }
      throw fail(409, `This request is ${r.status}; there is nothing to try again.`);
    });
  }
  // Remove access: the person stops at once in this app (status removed, sessions gone, jobs skip
  // them); the place on Spotify's list is freed only when the worker reports the removal done.
  // Their library file is never deleted.
  function removeUser(spotifyId) {
    return tx(() => {
      const u = getUser(spotifyId);
      if (!u || u.role !== 'user') throw fail(404, 'no such guest');
      if (u.status === 'removed') throw fail(409, 'Access is already removed.');
      let r = u.request_id ? getRequest(u.request_id) : null;
      if (!r) {   // added on the dashboard by hand: make a request row so the worker has name + email
        const t = nowIso();
        const ins = run(`INSERT INTO access_requests (name, email, note, status, spotify_id, created_at, updated_at)
                         VALUES (?, ?, 'added outside this app', 'active', ?, ?, ?)`, u.display_name || u.spotify_id, u.email || '', u.spotify_id, t, t);
        r = getRequest(Number(ins.lastInsertRowid));
        run('UPDATE users SET request_id = ? WHERE spotify_id = ?', r.id, u.spotify_id);
      }
      run("UPDATE users SET status = 'removed' WHERE spotify_id = ?", spotifyId);
      run('DELETE FROM sessions WHERE spotify_id = ?', spotifyId);
      queueJob(r.id, 'remove');
      return setRequestStatus(r.id, 'removing', '');
    });
  }

  // Remove access by REQUEST: for someone approved or added on Spotify who may never have logged in
  // (so has no line under "People with an archive"). Same remove job, by the request's email; the
  // place stays counted (status removing) until the worker reports it done. A person who did log in
  // with that email stops at once here too.
  const REMOVABLE = ['approved', 'active', 'failed'];
  function removeRequest(id) {
    return tx(() => {
      const r = getRequest(id);
      if (!r) throw fail(404, 'no such request');
      if (!REMOVABLE.includes(r.status)) throw fail(409, `This request is ${r.status}, so there is no access to remove now.`);
      for (const u of all("SELECT spotify_id FROM users WHERE role = 'user' AND status = 'active' AND (request_id = ? OR lower(email) = lower(?))", r.id, r.email)) {
        run("UPDATE users SET status = 'removed' WHERE spotify_id = ?", u.spotify_id);
        run('DELETE FROM sessions WHERE spotify_id = ?', u.spotify_id);
      }
      queueJob(r.id, 'remove');                       // cancels a still-queued add for it
      return setRequestStatus(r.id, 'removing', '');
    });
  }

  // ---------- worker jobs ----------
  function requeueExpired() {
    const t = Date.now();
    for (const j of all("SELECT * FROM approval_jobs WHERE status = 'leased' AND lease_until < ?", t)) {
      run("UPDATE approval_jobs SET status = 'queued', lease_until = NULL, updated_at = ? WHERE id = ?", nowIso(), j.id);
      if (j.kind === 'add') setRequestStatus(j.request_id, 'approved');
    }
  }
  function leaseNextJob() {
    return tx(() => {
      requeueExpired();
      const j = one("SELECT * FROM approval_jobs WHERE status = 'queued' ORDER BY id LIMIT 1");
      if (!j) return null;
      run("UPDATE approval_jobs SET status = 'leased', lease_until = ?, attempts = attempts + 1, updated_at = ? WHERE id = ?", Date.now() + LEASE_MS, nowIso(), j.id);
      if (j.kind === 'add') setRequestStatus(j.request_id, 'adding');
      const r = getRequest(j.request_id);
      return { id: r.id, kind: j.kind, name: r.name, email: r.email };
    });
  }
  function finishJob(requestId, ok, detail) {
    return tx(() => {
      const j = one("SELECT * FROM approval_jobs WHERE request_id = ? AND status = 'leased' ORDER BY id DESC LIMIT 1", Number(requestId));
      if (!j) throw fail(409, 'No job for this request is leased (it may have expired and been handed out again).');
      const d = String(detail || '').slice(0, 500);
      run('UPDATE approval_jobs SET status = ?, detail = ?, lease_until = NULL, updated_at = ? WHERE id = ?', ok ? 'done' : 'failed', d, nowIso(), j.id);
      let status;
      if (j.kind === 'add') status = ok ? 'active' : 'failed';
      else status = ok ? 'removed' : 'removing';            // a failed removal keeps the place counted
      return { kind: j.kind, request: setRequestStatus(j.request_id, status, d) };
    });
  }
  const lastJob = requestId => one('SELECT * FROM approval_jobs WHERE request_id = ? ORDER BY id DESC LIMIT 1', requestId);

  // ---------- sessions ----------
  function createSession({ spotify_id = null, role, via, prefill = null, days = 30 }) {
    const sid = crypto.randomBytes(32).toString('base64url');
    run('INSERT INTO sessions (sid_hash, spotify_id, role, via, prefill, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      sha(sid), spotify_id, role, via, prefill ? JSON.stringify(prefill) : null, nowIso(), Date.now() + days * 864e5);
    return sid;
  }
  function getSession(sid) {
    if (!sid) return null;
    const s = one('SELECT * FROM sessions WHERE sid_hash = ?', sha(sid));
    if (!s) return null;
    if (s.expires_at < Date.now()) { run('DELETE FROM sessions WHERE sid_hash = ?', s.sid_hash); return null; }
    if (s.role === 'user') {   // access removed after this session began
      const u = getUser(s.spotify_id);
      if (!u || u.status !== 'active') return null;
    }
    return { ...s, prefill: s.prefill ? JSON.parse(s.prefill) : null };
  }
  const deleteSession = sid => run('DELETE FROM sessions WHERE sid_hash = ?', sha(sid));

  // ---------- oauth states ----------
  // Every "Log in with Spotify" press writes a row: expired rows go on each insert, and above
  // SONGS_MAX_LOGIN_STATES (2000) live rows new logins are refused, so a flood cannot fill the disk.
  function saveOauthState(state, nonce, verifier) {
    run('DELETE FROM oauth_states WHERE created_at < ?', Date.now() - 30 * 60e3);
    const live = one('SELECT COUNT(*) AS n FROM oauth_states').n;
    if (live >= Number(process.env.SONGS_MAX_LOGIN_STATES || 2000)) throw fail(503, 'Too many logins are being started right now. Try again in half an hour.');
    run('INSERT INTO oauth_states (state, nonce_hash, verifier, created_at) VALUES (?, ?, ?, ?)', state, sha(nonce), verifier, Date.now());
  }
  const getOauthState = state => (state ? one('SELECT * FROM oauth_states WHERE state = ?', String(state)) : null);
  const nonceMatches = (row, nonce) => !!(row && nonce && crypto.timingSafeEqual(Buffer.from(row.nonce_hash), Buffer.from(sha(nonce))));
  function finishOauthState(state, result) {
    run('UPDATE oauth_states SET used_at = ?, verifier = NULL, result = ? WHERE state = ?', Date.now(), JSON.stringify(result), state);
  }

  return {
    db, getUser, upsertUser, activeUsers, listUsers, setUserCheck, slots,
    getRequest, requestByToken, listRequests, createRequest, setRequestStatus, approve, decline, retry, removeUser, removeRequest, REMOVABLE,
    leaseNextJob, finishJob, lastJob, requeueExpired,
    createSession, getSession, deleteSession,
    saveOauthState, getOauthState, nonceMatches, finishOauthState,
  };
}

module.exports = { openRegistry, SLOT_STATUSES, LEASE_MS };
