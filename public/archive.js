// Archive UI: kept library + timestamped notes, playlist from a prompt, automatic playlists,
// saved playlists. Talks only to this server's /api routes.
// Typed text is sacred: every editor autosaves to localStorage on each keystroke, is restored
// after a reload, and is cleared only after the server confirms the save. Nothing here
// re-renders an editor that holds unsaved text except his own navigation (the draft follows).
document.addEventListener('DOMContentLoaded', () => {
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const mmss = s => (s == null ? '' : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`);
  const parsePos = v => { const m = String(v || '').trim().match(/^(\d+):([0-5]?\d)$/); return m ? Number(m[1]) * 60 + Number(m[2]) : (/^\d+$/.test(String(v).trim()) ? Number(v) : null); };
  const when = ts => (ts ? new Date(ts).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');
  const day = ts => (ts ? new Date(ts).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) : '');
  const month = ts => (ts ? new Date(ts).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' }) : 'Undated');
  const clock = () => new Date().toLocaleTimeString('en-GB');
  const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
  const sourceName = s => ({ spotify: 'Spotify', youtube: 'YouTube' }[s] || s || '');
  const api = async (url, opts = {}) => {
    const r = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...opts, body: opts.body ? JSON.stringify(opts.body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  };

  // ---- theme: auto / light / dark, remembered ----
  const themeNow = () => { try { return localStorage.getItem('ddms-theme') || 'auto'; } catch { return 'auto'; } };
  function paintTheme() {
    const t = themeNow();
    if (t === 'auto') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = t;
    $$('[data-theme-set]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.themeSet === t)));
  }
  $$('[data-theme-set]').forEach(b => b.addEventListener('click', () => { localStorage.setItem('ddms-theme', b.dataset.themeSet); paintTheme(); }));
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
  const TABS = ['library', 'ask', 'auto', 'saved', 'spotify'];
  $$('.archive-tab').forEach(t => t.addEventListener('click', () => showTab(t.dataset.atab)));
  function showTab(name) {
    if (!TABS.includes(name)) name = 'library';
    $$('.archive-tab').forEach(x => { const on = x.dataset.atab === name; x.classList.toggle('active', on); x.setAttribute('aria-current', on ? 'page' : 'false'); });
    $$('.atab-content').forEach(x => x.classList.toggle('active', x.id === `atab-${name}`));
    localStorage.setItem('ddms-tab', name);
    if (name === 'auto') loadClusters();
    if (name === 'saved') loadSaved();
    if (name === 'spotify') loadSpotifyState();
  }

  // ---- library ----
  let library = [];
  let removed = new Set();
  let hasSnapshot = false;
  let openSong = null;
  let filter = 'all';
  const skeleton = n => `<div class="skeleton-rows" aria-hidden="true">${'<span></span>'.repeat(n)}</div>`;

  async function loadLibrary() {
    if (!library.length) $('#lib-list').innerHTML = skeleton(6);
    const [d, dropped, snaps] = await Promise.all([
      api('/api/library'),
      api('/api/dropped').catch(() => []),
      api('/api/snapshots').catch(() => []),
    ]);
    library = d.songs;
    removed = new Set((Array.isArray(dropped) ? dropped : []).map(s => s.id));
    hasSnapshot = Array.isArray(snaps) && snaps.length > 0;
    $('#lib-count').textContent = d.total;
    $('#count-notes').textContent = library.filter(s => s.note_count).length;
    $('#count-removed').textContent = removed.size;
    const l = d.listening;
    $('#listening-banner').innerHTML = l.events
      ? `<b>${l.events}</b> plays of <b>${l.songs}</b> songs over <b>${plural(l.days, 'day')}</b>, ${esc(day(l.first))} to ${esc(when(l.last))}.`
      : 'No listening history yet.';
    renderLibrary();
  }

  function emptyLibrary(q) {
    if (q) return `<div class="empty"><h2>No kept song matches "${esc(q)}"</h2><p>Search looks at title, artist and album.</p></div>`;
    if (filter === 'notes') return '<div class="empty"><h2>No notes yet</h2><p>Open a song and write what it means to you, or mark a moment in the track. Notes also help Claude pick songs.</p></div>';
    if (filter === 'removed') return hasSnapshot
      ? '<div class="empty"><h2>Nothing has been removed</h2><p>Every song from your earlier liked-songs snapshots is still liked on Spotify. If one disappears there, it stays here and is listed under this filter.</p></div>'
      : '<div class="empty"><h2>Removals cannot be seen yet</h2><p>A removal is found by comparing liked-songs snapshots, and there is no snapshot yet. Log in once under Spotify to take the first one.</p></div>';
    return '<div class="empty"><h2>Nothing kept yet</h2><p>Songs arrive two ways: plays in the Spotify app on this laptop (read every 30 minutes), and your liked songs once Spotify is connected.</p><button type="button" class="btn" data-goto="spotify">Connect Spotify</button></div>';
  }

  function renderLibrary() {
    const q = $('#lib-search').value.trim().toLowerCase();
    const rows = library.filter(s =>
      (!q || `${s.title} ${s.artist} ${s.album}`.toLowerCase().includes(q)) &&
      (filter === 'all' || (filter === 'notes' && s.note_count) || (filter === 'removed' && removed.has(s.id))));
    const anyArt = rows.some(s => s.album_image);
    let html = '', group = null;
    for (const s of rows) {
      const ts = s.last_played || s.liked_added_at || s.first_seen;
      const g = month(ts);
      if (g !== group) { group = g; html += `<h2 class="group">${esc(g)}</h2>`; }
      html += `
      <div class="lib-row ${openSong === s.id ? 'selected' : ''} ${anyArt ? 'has-art' : ''}" data-id="${esc(s.id)}" role="button" tabindex="0" aria-pressed="${openSong === s.id}">
        ${anyArt ? (s.album_image ? `<img src="${esc(s.album_image)}" class="art" alt="" loading="lazy">` : '<span class="art none"></span>') : ''}
        <div class="lib-main">
          <div class="lib-title">${esc(s.title)}</div>
          <div class="lib-artist">${esc(s.artist || 'Unknown artist')}</div>
          ${removed.has(s.id) || s.note_count ? `<div class="tags">
            ${removed.has(s.id) ? '<span class="tag tag-kept">Removed from Spotify, kept here</span>' : ''}
            ${s.note_count ? `<span class="tag">${plural(s.note_count, 'note')}</span>` : ''}</div>` : ''}
        </div>
        <div class="lib-meta"><span>${s.plays ? plural(s.plays, 'play') : 'not played'}</span><span>${esc(day(ts))}</span></div>
      </div>`;
    }
    $('#lib-list').innerHTML = rows.length ? html : emptyLibrary(q);
    $$('#lib-list .lib-row').forEach(r => {
      r.addEventListener('click', () => openPanel(r.dataset.id));
      r.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openPanel(r.dataset.id); } });
    });
    $$('#lib-list [data-goto]').forEach(b => b.addEventListener('click', () => showTab(b.dataset.goto)));
  }
  $('#lib-search').addEventListener('input', renderLibrary);
  $$('.chip[data-filter]').forEach(c => c.addEventListener('click', () => {
    filter = c.dataset.filter;
    $$('.chip[data-filter]').forEach(x => x.setAttribute('aria-pressed', String(x === c)));
    renderLibrary();
  }));

  // ---- song panel + notes ----
  const IDLE = '<div class="empty"><h2>Pick a song</h2><p>Its plays and your notes open here. A note can sit at a moment in the track, like 0:45, or be about the whole song.</p></div>';
  function closePanel() {
    $('#song-panel').classList.add('idle');
    $('#song-panel').innerHTML = IDLE;
    document.body.classList.remove('panel-open');
    openSong = null;
    localStorage.removeItem('ddms-open-song');
    renderLibrary();
  }
  const byMoment = (a, b) => (a.track_pos_s == null) - (b.track_pos_s == null) || (a.track_pos_s ?? 0) - (b.track_pos_s ?? 0) || String(a.created_at).localeCompare(String(b.created_at));

  async function openPanel(id) {
    openSong = id;
    localStorage.setItem('ddms-open-song', id);
    renderLibrary();
    const d = await api(`/api/songs/${encodeURIComponent(id)}`);
    if (openSong !== id) return;
    const s = d.song, dur = s.duration_s || null;
    const notes = [...d.notes].sort(byMoment);
    const p = $('#song-panel');
    p.classList.remove('idle');
    p.scrollTop = 0;
    document.body.classList.add('panel-open');
    p.innerHTML = `
      <div class="panel-bar"><button type="button" class="btn close-btn"><span class="narrow">Back to library</span><span class="wide">Close</span></button>
        ${s.url ? `<a class="btn" href="${esc(s.url)}" target="_blank" rel="noopener">Open in ${esc(sourceName(s.source))}</a>` : ''}</div>
      <h2 class="song-title">${esc(s.title)}</h2>
      <p class="song-artist">${esc(s.artist || 'Unknown artist')}${s.album ? `, ${esc(s.album)}` : ''}</p>
      <dl class="facts">
        ${dur ? `<div><dt>Length</dt><dd>${mmss(dur)}</dd></div>` : ''}
        <div><dt>From</dt><dd>${esc(sourceName(s.source))}</dd></div>
        <div><dt>Played</dt><dd>${d.plays.length ? plural(d.plays.length, 'time') : 'never here'}</dd></div>
        ${d.plays.length ? `<div><dt>Last</dt><dd>${esc(when(d.plays[d.plays.length - 1].played_at))}</dd></div>` : ''}
      </dl>
      ${removed.has(s.id) ? '<p class="kept-line"><span class="tag tag-kept">Removed from Spotify, kept here</span> It is no longer in your liked songs on Spotify. This copy of the record stays.</p>' : ''}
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

  // ---- playlists ----
  const clusterLabel = key => {
    const [type, rest] = String(key || '').split(/:(.*)/);
    if (type === 'time') return `part of day, ${rest}`;
    if (type === 'session') return `one sitting, ${when(rest)}`;
    return key || '';
  };
  const pushable = p => (p.items ? p.items.some(i => i.source === 'spotify') : true);
  function playlistBody(p) {
    return `
      <p class="pl-desc">${esc(p.description || '')}</p>
      <p class="pl-meta">${p.kind === 'prompt' ? `You asked: "${esc(p.prompt)}"` : `From ${esc(clusterLabel(p.cluster_key))}`}</p>
      <p class="pl-meta">${plural((p.items || []).length || p.size || 0, 'song')}, made ${esc(when(p.created_at))}${p.model ? `, ${esc(p.model)}` : ''}</p>
      ${p.items ? `<ol class="pl-items">${p.items.map(i => `<li><span class="pl-song"><b>${esc(i.title)}</b> <span class="pl-artist">${esc(i.artist || '')}</span></span>${i.reason ? `<span class="pl-reason">${esc(i.reason)}</span>` : ''}</li>`).join('')}</ol>` : ''}
      <div class="row pl-actions">${p.spotify_playlist_id
        ? `<a class="btn" target="_blank" rel="noopener" href="https://open.spotify.com/playlist/${esc(p.spotify_playlist_id)}">Already on Spotify, open it</a>`
        : pushable(p) ? `<button type="button" class="btn push-btn" data-id="${p.id}">Push to Spotify</button><span class="hint">Creates a private playlist there. Only when you press.</span>` : '<span class="hint">No Spotify songs in this one, so it cannot be pushed.</span>'}</div>
      <p class="status push-status" role="status"></p>`;
  }
  const playlistHtml = p => `<article class="playlist" data-id="${p.id}"><h2 class="pl-name">${esc(p.name)}</h2>${playlistBody(p)}</article>`;
  const playlistFolded = p => `<details class="playlist" data-id="${p.id}"><summary><span class="pl-name">${esc(p.name)}</span>
      <span class="pl-sum">${plural((p.items || []).length || p.size || 0, 'song')}, ${p.kind === 'prompt' ? 'asked' : 'automatic'}, ${esc(day(p.created_at))}${p.spotify_playlist_id ? ', on Spotify' : ''}</span></summary>${playlistBody(p)}</details>`;
  function bindPush(root) {
    $$('.push-btn', root).forEach(b => b.addEventListener('click', async () => {   // the only path to Spotify: this press
      const st = $('.push-status', b.closest('.playlist'));
      st.classList.remove('is-error');
      st.textContent = 'Pushing to Spotify...';
      b.disabled = true;
      const token = new URLSearchParams(location.hash.slice(1)).get('access_token');
      try {
        const r = await api(`/api/playlists/${b.dataset.id}/push-spotify`, { method: 'POST', body: { access_token: token } });
        st.textContent = `Created on Spotify (${plural(r.pushed, 'song')}${r.skipped_non_spotify ? `, ${r.skipped_non_spotify} not from Spotify left out` : ''}).`;
        b.remove();
      } catch (e) { st.textContent = `Not pushed: ${e.message}`; st.classList.add('is-error'); b.disabled = false; }
    }));
  }

  // ---- ask for a playlist ----
  const askPrompt = $('#ask-prompt'), askMax = $('#ask-max'), askStatus = $('#ask-status');
  if (bindDraft('ask', { prompt: askPrompt, max: askMax }, askStatus) && askPrompt.value) askStatus.textContent = 'Draft restored';
  $$('.step').forEach(b => b.addEventListener('click', () => {
    const cur = Number(askMax.value) || 15, up = Number(b.dataset.step) > 0;   // steps land on 5, 10, 15 ...
    askMax.value = Math.max(1, Math.min(100, up ? Math.floor(cur / 5) * 5 + 5 : Math.ceil(cur / 5) * 5 - 5));
    askMax.dispatchEvent(new Event('input', { bubbles: true }));
  }));
  $('#ask-btn').addEventListener('click', async () => {
    const btn = $('#ask-btn');
    askStatus.classList.remove('is-error');
    if (!askPrompt.value.trim()) { askStatus.textContent = 'Type what you want to hear first.'; askPrompt.focus(); return; }
    btn.disabled = true;
    const t0 = Date.now();
    const tick = () => { askStatus.textContent = `Claude is picking from your ${library.length} kept songs. Usually 10 to 40 seconds. ${Math.round((Date.now() - t0) / 1000)} s so far.`; };
    tick();
    const timer = setInterval(tick, 1000);
    $('#ask-result').innerHTML = `<div class="pl-waiting" aria-hidden="true">${skeleton(5)}</div>`;
    try {
      const p = await api('/api/playlists/prompt', { method: 'POST', body: { prompt: askPrompt.value, max_songs: Number(askMax.value) } });
      const dropped = p.criteria && p.criteria.rejected_ids;
      askStatus.textContent = `Saved under Playlists${dropped ? `. ${plural(dropped, 'suggestion')} not in your library ${dropped === 1 ? 'was' : 'were'} dropped` : ''}.`;
      $('#ask-result').innerHTML = playlistHtml(p);
      bindPush($('#ask-result'));
    } catch (e) {
      askStatus.textContent = `Failed, your prompt is still here: ${e.message}`;
      askStatus.classList.add('is-error');
      $('#ask-result').innerHTML = '';
    }
    clearInterval(timer);
    btn.disabled = false;
  });

  // ---- automatic playlists ----
  const cap = t => String(t || '').replace(/^./, c => c.toUpperCase());
  const plain = t => cap(String(t || '').replace(/>=\s*/g, 'at least ').replace(/<=\s*/g, 'at most '));
  const clusterTitle = c => (c.type === 'time' ? cap(c.criteria.daypart || c.key) : c.type === 'session' ? `Sitting, ${c.criteria.local_start || c.key}` : c.key);
  async function loadClusters() {
    if (!$('#auto-clusters').children.length) $('#auto-clusters').innerHTML = skeleton(4);
    const d = await api('/api/clusters');
    const s = d.summary;
    $('#auto-summary').innerHTML = `<b>${s.events}</b> plays counted, <b>${s.songs}</b> songs, <b>${plural(s.days, 'day')}</b>. ${s.skips_ignored || 0} skips under 30 s left out.` +
      (s.note ? `<p class="notice"><strong>Thin history.</strong> ${esc(s.note)}</p>` : '');
    $('#auto-clusters').innerHTML = d.clusters.map(c => `<article class="playlist cluster ${c.type === 'time' && !c.criteria.trustworthy ? 'is-thin' : ''}">
      <h2 class="pl-name">${esc(clusterTitle(c))}</h2>
      <p class="pl-meta">${esc(plain(c.criteria.rule))}${c.type === 'session' && c.criteria.day_type ? `, ${esc(c.criteria.day_type)} ${esc(c.criteria.daypart || '')}` : ''}</p>
      ${c.type === 'time' && !c.criteria.trustworthy ? '<p><span class="tag tag-thin">Thin data, read lightly</span></p>' : ''}
      <ol class="pl-items">${c.songs.map(x => `<li><span class="pl-song"><b>${esc(x.title)}</b> <span class="pl-artist">${esc(x.artist || '')}</span></span></li>`).join('')}</ol></article>`).join('')
      || '<div class="empty"><h2>No groups yet</h2><p>Groups appear once there are plays to group. Plays from the Spotify app on this laptop are read every 30 minutes.</p></div>';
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
    } catch (e) { st.textContent = `Failed: ${e.message}`; st.classList.add('is-error'); }
    btn.disabled = false;
  });

  // ---- saved playlists ----
  async function loadSaved() {
    const open = new Set($$('#saved-list details[open]').map(d => d.dataset.id));
    if (!$('#saved-list').children.length) $('#saved-list').innerHTML = skeleton(4);
    const list = await api('/api/playlists');
    const full = await Promise.all(list.map(p => api(`/api/playlists/${p.id}`)));
    $('#saved-list').innerHTML = full.map(playlistFolded).join('')
      || '<div class="empty"><h2>No playlists yet</h2><p>Ask for one in your own words, or save the automatic groups. Both end up here.</p><div class="row"><button type="button" class="btn" data-goto="ask">Ask for a playlist</button><button type="button" class="btn" data-goto="auto">See automatic groups</button></div></div>';
    $$('#saved-list details').forEach(d => { if (open.has(d.dataset.id)) d.open = true; });
    $$('#saved-list [data-goto]').forEach(b => b.addEventListener('click', () => showTab(b.dataset.goto)));
    bindPush($('#saved-list'));
  }

  // ---- Spotify section: say honestly what is and is not connected ----
  async function loadSpotifyState() {
    const el = $('#spotify-stored');
    if (!el) return;
    try {
      const s = await api('/api/listening/summary');
      el.textContent = s.spotify_login_stored
        ? 'A Spotify login from an earlier visit is stored on this machine, so background checks continue. Log in again to see your liked songs here.'
        : 'No Spotify login is stored on this machine.';
    } catch { el.textContent = ''; }
  }

  $('#song-panel').innerHTML = IDLE;
  loadLibrary().then(() => {
    const s = localStorage.getItem('ddms-open-song');
    if (s && library.some(x => x.id === s)) openPanel(s);
  }).catch(e => { $('#lib-list').innerHTML = `<div class="empty"><h2>The library did not load</h2><p>${esc(e.message)}. Is the server running?</p></div>`; });
  // After a Spotify login the page comes back with a token in the hash: land on that section.
  showTab(/access_token=|error=/.test(location.hash) ? 'spotify' : (localStorage.getItem('ddms-tab') || 'library'));
});
