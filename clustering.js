// Deterministic clustering of listening events. No LLM here: same events in, same clusters out.
// The LLM is used afterwards only to NAME and DESCRIBE clusters (playlists.js).
//
// Three kinds of cluster:
//   time  - songs he plays mostly in one part of the day (e.g. late night), weekday vs weekend
//   session - one sitting: plays with gaps of <= SESSION_GAP_MIN minutes between them
//   together - songs that turn up in the same sittings again and again (>= 2 shared sessions)
const moment = require('moment');

const TZ = () => process.env.LISTEN_TZ_OFFSET || '+05:30';   // his clock (IST); the laptop runs UTC
const SESSION_GAP_MIN = 30;

const DAYPARTS = [
  { key: 'late-night', label: 'late night (00-05)', from: 0, to: 5 },
  { key: 'morning', label: 'morning (05-12)', from: 5, to: 12 },
  { key: 'afternoon', label: 'afternoon (12-17)', from: 12, to: 17 },
  { key: 'evening', label: 'evening (17-21)', from: 17, to: 21 },
  { key: 'night', label: 'night (21-24)', from: 21, to: 24 },
];

function local(ts) { return moment(ts).utcOffset(TZ()); }

function daypart(ts) {
  const h = local(ts).hour();
  return DAYPARTS.find(d => h >= d.from && h < d.to);
}

function dayType(ts) {
  const dow = local(ts).isoWeekday();
  return dow >= 6 ? 'weekend' : 'weekday';
}

// How much history is there, and is it enough to trust time-of-day clusters?
function historySummary(events) {
  const days = new Set(events.map(e => local(e.played_at).format('YYYY-MM-DD')));
  const songs = new Set(events.map(e => e.song_id));
  const enough = events.length >= 100 && days.size >= 14;
  return {
    events: events.length, songs: songs.size, days: days.size,
    first: events.length ? events[0].played_at : null,
    last: events.length ? events[events.length - 1].played_at : null,
    enough_for_time_clusters: enough,
    note: enough ? null
      : `Only ${events.length} plays over ${days.size} day(s). Time-of-day clusters need about 100 plays over 2+ weeks to mean much; sessions are still real.`,
  };
}

function sessions(events) {
  const sorted = [...events].sort((a, b) => moment(a.played_at).valueOf() - moment(b.played_at).valueOf());
  const out = [];
  let cur = null;
  let lastEnd = null;
  for (const e of sorted) {
    const start = moment(e.played_at);
    if (!cur || start.diff(lastEnd, 'minutes', true) > SESSION_GAP_MIN) {
      cur = { start: e.played_at, events: [] };
      out.push(cur);
      lastEnd = start;
    }
    cur.events.push(e);
    // End of real listening = start + how far he got (+1 min slack). The recorder's ended_at
    // can be hours later when a track sat paused (seen 2026-12-06: paused 09:33 -> 20:55).
    let end = start.clone().add((e.listened_s || 0) + 60, 'seconds');
    if (e.ended_at && moment(e.ended_at).isBefore(end)) end = moment(e.ended_at);
    if (end.isAfter(lastEnd)) lastEnd = end;
    cur.end = lastEnd.format();
  }
  return out;
}

function uniqueSongsByPlays(events) {
  const c = new Map();
  for (const e of events) c.set(e.song_id, (c.get(e.song_id) || 0) + 1);
  return [...c.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([song_id, plays]) => ({ song_id, plays }));
}

const SKIP_S = 30;   // a play that stopped before 30 s is a skip, not a signal

function cluster(allEvents, opts = {}) {
  const minSongs = opts.minSongs || 3;
  const events = allEvents.filter(e => e.listened_s == null || e.listened_s >= SKIP_S);
  const summary = historySummary(events);
  summary.skips_ignored = allEvents.length - events.length;
  const clusters = [];

  // --- time of day (x weekday/weekend) ---
  const perSong = new Map();
  for (const e of events) {
    const dp = daypart(e.played_at).key;
    const dt = dayType(e.played_at);
    const s = perSong.get(e.song_id) || { total: 0, dp: {}, dpdt: {} };
    s.total++;
    s.dp[dp] = (s.dp[dp] || 0) + 1;
    s.dpdt[`${dt}-${dp}`] = (s.dpdt[`${dt}-${dp}`] || 0) + 1;
    perSong.set(e.song_id, s);
  }
  for (const d of DAYPARTS) {
    // a song belongs to a daypart if >= 60 % of its plays fall in it
    const members = [];
    for (const [song_id, s] of perSong) {
      const n = s.dp[d.key] || 0;
      if (n / s.total >= 0.6) members.push({ song_id, plays: n, share: +(n / s.total).toFixed(2) });
    }
    if (members.length >= minSongs) {
      members.sort((a, b) => b.plays - a.plays || (a.song_id < b.song_id ? -1 : 1));
      const weekend = members.filter(m => (perSong.get(m.song_id).dpdt[`weekend-${d.key}`] || 0) / perSong.get(m.song_id).dp[d.key] >= 0.6).length;
      clusters.push({
        key: `time:${d.key}`, type: 'time',
        criteria: { daypart: d.label, rule: '>= 60% of the song\'s plays fall in this part of the day',
          weekend_heavy_songs: weekend, tz: TZ(), trustworthy: summary.enough_for_time_clusters },
        songs: members,
      });
    }
  }

  // --- sessions (one sitting) ---
  const sess = sessions(events);
  for (const s of sess) {
    const songs = uniqueSongsByPlays(s.events);
    if (songs.length < minSongs) continue;
    const st = local(s.start);
    clusters.push({
      key: `session:${st.format('YYYY-MM-DDTHH:mm')}`, type: 'session',
      criteria: { start: s.start, end: s.end, local_start: st.format('ddd D MMM YYYY HH:mm'),
        daypart: daypart(s.start).label, day_type: dayType(s.start), plays: s.events.length,
        rule: `plays with gaps of <= ${SESSION_GAP_MIN} min` },
      songs,
    });
  }

  // --- played together across sittings ---
  const sessOf = new Map();
  sess.forEach((s, i) => { for (const e of s.events) { (sessOf.get(e.song_id) || sessOf.set(e.song_id, new Set()).get(e.song_id)).add(i); } });
  const ids = [...sessOf.keys()].filter(id => sessOf.get(id).size >= 2).sort();
  const parent = new Map(ids.map(i => [i, i]));
  const find = x => (parent.get(x) === x ? x : (parent.set(x, find(parent.get(x))), parent.get(x)));
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const a = sessOf.get(ids[i]); const b = sessOf.get(ids[j]);
      let shared = 0; for (const x of a) if (b.has(x)) shared++;
      if (shared >= 2) parent.set(find(ids[i]), find(ids[j]));
    }
  }
  const groups = new Map();
  for (const id of ids) { const r = find(id); (groups.get(r) || groups.set(r, []).get(r)).push(id); }
  for (const g of groups.values()) {
    if (g.length < minSongs) continue;
    g.sort();
    clusters.push({
      key: `together:${g[0]}`, type: 'together',
      criteria: { rule: 'songs that shared >= 2 listening sessions (linked transitively)', sessions: sess.length },
      songs: g.map(song_id => ({ song_id, sessions: sessOf.get(song_id).size })),
    });
  }

  return { summary, clusters };
}

module.exports = { cluster, sessions, historySummary, daypart, dayType, SESSION_GAP_MIN, SKIP_S };
