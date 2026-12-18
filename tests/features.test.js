// Run: npm test   (node --test, in-memory DB, fake LLM; no network, no claude -p, < 5 s)
process.env.SONGS_DB = ':memory:';
process.env.LLM_BACKEND = 'fake';
process.env.LISTEN_TZ_OFFSET = '+05:30';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const db = require('../database');
const llm = require('../llm');
const clustering = require('../clustering');
const importers = require('../importers');
const playlists = require('../playlists');
const fx = require('./fixtures/synthetic-history');

db.initializeDatabase(':memory:');
for (const s of fx.SONGS) db.upsertSong({ ...s, source: 'spotify', source_id: s.id.split(':')[1] });
for (const e of fx.events()) db.addListenEvent(e);

test(`clustering on ${fx.LABEL}`, () => {
  const { summary, clusters } = clustering.cluster(db.getListenEvents());
  assert.ok(summary.enough_for_time_clusters, 'four weeks of fixture is enough');
  assert.ok(summary.skips_ignored >= 20, 'skips are ignored');
  const morning = clusters.find(c => c.key === 'time:morning');
  assert.deepStrictEqual(morning.songs.map(s => s.song_id).sort(), fx.SONGS.slice(0, 4).map(s => s.id).sort());
  const late = clusters.find(c => c.key === 'time:night');
  assert.deepStrictEqual(late.songs.map(s => s.song_id).sort(), fx.SONGS.slice(4, 8).map(s => s.id).sort());
  assert.ok(late.criteria.weekend_heavy_songs === 4, 'party set is a weekend set');
  const evening = clusters.find(c => c.key === 'time:evening');
  assert.strictEqual(evening.songs.length, 3);
  const sessions = clusters.filter(c => c.type === 'session');
  assert.ok(sessions.length >= 28, 'one session per sitting');
  const together = clusters.filter(c => c.type === 'together').map(c => c.songs.map(s => s.song_id).sort().join(','));
  assert.ok(together.includes(fx.SONGS.slice(8, 11).map(s => s.id).sort().join(',')), 'rain set found as played-together');
  // deterministic: same input, same output
  assert.deepStrictEqual(clustering.cluster(db.getListenEvents()), clustering.cluster(db.getListenEvents()));
});

test('notes: position optional, created_at always, edit keeps id', () => {
  const n1 = db.addNote(fx.SONGS[0].id, 'the drop at the bridge', 95);
  const n2 = db.addNote(fx.SONGS[0].id, 'reminds me of exam week', null);
  assert.ok(n1.created_at && n2.created_at);
  assert.strictEqual(n1.track_pos_s, 95);
  const e = db.updateNote(n1.id, 'the drop at the bridge, goosebumps', 96);
  assert.strictEqual(e.id, n1.id);
  assert.ok(e.updated_at);
  assert.strictEqual(db.getNotes(fx.SONGS[0].id).length, 2);
});

test('prompt playlist: notes reach the LLM, only library ids are accepted', async () => {
  let seenPrompt = '';
  llm.setFake(({ prompt }) => {
    seenPrompt = prompt;
    const ids = [...prompt.matchAll(/^(L\d+) \| Focus/gm)].map(m => m[1]);
    return { name: 'Deep work', description: 'test', songs: [...ids.map(id => ({ id, reason: 'focus' })), { id: 'L999', reason: 'invented' }, { id: 'spotify:not-his', reason: 'invented' }] };
  });
  const p = await playlists.promptPlaylist('music to focus');
  assert.match(seenPrompt, /goosebumps/, 'his note is in the prompt');
  assert.match(seenPrompt, /@1:36/, 'note position is in the prompt as mm:ss');
  assert.strictEqual(p.items.length, 4);
  assert.strictEqual(p.criteria.rejected_ids, 2);
  assert.ok(p.items.every(i => i.id.startsWith('spotify:syn-focus')));
  assert.strictEqual(db.getPlaylist(p.id).kind, 'prompt');
});

test('auto playlists: LLM names clusters, falls back when it fails', async () => {
  llm.setFake(({ prompt }) => ({ clusters: [...prompt.matchAll(/^key: (\S+)/gm)].map(m => ({ key: m[1], name: `N ${m[1]}`, description: 'd' })) }));
  const r = await playlists.generateAutoPlaylists();
  assert.ok(r.playlists.length > 3);
  assert.ok(r.playlists.every(p => p.name.startsWith('N ')));
  llm.setFake(() => { throw new Error('boom'); });
  const r2 = await playlists.generateAutoPlaylists();
  assert.match(r2.named_by, /deterministic/);
  assert.ok(r2.playlists.find(p => p.name === 'Your morning (05-12)'));
});

test('MPRIS importer: Spotify in, non-music YouTube skipped, idempotent', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ddms-')), 'history.jsonl');
  const L = o => JSON.stringify(o);
  fs.writeFileSync(f, [
    L({ event: 'start', id: 'p1', player: 'spotify', path: 'https://open.spotify.com/track/SYN1', title: 'Syn Song', artist: 'Syn', duration: 200, started: '2026-01-01T10:00:00+05:30' }),
    L({ event: 'end', id: 'p1', player: 'spotify', path: 'https://open.spotify.com/track/SYN1', position: 150, started: '2026-01-01T10:00:00+05:30', ended: '2026-01-01T10:02:30+05:30' }),
    L({ event: 'start', id: 'p2', player: 'firefox', url: 'https://www.youtube.com/watch?v=abc', title: 'How dams work', artist: 'Some Channel', started: '2026-01-01T11:00:00+05:30' }),
    L({ event: 'start', id: 'p3', player: 'firefox', url: 'https://www.youtube.com/watch?v=xyz', title: 'Syn Tune', artist: 'Syn Band - Topic', started: '2026-01-01T12:00:00+05:30' }),
    'not json',
  ].join('\n'));
  const a = importers.importMprisHistory(f);
  assert.strictEqual(a.spotify_added, 1);
  assert.strictEqual(a.youtube_skipped_not_music, 1);
  assert.strictEqual(a.youtube_music_added, 1);
  assert.strictEqual(db.getSong('youtube:xyz').artist, 'Syn Band');
  const b = importers.importMprisHistory(f);
  assert.strictEqual(b.spotify_added + b.youtube_music_added, 0, 'second import adds nothing');
});

test('snapshots: two snapshots of the same song work (old schema broke here), drops detected', () => {
  const t = (id, name) => ({ added_at: '2025-01-01T00:00:00Z', track: { id, name, artists: [{ name: 'Syn' }], album: { name: 'A', images: [] }, external_urls: { spotify: `https://open.spotify.com/track/${id}` } } });
  db.saveSnapshot([t('S1', 'One'), t('S2', 'Two')]);
  db.saveSnapshot([t('S1', 'One')]);
  assert.strictEqual(db.getAllSnapshots().length, 2);
  assert.deepStrictEqual(db.getDroppedSongs().map(s => s.id), ['spotify:S2']);
  assert.strictEqual(db.getSong('spotify:S2').title, 'Two', 'dropped song is still kept');
});

test('removed songs: noticed between two checks, kept with notes, gone from the list when liked again', () => {
  const track = (id, name) => ({ added_at: '2024-08-27T07:44:54Z', track: { id, name, artists: [{ name: 'Fixture Artist' }], album: { name: 'Fixture', images: [] }, external_urls: { spotify: `https://open.spotify.com/track/${id}` }, duration_ms: 200000 } });
  const [A, B, C] = [track('rmA', 'Stays'), track('rmB', 'Leaves and returns'), track('rmC', 'Leaves')];
  const before = db.conn().prepare('SELECT COUNT(*) AS n FROM songs').get().n;
  // The snapshot test above left two checks behind; look only at this test's songs.
  const mine = rep => rep.removed.filter(x => x.source_id.startsWith('rm'));
  const checksBefore = db.getRemovalReport().watch.checks;
  const s1 = db.saveSnapshot([A, B, C]);
  assert.strictEqual(mine(db.getRemovalReport()).length, 0, 'first check with these songs: none of them is removed');
  db.addNote('spotify:rmC', 'heard this at the wedding', 45);
  const s2 = db.saveSnapshot([A, C]);            // B unliked
  let r = db.getRemovalReport();
  assert.deepStrictEqual(mine(r).map(x => x.id), ['spotify:rmB']);
  const s3 = db.saveSnapshot([A, B]);            // B liked again, C unliked
  const s4 = db.saveSnapshot([A, B]);            // a later check must not move "noticed"
  r = db.getRemovalReport();
  assert.deepStrictEqual(mine(r).map(x => x.id), ['spotify:rmC'], 'B came back, so only C is listed');
  const c = mine(r)[0];
  const created = id => db.conn().prepare('SELECT created_at FROM snapshots WHERE id = ?').get(id).created_at;
  assert.strictEqual(c.last_present_at, created(s2.snapshotId));
  assert.strictEqual(c.noticed_at, created(s3.snapshotId), 'noticed = first check without it, not the latest check');
  assert.strictEqual(c.noticed_check_id, s3.snapshotId);
  assert.strictEqual(c.liked_added_at, '2024-08-27T07:44:54Z', 'the like date is kept');
  assert.strictEqual(c.notes[0].body, 'heard this at the wedding');
  assert.strictEqual(c.in_liked, 0);
  assert.strictEqual(db.conn().prepare('SELECT COUNT(*) AS n FROM songs').get().n, before + 3, 'the removed song row is still in the archive');
  assert.strictEqual(r.watch.checks, checksBefore + 4);
  assert.ok(r.watch.since <= created(s1.snapshotId));
  assert.strictEqual(r.watch.last_check, created(s4.snapshotId));
  assert.strictEqual(r.watch.guarding, 2);
  const check3 = r.checks.find(k => k.id === s3.snapshotId);
  assert.deepStrictEqual([check3.added, check3.missing], [1, 1]);
  assert.strictEqual(r.checks.find(k => k.id === s4.snapshotId).missing, 0);
  assert.deepStrictEqual(db.getDroppedSongs().map(x => x.id).filter(i => i.includes(':rm')), ['spotify:rmC'], 'the old endpoint agrees');
});

test('cross-links: a song knows the playlists it is in, recent plays come newest first with their song', () => {
  const [a, b] = fx.SONGS;
  const p = db.savePlaylist({ kind: 'prompt', name: 'Link test', prompt: 'x' }, [{ song_id: a.id, reason: 'r' }]);
  assert.ok(db.getPlaylistsForSong(a.id).some(x => x.id === p.id && x.kind === 'prompt'));
  assert.ok(!db.getPlaylistsForSong(b.id).some(x => x.id === p.id));
  const plays = db.getRecentPlays(5);
  assert.strictEqual(plays.length, 5);
  assert.ok(plays[0].played_at >= plays[4].played_at, 'newest first');
  assert.ok(plays[0].title && plays[0].id, 'each play carries its song');
});
