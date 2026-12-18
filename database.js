// Real SQLite store, using Node's built-in node:sqlite (Node >= 22.5).
// History: the original used better-sqlite3; it failed to build, and commit ab04164
// (2026-02-20) shipped a MOCK of this file, so nothing was ever saved. node:sqlite
// needs no native build, so the real store is back, with the same exported API
// plus: songs, listening events, notes, playlists.
//
// Multi-user (2026-12-18): this file is a FACTORY. createStore(path) returns one library
// (songs, checks, plays, notes, playlists, kv with that person's Spotify login) on its own
// connection. The module itself is the OWNER's store, so `require('./database').getLibrary()`
// still means his library and older code and tests keep working unchanged.
//   owner:        $SONGS_DB, default data/songs.db (never migrated, never deleted)
//   other people: forUser(spotifyId) -> $SONGS_USERS_DIR/<spotify_id>.db, default data/users/
//                 (with SONGS_DB=':memory:' and no SONGS_USERS_DIR, each person gets an in-memory DB: tests)
// Server routes never use the module-level owner functions for a request: they use req.store.
const { DatabaseSync } = require('node:sqlite');
const { execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const moment = require('moment');

const SPOTIFY_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const ownerPath = () => process.env.SONGS_DB || path.join(__dirname, 'data', 'songs.db');

function createStore(storePath) {
  let db = null;
  let dbPath = storePath || null;          // null = resolve the owner path when first opened

  function open(p) {
    dbPath = p || dbPath || ownerPath();
    if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    return db;
  }

  function conn() {
    if (!db) open();
    return db;
  }

  function tx(fn) {
    const d = conn();
    d.exec('BEGIN');
    try {
      const r = fn();
      d.exec('COMMIT');
      return r;
    } catch (e) {
      d.exec('ROLLBACK');
      throw e;
    }
  }

  function initializeDatabase(p) {
    if (p || !db) open(p);
    db.exec(`
      -- One row per song we have ever seen, from any source. Never deleted:
      -- that is the point of the app ("don't drop my songs").
      CREATE TABLE IF NOT EXISTS songs (
        id TEXT PRIMARY KEY,              -- 'spotify:<track id>' or 'youtube:<video id>'
        source TEXT NOT NULL,             -- 'spotify' | 'youtube'
        source_id TEXT NOT NULL,
        title TEXT NOT NULL,
        artist TEXT,
        album TEXT,
        album_image TEXT,
        url TEXT,
        duration_s REAL,
        preview_url TEXT,
        liked_added_at TEXT,              -- when he liked it (Spotify saved tracks)
        in_liked INTEGER DEFAULT 0,       -- 1 if in the latest liked-tracks snapshot
        first_seen TEXT NOT NULL,
        last_seen TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        date TEXT NOT NULL,
        total_tracks INTEGER NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );

      -- The old schema had tracks.id as PRIMARY KEY, so a second snapshot of the same
      -- song would have failed. Membership now lives in its own table.
      CREATE TABLE IF NOT EXISTS snapshot_tracks (
        snapshot_id INTEGER NOT NULL REFERENCES snapshots(id),
        song_id TEXT NOT NULL REFERENCES songs(id),
        added_at TEXT,
        PRIMARY KEY (snapshot_id, song_id)
      );

      -- One row per time he played a song. origin_key makes every importer idempotent.
      CREATE TABLE IF NOT EXISTS listen_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        song_id TEXT NOT NULL REFERENCES songs(id),
        played_at TEXT NOT NULL,          -- ISO-8601 with offset, start of the play
        ended_at TEXT,
        listened_s REAL,                  -- how far into the track he got, if known
        origin TEXT NOT NULL,             -- 'spotify-recently-played' | 'mpris-history'
        origin_key TEXT NOT NULL UNIQUE
      );
      CREATE INDEX IF NOT EXISTS listen_events_played ON listen_events(played_at);
      CREATE INDEX IF NOT EXISTS listen_events_song ON listen_events(song_id);

      -- Notes on songs. track_pos_s = optional position in the track (mm:ss in the UI);
      -- created_at = when he wrote it (always set), updated_at on edit.
      CREATE TABLE IF NOT EXISTS notes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        song_id TEXT NOT NULL REFERENCES songs(id),
        body TEXT NOT NULL,
        track_pos_s INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT
      );
      CREATE INDEX IF NOT EXISTS notes_song ON notes(song_id);

      CREATE TABLE IF NOT EXISTS playlists (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,               -- 'prompt' | 'auto'
        name TEXT NOT NULL,
        description TEXT,
        prompt TEXT,                      -- his prompt (kind = prompt)
        cluster_key TEXT,                 -- deterministic cluster id (kind = auto)
        criteria TEXT,                    -- JSON: how the cluster was formed
        model TEXT,                       -- LLM backend/model that named or picked it
        spotify_playlist_id TEXT,         -- set only after he presses "Push to Spotify"
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS playlist_items (
        playlist_id INTEGER NOT NULL REFERENCES playlists(id),
        song_id TEXT NOT NULL REFERENCES songs(id),
        position INTEGER NOT NULL,
        reason TEXT,
        PRIMARY KEY (playlist_id, song_id)
      );

      -- Every LLM prompt and response, kept (Programs data-capture rule).
      CREATE TABLE IF NOT EXISTS llm_calls (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        purpose TEXT NOT NULL,
        backend TEXT NOT NULL,
        model TEXT,
        prompt TEXT NOT NULL,
        response TEXT,
        cost_usd REAL,
        ok INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS kv (
        k TEXT PRIMARY KEY,
        v TEXT
      );
    `);
    // One row per song with the date facts worked out, for the playlist agent's read-only SQL.
    conn().exec(`
      DROP VIEW IF EXISTS library_facts;
      CREATE VIEW library_facts AS
      SELECT s.id, s.title, s.artist, s.album, s.source, s.url, s.duration_s,
             s.liked_added_at AS liked_at,
             ROUND((julianday('now') - julianday(s.liked_added_at)) / 365.25, 2) AS years_in_library,
             s.in_liked AS still_liked_on_spotify,
             (SELECT COUNT(*) FROM listen_events e WHERE e.song_id = s.id) AS plays,
             (SELECT MAX(played_at) FROM listen_events e WHERE e.song_id = s.id) AS last_played,
             CAST(julianday('now') - julianday((SELECT MAX(played_at) FROM listen_events e WHERE e.song_id = s.id)) AS INTEGER) AS days_since_last_play,
             (SELECT COUNT(*) FROM notes n WHERE n.song_id = s.id) AS notes
      FROM songs s;
    `);
  }

  const now = () => moment().format();

  // Read-only SQL for the playlist agent: SELECT/WITH only, never the kv table (it holds the Spotify login).
  // Runs in a child process (agent-sql.js) with a row limit and a deadline; the child is killed when
  // the deadline passes, so no query can block or crash the server. Returns a Promise.
  function agentQuery(sql, limit = 300) {
    const q = String(sql || '').trim().replace(/;+\s*$/, '');
    const bad = m => Promise.reject(Object.assign(new Error(m), { status: 400 }));
    if (!/^(select|with)\b/i.test(q)) return bad('Only SELECT / WITH queries are allowed.');
    if (/\bkv\b/i.test(q) || q.includes(';')) return bad('That table is not available, and only one statement is allowed.');
    const ms = Number(process.env.SONGS_AGENT_SQL_TIMEOUT_MS || 10000);
    return new Promise((resolve, reject) => {
      const child = execFile(process.execPath, ['--disable-warning=ExperimentalWarning', '--max-old-space-size=256',
        path.join(__dirname, 'agent-sql.js'), dbPath || ownerPath(), String(limit)],
      { timeout: ms, killSignal: 'SIGKILL', maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => {
        let out = null;
        try { out = JSON.parse(stdout); } catch { /* killed or crashed */ }
        if (out && !out.error && !err) return resolve(out);
        if (err && err.killed) return reject(Object.assign(new Error(`The query ran longer than ${Math.round(ms / 1000)} seconds and was stopped. Narrow it (filter, aggregate, no unbounded recursion).`), { status: 400 }));
        reject(Object.assign(new Error((out && out.error) || 'The query failed.'), { status: 400 }));
      });
      child.stdin.end(q);
    });
  }

  // ---------- songs ----------

  function upsertSong(s) {
    const t = now();
    conn().prepare(`
      INSERT INTO songs (id, source, source_id, title, artist, album, album_image, url, duration_s,
                         preview_url, liked_added_at, first_seen, last_seen)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        artist = COALESCE(excluded.artist, songs.artist),
        album = COALESCE(excluded.album, songs.album),
        album_image = COALESCE(excluded.album_image, songs.album_image),
        url = COALESCE(excluded.url, songs.url),
        duration_s = COALESCE(excluded.duration_s, songs.duration_s),
        preview_url = COALESCE(excluded.preview_url, songs.preview_url),
        liked_added_at = COALESCE(excluded.liked_added_at, songs.liked_added_at),
        last_seen = excluded.last_seen
    `).run(s.id, s.source, s.source_id, s.title, s.artist ?? null, s.album ?? null,
      s.album_image ?? null, s.url ?? null, s.duration_s ?? null, s.preview_url ?? null,
      s.liked_added_at ?? null, s.first_seen || t, t);
    return s.id;
  }

  function getSong(id) {
    return conn().prepare('SELECT * FROM songs WHERE id = ?').get(id);
  }

  // Library = every song we know, with listening stats and note counts.
  function getLibrary({ source } = {}) {
    const where = source ? 'WHERE s.source = ?' : '';
    const args = source ? [source] : [];
    return conn().prepare(`
      SELECT s.*,
        (SELECT COUNT(*) FROM listen_events e WHERE e.song_id = s.id) AS plays,
        (SELECT MAX(played_at) FROM listen_events e WHERE e.song_id = s.id) AS last_played,
        (SELECT COUNT(*) FROM notes n WHERE n.song_id = s.id) AS note_count
      FROM songs s ${where}
      ORDER BY COALESCE(last_played, liked_added_at, first_seen) DESC
    `).all(...args);
  }

  function songCount() {
    return conn().prepare('SELECT COUNT(*) AS n FROM songs').get().n;
  }

  // ---------- snapshots (the original feature, now persisted for real) ----------

  function saveSnapshot(tracks) {
    const date = moment().format('YYYY-MM-DD');
    return tx(() => {
      const r = conn().prepare('INSERT INTO snapshots (date, total_tracks, created_at) VALUES (?, ?, ?)')
        .run(date, tracks.length, now());
      const snapshotId = Number(r.lastInsertRowid);
      const ins = conn().prepare('INSERT OR IGNORE INTO snapshot_tracks (snapshot_id, song_id, added_at) VALUES (?, ?, ?)');
      conn().exec('UPDATE songs SET in_liked = 0 WHERE source = \'spotify\'');
      for (const item of tracks) {
        if (!item.track || !item.track.id) continue;
        const song = songFromSpotifyTrack(item.track, item.added_at);
        upsertSong(song);
        conn().prepare('UPDATE songs SET in_liked = 1 WHERE id = ?').run(song.id);
        ins.run(snapshotId, song.id, item.added_at || null);
      }
      return { snapshotId, date, totalTracks: tracks.length };
    });
  }

  function getAllSnapshots() {
    return conn().prepare('SELECT id, date, total_tracks, created_at FROM snapshots ORDER BY id DESC').all();
  }

  // Shape kept compatible with what public/app.js already renders for snapshots.
  function getTracksForSnapshot(snapshotId) {
    return conn().prepare(`
      SELECT s.source_id AS id, ? AS snapshot_id, s.title AS name, s.artist, s.album, s.album_image,
             st.added_at, s.url AS spotify_url, s.preview_url
      FROM snapshot_tracks st JOIN songs s ON s.id = st.song_id
      WHERE st.snapshot_id = ? ORDER BY st.added_at DESC
    `).all(snapshotId, snapshotId);
  }

  function getLatestSnapshot() {
    return conn().prepare('SELECT id, date, total_tracks, created_at FROM snapshots ORDER BY id DESC LIMIT 1').get();
  }

  function wasSnapshotTakenToday() {
    const r = conn().prepare('SELECT COUNT(*) AS c FROM snapshots WHERE date = ?').get(moment().format('YYYY-MM-DD'));
    return r.c > 0;
  }

  function isMoreThan24HoursSinceLastSnapshot() {
    const s = getLatestSnapshot();
    if (!s) return true;
    return moment().diff(moment(s.created_at), 'hours') >= 24;
  }

  // Songs that were in some snapshot but are not in the latest one = dropped from Spotify.
  function getDroppedSongs() {
    const latest = getLatestSnapshot();
    if (!latest) return [];
    return conn().prepare(`
      SELECT DISTINCT s.* FROM snapshot_tracks st JOIN songs s ON s.id = st.song_id
      WHERE st.snapshot_id <> ? AND st.song_id NOT IN (SELECT song_id FROM snapshot_tracks WHERE snapshot_id = ?)
    `).all(latest.id, latest.id);
  }

  // The Removed section. "When noticed" needs no extra column: snapshot_tracks already says which
  // checks contained a song. A removed song was last present in check L and first missing in the
  // check right after L, so the removal happened between those two. If the song is liked again it is
  // in the latest check and simply stops being listed.
  function getRemovalReport({ checksShown = 30 } = {}) {
    const c = conn();
    const first = c.prepare('SELECT id, date, total_tracks, created_at FROM snapshots ORDER BY id ASC LIMIT 1').get();
    const latest = getLatestSnapshot();
    const count = c.prepare('SELECT COUNT(*) AS n FROM snapshots').get().n;
    if (!latest) return { watch: { checks: 0, since: null, last_check: null, guarding: 0 }, removed: [], checks: [] };
    const next = c.prepare('SELECT id, created_at, total_tracks FROM snapshots WHERE id > ? ORDER BY id ASC LIMIT 1');
    const at = c.prepare('SELECT id, created_at, total_tracks FROM snapshots WHERE id = ?');
    const rows = c.prepare(`
      SELECT s.*, MAX(st.snapshot_id) AS last_in_id, MIN(st.snapshot_id) AS first_in_id, COUNT(*) AS checks_present,
        (SELECT COUNT(*) FROM listen_events e WHERE e.song_id = s.id) AS plays,
        (SELECT MAX(played_at) FROM listen_events e WHERE e.song_id = s.id) AS last_played,
        (SELECT COUNT(*) FROM notes n WHERE n.song_id = s.id) AS note_count
      FROM snapshot_tracks st JOIN songs s ON s.id = st.song_id
      WHERE st.song_id NOT IN (SELECT song_id FROM snapshot_tracks WHERE snapshot_id = ?)
      GROUP BY s.id
    `).all(latest.id);
    const removed = rows.map(r => {
      const lastIn = at.get(r.last_in_id), gone = next.get(r.last_in_id);
      return {
        ...r,
        last_present_at: lastIn.created_at,          // the last check that still had it
        noticed_at: gone.created_at,                 // the first check without it
        noticed_check_id: gone.id,
        notes: getNotes(r.id).map(n => ({ body: n.body, track_pos_s: n.track_pos_s, created_at: n.created_at })),
      };
    }).sort((a, b) => b.noticed_check_id - a.noticed_check_id || String(a.title).localeCompare(String(b.title)));
    // Recent checks with what each one found, so a broken (short) check is visible as such.
    const recent = c.prepare('SELECT id, date, total_tracks, created_at FROM snapshots ORDER BY id DESC LIMIT ?').all(checksShown);
    const gained = c.prepare('SELECT COUNT(*) AS n FROM snapshot_tracks a WHERE a.snapshot_id = ? AND a.song_id NOT IN (SELECT song_id FROM snapshot_tracks WHERE snapshot_id = ?)');
    const prev = c.prepare('SELECT id FROM snapshots WHERE id < ? ORDER BY id DESC LIMIT 1');
    const checks = recent.map(s => {
      const p = prev.get(s.id);
      return { ...s, first: !p, added: p ? gained.get(s.id, p.id).n : null, missing: p ? gained.get(p.id, s.id).n : null };
    });
    return {
      watch: { checks: count, since: first.created_at, last_check: latest.created_at, guarding: latest.total_tracks },
      removed, checks,
    };
  }

  // ---------- listening events ----------

  function addListenEvent(e) {
    const r = conn().prepare(`
      INSERT OR IGNORE INTO listen_events (song_id, played_at, ended_at, listened_s, origin, origin_key)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(e.song_id, e.played_at, e.ended_at ?? null, e.listened_s ?? null, e.origin, e.origin_key);
    return r.changes > 0;
  }

  function getListenEvents({ since } = {}) {
    const where = since ? 'WHERE e.played_at >= ?' : '';
    return conn().prepare(`
      SELECT e.*, s.title, s.artist, s.source FROM listen_events e JOIN songs s ON s.id = e.song_id
      ${where} ORDER BY e.played_at
    `).all(...(since ? [since] : []));
  }

  function listenStats() {
    return conn().prepare(`
      SELECT COUNT(*) AS events, COUNT(DISTINCT song_id) AS songs, MIN(played_at) AS first, MAX(played_at) AS last,
             COUNT(DISTINCT substr(played_at, 1, 10)) AS days
      FROM listen_events
    `).get();
  }

  // ---------- notes ----------

  function addNote(songId, body, trackPosS) {
    const r = conn().prepare('INSERT INTO notes (song_id, body, track_pos_s, created_at) VALUES (?, ?, ?, ?)')
      .run(songId, body, trackPosS ?? null, now());
    return getNote(Number(r.lastInsertRowid));
  }

  function getNote(id) {
    return conn().prepare('SELECT * FROM notes WHERE id = ?').get(id);
  }

  function updateNote(id, body, trackPosS) {
    conn().prepare('UPDATE notes SET body = ?, track_pos_s = ?, updated_at = ? WHERE id = ?')
      .run(body, trackPosS ?? null, now(), id);
    return getNote(id);
  }

  function getNotes(songId) {
    return conn().prepare('SELECT * FROM notes WHERE song_id = ? ORDER BY COALESCE(track_pos_s, 1e9), created_at').all(songId);
  }

  function getAllNotesBySong() {
    const out = {};
    for (const n of conn().prepare('SELECT * FROM notes ORDER BY song_id, COALESCE(track_pos_s, 1e9), created_at').all()) {
      (out[n.song_id] = out[n.song_id] || []).push(n);
    }
    return out;
  }

  // ---------- playlists ----------

  function savePlaylist(p, items) {
    return tx(() => {
      const r = conn().prepare(`
        INSERT INTO playlists (kind, name, description, prompt, cluster_key, criteria, model, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(p.kind, p.name, p.description ?? null, p.prompt ?? null, p.cluster_key ?? null,
        p.criteria ? JSON.stringify(p.criteria) : null, p.model ?? null, now());
      const id = Number(r.lastInsertRowid);
      const ins = conn().prepare('INSERT OR IGNORE INTO playlist_items (playlist_id, song_id, position, reason) VALUES (?, ?, ?, ?)');
      items.forEach((it, i) => ins.run(id, it.song_id, i, it.reason ?? null));
      return getPlaylist(id);
    });
  }

  function getPlaylist(id) {
    const p = conn().prepare('SELECT * FROM playlists WHERE id = ?').get(id);
    if (!p) return null;
    p.criteria = p.criteria ? JSON.parse(p.criteria) : null;
    p.items = conn().prepare(`
      SELECT pi.position, pi.reason, s.* FROM playlist_items pi JOIN songs s ON s.id = pi.song_id
      WHERE pi.playlist_id = ? ORDER BY pi.position
    `).all(id);
    return p;
  }

  // Which saved playlists and answers a song is in: the link from a song back to where it was picked.
  function getPlaylistsForSong(songId) {
    return conn().prepare(`
      SELECT p.id, p.name, p.kind, p.created_at FROM playlist_items pi JOIN playlists p ON p.id = pi.playlist_id
      WHERE pi.song_id = ? ORDER BY p.id DESC
    `).all(songId);
  }

  // The latest plays, newest first, each with its song: "what have I been listening to".
  function getRecentPlays(limit = 200) {
    return conn().prepare(`
      SELECT e.played_at, e.listened_s, s.id, s.title, s.artist, s.album, s.album_image, s.liked_added_at, s.in_liked,
        (SELECT COUNT(*) FROM notes n WHERE n.song_id = s.id) AS note_count
      FROM listen_events e JOIN songs s ON s.id = e.song_id ORDER BY e.played_at DESC LIMIT ?
    `).all(limit);
  }

  function listPlaylists() {
    return conn().prepare(`
      SELECT p.*, (SELECT COUNT(*) FROM playlist_items pi WHERE pi.playlist_id = p.id) AS size
      FROM playlists p ORDER BY p.created_at DESC, p.id DESC
    `).all();
  }

  function setPlaylistSpotifyId(id, spotifyId) {
    conn().prepare('UPDATE playlists SET spotify_playlist_id = ? WHERE id = ?').run(spotifyId, id);
  }

  // ---------- llm log + kv ----------

  function logLlmCall(c) {
    conn().prepare(`INSERT INTO llm_calls (ts, purpose, backend, model, prompt, response, cost_usd, ok)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(now(), c.purpose, c.backend, c.model ?? null, c.prompt,
      c.response ?? null, c.cost_usd ?? null, c.ok ? 1 : 0);
  }

  function kvGet(k) {
    const r = conn().prepare('SELECT v FROM kv WHERE k = ?').get(k);
    return r ? r.v : null;
  }

  function kvSet(k, v) {
    conn().prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, v);
  }

  function kvDelete(k) {
    conn().prepare('DELETE FROM kv WHERE k = ?').run(k);
  }

  return {
    path: () => dbPath || ownerPath(),
    agentQuery,
    open, conn, initializeDatabase,
    upsertSong, songFromSpotifyTrack, getSong, getLibrary, songCount,
    saveSnapshot, getAllSnapshots, getTracksForSnapshot, getLatestSnapshot,
    wasSnapshotTakenToday, isMoreThan24HoursSinceLastSnapshot, getDroppedSongs, getRemovalReport,
    addListenEvent, getListenEvents, listenStats,
    addNote, getNote, updateNote, getNotes, getAllNotesBySong,
    savePlaylist, getPlaylist, listPlaylists, setPlaylistSpotifyId, getPlaylistsForSong, getRecentPlays,
    logLlmCall, kvGet, kvSet, kvDelete,
  };
}

function songFromSpotifyTrack(track, addedAt) {
  return {
    id: `spotify:${track.id}`,
    source: 'spotify',
    source_id: track.id,
    title: track.name,
    artist: (track.artists || []).map(a => a.name).join(', '),
    album: track.album ? track.album.name : null,
    album_image: track.album && track.album.images && track.album.images.length ? track.album.images[0].url : null,
    url: track.external_urls ? track.external_urls.spotify : `https://open.spotify.com/track/${track.id}`,
    duration_s: track.duration_ms ? track.duration_ms / 1000 : null,
    preview_url: track.preview_url || null,
    liked_added_at: addedAt || null,
  };
}

// ---------- the owner's store (this module) and one store per other person ----------

const owner = createStore(null);
const userStores = new Map();   // spotify id -> store, one open connection each

function usersDir() {
  if (process.env.SONGS_USERS_DIR) return path.resolve(process.env.SONGS_USERS_DIR);
  if (ownerPath() === ':memory:') return null;          // tests: every person in memory
  return path.join(path.dirname(path.resolve(ownerPath())), 'users');
}

// The ONLY way a database file name is built from a person's id. The id comes from Spotify's
// /v1/me (never from a client), and is still checked here so no id can become a path.
function userDbPath(spotifyId) {
  if (typeof spotifyId !== 'string' || !SPOTIFY_ID_RE.test(spotifyId)) throw new Error('invalid Spotify user id');
  const dir = usersDir();
  if (!dir) return ':memory:';
  const p = path.resolve(dir, `${spotifyId}.db`);
  if (path.dirname(p) !== dir) throw new Error('invalid Spotify user id');
  return p;
}

function forUser(spotifyId) {
  const p = userDbPath(spotifyId);
  if (userStores.has(spotifyId)) return userStores.get(spotifyId);
  const s = createStore(p);
  s.initializeDatabase(p);
  userStores.set(spotifyId, s);
  return s;
}

module.exports = {
  ...owner,
  songFromSpotifyTrack,
  owner, createStore, forUser, userDbPath, SPOTIFY_ID_RE,
};
