// Archive UI, arranged by what he comes to do: Today (what changed), Library (the log of likes),
// Removed (gone from Spotify, remembered here), Ask (the agent and its answers), Listening (plays
// and the groups in them). One song record opens from every list. Talks only to this server's /api routes.
// Typed text is sacred: every editor autosaves to localStorage on each keystroke, is restored
// after a reload, and is cleared only after the server confirms the save. Nothing here
// re-renders an editor that holds unsaved text except his own navigation (the draft follows).
document.addEventListener('DOMContentLoaded', () => {
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const mmss = s => (s == null ? '' : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`);
  const parsePos = v => { const m = String(v || '').trim().match(/^(\d+):([0-5]?\d)$/); return m ? Number(m[1]) * 60 + Number(m[2]) : (/^\d+$/.test(String(v).trim()) ? Number(v) : null); };
  const fmt = (ts, o) => (ts ? new Date(ts).toLocaleString('en-GB', o) : '');
  const when = ts => fmt(ts, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  const date = ts => fmt(ts, { day: 'numeric', month: 'short', year: 'numeric' });
  const day = ts => fmt(ts, { day: 'numeric', month: 'short' });
  const hm = ts => fmt(ts, { hour: '2-digit', minute: '2-digit' });
  const clock = () => new Date().toLocaleTimeString('en-GB');
  const num = n => Number(n || 0).toLocaleString('en-GB');
  const plural = (n, one, many = one + 's') => `${num(n)} ${n === 1 ? one : many}`;
  const sourceName = s => ({ spotify: 'Spotify', youtube: 'YouTube' }[s] || s || '');
  const elapsed = ms => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
  // "2 years 3 months", "5 months", "12 days": how long between two moments, in plain words.
  function span(from, to = Date.now()) {
    const a = new Date(from), b = new Date(to);
    let months = (b.getFullYear() - a.getFullYear()) * 12 + b.getMonth() - a.getMonth() - (b.getDate() < a.getDate() ? 1 : 0);
    if (months < 1) { const d = Math.floor((b - a) / 864e5); return d < 1 ? 'less than a day' : plural(d, 'day'); }
    const y = Math.floor(months / 12); months %= 12;
    return [y ? plural(y, 'year') : '', months ? plural(months, 'month') : ''].filter(Boolean).join(' ');
  }
  const ago = ts => { const m = Math.floor((Date.now() - new Date(ts)) / 6e4); return m < 1 ? 'just now' : m < 60 ? `${plural(m, 'minute')} ago` : m < 48 * 60 ? `${plural(Math.floor(m / 60), 'hour')} ago` : `${plural(Math.floor(m / 1440), 'day')} ago`; };
  // Every change carries the session's CSRF token (session.js put it in window.DDMS).
  const api = async (url, opts = {}) => {
    const headers = { 'Content-Type': 'application/json' };
    if (opts.method && opts.method !== 'GET' && window.DDMS) headers['X-CSRF-Token'] = window.DDMS.csrf;
    const r = await fetch(String(url).replace(/^\//, ''), { ...opts, headers, body: opts.body ? JSON.stringify(opts.body) : undefined, credentials: 'same-origin' });
    const j = await r.json().catch(() => ({}));
    if (r.status === 401 && window.DDMS && window.DDMS.user && !sessionStorage.getItem('ddms-relogin')) {
      sessionStorage.setItem('ddms-relogin', '1');      // the session ended (logged out elsewhere, access removed): show the gate once
      location.reload();
    }
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  };
  const art = (s, cls = 'art') => (s.album_image ? `<img src="${esc(s.album_image)}" class="${cls}" alt="" loading="lazy" decoding="async">` : `<span class="${cls} none" aria-hidden="true"></span>`);
  const spotifySearch = (title, artist) => `https://open.spotify.com/search/${encodeURIComponent(`${title} ${artist || ''}`.trim())}`;

  // ---- theme: auto / light / dark, remembered; one button that says what it is on ----
  const THEMES = ['auto', 'light', 'dark'];
  const themeNow = () => { try { return localStorage.getItem('ddms-theme') || 'auto'; } catch { return 'auto'; } };
  function paintTheme() {
    const t = THEMES.includes(themeNow()) ? themeNow() : 'auto';
    if (t === 'auto') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = t;
    $('#theme-cycle').textContent = `${t[0].toUpperCase()}${t.slice(1)}`;
    $('#theme-cycle').setAttribute('aria-label', `Colour theme: ${t}. Tap to change.`);
  }
  $('#theme-cycle').addEventListener('click', () => { localStorage.setItem('ddms-theme', THEMES[(THEMES.indexOf(themeNow()) + 1) % 3]); paintTheme(); });
  paintTheme();

  // ---- drafts: never lose typed text ----
  const DRAFT = 'ddms-draft:';
  const draftGet = k => { try { return JSON.parse(localStorage.getItem(DRAFT + k)); } catch { return null; } };
  const draftSet = (k, v) => localStorage.setItem(DRAFT + k, JSON.stringify(v));
  const draftClear = k => localStorage.removeItem(DRAFT + k);
  function bindDraft(key, fields, statusEl) {   // fields: { name: element }
    const saved = draftGet(key);
    if (saved) for (const [n, el] of Object.entries(fields)) if (saved[n] != null) el.value = saved[n];
    const save = () => {
      draftSet(key, Object.fromEntries(Object.entries(fields).map(([n, el]) => [n, el.value])));
      if (statusEl) statusEl.textContent = `Draft saved ${clock()}`;
    };
    for (const el of Object.values(fields)) el.addEventListener('input', save);
    return !!saved;
  }

  // ---- sections ----
  // Today is the landing view. A reload within half an hour comes back to where he was (a typed
  // prompt or an open answer stays in front of him); after that the app opens on Today again.
  const TABS = ['today', 'library', 'removed', 'ask', 'listening', 'spotify', 'people'];
  const OLD_TABS = { auto: 'listening', saved: 'ask' };
  $$('.archive-tab').forEach(t => t.addEventListener('click', () => showTab(t.dataset.atab)));
  function showTab(name) {
    name = OLD_TABS[name] || name;
    if (!TABS.includes(name) || (name === 'people' && !isOwner())) name = 'today';
    $$('.archive-tab').forEach(x => { const on = x.dataset.atab === name; x.classList.toggle('active', on); x.setAttribute('aria-current', on ? 'page' : 'false'); });
    $$('.atab-content').forEach(x => x.classList.toggle('active', x.id === `atab-${name}`));
    localStorage.setItem('ddms-tab', name);
    localStorage.setItem('ddms-tab-at', String(Date.now()));
    window.scrollTo(0, 0);
    if (name === 'today') loadToday();
    if (name === 'removed') loadRemoved();
    if (name === 'ask') loadEarlier();
    if (name === 'listening') loadListening();
    if (name === 'spotify') loadSpotifyState();
    if (name === 'people' && window.ddmsPeople) window.ddmsPeople.load();
  }
  const isOwner = () => !!(window.DDMS && window.DDMS.user && window.DDMS.user.role === 'owner');
  // Links that work the same everywhere: a song row opens that song's record, a "go to" button
  // changes section, a playlist name opens that playlist where it lives.
  document.addEventListener('click', e => {
    const g = e.target.closest('[data-goto]');
    if (g) return showTab(g.dataset.goto);
    const pl = e.target.closest('[data-open-playlist]');
    if (pl) return openPlaylist(pl.dataset.openPlaylist, pl.dataset.kind);
    const r = e.target.closest('[data-song]');
    if (r && !e.target.closest('a, button')) openPanel(r.dataset.song);
  });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const r = e.target.matches && e.target.matches('[data-song]') ? e.target : null;
    if (r) { e.preventDefault(); openPanel(r.dataset.song); }
  });
  // When he last opened the app, for "since you last looked" on Today. A visit lasts six hours.
  let prevVisit = Number(localStorage.getItem('ddms-prev-visit')) || 0;
  (function markVisit() {
    const cur = Number(localStorage.getItem('ddms-visit')) || 0;
    if (!cur || Date.now() - cur > 6 * 3600e3) {
      if (cur) { prevVisit = cur; localStorage.setItem('ddms-prev-visit', String(cur)); }
      localStorage.setItem('ddms-visit', String(Date.now()));
    }
  })();

  // ---- library: the log of likes ----
  let library = [];
  let listening = {};
  let removedInfo = new Map();     // song id -> removal facts, from /api/removed
  let watch = null;
  let openSong = null;
  let filter = 'all';
  let libraryReady = null;
  const skeleton = n => `<div class="skeleton-rows" aria-hidden="true">${'<span></span>'.repeat(n)}</div>`;

  async function loadLibrary() {
    if (!library.length) $('#lib-list').innerHTML = skeleton(8);
    const [d, rem] = await Promise.all([api('/api/library'), api('/api/removed').catch(() => null)]);
    library = d.songs;
    listening = d.listening || {};
    takeRemoved(rem);
    const liked = library.filter(s => s.liked_added_at).map(s => s.liked_added_at).sort();
    $('#lib-count').textContent = num(d.total);
    $('#lib-total').textContent = num(d.total);
    $('#count-all').textContent = num(d.total);
    $('#count-notes').textContent = num(library.filter(s => s.note_count).length);
    $('#lib-span').textContent = liked.length
      ? `First like ${date(liked[0])}. Newest ${date(liked[liked.length - 1])}. Each one with the moment you liked it.`
      : (d.total ? 'None of these has a like date yet. Connect Spotify to bring in your likes with their dates.' : '');
    renderLibrary();
  }
  function takeRemoved(rem) {
    if (!rem) return;
    watch = rem;
    removedInfo = new Map(rem.removed.map(r => [r.id, r]));
    $('#nav-removed').textContent = num(rem.removed.length);
    $('#nav-removed').classList.toggle('has', rem.removed.length > 0);
    $('#spotify-pill').textContent = rem.spotify_login_stored ? 'Spotify: on' : 'Spotify: off';
  }

  function emptyLibrary(q) {
    if (q) return `<div class="empty"><h2>No kept song matches "${esc(q)}"</h2><p>Search looks at title, artist and album.</p></div>`;
    if (filter === 'notes') return '<div class="empty"><h2>No notes yet</h2><p>Open a song and write what it means to you, or mark a moment in the track. The agent reads your notes when you ask it for songs.</p></div>';
    return `<div class="empty"><h2>Nothing kept yet</h2><p>${isOwner() ? 'Songs arrive two ways: plays in the Spotify app on this laptop (read every 30 minutes), and your liked songs once Spotify is connected.' : 'Your liked songs arrive at the first check after you log in with Spotify, and your plays every 30 minutes after that.'}</p><button type="button" class="btn" data-goto="spotify">Connect Spotify</button></div>`;
  }

  // One song row for every list in the app. Tapping it anywhere opens that song's record.
  const ROW_H = 64;
  function songRow(s, meta) {
    const rm = removedInfo.has(s.id);
    return `<div class="lib-row${openSong === s.id ? ' selected' : ''}${rm ? ' is-removed' : ''}" data-song="${esc(s.id)}" role="button" tabindex="0">
      ${art(s)}
      <div class="lib-main"><div class="lib-title">${esc(s.title)}</div>
        <div class="lib-artist">${rm ? '<span class="tag tag-kept">Removed, kept here</span> ' : ''}${s.note_count ? `<span class="tag">${plural(s.note_count, 'note')}</span> ` : ''}${esc(s.artist || 'Unknown artist')}</div></div>
      <div class="lib-album">${esc(s.album || '')}</div>
      <div class="lib-meta">${meta}</div>
    </div>`;
  }
  const likeMeta = s => (s.liked_added_at ? `<span>${esc(day(s.liked_added_at))}</span><span>${esc(hm(s.liked_added_at))}</span>` : `<span>${s.plays ? plural(s.plays, 'play') : ''}</span><span>no like date</span>`);

  function renderLibrary() {
    const q = $('#lib-search').value.trim().toLowerCase();
    // A timeline of likes: newest first, grouped by year, then month. Songs known only from plays come last.
    const rows = library.filter(s =>
      (!q || `${s.title} ${s.artist} ${s.album}`.toLowerCase().includes(q)) && (filter === 'all' || (filter === 'notes' && s.note_count)))
      .sort((a, b) => String(b.liked_added_at || '').localeCompare(String(a.liked_added_at || '')));
    const years = new Map(), groups = [];
    for (const s of rows) {
      const d = s.liked_added_at ? new Date(s.liked_added_at) : null;
      const y = d ? d.getFullYear() : 0, key = d ? `${y}-${d.getMonth()}` : 'none';
      if (!groups.length || groups[groups.length - 1].key !== key) groups.push({ key, y, label: d ? d.toLocaleDateString('en-GB', { month: 'long' }) : 'Seen in plays, never liked', rows: [] });
      groups[groups.length - 1].rows.push(s);
      if (y) years.set(y, (years.get(y) || 0) + 1);
    }
    let html = '', year = null;
    for (const g of groups) {
      if (g.y !== year) {
        year = g.y;
        html += `<h2 class="year" id="year-${g.y || 'none'}">${g.y ? `<span class="year-n">${g.y}</span><span class="year-c">${plural(years.get(g.y), 'song')} liked</span>` : '<span class="year-n small">No like date</span>'}</h2>`;
      }
      html += `<section class="month" style="contain-intrinsic-size:auto ${g.rows.length * ROW_H + 44}px"><h3 class="group"><span>${esc(g.label)}${g.y ? ` ${g.y}` : ''}</span><span class="count">${num(g.rows.length)}</span></h3>${g.rows.map(s => songRow(s, likeMeta(s))).join('')}</section>`;
    }
    $('#lib-list').innerHTML = rows.length ? html : emptyLibrary(q);
    paintYears(years);
  }

  // The shape of the archive: one bar per year of likes. Tap a year to jump to it.
  function paintYears(years) {
    const el = $('#year-strip');
    if (!years.size) { el.innerHTML = ''; el.classList.add('hidden'); return; }
    el.classList.remove('hidden');
    const ys = [...years.keys()].sort(), max = Math.max(...years.values());
    const all = [];
    for (let y = ys[0]; y <= ys[ys.length - 1]; y++) all.push(y);
    el.style.setProperty('--n', all.length);
    el.innerHTML = all.map(y => {
      const n = years.get(y) || 0;
      return `<button type="button" class="year-bar" data-year="${y}" ${n ? '' : 'disabled'} aria-label="${y}, ${plural(n, 'song')} liked">
        <span class="yb-count">${num(n)}</span><span class="yb-track"><span class="yb-fill" style="height:${n ? Math.max(4, Math.round(n / max * 100)) : 0}%"></span></span><span class="yb-year">${y}</span></button>`;
    }).join('');
  }
  $('#year-strip').addEventListener('click', e => {
    const b = e.target.closest('.year-bar');
    const h = b && document.getElementById(`year-${b.dataset.year}`);
    if (h) h.scrollIntoView({ block: 'start' });
  });
  let searchTimer = null;
  $('#lib-search').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(renderLibrary, 140); });
  $$('.chip[data-filter]').forEach(c => c.addEventListener('click', () => {
    filter = c.dataset.filter;
    $$('.chip[data-filter]').forEach(x => x.setAttribute('aria-pressed', String(x === c)));
    renderLibrary();
  }));
  const markSelected = () => $$('[data-song]').forEach(r => r.classList.toggle('selected', r.dataset.song === openSong));

  // ---- today: what changed, without a tap ----
  async function loadToday() {
    const el = $('#today-view');
    if (!el.children.length) el.innerHTML = skeleton(6);
    try { await libraryReady; } catch { return; }
    const [rec, pls] = await Promise.all([api('/api/listening/recent?limit=6').catch(() => ({ plays: [] })), api('/api/playlists').catch(() => [])]);
    const w = watch ? watch.watch : { checks: 0 }, removed = watch ? watch.removed : [];
    const liked = library.filter(s => s.liked_added_at).sort((a, b) => String(b.liked_added_at).localeCompare(String(a.liked_added_at)));
    const since = t => liked.filter(s => new Date(s.liked_added_at) > t).length;
    const now = new Date(), week = since(now - 7 * 864e5), month = since(new Date(now.getFullYear(), now.getMonth(), 1));
    const plays = [...rec.plays].sort((a, b) => new Date(b.played_at) - new Date(a.played_at)).slice(0, 5);
    const answer = pls.find(p => p.kind === 'prompt');
    el.innerHTML = `<div class="today">
      <div class="today-col">
        <section class="today-block guard${removed.length ? ' has-removed' : ''}">
          <h2 class="figure small">${removed.length ? `${num(removed.length)} removed from your likes` : 'Nothing removed'}</h2>
          <p class="lede">${w.checks ? `${removed.length ? 'Still kept here. ' : ''}Last check of your Spotify likes ${esc(ago(w.last_check))}. ${num(w.guarding)} songs guarded since ${esc(date(w.since))}.` : 'Not watching yet: no check of your Spotify likes has been made.'}</p>
          ${removed.slice(0, 3).map(r => songRow(r, `<span>noticed</span><span>${esc(day(r.noticed_at))}</span>`)).join('')}
          <p class="row"><button type="button" class="btn${removed.length ? ' btn-primary' : ''}" data-goto="removed">${removed.length ? 'See them and get them back' : (w.checks ? 'How the watch works' : 'Start watching')}</button></p>
        </section>
        <section class="today-block">
          <h2 class="sec-title">Newly liked</h2>
          <p class="hint">${liked.length ? `${num(week)} in the last 7 days, ${num(month)} this month${prevVisit ? `, ${num(since(prevVisit))} since you last opened this on ${esc(when(prevVisit))}` : ''}. Likes are read from Spotify at each check.` : 'No likes with a date yet.'}</p>
          ${liked.slice(0, 7).map(s => songRow(s, likeMeta(s))).join('')}
          <p class="row"><button type="button" class="btn" data-goto="library">The whole log, ${num(library.length)} songs</button></p>
        </section>
      </div>
      <div class="today-col">
        <section class="today-block">
          <h2 class="sec-title">Lately played</h2>
          ${plays.length ? plays.map(p => songRow(p, `<span>${esc(day(p.played_at))}</span><span>${esc(hm(p.played_at))}</span>`)).join('') : '<p class="hint">No plays recorded yet.</p>'}
          <p class="row"><button type="button" class="btn" data-goto="listening">All plays and the groups in them</button></p>
        </section>
        <section class="today-block">
          <h2 class="sec-title">Ask</h2>
          ${isOwner() ? `<p class="hint">Ask the agent for songs or about your library. It reads this archive, your Spotify and the web.</p>
          ${answer ? `<button type="button" class="btn link-row" data-open-playlist="${answer.id}" data-kind="prompt"><span>Last answer</span><b>${esc(answer.name)}</b><span>${esc(day(answer.created_at))}</span></button>` : ''}
          <p class="row"><button type="button" class="btn btn-primary" data-goto="ask">Ask something</button></p>` : '<p class="hint">Ask is switched off for guests for now.</p>'}
        </section>
      </div></div>`;
  }

  // ---- the song record + notes: one drawer for the whole app ----
  function closePanel() {
    $('#song-panel').classList.add('hidden');
    $('#song-panel').innerHTML = '';
    document.body.classList.remove('panel-open');
    openSong = null;
    localStorage.removeItem('ddms-open-song');
    markSelected();
  }
  // From a song (or Today) to a saved answer or group: go to where it lives and unfold it.
  async function openPlaylist(id, kind) {
    if (window.innerWidth < 1100) closePanel();
    showTab(kind === 'prompt' ? 'ask' : 'listening');
    await (kind === 'prompt' ? loadEarlier() : loadSaved());
    const d = document.querySelector(`.fold-list details.playlist[data-id="${id}"]`);
    if (d) { d.open = true; d.scrollIntoView({ block: 'start' }); }
  }
  const byMoment = (a, b) => (a.track_pos_s == null) - (b.track_pos_s == null) || (a.track_pos_s ?? 0) - (b.track_pos_s ?? 0) || String(a.created_at).localeCompare(String(b.created_at));
  const noticedText = r => `Noticed between the check of ${when(r.last_present_at)} and the check of ${when(r.noticed_at)}`;

  async function openPanel(id) {
    openSong = id;
    localStorage.setItem('ddms-open-song', id);
    markSelected();
    const d = await api(`/api/songs/${encodeURIComponent(id)}`);
    if (openSong !== id) return;
    const s = d.song, dur = s.duration_s || null;
    const notes = [...d.notes].sort(byMoment);
    const rm = removedInfo.get(s.id);
    const lastPlay = d.plays.length ? d.plays[d.plays.length - 1].played_at : null;
    const status = rm ? `<b>Removed from your likes, kept here.</b> ${esc(noticedText(rm))}.`
      : s.in_liked ? `In your likes at the last check${watch && watch.watch.last_check ? `, ${esc(when(watch.watch.last_check))}` : ''}.`
        : 'Not among your liked songs. It is here because you played it.';
    const p = $('#song-panel');
    p.classList.remove('hidden');
    p.scrollTop = 0;
    document.body.classList.add('panel-open');
    p.innerHTML = `
      <div class="panel-bar"><button type="button" class="btn close-btn"><span class="narrow">Back</span><span class="wide">Close</span></button>
        ${s.url ? `<a class="btn" href="${esc(s.url)}" target="_blank" rel="noopener">Open in ${esc(sourceName(s.source))}</a>` : ''}</div>
      <div class="song-head">${art(s, 'cover')}
        <div><h2 class="song-title">${esc(s.title)}</h2>
        <p class="song-artist">${esc(s.artist || 'Unknown artist')}</p>${s.album ? `<p class="song-album">${esc(s.album)}</p>` : ''}</div></div>
      <dl class="facts">
        <div><dt>Liked</dt><dd>${s.liked_added_at ? `<b>${esc(when(s.liked_added_at))}</b><span>${esc(span(s.liked_added_at, rm ? rm.noticed_at : Date.now()))} ${rm ? 'in your likes' : 'ago'}</span>` : '<span>no like date</span>'}</dd></div>
        <div><dt>Played</dt><dd>${d.plays.length ? `<b>${plural(d.plays.length, 'time')}</b><span>last ${esc(when(lastPlay))}</span>` : `<span>no play recorded${listening.first ? ` since ${esc(date(listening.first))}, when the history starts` : ''}</span>`}</dd></div>
        <div class="${rm ? 'fact-removed' : ''}"><dt>Spotify</dt><dd><p class="fact-text">${status}</p></dd></div>
        ${dur ? `<div><dt>Length</dt><dd><span>${mmss(dur)}</span></dd></div>` : ''}
      </dl>
      ${rm ? `<p class="row"><a class="btn" href="${esc(spotifySearch(s.title, s.artist))}" target="_blank" rel="noopener">Find it again on Spotify</a></p>` : ''}
      ${d.playlists && d.playlists.length ? `<div class="in-lists"><h3>Picked in</h3>${d.playlists.map(x => `<button type="button" class="btn" data-open-playlist="${x.id}" data-kind="${esc(x.kind)}">${esc(x.name)}</button>`).join('')}</div>` : ''}
      ${d.plays.length > 1 ? `<details class="plays"><summary>Every play</summary><ol>${d.plays.map(x => `<li>${esc(when(x.played_at))}${x.listened_s != null ? `, listened ${mmss(x.listened_s)}` : ''}</li>`).join('')}</ol></details>` : ''}
      <form id="note-form" class="note-form">
        <label for="note-body" class="field-label">New note</label>
        <textarea id="note-body" name="body" rows="3" placeholder="The chorus, where you heard it, who it reminds you of"></textarea>
        ${dur ? `<div class="trackline" data-dur="${dur}">
          <div class="trackline-bar" role="slider" tabindex="0" aria-label="Moment in the track" aria-valuemin="0" aria-valuemax="${Math.floor(dur)}" aria-valuenow="0">
            <span class="rail"></span>
            ${notes.filter(n => n.track_pos_s != null).map(n => `<span class="tick" style="left:${Math.min(100, n.track_pos_s / dur * 100)}%"></span>`).join('')}
            <span class="cursor hidden"></span>
          </div>
          <div class="trackline-ends"><span>0:00</span><span>Tap the line to pick the moment</span><span>${mmss(dur)}</span></div>
        </div>` : ''}
        <div class="row">
          <label class="at">at <input name="pos" placeholder="m:ss" inputmode="numeric" autocomplete="off" aria-label="Moment in the track, minutes and seconds, optional"></label>
          <button type="button" class="btn clear-pos hidden">Whole song</button>
          <button class="btn btn-primary" type="submit">Add note</button>
        </div>
        <p class="status draft-status" role="status"></p>
      </form>
      <h3 class="notes-head">Notes <span class="count">${notes.length}</span></h3>
      <div id="notes-list">${notes.map(noteHtml).join('') || '<p class="hint">No notes yet. Write what this song is to you, or mark a moment in it.</p>'}</div>`;
    $('.close-btn', p).addEventListener('click', closePanel);
    const f = $('#note-form');
    const st = $('.draft-status', f);
    if (bindDraft(`new:${id}`, { body: f.body, pos: f.pos }, st) && (f.body.value || f.pos.value)) st.textContent = 'Unsaved draft restored';
    bindTrackline(f, dur);
    f.addEventListener('submit', async e => {
      e.preventDefault();
      const btn = $('button[type=submit]', f);
      btn.disabled = true;
      try {
        await api(`/api/songs/${encodeURIComponent(id)}/notes`, { method: 'POST', body: { body: f.body.value, track_pos: f.pos.value } });
        draftClear(`new:${id}`);                 // only after the server has the note
        await loadLibrary();
        openPanel(id);
      } catch (err) { st.textContent = `Not saved, your text is still here: ${err.message}`; st.classList.add('is-error'); btn.disabled = false; }
    });
    $$('.note', p).forEach(el => bindNote(el, id));
  }

  // The line under the note box is the track. Tapping it fills the "at" field; typing in the
  // field moves the marker. Both write the same input, so the draft autosave covers both.
  function bindTrackline(f, dur) {
    const bar = $('.trackline-bar', f), clear = $('.clear-pos', f);
    const paint = () => {
      const v = parsePos(f.pos.value);
      clear.classList.toggle('hidden', !f.pos.value);
      if (!bar) return;
      const c = $('.cursor', bar);
      c.classList.toggle('hidden', v == null);
      if (v != null) { c.style.left = `${Math.min(100, v / dur * 100)}%`; bar.setAttribute('aria-valuenow', String(v)); bar.setAttribute('aria-valuetext', mmss(v)); }
    };
    const set = secs => { f.pos.value = secs == null ? '' : mmss(Math.max(0, Math.min(dur || secs, secs))); f.pos.dispatchEvent(new Event('input', { bubbles: true })); };
    f.pos.addEventListener('input', paint);
    clear.addEventListener('click', () => set(null));
    if (bar) {
      bar.addEventListener('click', e => { const r = bar.getBoundingClientRect(); set(Math.round((e.clientX - r.left) / r.width * dur)); });
      bar.addEventListener('keydown', e => {
        const step = { ArrowLeft: -5, ArrowRight: 5, ArrowDown: -1, ArrowUp: 1 }[e.key];
        if (step) { e.preventDefault(); set((parsePos(f.pos.value) ?? 0) + step); }
      });
    }
    paint();
  }

  function noteHtml(n) {
    return `<div class="note" data-id="${n.id}">
      <div class="note-when">${n.track_pos_s != null ? `<span class="pos">@${mmss(n.track_pos_s)}</span>` : '<span class="whole">whole song</span>'}
        <button type="button" class="btn btn-quiet edit-btn">Edit</button></div>
      <div class="note-main">
        <div class="note-body">${esc(n.body)}</div>
        <div class="note-foot"><span class="note-time">written ${esc(when(n.created_at))}${n.updated_at ? `, edited ${esc(when(n.updated_at))}` : ''}</span></div>
        <form class="note-edit hidden"><textarea name="body" rows="3" aria-label="Edit note">${esc(n.body)}</textarea>
          <div class="row"><label class="at">at <input name="pos" placeholder="m:ss" inputmode="numeric" autocomplete="off" value="${n.track_pos_s != null ? mmss(n.track_pos_s) : ''}"></label>
          <button class="btn btn-primary" type="submit">Save</button><button class="btn cancel" type="button">Cancel</button></div>
          <p class="status" role="status"></p></form>
      </div>
    </div>`;
  }
  function bindNote(el, songId) {
    const id = el.dataset.id;
    const f = $('.note-edit', el), st = $('.status', f);
    const open = () => { f.classList.remove('hidden'); $('.note-body', el).classList.add('hidden'); $('.note-foot', el).classList.add('hidden'); $('.edit-btn', el).classList.add('hidden'); };
    if (bindDraft(`edit:${id}`, { body: f.body, pos: f.pos }, st)) { open(); st.textContent = 'Unsaved edit restored'; }
    $('.edit-btn', el).addEventListener('click', () => { open(); f.body.focus(); });
    $('.cancel', f).addEventListener('click', () => { draftClear(`edit:${id}`); openPanel(songId); });
    f.addEventListener('submit', async e => {
      e.preventDefault();
      try {
        await api(`/api/notes/${id}`, { method: 'PUT', body: { body: f.body.value, track_pos: f.pos.value } });
        draftClear(`edit:${id}`);
        openPanel(songId);
      } catch (err) { st.textContent = `Not saved, your text is still here: ${err.message}`; st.classList.add('is-error'); }
    });
  }

  // ---- removed from Spotify, remembered here ----
  async function loadRemoved() {
    const el = $('#removed-view');
    if (!el.children.length) el.innerHTML = skeleton(4);
    let r;
    try { r = await api('/api/removed'); } catch (e) { el.innerHTML = `<div class="empty"><h2>This did not load</h2><p>${esc(e.message)}</p></div>`; return; }
    takeRemoved(r);
    const w = r.watch, n = r.removed.length;
    if (!w.checks) {
      el.innerHTML = `<h2 class="figure">Not watching yet</h2>
        <p class="lede">A removal is found by comparing two checks of your Spotify likes, and no check has been made. Log in once under Spotify and the first one is taken.</p>
        <p class="row"><button type="button" class="btn btn-primary" data-goto="spotify">Connect Spotify</button></p>`;
      return;
    }
    const stale = Date.now() - new Date(w.last_check) > 36 * 3600e3;
    el.innerHTML = `
      ${n ? `<p class="figure">${num(n)}</p><h2 class="view-title after-figure">${n === 1 ? 'song' : 'songs'} removed from your Spotify likes, still kept here</h2>` : '<h2 class="figure">Nothing removed</h2>'}
      <p class="lede">${n ? `Found by comparing checks of your Spotify likes since ${esc(date(w.since))}.` : `Every song from the first check on ${esc(date(w.since))} is still in your Spotify likes.`}</p>
      <dl class="watch">
        <div><dt>Watching since</dt><dd><b>${esc(date(w.since))}</b><span>${esc(hm(w.since))}, the first check</span></dd></div>
        <div><dt>Last check</dt><dd><b>${esc(ago(w.last_check))}</b><span>${esc(when(w.last_check))}</span></dd></div>
        <div><dt>Guarding</dt><dd><b>${num(w.guarding)}</b><span>liked songs at the last check</span></dd></div>
        <div><dt>Checks made</dt><dd><b>${num(w.checks)}</b><span>one every night at 00:00</span></dd></div>
      </dl>
      ${stale ? `<p class="notice"><strong>The last check is ${esc(ago(w.last_check).replace(' ago', ''))} old.</strong> Checks run at midnight only while this app is running${r.spotify_login_stored ? '' : ' and a Spotify login is stored, and none is stored now'}. A removal in the gap is still found at the next check, but its date is only known to lie in the gap.</p>` : ''}
      ${!stale && !r.spotify_login_stored ? '<p class="notice"><strong>No Spotify login is stored.</strong> The nightly check cannot run until you log in once under Spotify.</p>' : ''}
      ${n ? `<div class="removed-list">${r.removed.map(removedHtml).join('')}</div>`
        : `<div class="removed-none"><p><b>What you will see here when a song goes.</b> Its name and cover, the two checks its removal fell between, the moment you had liked it, your plays and notes for it, and a link to find it again. The record itself is never deleted from this archive.</p></div>`}
      <p class="notice quiet"><strong>Before ${esc(date(w.since))} is out of reach.</strong> Spotify keeps no record of songs you unliked, so anything removed before the first check cannot be recovered, here or anywhere.</p>
      <details class="checks"><summary>Check log <span class="count">${num(r.checks.length)}${w.checks > r.checks.length ? ` of ${num(w.checks)}` : ''}</span></summary>
        <table><thead><tr><th>Check</th><th>Liked songs</th><th>New</th><th>Missing</th></tr></thead><tbody>
        ${r.checks.map(c => `<tr><td>${esc(when(c.created_at))}</td><td>${num(c.total_tracks)}</td><td>${c.first ? 'first check' : (c.added ? `+${num(c.added)}` : '0')}</td><td>${c.first ? '' : (c.missing ? `<b>${num(c.missing)} gone</b>` : '0')}</td></tr>`).join('')}
        </tbody></table>
        <p class="hint">"Missing" counts songs that were in the check before and not in this one. A song you like again leaves the list above.</p></details>`;
  }
  function removedHtml(r) {
    const n0 = r.notes[0];
    return `<article class="removed-card" data-id="${esc(r.id)}">
      ${art(r, 'cover')}
      <div class="rc-main">
        <p><span class="tag tag-kept">Removed from Spotify likes, kept here</span></p>
        <h3 class="rc-title">${esc(r.title)}</h3>
        <p class="rc-artist">${esc(r.artist || 'Unknown artist')}${r.album ? `, ${esc(r.album)}` : ''}</p>
        <dl class="rc-facts">
          <div><dt>Noticed</dt><dd>between the check of <b>${esc(when(r.last_present_at))}</b> and the check of <b>${esc(when(r.noticed_at))}</b></dd></div>
          <div><dt>Liked</dt><dd>${r.liked_added_at ? `<b>${esc(when(r.liked_added_at))}</b>, in your likes for ${esc(span(r.liked_added_at, r.noticed_at))}` : 'no like date kept'}</dd></div>
          <div><dt>Played</dt><dd>${r.plays ? `${plural(r.plays, 'time')}, last ${esc(when(r.last_played))}` : 'no play recorded'}</dd></div>
          <div><dt>Notes</dt><dd>${n0 ? `<span class="rc-note">${n0.track_pos_s != null ? `<span class="pos">@${mmss(n0.track_pos_s)}</span> ` : ''}${esc(n0.body.length > 160 ? `${n0.body.slice(0, 160)}...` : n0.body)}</span>${r.notes.length > 1 ? ` and ${plural(r.notes.length - 1, 'more note')}` : ''}` : 'none'}</dd></div>
        </dl>
        <div class="row">
          <a class="btn btn-primary" href="${esc(spotifySearch(r.title, r.artist))}" target="_blank" rel="noopener">Find it again on Spotify</a>
          ${r.url ? `<a class="btn" href="${esc(r.url)}" target="_blank" rel="noopener">Old link</a>` : ''}
          <button type="button" class="btn open-record">Open its record</button>
        </div>
      </div></article>`;
  }
  $('#removed-view').addEventListener('click', e => {
    const b = e.target.closest('.open-record');
    if (!b) return;
    openPanel(b.closest('.removed-card').dataset.id);
  });

  // ---- playlists ----
  const clusterLabel = key => {
    const [type, rest] = String(key || '').split(/:(.*)/);
    if (type === 'time') return `part of day, ${rest}`;
    if (type === 'session') return `one sitting, ${when(rest)}`;
    return key || '';
  };
  const pushable = p => (p.items ? p.items.some(i => i.source === 'spotify') : true);
  // The server appends the outside-library and Spotify-change lists to the description as text.
  // They are shown as their own blocks from criteria, so cut them from the prose.
  const cleanDesc = p => String(p.description || '').split(/\n\nNot in your library: |\n\nDone on Spotify: /)[0];
  const trackUrl = o => { const m = String(o.spotify_uri || '').match(/^spotify:track:([A-Za-z0-9]+)$/); return m ? `https://open.spotify.com/track/${m[1]}` : spotifySearch(o.title, o.artist); };
  function playlistBody(p) {
    const c = p.criteria || {}, outside = c.outside_library || [], changes = c.spotify_changes || [];
    const count = (p.items || []).length || p.size || 0;
    return `
      <p class="pl-desc">${esc(cleanDesc(p))}</p>
      <p class="pl-meta">${p.kind === 'prompt' ? `You asked: "${esc(p.prompt)}"` : `From ${esc(clusterLabel(p.cluster_key))}`}</p>
      ${changes.length ? `<section class="changes"><h3>Changed on Spotify <span class="count">${changes.length}</span></h3><p class="hint">The agent did this because the prompt asked for it.</p><ul>${changes.map(x => `<li>${esc(x)}</li>`).join('')}</ul></section>` : ''}
      ${p.items && p.items.length ? `<h3 class="pl-sub">From your library <span class="count">${p.items.length}</span></h3>
        <ol class="pl-items">${p.items.map(i => `<li data-song="${esc(i.id)}" role="button" tabindex="0">${art(i)}<span class="pl-song"><b>${esc(i.title)}</b> <span class="pl-artist">${esc(i.artist || '')}</span></span>${i.reason ? `<span class="pl-reason">${esc(i.reason)}</span>` : ''}</li>`).join('')}</ol>` : (p.items ? '<p class="hint">No song from your library fits this.</p>' : '')}
      ${outside.length ? `<section class="outside"><h3 class="pl-sub">Not in your library <span class="count">${outside.length}</span></h3>
        <p class="hint">Suggested by the agent from Spotify or the web. Nothing was added anywhere.</p>
        <ul>${outside.map(o => `<li><span class="pl-song"><b>${esc(o.title)}</b> <span class="pl-artist">${esc(o.artist || '')}</span></span><span class="pl-reason">${esc(o.why || '')}</span>
          <a class="btn" href="${esc(trackUrl(o))}" target="_blank" rel="noopener">${/^spotify:track:/.test(o.spotify_uri || '') ? 'Open in Spotify' : 'Search Spotify'}</a></li>`).join('')}</ul></section>` : ''}
      <p class="pl-meta">${plural(count, 'song')}, made ${esc(when(p.created_at))}${c.agent ? `. Agent run${c.turns ? `: ${plural(c.turns, 'step')}` : ''}${c.cost_usd != null ? `, about USD ${Number(c.cost_usd).toFixed(2)}` : ''}` : (p.model ? `, ${esc(p.model)}` : '')}${c.rejected_ids ? `. ${plural(c.rejected_ids, 'pick')} not in your library left out` : ''}</p>
      <div class="row pl-actions">${p.spotify_playlist_id
        ? `<a class="btn" target="_blank" rel="noopener" href="https://open.spotify.com/playlist/${esc(p.spotify_playlist_id)}">Already on Spotify, open it</a>`
        : pushable(p) && count ? `<button type="button" class="btn push-btn" data-id="${p.id}">Push to Spotify</button><span class="hint">Creates a private playlist there. Only when you press.</span>` : '<span class="hint">No Spotify songs in this one, so there is nothing to push.</span>'}</div>
      <p class="status push-status" role="status"></p>`;
  }
  const playlistHtml = p => `<article class="playlist" data-id="${p.id}"><h2 class="pl-name">${esc(p.name)}</h2>${playlistBody(p)}</article>`;
  const playlistFolded = p => {
    const out = ((p.criteria || {}).outside_library || []).length;
    return `<details class="playlist" data-id="${p.id}"><summary><span class="pl-name">${esc(p.name)}</span>
      <span class="pl-sum">${plural((p.items || []).length || p.size || 0, 'song')}${out ? ` and ${out} outside your library` : ''}, ${p.kind === 'prompt' ? 'asked' : 'automatic'} ${esc(day(p.created_at))}${p.spotify_playlist_id ? ', on Spotify' : ''}</span></summary>${playlistBody(p)}</details>`;
  };
  function bindPush(root) {
    $$('.push-btn', root).forEach(b => b.addEventListener('click', async () => {   // the only path to Spotify from this page: this press
      const st = $('.push-status', b.closest('.playlist'));
      st.classList.remove('is-error');
      st.textContent = 'Pushing to Spotify...';
      b.disabled = true;
      try {   // the server uses the Spotify login stored for this person; the page holds no token
        const r = await api(`/api/playlists/${b.dataset.id}/push-spotify`, { method: 'POST', body: {} });
        st.textContent = `Created on Spotify (${plural(r.pushed, 'song')}${r.skipped_non_spotify ? `, ${r.skipped_non_spotify} not from Spotify left out` : ''}).`;
        b.remove();
      } catch (e) { st.textContent = `Not pushed: ${e.message}`; st.classList.add('is-error'); b.disabled = false; }
    }));
  }

  // ---- ask the agent ----
  // The wait is honest: the agent reports nothing until it is done, so the only live thing shown
  // is the clock. A request that is still running survives a reload: the page remembers when it
  // was sent and looks for the answer among the saved ones.
  const askPrompt = $('#ask-prompt'), askMax = $('#ask-max'), askStatus = $('#ask-status'), askBtn = $('#ask-btn');
  const PENDING = 'ddms-ask-pending', AGENT_LIMIT_MS = 330000;
  if (bindDraft('ask', { prompt: askPrompt, max: askMax }, askStatus) && askPrompt.value) askStatus.textContent = 'Draft restored';
  $$('.step').forEach(b => b.addEventListener('click', () => {
    const cur = Number(askMax.value) || 15, up = Number(b.dataset.step) > 0;   // steps land on 5, 10, 15 ...
    askMax.value = Math.max(1, Math.min(100, up ? Math.floor(cur / 5) * 5 + 5 : Math.ceil(cur / 5) * 5 - 5));
    askMax.dispatchEvent(new Event('input', { bubbles: true }));
  }));
  let waitTimer = null;
  function showWaiting(t0, prompt) {
    clearInterval(waitTimer);
    $('#ask-result').innerHTML = `<div class="agent-wait" role="status">
      <p class="wait-clock" aria-hidden="true">0:00</p>
      <div class="wait-main"><p><b>The agent is working</b> on "${esc(prompt.length > 140 ? `${prompt.slice(0, 140)}...` : prompt)}"</p>
      <p class="hint">Sent ${esc(new Date(t0).toLocaleTimeString('en-GB'))}. It reads the archive, may call your Spotify and search the web, and says nothing until it is finished, so the clock is the only thing to show. Usually 15 to 60 seconds; it is stopped after 5 minutes.</p>
      <p class="hint wait-late hidden"><b>Longer than usual.</b> It is still running.</p>
      <p class="hint">You can leave this page. The answer is kept under Earlier answers either way.</p></div>
      <div class="wait-bar" aria-hidden="true"><span></span></div></div>`;
    const tick = () => {
      const ms = Date.now() - t0, c = $('.wait-clock');
      if (!c) return clearInterval(waitTimer);
      c.textContent = elapsed(ms);
      $('.wait-late').classList.toggle('hidden', ms < 90000);
    };
    tick();
    waitTimer = setInterval(tick, 1000);
    askStatus.classList.remove('is-error');
    askStatus.textContent = '';
    askBtn.disabled = true;
  }
  function showAnswer(p) {
    clearInterval(waitTimer);
    localStorage.removeItem(PENDING);
    const out = ((p.criteria || {}).outside_library || []).length;
    loadEarlier();
    askStatus.textContent = `Answered and kept below${out ? `, with ${plural(out, 'suggestion')} from outside your library` : ''}.`;
    $('#ask-result').innerHTML = playlistHtml(p);
    bindPush($('#ask-result'));
    askBtn.disabled = false;
  }
  function showFailure(msg) {
    clearInterval(waitTimer);
    localStorage.removeItem(PENDING);
    askStatus.textContent = `Failed, your prompt is still here: ${msg}`;
    askStatus.classList.add('is-error');
    $('#ask-result').innerHTML = '';
    askBtn.disabled = false;
  }
  askBtn.addEventListener('click', async () => {
    askStatus.classList.remove('is-error');
    if (!askPrompt.value.trim()) { askStatus.textContent = 'Type what you want to hear first.'; askPrompt.focus(); return; }
    const prompt = askPrompt.value, t0 = Date.now();
    let lastId = 0;
    try { lastId = Math.max(0, ...(await api('/api/playlists')).map(p => p.id)); } catch { /* the pending note just cannot be resumed */ }
    localStorage.setItem(PENDING, JSON.stringify({ t0, prompt, lastId }));
    showWaiting(t0, prompt);
    try {
      showAnswer(await api('/api/playlists/prompt', { method: 'POST', body: { prompt, max_songs: Number(askMax.value) } }));
    } catch (e) { showFailure(e.message); }
  });
  // After a reload while the agent was still running: keep the clock going and look for its answer.
  (function resumePending() {
    let pend = null;
    try { pend = JSON.parse(localStorage.getItem(PENDING)); } catch { /* ignore */ }
    if (!pend) return;
    if (Date.now() - pend.t0 > AGENT_LIMIT_MS) {
      localStorage.removeItem(PENDING);
      askStatus.textContent = `The request sent at ${new Date(pend.t0).toLocaleTimeString('en-GB')} is over. If it finished, its answer is under Earlier answers.`;
      return;
    }
    showWaiting(pend.t0, pend.prompt);
    const poll = setInterval(async () => {
      if (!localStorage.getItem(PENDING)) return clearInterval(poll);
      try {
        const hit = (await api('/api/playlists')).find(p => p.id > pend.lastId && p.kind === 'prompt' && p.prompt === pend.prompt.trim());
        if (hit) { clearInterval(poll); showAnswer(await api(`/api/playlists/${hit.id}`)); } else if (Date.now() - pend.t0 > AGENT_LIMIT_MS) { clearInterval(poll); showFailure('no answer arrived within 5 minutes. Look under Earlier answers, or ask again.'); }
      } catch { /* server away for a moment: keep waiting */ }
    }, 4000);
  })();

  // ---- listening: the latest plays, the groups in them, the groups he saved ----
  function loadListening() { loadRecent(); loadClusters(); loadSaved(); }
  async function loadRecent() {
    const el = $('#recent-plays');
    if (!el.children.length) el.innerHTML = skeleton(4);
    let d;
    try { d = await api('/api/listening/recent?limit=60'); } catch (e) { el.innerHTML = `<p class="status is-error">${esc(e.message)}</p>`; return; }
    const st = d.stats || {};
    $('#listening-banner').innerHTML = st.events
      ? `${st.days < 60 ? '<b>Listening history is thin.</b> ' : ''}It starts on ${esc(date(st.first))}: <b>${num(st.events)}</b> plays of <b>${num(st.songs)}</b> songs on <b>${plural(st.days, 'day')}</b>. Anything you played before that is not recorded here.`
      : (isOwner() ? 'No plays recorded yet. They come from the Spotify app on this laptop and from Spotify\'s recently-played list, read every 30 minutes.'
        : 'No plays recorded yet. They come from Spotify\'s recently-played list, read every 30 minutes.');
    const plays = [...d.plays].sort((a, b) => new Date(b.played_at) - new Date(a.played_at));
    let html = '', cur = null;
    const dayName = ts => new Date(ts).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });
    for (const p of plays) {
      const k = dayName(p.played_at);
      if (k !== cur) { cur = k; html += `<h3 class="group static"><span>${esc(k)}</span><span class="count">${plays.filter(x => dayName(x.played_at) === k).length}</span></h3>`; }
      html += songRow(p, `<span>${esc(hm(p.played_at))}</span><span>${p.listened_s != null ? `for ${mmss(p.listened_s)}` : ''}</span>`);
    }
    el.innerHTML = html + (st.events > plays.length ? `<p class="hint">The latest ${plays.length} of ${num(st.events)} plays.</p>` : '');
  }
  const cap = t => String(t || '').replace(/^./, c => c.toUpperCase());
  const plain = t => cap(String(t || '').replace(/>=\s*/g, 'at least ').replace(/<=\s*/g, 'at most '));
  const clusterTitle = c => (c.type === 'time' ? cap(c.criteria.daypart || c.key) : c.type === 'session' ? `Sitting, ${c.criteria.local_start || c.key}` : c.key);
  async function loadClusters() {
    if (!$('#auto-clusters').children.length) $('#auto-clusters').innerHTML = skeleton(4);
    const d = await api('/api/clusters');
    const s = d.summary;
    $('#auto-summary').innerHTML = `<b>${s.events}</b> plays counted, <b>${s.songs}</b> songs, <b>${plural(s.days, 'day')}</b>. ${s.skips_ignored || 0} skips under 30 s left out.` +
      (s.note ? `<p class="notice"><strong>Thin history.</strong> ${esc(s.note)}</p>` : '');
    const open = new Set($$('#auto-clusters details[open]').map(x => x.dataset.key));
    $('#auto-clusters').innerHTML = d.clusters.map(c => {
      const thin = c.type === 'time' && !c.criteria.trustworthy;
      return `<details class="playlist cluster ${thin ? 'is-thin' : ''}" data-key="${esc(c.key)}" ${open.has(c.key) ? 'open' : ''}>
      <summary><span class="pl-name">${esc(clusterTitle(c))}</span>
        <span class="pl-sum">${plural(c.songs.length, 'song')}${thin ? ' <span class="tag tag-thin">Thin data, read lightly</span>' : ''}</span></summary>
      <p class="pl-meta">${esc(plain(c.criteria.rule))}${c.type === 'session' && c.criteria.day_type ? `, ${esc(c.criteria.day_type)} ${esc(c.criteria.daypart || '')}` : ''}</p>
      <ol class="pl-items plain">${c.songs.map(x => `<li data-song="${esc(x.song_id)}" role="button" tabindex="0"><span class="pl-song"><b>${esc(x.title)}</b> <span class="pl-artist">${esc(x.artist || '')}</span></span></li>`).join('')}</ol></details>`;
    }).join('')
      || `<div class="empty"><h2>No groups yet</h2><p>Groups appear once there are plays to group. ${isOwner() ? 'Plays from the Spotify app on this laptop are read every 30 minutes.' : 'Your Spotify plays are read every 30 minutes.'}</p></div>`;
  }
  $('#auto-btn').addEventListener('click', async () => {
    const btn = $('#auto-btn'), st = $('#auto-status');
    btn.disabled = true;
    st.classList.remove('is-error');
    st.textContent = 'Claude is naming the groups. A few seconds.';
    try {
      const r = await api('/api/playlists/auto', { method: 'POST', body: {} });
      st.textContent = `Saved ${plural(r.playlists.length, 'playlist')} (named by ${r.named_by}).`;
      $('#auto-clusters').innerHTML = r.playlists.map(playlistHtml).join('');
      bindPush($('#auto-clusters'));
      loadSaved();
    } catch (e) { st.textContent = `Failed: ${e.message}`; st.classList.add('is-error'); }
    btn.disabled = false;
  });

  // ---- saved answers (under Ask) and saved groups (under Listening) ----
  async function foldList(el, keep, emptyHtml) {
    const open = new Set($$('details[open]', el).map(d => d.dataset.id));
    if (!el.children.length) el.innerHTML = skeleton(3);
    const list = (await api('/api/playlists')).filter(keep);
    const full = await Promise.all(list.map(p => api(`/api/playlists/${p.id}`)));
    el.innerHTML = full.map(playlistFolded).join('') || emptyHtml;
    $$('details', el).forEach(d => { if (open.has(d.dataset.id)) d.open = true; });
    bindPush(el);
    return full.length;
  }
  async function loadEarlier() {
    const n = await foldList($('#ask-earlier'), p => p.kind === 'prompt', '<p class="hint">Nothing asked yet. Every answer is kept here.</p>');
    $('#saved-count').textContent = n ? num(n) : '';
  }
  async function loadSaved() {
    const n = await foldList($('#saved-list'), p => p.kind !== 'prompt', '<p class="hint">No saved groups yet. "Name and save as playlists" puts them here.</p>');
    $('#auto-saved-count').textContent = n ? num(n) : '';
  }

  // ---- Spotify section: say honestly what is and is not connected ----
  async function loadSpotifyState() {
    const el = $('#spotify-stored');
    try {
      const [s, r] = await Promise.all([api('/api/listening/summary'), api('/api/removed')]);
      takeRemoved(r);
      const poll = s.last_recently_played_poll, imp = s.last_mpris_import;
      $('#spotify-state').innerHTML = `
        <div><dt>Spotify login kept here</dt><dd><b>${s.spotify_login_stored ? 'Stored' : 'None'}</b><span>${s.spotify_login_stored ? 'background checks can run' : 'background checks cannot run'}</span></dd></div>
        <div><dt>Likes check</dt><dd><b>${r.watch.last_check ? esc(ago(r.watch.last_check)) : 'never'}</b><span>${r.watch.last_check ? `${num(r.watch.guarding)} liked songs, nightly at 00:00` : 'log in to take the first one'}</span></dd></div>
        <div><dt>Recent plays from Spotify</dt><dd><b>${poll ? esc(ago(poll.at)) : 'never'}</b><span>read every 30 minutes</span></dd></div>
        ${isOwner() ? `<div><dt>Plays on this laptop</dt><dd><b>${imp ? esc(ago(imp.at)) : 'never'}</b><span>read every 30 minutes</span></dd></div>` : ''}`;
      if ($('#login-title')) $('#login-title').textContent = s.spotify_login_stored ? 'This browser tab is not logged in' : 'Not connected to Spotify';
      if (el) el.textContent = s.spotify_login_stored
        ? 'The stored login keeps the nightly check and the agent working. Logging in here as well shows your live liked list on this page.'
        : 'No Spotify login is stored for you yet.';
    } catch { if (el) el.textContent = ''; }
  }

  // Nothing loads until session.js knows who is looking; with no login the gate is shown instead.
  window.ddmsReady.then(me => {
    if (!me.user) return;
    sessionStorage.removeItem('ddms-relogin');
    libraryReady = loadLibrary();
    libraryReady.then(() => {
      const s = localStorage.getItem('ddms-open-song');
      if (s && library.some(x => x.id === s)) openPanel(s);
    }).catch(e => {
      const msg = `<div class="empty"><h2>The archive did not load</h2><p>${esc(e.message)}. Is the server running?</p></div>`;
      $('#lib-list').innerHTML = msg;
      $('#today-view').innerHTML = msg;
    });
    // #people comes from the owner pages; an error from a login lands on the Spotify section.
    const lastTab = localStorage.getItem('ddms-tab'), lastAt = Number(localStorage.getItem('ddms-tab-at')) || 0;
    const recent = !lastAt || Date.now() - lastAt < 30 * 60e3;
    showTab(location.hash === '#people' ? 'people' : /error=/.test(location.hash) ? 'spotify' : (lastTab && recent ? lastTab : 'today'));
  }).catch(() => { /* session.js shows the problem */ });
});
