// Background work for every person with a stored Spotify login, one at a time. One person's
// failure (refused login, Spotify error, short list) is logged and recorded, and the loop goes on.
//   nightly 00:00   liked-songs check -> snapshot (refused when shorter than Spotify's stated total)
//   every 30 min    Spotify recently-played -> plays
// The laptop media-history import is the owner's only and stays in server.js.
const moment = require('moment');
const database = require('./database');
const spotify = require('./spotify');
const importers = require('./importers');

// The owner's store first, then every active guest. Removed guests are never included.
function logins(reg) {
  const out = [];
  if (spotify.hasLogin(database.owner)) out.push({ id: database.owner.kvGet('owner_spotify_id'), role: 'owner', store: database.owner });
  for (const u of reg.activeUsers()) {
    let store;
    try { store = database.forUser(u.spotify_id); } catch (e) { console.error(`skip ${u.spotify_id}: ${e.message}`); continue; }
    if (spotify.hasLogin(store)) out.push({ id: u.spotify_id, role: 'user', store });
  }
  return out;
}

async function checkLikes(store) {
  const token = await spotify.accessToken(store);
  if (!token) throw new Error('Spotify login refused: this person has to log in again');
  const tracks = await spotify.fetchAllLikedTracks(token);
  return store.saveSnapshot(tracks);
}

async function pollRecent(store) {
  const token = await spotify.accessToken(store);
  if (!token) return { skipped: 'refresh token rejected: log in with Spotify again' };
  const r = await spotify.get('/v1/me/player/recently-played?limit=50', token);
  const out = importers.importRecentlyPlayed(r.data.items, store);
  store.kvSet('last_recently_played_poll', JSON.stringify({ at: moment().format(), ...out }));
  return out;
}

async function forEachLogin(reg, name, fn) {
  const results = [];
  for (const l of logins(reg)) {
    const who = l.role === 'owner' ? `owner${l.id ? ` ${l.id}` : ''}` : l.id;
    try {
      const r = await fn(l.store);
      results.push({ id: l.id, role: l.role, ok: true, result: r });
      if (name === 'nightly' && l.id) reg.setUserCheck(l.id, true, `${r.totalTracks} liked songs`);
      console.log(`${name} ${who}: ok`);
    } catch (e) {
      results.push({ id: l.id, role: l.role, ok: false, error: e.message });
      if (name === 'nightly' && l.id) reg.setUserCheck(l.id, false, e.message);
      console.error(`${name} ${who}: ${e.message}`);
    }
  }
  return results;
}

const nightly = reg => forEachLogin(reg, 'nightly', checkLikes);
const recent = reg => forEachLogin(reg, 'recently-played', pollRecent);

module.exports = { logins, checkLikes, pollRecent, forEachLogin, nightly, recent };
