require('dotenv').config();
const express = require('express');
const axios = require('axios');
const cors = require('cors');
const path = require('path');
const querystring = require('querystring');
const schedule = require('node-schedule');
const moment = require('moment');
const db = require('./database');
const importers = require('./importers');
const playlists = require('./playlists');

const app = express();
// Spotify only accepts a 127.0.0.1 callback, and the browser keeps drafts per address:
// send anyone who opens the localhost address to the 127.0.0.1 one so there is a single address.
app.use((req, res, next) => {
  if (req.hostname === 'localhost') return res.redirect(307, 'http://127.0.0.1:' + (process.env.PORT || 51912) + req.originalUrl);
  next();
});

const PORT = process.env.PORT || 51912;
const CLIENT_ID = process.env.CLIENT_ID;
const CLIENT_SECRET = process.env.CLIENT_SECRET;
// Login without a client secret (Authorization Code with PKCE): used whenever .env has no real secret.
// The Client ID is public; the per-login verifier below takes the secret's place.
const crypto = require('crypto');
const HAS_SECRET = !!CLIENT_SECRET && !/^your_/.test(CLIENT_SECRET);
const pkceVerifiers = new Map(); // state -> { verifier, at }
const tokenAuth = (extra) => HAS_SECRET
  ? { data: extra, headers: { 'Authorization': 'Basic ' + Buffer.from(CLIENT_ID + ':' + CLIENT_SECRET).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' } }
  : { data: { ...extra, client_id: CLIENT_ID }, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } };
const REDIRECT_URI = process.env.REDIRECT_URI;
// When the app is shown under a path of a website (e.g. /songs), redirects go back to that path.
const BASE_PATH = (process.env.BASE_PATH || '').replace(/\/+$/, '');

// Middleware
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'PUT'],
  credentials: true
}));
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Generate a random string for state parameter
const generateRandomString = (length) => {
  let text = '';
  const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < length; i++) {
    text += possible.charAt(Math.floor(Math.random() * possible.length));
  }
  return text;
};

// Routes
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Login route to initiate Spotify authorization
app.get('/login', (req, res) => {
  const state = generateRandomString(16);
  // playlist-modify-private: only used when he presses "Push to Spotify" on a saved playlist.
  const scope = 'user-library-read user-read-private user-read-email user-read-recently-played playlist-modify-private';

  console.log('Redirecting to Spotify authorization with:');
  console.log('Client ID:', CLIENT_ID);
  console.log('Redirect URI:', REDIRECT_URI);

  const params = {
    response_type: 'code',
    client_id: CLIENT_ID,
    scope: scope,
    redirect_uri: REDIRECT_URI,
    state: state,
    show_dialog: true
  };
  if (!HAS_SECRET) {
    const verifier = crypto.randomBytes(48).toString('base64url');
    for (const [k, v] of pkceVerifiers) if (Date.now() - v.at > 15 * 60 * 1000) pkceVerifiers.delete(k);
    pkceVerifiers.set(state, { verifier, at: Date.now() });
    params.code_challenge_method = 'S256';
    params.code_challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  }
  res.redirect('https://accounts.spotify.com/authorize?' + querystring.stringify(params));
});

// Callback route after Spotify authorization
app.get('/callback', async (req, res) => {
  console.log('Received callback from Spotify');
  const code = req.query.code || null;
  const state = req.query.state || null;
  const error = req.query.error || null;

  if (error) {
    console.error('Error returned from Spotify:', error);
    res.redirect(BASE_PATH + '/#' +
      querystring.stringify({
        error: error
      }));
    return;
  }

  if (state === null) {
    console.error('State mismatch in callback');
    res.redirect(BASE_PATH + '/#' +
      querystring.stringify({
        error: 'state_mismatch'
      }));
    return;
  }

  try {
    console.log('Received code from Spotify, attempting to exchange for token');
    console.log('Redirect URI being used:', REDIRECT_URI);

    // Exchange authorization code for access token
    const exchange = { code: code, redirect_uri: REDIRECT_URI, grant_type: 'authorization_code' };
    if (!HAS_SECRET) {
      const kept = pkceVerifiers.get(state);
      pkceVerifiers.delete(state);
      if (!kept) throw new Error('This login was started before the server restarted. Press Login with Spotify again.');
      exchange.code_verifier = kept.verifier;
    }
    const auth = tokenAuth(exchange);
    const tokenResponse = await axios({
      method: 'post',
      url: 'https://accounts.spotify.com/api/token',
      data: querystring.stringify(auth.data),
      headers: auth.headers
    });

    console.log('Successfully obtained token from Spotify');
    const { access_token, refresh_token } = tokenResponse.data;

    // Redirect to the frontend with tokens as URL parameters
    res.redirect(BASE_PATH + '/#' +
      querystring.stringify({
        access_token: access_token,
        refresh_token: refresh_token
      }));
  } catch (error) {
    console.error('Error exchanging code for token:', error.message);
    if (error.response) {
      console.error('Error response data:', error.response.data);
      console.error('Error response status:', error.response.status);
    }
    res.redirect(BASE_PATH + '/#' +
      querystring.stringify({
        error: 'invalid_token'
      }));
  }
});

// Helper function to fetch all liked tracks with pagination
async function fetchAllLikedTracks(access_token) {
  let allTracks = [];
  let expectedTotal = null;
  let nextUrl = 'https://api.spotify.com/v1/me/tracks?limit=50';

  while (nextUrl) {
    try {
      const response = await axios.get(nextUrl, {
        headers: {
          'Authorization': `Bearer ${access_token}`
        }
      });

      allTracks = [...allTracks, ...response.data.items];
      console.log(`Fetched ${response.data.items.length} tracks, total so far: ${allTracks.length}`);
      if (typeof response.data.total === 'number') expectedTotal = response.data.total;

      // Check if there are more tracks to fetch
      nextUrl = response.data.next;
    } catch (error) {
      console.error('Error fetching tracks:', error.message);
      throw error;
    }
  }

  // A short list must never be saved as a check: every missing song would be
  // reported as removed. Spotify states the total on each page; refuse a mismatch.
  if (expectedTotal !== null && allTracks.length !== expectedTotal) {
    throw new Error(`Incomplete liked-songs fetch: got ${allTracks.length} of ${expectedTotal}; check not saved`);
  }

  return allTracks;
}

// API endpoint to get user's liked tracks
app.get('/api/liked-tracks', async (req, res) => {
  console.log('Received request to /api/liked-tracks');
  const { access_token, snapshot_id } = req.query;

  if (!access_token && !snapshot_id) {
    console.error('No access token or snapshot ID provided');
    return res.status(401).json({ error: 'Access token or snapshot ID is required' });
  }

  // If snapshot_id is provided, return tracks from the database
  if (snapshot_id) {
    try {
      const tracks = db.getTracksForSnapshot(snapshot_id);
      return res.json({ items: tracks, total: tracks.length });
    } catch (error) {
      console.error('Error fetching tracks from database:', error.message);
      return res.status(500).json({ error: 'Failed to fetch tracks from database' });
    }
  }

  // Otherwise, fetch tracks from Spotify API
  try {
    console.log('Fetching all liked tracks from Spotify API');
    const allTracks = await fetchAllLikedTracks(access_token);

    console.log(`Successfully fetched all liked tracks: ${allTracks.length} tracks`);

    // Check if we should save a snapshot
    const shouldSaveSnapshot = db.isMoreThan24HoursSinceLastSnapshot() || !db.wasSnapshotTakenToday();

    if (shouldSaveSnapshot) {
      console.log('Saving new snapshot of tracks');
      const snapshot = db.saveSnapshot(allTracks);
      console.log(`Saved snapshot #${snapshot.snapshotId} with ${snapshot.totalTracks} tracks`);
    } else {
      console.log('Skipping snapshot, already taken today or less than 24 hours since last one');
    }

    res.json({ items: allTracks, total: allTracks.length });
  } catch (error) {
    console.error('Error fetching liked tracks:', error.message);

    if (error.response) {
      console.error('Error response status:', error.response.status);
      console.error('Error response data:', JSON.stringify(error.response.data));

      // Return the actual error from Spotify
      return res.status(error.response.status).json({
        error: 'Failed to fetch liked tracks',
        spotify_error: error.response.data
      });
    }

    res.status(500).json({ error: 'Failed to fetch liked tracks' });
  }
});

// API endpoint to get all snapshots
app.get('/api/snapshots', (req, res) => {
  try {
    const snapshots = db.getAllSnapshots();
    res.json(snapshots);
  } catch (error) {
    console.error('Error fetching snapshots:', error.message);
    res.status(500).json({ error: 'Failed to fetch snapshots' });
  }
});

// History Test Endpoint
app.get('/api/history-test', async (req, res) => {
  const { access_token } = req.query;

  if (!access_token) {
    return res.status(401).json({ error: 'Access token is required' });
  }

  let allHistory = [];
  let nextUrl = 'https://api.spotify.com/v1/me/player/recently-played?limit=50';

  try {
    console.log('Starting history fetch...');
    while (nextUrl) {
      const response = await axios.get(nextUrl, {
        headers: { 'Authorization': `Bearer ${access_token}` }
      });

      const items = response.data.items;
      if (!items || items.length === 0) break;

      allHistory = [...allHistory, ...items];
      console.log(`Fetched ${items.length} items. Total: ${allHistory.length}`);

      nextUrl = response.data.next;
    }

    // Find oldest
    let oldest = null;
    if (allHistory.length > 0) {
      oldest = allHistory[allHistory.length - 1].played_at;
    }

    res.json({
      total_items: allHistory.length,
      oldest_played_at: oldest,
      oldest_human: oldest ? moment(oldest).format('YYYY-MM-DD HH:mm:ss') : null,
      items_sample: allHistory.slice(0, 5) // Show first 5
    });

  } catch (error) {
    console.error('Error fetching history:', error.message);
    if (error.response) {
      console.error(error.response.data);
      return res.status(error.response.status).json(error.response.data);
    }
    res.status(500).json({ error: error.message });
  }
});

// Initialize the database
db.initializeDatabase();

// Function to refresh token using refresh token
async function refreshAccessToken(refresh_token) {
  try {
    const auth = tokenAuth({ grant_type: 'refresh_token', refresh_token: refresh_token });
    const response = await axios({
      method: 'post',
      url: 'https://accounts.spotify.com/api/token',
      data: querystring.stringify(auth.data),
      headers: auth.headers
    });

    // Without a client secret Spotify hands out a new refresh token on each use; keep the newest one.
    if (response.data.refresh_token && response.data.refresh_token !== refresh_token) {
      if (refresh_token === latestRefreshToken) {
        latestRefreshToken = response.data.refresh_token;
        db.kvSet('spotify_refresh_token', latestRefreshToken);
      }
    }
    return response.data.access_token;
  } catch (error) {
    console.error('Error refreshing token:', error.message);
    return null;
  }
}

// Store the latest refresh token (persisted in the DB kv table)
let latestRefreshToken = db.kvGet('spotify_refresh_token');

// Function to capture refresh token
app.post('/api/store-refresh-token', (req, res) => {
  const { refresh_token } = req.body;

  if (!refresh_token) {
    return res.status(400).json({ error: 'Refresh token is required' });
  }

  latestRefreshToken = refresh_token;
  db.kvSet('spotify_refresh_token', refresh_token);   // persisted (data/ is gitignored) so polling survives restarts
  console.log('Stored refresh token for scheduled updates');
  pollRecentlyPlayed().catch(() => {});
  res.json({ success: true });
});

// Schedule a job to run every 24 hours to update the snapshot
const scheduledJob = schedule.scheduleJob('0 0 * * *', async () => {
  console.log('Running scheduled snapshot update');

  if (!latestRefreshToken) {
    console.log('No refresh token available, skipping scheduled update');
    return;
  }

  try {
    // Refresh the access token
    const access_token = await refreshAccessToken(latestRefreshToken);

    if (!access_token) {
      console.log('Failed to refresh access token, skipping scheduled update');
      return;
    }

    // Fetch all tracks
    const allTracks = await fetchAllLikedTracks(access_token);
    console.log(`Scheduled update: Fetched ${allTracks.length} tracks`);

    // Save a new snapshot
    const snapshot = db.saveSnapshot(allTracks);
    console.log(`Scheduled update: Saved snapshot #${snapshot.snapshotId} with ${snapshot.totalTracks} tracks`);
  } catch (error) {
    console.error('Error in scheduled update:', error.message);
  }
});

// ===================== Listening history, notes, playlists (2026-12-11) =====================

const wrap = fn => async (req, res) => {
  try { await fn(req, res); } catch (e) {
    console.error(`${req.method} ${req.path}:`, e.message);
    res.status(e.status || 500).json({ error: e.message });
  }
};

// Spotify "recently played" (last 50 plays) -> listen_events. Polled every 30 min when a
// refresh token is stored (he logs in once); idempotent, so overlaps are harmless.
async function pollRecentlyPlayed() {
  if (!latestRefreshToken) return { skipped: 'no refresh token: log in with Spotify once' };
  const access_token = await refreshAccessToken(latestRefreshToken);
  if (!access_token) return { skipped: 'refresh token rejected: log in with Spotify again' };
  const r = await axios.get('https://api.spotify.com/v1/me/player/recently-played?limit=50', {
    headers: { Authorization: `Bearer ${access_token}` },
  });
  const out = importers.importRecentlyPlayed(r.data.items);
  db.kvSet('last_recently_played_poll', JSON.stringify({ at: moment().format(), ...out }));
  console.log(`recently-played poll: ${out.added} new of ${out.seen}`);
  return out;
}

function importLocalHistory() {
  if (process.env.IMPORT_MPRIS === '0') return { skipped: 'IMPORT_MPRIS=0' };
  const out = importers.importMprisHistory();
  db.kvSet('last_mpris_import', JSON.stringify({ at: moment().format(), ...out }));
  return out;
}

schedule.scheduleJob('*/30 * * * *', async () => {
  try { importLocalHistory(); } catch (e) { console.error('mpris import:', e.message); }
  try { await pollRecentlyPlayed(); } catch (e) { console.error('recently-played poll:', e.message); }
});

app.get('/api/library', wrap((req, res) => {
  const songs = db.getLibrary({ source: req.query.source });
  res.json({ songs, total: songs.length, listening: db.listenStats() });
}));

app.get('/api/dropped', wrap((req, res) => res.json(db.getDroppedSongs())));
// Removed section: since when the archive has been watching, what each check found, and every
// song that is gone from the likes with the two checks the removal fell between.
app.get('/api/removed', wrap((req, res) => res.json({ ...db.getRemovalReport(), spotify_login_stored: !!latestRefreshToken })));

app.get('/api/songs/:id', wrap((req, res) => {
  const song = db.getSong(req.params.id);
  if (!song) return res.status(404).json({ error: 'no such song' });
  const events = db.getListenEvents().filter(e => e.song_id === song.id);
  res.json({ song, notes: db.getNotes(song.id), playlists: db.getPlaylistsForSong(song.id), plays: events.map(e => ({ played_at: e.played_at, listened_s: e.listened_s, origin: e.origin })) });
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

app.get('/api/songs/:id/notes', wrap((req, res) => res.json(db.getNotes(req.params.id))));

app.post('/api/songs/:id/notes', wrap((req, res) => {
  if (!db.getSong(req.params.id)) return res.status(404).json({ error: 'no such song' });
  const body = (req.body.body || '').trim();
  if (!body) return res.status(400).json({ error: 'note is empty' });
  res.json(db.addNote(req.params.id, body, parsePos(req.body.track_pos)));
}));

app.put('/api/notes/:id', wrap((req, res) => {
  const n = db.getNote(Number(req.params.id));
  if (!n) return res.status(404).json({ error: 'no such note' });
  const body = (req.body.body || '').trim();
  if (!body) return res.status(400).json({ error: 'note is empty (notes are never deleted from here)' });
  res.json(db.updateNote(n.id, body, parsePos(req.body.track_pos)));
}));

app.get('/api/listening/summary', wrap((req, res) => {
  res.json({
    stats: db.listenStats(),
    last_mpris_import: JSON.parse(db.kvGet('last_mpris_import') || 'null'),
    last_recently_played_poll: JSON.parse(db.kvGet('last_recently_played_poll') || 'null'),
    spotify_login_stored: !!latestRefreshToken,
  });
}));

app.get('/api/listening/recent', wrap((req, res) => res.json({ plays: db.getRecentPlays(Math.min(Number(req.query.limit) || 200, 1000)), stats: db.listenStats() })));
app.post('/api/import/local-history', wrap((req, res) => res.json(importLocalHistory())));
app.post('/api/import/recently-played', wrap(async (req, res) => res.json(await pollRecentlyPlayed())));

app.get('/api/playlists', wrap((req, res) => res.json(db.listPlaylists())));
app.get('/api/playlists/:id', wrap((req, res) => {
  const p = db.getPlaylist(Number(req.params.id));
  if (!p) return res.status(404).json({ error: 'no such playlist' });
  res.json(p);
}));

app.post('/api/playlists/prompt', wrap(async (req, res) => {
  const prompt = (req.body.prompt || '').trim();
  if (!prompt) return res.status(400).json({ error: 'type what you want to hear' });
  res.json(await playlists.promptPlaylist(prompt, { maxSongs: Math.min(Number(req.body.max_songs) || 25, 100) }));
}));

app.get('/api/clusters', wrap((req, res) => {
  const { summary, clusters } = playlists.previewClusters();
  res.json({ summary, clusters: clusters.map(c => ({ ...c, songs: c.songs.map(s => ({ ...s, title: db.getSong(s.song_id).title, artist: db.getSong(s.song_id).artist })) })) });
}));

app.post('/api/playlists/auto', wrap(async (req, res) => {
  res.json(await playlists.generateAutoPlaylists({ useLlm: req.body.use_llm !== false }));
}));

// Only ever called by his button press. Needs a fresh login with playlist-modify-private.
app.post('/api/playlists/:id/push-spotify', wrap(async (req, res) => {
  const p = db.getPlaylist(Number(req.params.id));
  if (!p) return res.status(404).json({ error: 'no such playlist' });
  if (p.spotify_playlist_id) return res.json({ already: true, spotify_playlist_id: p.spotify_playlist_id });
  let token = req.body.access_token;
  if (!token && latestRefreshToken) token = await refreshAccessToken(latestRefreshToken);
  if (!token) return res.status(401).json({ error: 'log in with Spotify first' });
  const uris = p.items.filter(s => s.source === 'spotify').map(s => `spotify:track:${s.source_id}`);
  if (!uris.length) return res.status(400).json({ error: 'no Spotify songs in this playlist' });
  const H = { headers: { Authorization: `Bearer ${token}` } };
  const me = await axios.get('https://api.spotify.com/v1/me', H);
  const created = await axios.post(`https://api.spotify.com/v1/users/${me.data.id}/playlists`,
    { name: p.name, description: (p.description || '').slice(0, 300), public: false }, H);
  for (let i = 0; i < uris.length; i += 100) {
    await axios.post(`https://api.spotify.com/v1/playlists/${created.data.id}/tracks`, { uris: uris.slice(i, i + 100) }, H);
  }
  db.setPlaylistSpotifyId(p.id, created.data.id);
  res.json({ spotify_playlist_id: created.data.id, url: created.data.external_urls && created.data.external_urls.spotify, pushed: uris.length,
    skipped_non_spotify: p.items.length - uris.length });
}));

try { console.log('local listening history import:', JSON.stringify(importLocalHistory())); } catch (e) { console.error('mpris import:', e.message); }

// Start the server
// ---------- tools for the playlist agent (agent.js) ----------
// Only from this machine and only with the one-run token agent.js hands to its own child process.
const agent = require('./agent');
function agentOnly(req, res, next) {
  // Requests that came through the website's proxy carry X-Forwarded-For: never agent calls.
  const local = !req.get('x-forwarded-for') && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
  if (!local || !agent.checkToken(req.get('x-agent-token') || '')) return res.status(403).json({ error: 'agent tools are only available to a running playlist agent' });
  next();
}
app.post('/api/agent/sql', agentOnly, wrap((req, res) => res.json(db.agentQuery(req.body.sql))));

// What the agent may do on Spotify. Reads: anything. Writes: only creating and filling playlists.
// Never DELETE, never his liked songs (the point of this app is not losing them), never follows, playback or account.
const SPOTIFY_WRITE_OK = [
  /^\/v1\/me\/playlists$/, /^\/v1\/users\/[^/]+\/playlists$/,
  /^\/v1\/playlists\/[A-Za-z0-9]+$/, /^\/v1\/playlists\/[A-Za-z0-9]+\/(tracks|items)$/,
];
app.post('/api/agent/spotify', agentOnly, wrap(async (req, res) => {
  const method = String(req.body.method || 'GET').toUpperCase();
  const p = String(req.body.path || '');
  if (!p.startsWith('/v1/') || p.includes('..') || /[\s#]/.test(p)) return res.status(400).json({ error: 'path must start with /v1/' });
  const bare = p.split('?')[0];
  if (method !== 'GET') {
    if (!['POST', 'PUT'].includes(method) || !SPOTIFY_WRITE_OK.some(r => r.test(bare))) {
      return res.status(403).json({ error: `refused: ${method} ${bare}. Only creating playlists and adding songs to them is allowed; liked songs can never be changed.` });
    }
    if (method === 'POST' && /\/playlists$/.test(bare) && req.body.body && req.body.body.public !== false) req.body.body.public = false; // new playlists are private
  }
  if (!latestRefreshToken) return res.status(409).json({ error: 'He has not logged in with Spotify in this app yet.' });
  const access_token = await refreshAccessToken(latestRefreshToken);
  if (!access_token) return res.status(409).json({ error: 'Spotify login expired: he needs to press Login with Spotify again.' });
  try {
    const r = await axios({ method, url: 'https://api.spotify.com' + p, data: method === 'GET' ? undefined : (req.body.body || {}),
      headers: { Authorization: `Bearer ${access_token}`, 'Content-Type': 'application/json' }, timeout: 20000 });
    if (method !== 'GET') console.log(`agent Spotify write: ${method} ${bare} -> ${r.status}`);
    res.status(r.status).json(r.data || {});
  } catch (e) {
    res.status((e.response && e.response.status) || 502).json({ error: e.message, spotify: e.response && e.response.data });
  }
}));

app.listen(PORT, process.env.HOST || '0.0.0.0', () => {
  console.log(`Server is running on http://localhost:${PORT}`);
  console.log(`Scheduled job will run at midnight every day`);
});