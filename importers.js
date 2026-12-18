// Listening-history importers. Each is idempotent (listen_events.origin_key is UNIQUE)
// and only READS its source.
//
// 1. Spotify Web API "recently played" (last 50 plays, needs his login / refresh token).
// 2. The laptop's MPRIS media history (~/.local/state/mpv-history/history.jsonl), written by
//    local-bootstrapping's media-history-recorder since 2026-11-06: every Spotify desktop
//    play (track URL + start/end) and every browser video (YouTube) play.
//    Spotify plays -> songs + listen_events.
//    YouTube plays -> only when the channel is a YouTube Music "<Artist> - Topic" channel or
//    the URL is music.youtube.com. His browser YouTube history is almost all non-music videos
//    (checked 2026-12-11), so everything else is skipped and counted, not guessed.
const fs = require('fs');
const os = require('os');
const path = require('path');
const db = require('./database');

const DEFAULT_MPRIS_FILE = path.join(os.homedir(), '.local/state/mpv-history/history.jsonl');

// store = whose library the plays go into (database.forUser(...) or the owner's, the default).
function importRecentlyPlayed(items, store = db) {
  let added = 0;
  for (const it of items || []) {
    if (!it.track || !it.track.id) continue;
    const song = db.songFromSpotifyTrack(it.track);
    store.upsertSong(song);
    if (store.addListenEvent({
      song_id: song.id,
      played_at: it.played_at,            // Spotify's played_at (ISO, UTC 'Z')
      listened_s: null,
      origin: 'spotify-recently-played',
      origin_key: `spotify-rp:${it.track.id}:${it.played_at}`,
    })) added++;
  }
  return { seen: (items || []).length, added };
}

function youtubeId(url) {
  try {
    const u = new URL(url);
    return u.searchParams.get('v');
  } catch { return null; }
}

function importMprisHistory(file = process.env.MPRIS_HISTORY_FILE || DEFAULT_MPRIS_FILE) {
  if (!fs.existsSync(file)) return { file, exists: false };
  const plays = new Map();
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let d;
    try { d = JSON.parse(line); } catch { continue; }
    if (!d.id || !['start', 'progress', 'end'].includes(d.event)) continue;
    plays.set(d.id, Object.assign(plays.get(d.id) || {}, d));
  }
  const stats = { file, exists: true, plays: plays.size, spotify_added: 0, spotify_seen: 0,
    youtube_music_added: 0, youtube_seen: 0, youtube_skipped_not_music: 0 };
  for (const p of plays.values()) {
    const where = p.url || p.path || '';
    let song = null;
    if (p.player === 'spotify' && /open\.spotify\.com\/track\//.test(where)) {
      stats.spotify_seen++;
      const tid = where.split('/track/')[1].split(/[?#]/)[0];
      song = { id: `spotify:${tid}`, source: 'spotify', source_id: tid, title: p.title || tid,
        artist: p.artist || null, url: `https://open.spotify.com/track/${tid}`, duration_s: p.duration || null };
    } else if (/youtube\.com\/watch|youtu\.be\//.test(where)) {
      stats.youtube_seen++;
      const vid = youtubeId(where);
      const isMusic = /music\.youtube\.com/.test(where) || / - Topic$/.test(p.artist || '');
      if (!vid || !isMusic) { stats.youtube_skipped_not_music++; continue; }
      song = { id: `youtube:${vid}`, source: 'youtube', source_id: vid, title: p.title || vid,
        artist: (p.artist || '').replace(/ - Topic$/, '') || null, url: `https://www.youtube.com/watch?v=${vid}`,
        duration_s: p.duration || null };
    } else continue;
    db.upsertSong(song);
    const added = db.addListenEvent({
      song_id: song.id,
      played_at: p.started,
      ended_at: p.ended || null,
      listened_s: typeof p.position === 'number' ? p.position : null,
      origin: 'mpris-history',
      origin_key: `mpris:${p.host || 'h'}:${p.id}`,
    });
    if (added) stats[song.source === 'spotify' ? 'spotify_added' : 'youtube_music_added']++;
  }
  return stats;
}

module.exports = { importRecentlyPlayed, importMprisHistory, DEFAULT_MPRIS_FILE };
