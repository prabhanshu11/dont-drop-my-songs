// SYNTHETIC FIXTURE - NOT HIS DATA. Used only by tests, only in an in-memory DB.
// Four weeks of made-up listening: weekday mornings = a "focus" set, weekend late nights =
// a "party" set, plus a "rainy evening" pair he always plays together, and some skips.
const moment = require('moment');

const SONGS = [
  ...['Focus A', 'Focus B', 'Focus C', 'Focus D'].map((t, i) => ({ id: `spotify:syn-focus-${i}`, title: t, artist: 'Synthetic Quartet' })),
  ...['Party A', 'Party B', 'Party C', 'Party D'].map((t, i) => ({ id: `spotify:syn-party-${i}`, title: t, artist: 'Synthetic DJ' })),
  ...['Rain A', 'Rain B', 'Rain C'].map((t, i) => ({ id: `spotify:syn-rain-${i}`, title: t, artist: 'Synthetic Strings' })),
];

function events() {
  const out = [];
  const base = moment('2026-01-05T00:00:00+05:30').utcOffset('+05:30'); // a Monday
  let k = 0;
  const play = (t, song, secs) => out.push({
    song_id: song.id, played_at: t.format(), ended_at: t.clone().add(secs, 's').format(),
    listened_s: secs, origin: 'synthetic', origin_key: `syn:${k++}`,
  });
  for (let d = 0; d < 28; d++) {
    const day = base.clone().add(d, 'days');
    const dow = day.isoWeekday();
    if (dow <= 5) {                       // weekday 09:00 focus session
      let t = day.clone().hour(9);
      for (const s of SONGS.slice(0, 4)) { play(t, s, 200); t = t.clone().add(210, 's'); }
      play(t, SONGS[4], 5);               // a skip: must not count
    } else {                              // weekend 23:30 party session
      let t = day.clone().hour(23).minute(30);
      for (const s of SONGS.slice(4, 8)) { play(t, s, 180); t = t.clone().add(190, 's'); }
    }
    if (d % 3 === 0) {                    // rain set every third evening at 19:00
      let t = day.clone().hour(19);
      for (const s of SONGS.slice(8, 11)) { play(t, s, 240); t = t.clone().add(250, 's'); }
    }
  }
  return out;
}

module.exports = { SONGS, events, LABEL: 'SYNTHETIC FIXTURE - NOT HIS DATA' };
