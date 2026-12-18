// Feature 1 (playlist from a prompt) and feature 2 (automatic playlists from when he listens).
// Both see his notes (feature 3). All LLM calls go through llm.js.
const moment = require('moment');
const db = require('./database');
const llm = require('./llm');
const clustering = require('./clustering');

const mmss = s => (s == null ? '' : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`);

function noteText(notes) {
  return (notes || []).map(n => `${n.track_pos_s != null ? `@${mmss(n.track_pos_s)} ` : ''}"${n.body.replace(/\s+/g, ' ').trim()}" (written ${moment(n.created_at).format('YYYY-MM-DD')})`).join('; ');
}

// Compact library: one line per song. ids are short (L1, L2, ...) to save tokens; mapped back after.
function compactLibrary() {
  const songs = db.getLibrary();
  const notes = db.getAllNotesBySong();
  const events = db.getListenEvents();
  const hours = new Map();
  const playDays = new Map();           // song -> Set of YYYY-MM-DD it was played on
  for (const e of events) {
    const d = moment(e.played_at).format('YYYY-MM-DD');
    if (!playDays.has(e.song_id)) playDays.set(e.song_id, new Set());
    playDays.get(e.song_id).add(d);
    const dp = clustering.daypart(e.played_at).key;
    const m = hours.get(e.song_id) || {};
    m[dp] = (m[dp] || 0) + 1;
    hours.set(e.song_id, m);
  }
  const idMap = {};
  const lines = songs.map((s, i) => {
    const short = `L${i + 1}`;
    idMap[short] = s.id;
    const parts = [`${short} | ${s.title} | ${s.artist || '?'} | ${s.source}`];
    if (s.album) parts.push(`album: ${s.album}`);
    if (s.plays) {
      const dp = Object.entries(hours.get(s.id) || {}).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ');
      const days = [...(playDays.get(s.id) || [])].sort();
      const sinceLast = moment().startOf('day').diff(moment(s.last_played).startOf('day'), 'days');
      parts.push(`plays: ${s.plays} (${dp}), last played ${moment(s.last_played).format('YYYY-MM-DD')} = ${sinceLast} days ago, played on: ${days.slice(-12).join(' ')}`);
    }
    // When he liked it on Spotify = how long it has been in his library. Exact, from Spotify, back to his first like.
    if (s.liked_added_at) {
      const yrs = moment().diff(moment(s.liked_added_at), 'days') / 365.25;
      parts.push(`in library since ${moment(s.liked_added_at).format('YYYY-MM-DD')} = ${yrs.toFixed(1)} years`);
    } else {
      parts.push('in library since: unknown (not a Spotify like)');
    }
    if (s.source === 'spotify' && s.liked_added_at && !s.in_liked) parts.push('REMOVED from Spotify likes, kept here');
    if (notes[s.id]) parts.push(`his notes: ${noteText(notes[s.id])}`);
    return parts.join(' | ');
  });
  return { text: lines.join('\n'), idMap, count: songs.length };
}

const PICK_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    description: { type: 'string' },
    songs: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, reason: { type: 'string' } }, required: ['id', 'reason'] } },
  },
  required: ['name', 'description', 'songs'],
};

// His prompt -> a saved playlist. Default: the playlist agent (agent.js), a Claude Code run with tools
// (archive SQL, his Spotify, web search). SONGS_AGENT=0 or the fake test backend use the single call below.
async function promptPlaylist(prompt, { maxSongs = 25 } = {}) {
  const useAgent = process.env.SONGS_AGENT !== '0' && (process.env.LLM_BACKEND || 'claude-cli') === 'claude-cli';
  if (!db.getLibrary().length) throw Object.assign(new Error('Your library is empty: log in with Spotify or import listening history first.'), { status: 400 });
  if (useAgent) {
    const r = await require('./agent').run({ prompt, maxSongs });
    const seen = new Set(); const items = []; let dropped = 0;
    for (const s of r.data.songs || []) {
      if (!s.id || seen.has(s.id) || !db.getSong(s.id)) { dropped++; continue; }   // not in his library: never accepted
      seen.add(s.id); items.push({ song_id: s.id, reason: s.reason });
    }
    const outside = r.data.outside_library || [];
    const changes = r.data.spotify_changes || [];
    let description = r.data.description || '';
    if (outside.length) description += `\n\nNot in your library: ${outside.map(o => `${o.title} by ${o.artist} (${o.why})`).join('; ')}`;
    if (changes.length) description += `\n\nDone on Spotify: ${changes.join('; ')}`;
    return db.savePlaylist({
      kind: 'prompt', name: r.data.name || prompt.slice(0, 60), description, prompt,
      criteria: { agent: true, rejected_ids: dropped, cost_usd: r.cost_usd, turns: r.turns, outside_library: outside, spotify_changes: changes },
      model: `claude-code-agent/${r.model}`,
    }, items);
  }
  return promptPlaylistSingleCall(prompt, { maxSongs });
}

async function promptPlaylistSingleCall(prompt, { maxSongs = 25 } = {}) {
  const lib = compactLibrary();
  if (!lib.count) throw Object.assign(new Error('Your library is empty: log in with Spotify or import listening history first.'), { status: 400 });
  const system = 'You build playlists for one person strictly from HIS OWN library. You may only use ids that appear in the library list. Never invent songs. His notes on songs are the strongest signal of what a song means to him. Every line carries facts computed for you: when the song entered his library ("in library since ... = N years") and when he played it ("last played ... = N days ago", "played on: dates"). When his request has a condition about dates, age in the library or recent plays, apply it exactly from those fields: a song qualifies only if its own fields meet the condition. Release year, era or how old a song sounds is never a substitute for a field. A song with no play data has not been played as far as this archive knows. If no song meets the condition, return an empty list and say so in the description; if the data cannot answer the request, say exactly which field is missing.';
  const user = `Today is ${moment().format('YYYY-MM-DD')}. Listening history in this archive starts ${(db.getListenEvents()[0] || {}).played_at ? moment(db.getListenEvents().map(e => e.played_at).sort()[0]).format('YYYY-MM-DD') : 'nowhere yet'}.\nHis request: ${prompt}\n\nPick up to ${maxSongs} songs from his library below that fit the request, best first. If few fit, return few. Give a short name, a one-sentence description, and for each song a short reason.\n\nLibrary (id | title | artist | source | extra):\n${lib.text}`;
  const r = await llm.completeJSON({ purpose: 'prompt-playlist', system, prompt: user, schema: PICK_SCHEMA });
  const seen = new Set();
  const items = [];
  let dropped = 0;
  for (const s of r.data.songs || []) {
    const id = lib.idMap[s.id];
    if (!id || seen.has(id)) { dropped++; continue; }     // not in his library: never accepted
    seen.add(id);
    items.push({ song_id: id, reason: s.reason });
  }
  const pl = db.savePlaylist({
    kind: 'prompt', name: r.data.name || prompt.slice(0, 60), description: r.data.description, prompt,
    criteria: { library_size: lib.count, rejected_ids: dropped, cost_usd: r.cost_usd },
    model: `${r.backend}/${r.model}`,
  }, items);
  return pl;
}

const NAME_SCHEMA = {
  type: 'object',
  properties: {
    clusters: { type: 'array', items: { type: 'object', properties: { key: { type: 'string' }, name: { type: 'string' }, description: { type: 'string' } }, required: ['key', 'name', 'description'] } },
  },
  required: ['clusters'],
};

function fallbackName(c) {
  if (c.type === 'time') return `Your ${c.criteria.daypart}`;
  if (c.type === 'session') return `Session ${c.criteria.local_start}`;
  return 'Played together';
}

// Compute clusters (deterministic) and preview them; nothing is saved here.
// store = whose library (default: the owner's). The LLM-backed features (prompt playlist, the
// agent) stay on the owner's store only; the server refuses them for anyone else.
function previewClusters(store = db) {
  const events = store.getListenEvents();
  return clustering.cluster(events);
}

// Name clusters with the LLM (one call for all), then save each as an auto playlist.
async function generateAutoPlaylists({ useLlm = true } = {}, store = db) {
  const { summary, clusters } = previewClusters(store);
  if (!clusters.length) return { summary, playlists: [], named_by: null };
  const notes = store.getAllNotesBySong();
  let names = {};
  let namedBy = 'deterministic';
  if (useLlm) {
    const desc = clusters.map(c => {
      const songs = c.songs.slice(0, 20).map(s => {
        const song = store.getSong(s.song_id);
        const n = notes[s.song_id] ? ` [his notes: ${noteText(notes[s.song_id])}]` : '';
        return `  - ${song.title} — ${song.artist || '?'}${n}`;
      }).join('\n');
      return `key: ${c.key}\nhow formed: ${JSON.stringify(c.criteria)}\nsongs (${c.songs.length}):\n${songs}`;
    }).join('\n\n');
    const system = 'You name playlists that were formed from one person\'s real listening history. Be concrete and warm, not generic. Use his notes when present. Names under 6 words; descriptions one sentence that says when/why he listens.';
    try {
      const r = await llm.completeJSON({ purpose: 'name-clusters', system, prompt: `Name each cluster. Return one entry per key, keys unchanged.\n\n${desc}`, schema: NAME_SCHEMA });
      for (const c of r.data.clusters || []) names[c.key] = c;
      namedBy = `${r.backend}/${r.model}`;
    } catch (e) {
      console.error('Cluster naming failed, using deterministic names:', e.message);
      namedBy = `deterministic (LLM failed: ${e.message.slice(0, 120)})`;
    }
  }
  const playlists = clusters.map(c => store.savePlaylist({
    kind: 'auto', name: (names[c.key] && names[c.key].name) || fallbackName(c),
    description: (names[c.key] && names[c.key].description) || null,
    cluster_key: c.key, criteria: Object.assign({ type: c.type, history: summary }, c.criteria), model: namedBy,
  }, c.songs.map(s => ({ song_id: s.song_id, reason: s.plays ? `${s.plays} play(s)` : `${s.sessions} sessions` }))));
  return { summary, playlists, named_by: namedBy };
}

module.exports = { compactLibrary, promptPlaylist, previewClusters, generateAutoPlaylists, mmss };
