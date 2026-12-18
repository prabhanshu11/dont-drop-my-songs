// Turns a COPY of the archive into a fixture with simulated removals, to prove the Removed section.
//   sqlite3 -readonly data/songs.db ".backup /tmp/x/fixture.db" && node tests/fixtures/make-removed-fixture.js /tmp/x/fixture.db
// It refuses to touch data/songs.db. It also deletes the stored Spotify login from the copy:
// a second server refreshing the same login would rotate the token and log the real one out.
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const moment = require('moment');

const dest = path.resolve(process.argv[2] || '');
if (!process.argv[2] || dest === path.resolve(__dirname, '../../data/songs.db') || /(^|\/)data\/songs\.db$/.test(dest)) {
  console.error('Give the path of a COPY. This script never writes to data/songs.db.');
  process.exit(2);
}
const db = new DatabaseSync(dest);
db.exec('BEGIN');
db.prepare("DELETE FROM kv WHERE k = 'spotify_refresh_token'").run();
const first = db.prepare('SELECT id FROM snapshots ORDER BY id LIMIT 1').get();
if (!first) { console.error('The copy has no snapshot to build on.'); process.exit(2); }
db.prepare('DELETE FROM snapshot_tracks WHERE snapshot_id <> ?').run(first.id);
db.prepare('DELETE FROM snapshots WHERE id <> ?').run(first.id);
const night = d => moment().subtract(d, 'days').startOf('day').add(4, 'seconds');
const stamp = (id, m) => db.prepare('UPDATE snapshots SET date = ?, created_at = ? WHERE id = ?').run(m.format('YYYY-MM-DD'), m.format(), id);
stamp(first.id, night(3));
// Three liked songs to "unlike": one with recorded plays (gets two notes), two without.
const played = db.prepare(`SELECT s.id, s.title FROM songs s JOIN snapshot_tracks st ON st.song_id = s.id
  WHERE (SELECT COUNT(*) FROM listen_events e WHERE e.song_id = s.id) > 1 ORDER BY s.liked_added_at LIMIT 1`).get();
const others = db.prepare(`SELECT s.id, s.title FROM songs s JOIN snapshot_tracks st ON st.song_id = s.id
  WHERE s.id <> ? AND s.liked_added_at < '2023-01-01' ORDER BY s.liked_added_at DESC LIMIT 2`).all(played ? played.id : '');
const gone = [played, ...others].filter(Boolean);
if (played) {
  const note = db.prepare('INSERT INTO notes (song_id, body, track_pos_s, created_at) VALUES (?, ?, ?, ?)');
  note.run(played.id, '[FIXTURE NOTE, not his words] the bridge is the part that stays with me', 95, night(20).format());
  note.run(played.id, '[FIXTURE NOTE, not his words] first heard on the drive back', null, night(12).format());
}
// Checks 2, 3, 4: the first two songs go missing in check 3 (last night but one), the third in check 4 (last night).
const add = db.prepare('INSERT INTO snapshots (date, total_tracks, created_at) VALUES (?, ?, ?)');
const copy = db.prepare('INSERT INTO snapshot_tracks (snapshot_id, song_id, added_at) SELECT ?, song_id, added_at FROM snapshot_tracks WHERE snapshot_id = ? AND song_id NOT IN (SELECT value FROM json_each(?))');
const plan = [[2, []], [1, gone.slice(0, 2)], [0, gone]];
for (const [daysAgo, missing] of plan) {
  const m = night(daysAgo);
  const id = Number(add.run(m.format('YYYY-MM-DD'), 0, m.format()).lastInsertRowid);
  copy.run(id, first.id, JSON.stringify(missing.map(s => s.id)));
  db.prepare('UPDATE snapshots SET total_tracks = (SELECT COUNT(*) FROM snapshot_tracks WHERE snapshot_id = ?) WHERE id = ?').run(id, id);
}
for (const s of gone) db.prepare('UPDATE songs SET in_liked = 0 WHERE id = ?').run(s.id);
db.exec('COMMIT');
console.log(`fixture ${dest}: 4 checks, simulated removals: ${gone.map(s => s.title).join(' | ')}`);
