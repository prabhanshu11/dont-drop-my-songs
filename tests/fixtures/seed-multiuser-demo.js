// SYNTHETIC DEMO PEOPLE - NOT REAL. For screenshots and manual checks of the multi-user screens
// without any Spotify login. Writes into the databases named by the env of a TEST server:
//   SONGS_DB (owner, untouched here), SONGS_REGISTRY_DB, SONGS_USERS_DIR, SESSION_SECRET
// Creates one guest with a small library (the synthetic fixture), access requests in several
// states, and prints a signed session cookie for the guest:  ddms_sid=<value>
//
//   SONGS_DB=... SONGS_REGISTRY_DB=... SONGS_USERS_DIR=... SESSION_SECRET=... node tests/fixtures/seed-multiuser-demo.js
const crypto = require('crypto');
const database = require('../../database');
const { openRegistry } = require('../../registry');
const fx = require('./synthetic-history');

if (!process.env.SESSION_SECRET || !process.env.SONGS_REGISTRY_DB) { console.error('set SESSION_SECRET and SONGS_REGISTRY_DB (a test copy)'); process.exit(2); }
const reg = openRegistry();
const guest = database.forUser('demo-guest');
if (!guest.songCount()) {
  fx.SONGS.forEach((s, i) => guest.upsertSong({ ...s, source: 'spotify', source_id: s.id.split(':')[1], liked_added_at: `2025-0${1 + (i % 9)}-1${i % 10}T18:2${i % 10}:00Z` }));
  for (const e of fx.events()) guest.addListenEvent(e);
  const t = s => ({ added_at: `2025-03-0${1 + (Number(s.id.slice(-1)) % 9)}T10:00:00Z`, track: { id: s.id.split(':')[1], name: s.title, artists: [{ name: s.artist }], album: { name: 'Synthetic', images: [] } } });
  guest.saveSnapshot(fx.SONGS.map(t));
  guest.saveSnapshot(fx.SONGS.slice(1).map(t));     // one simulated removal
  guest.addNote(fx.SONGS[2].id, 'Synthetic demo note: the bridge at 1:10', 70);
}
reg.upsertUser({ spotify_id: 'demo-guest', role: 'user', display_name: 'Demo Guest', email: 'demo.guest@example.com' });
reg.setUserCheck('demo-guest', true, `${fx.SONGS.length - 1} liked songs`);
const mk = (name, email, note, status, ip) => {
  if (reg.listRequests().some(r => r.email === email)) return;
  const { request } = reg.createRequest({ name, email, note, ip }, { perIpPerHour: 99 });
  if (status === 'approved') reg.approve(request.id);
  if (status === 'failed') { reg.approve(request.id); reg.leaseNextJob(); reg.finishJob(request.id, false, 'Demo: the Spotify form said the email is not a Spotify account'); }
  if (status === 'declined') reg.decline(request.id);
};
mk('Asha Verma', 'asha.verma@example.com', 'We met at the Pune meetup. I lose songs from my likes all the time <b>really</b>.', 'pending', 'demo1');
mk('Rohan D\'Souza', 'rohan.dsouza@example.com', '', 'failed', 'demo2');
mk('Meera Iyer', 'meera.iyer@example.com', 'Friend of Shreya.', 'approved', 'demo3');
const sid = reg.createSession({ spotify_id: 'demo-guest', role: 'user', via: 'spotify' });
const sig = crypto.createHmac('sha256', process.env.SESSION_SECRET).update(sid).digest('base64url');
console.log(`ddms_sid=${sid}.${sig}`);
