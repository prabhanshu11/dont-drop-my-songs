// Archive UI (2026-12-11): saved library + notes, playlist from a prompt, auto playlists,
// saved playlists. Talks only to this server's /api routes. Typed text is autosaved to
// localStorage on every keystroke and restored on reload; cleared only after a save succeeds.
document.addEventListener('DOMContentLoaded', () => {
  const $ = (sel, root = document) => root.querySelector(sel);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const mmss = s => (s == null ? '' : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`);
  const when = ts => (ts ? new Date(ts).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');
  const api = async (url, opts = {}) => {
    const r = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...opts, body: opts.body ? JSON.stringify(opts.body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  };

  // ---- drafts: never lose typed text ----
  const DRAFT = 'ddms-draft:';
  const draftGet = k => { try { return JSON.parse(localStorage.getItem(DRAFT + k)); } catch { return null; } };
  const draftSet = (k, v) => localStorage.setItem(DRAFT + k, JSON.stringify(v));
  const draftClear = k => localStorage.removeItem(DRAFT + k);
  function bindDraft(key, fields) {           // fields: { name: element }
    const saved = draftGet(key);
    if (saved) for (const [n, el] of Object.entries(fields)) if (saved[n] != null) el.value = saved[n];
    const save = () => draftSet(key, Object.fromEntries(Object.entries(fields).map(([n, el]) => [n, el.value])));
    for (const el of Object.values(fields)) el.addEventListener('input', save);
    return !!saved;
  }

  // ---- tabs ----
  document.querySelectorAll('.archive-tab').forEach(t => t.addEventListener('click', () => showTab(t.dataset.atab)));
  function showTab(name) {
    document.querySelectorAll('.archive-tab').forEach(x => x.classList.toggle('active', x.dataset.atab === name));
    document.querySelectorAll('.atab-content').forEach(x => x.classList.toggle('active', x.id === `atab-${name}`));
    localStorage.setItem('ddms-tab', name);
    if (name === 'auto') loadClusters();
    if (name === 'saved') loadSaved();
  }

  // ---- library ----
  let library = [];
  let openSong = null;
  async function loadLibrary() {
    const d = await api('/api/library');
    library = d.songs;
    $('#lib-count').textContent = d.total;
    const l = d.listening;
    $('#listening-banner').innerHTML = l.events
      ? `Listening history: <b>${l.events}</b> plays of <b>${l.songs}</b> songs over <b>${l.days}</b> day(s), ${esc(when(l.first))} → ${esc(when(l.last))}.`
      : 'No listening history yet.';
    renderLibrary();
  }
  function renderLibrary() {
    const q = $('#lib-search').value.trim().toLowerCase();
    const rows = library.filter(s => !q || `${s.title} ${s.artist} ${s.album}`.toLowerCase().includes(q));
    $('#lib-list').innerHTML = rows.length ? rows.map((s, i) => `
      <div class="track-item lib-row ${openSong === s.id ? 'selected' : ''}" data-id="${esc(s.id)}">
        <div class="track-number">${i + 1}</div>
        <div class="track-info">
          ${s.album_image ? `<img src="${esc(s.album_image)}" class="track-image" alt="">` : `<div class="track-image placeholder"><i class="fab fa-${s.source === 'youtube' ? 'youtube' : 'spotify'}"></i></div>`}
          <div class="track-details"><div class="track-name">${esc(s.title)}</div><div class="track-artist">${esc(s.artist || '')}</div></div>
        </div>
        <div class="lib-meta">${s.plays ? `${s.plays} play${s.plays > 1 ? 's' : ''}` : ''}${s.note_count ? ` · <i class="fas fa-sticky-note"></i> ${s.note_count}` : ''}</div>
        <div class="track-actions">${s.url ? `<a href="${esc(s.url)}" target="_blank" class="track-action-btn" title="Open"><i class="fab fa-${s.source === 'youtube' ? 'youtube' : 'spotify'}"></i></a>` : ''}</div>
      </div>`).join('') : '<p class="no-tracks">No saved songs yet. Log in with Spotify, or play songs in the Spotify app (the laptop history is imported every 30 min).</p>';
    document.querySelectorAll('.lib-row').forEach(r => r.addEventListener('click', e => { if (!e.target.closest('a')) openPanel(r.dataset.id); }));
  }
  $('#lib-search').addEventListener('input', renderLibrary);

  // ---- song panel + notes ----
  async function openPanel(id) {
    openSong = id;
    localStorage.setItem('ddms-open-song', id);
    renderLibrary();
    const d = await api(`/api/songs/${encodeURIComponent(id)}`);
    const p = $('#song-panel');
    p.classList.remove('hidden');
    p.innerHTML = `
      <button class="close-btn" title="Close">&times;</button>
      <h3>${esc(d.song.title)}</h3>
      <div class="track-artist">${esc(d.song.artist || '')} ${d.song.duration_s ? `· ${mmss(d.song.duration_s)}` : ''}</div>
      <div class="plays">${d.plays.length ? `Played ${d.plays.length}×, last ${esc(when(d.plays[d.plays.length - 1].played_at))}` : 'No plays recorded'}</div>
      <h4>Notes</h4>
      <div id="notes-list">${d.notes.map(n => noteHtml(n)).join('') || '<p class="hint">No notes yet.</p>'}</div>
      <form id="note-form" class="note-form">
        <textarea name="body" rows="3" placeholder="What does this song mean to you? A moment in it?"></textarea>
        <div class="row"><label>at <input name="pos" placeholder="mm:ss" size="6" title="Optional: position in the track"></label>
          <button class="action-btn" type="submit"><i class="fas fa-plus"></i> Add note</button>
          <span class="status draft-status"></span></div>
      </form>`;
    $('.close-btn', p).addEventListener('click', () => { p.classList.add('hidden'); openSong = null; localStorage.removeItem('ddms-open-song'); renderLibrary(); });
    const f = $('#note-form');
    if (bindDraft(`new:${id}`, { body: f.body, pos: f.pos })) $('.draft-status', f).textContent = 'Unsaved draft restored';
    f.addEventListener('submit', async e => {
      e.preventDefault();
      try {
        await api(`/api/songs/${encodeURIComponent(id)}/notes`, { method: 'POST', body: { body: f.body.value, track_pos: f.pos.value } });
        draftClear(`new:${id}`);
        await loadLibrary();
        openPanel(id);
      } catch (err) { $('.draft-status', f).textContent = err.message; }
    });
    p.querySelectorAll('.note').forEach(el => bindNote(el, id));
  }
  function noteHtml(n) {
    return `<div class="note" data-id="${n.id}">
      <div class="note-head">${n.track_pos_s != null ? `<span class="pos">@${mmss(n.track_pos_s)}</span>` : ''}
        <span class="note-time" title="written">${esc(when(n.created_at))}${n.updated_at ? ` · edited ${esc(when(n.updated_at))}` : ''}</span>
        <button class="edit-btn" title="Edit"><i class="fas fa-pen"></i></button></div>
      <div class="note-body">${esc(n.body)}</div>
      <form class="note-edit hidden"><textarea name="body" rows="3">${esc(n.body)}</textarea>
        <div class="row"><label>at <input name="pos" size="6" placeholder="mm:ss" value="${n.track_pos_s != null ? mmss(n.track_pos_s) : ''}"></label>
        <button class="action-btn" type="submit">Save</button><button class="link-btn cancel" type="button">Cancel</button><span class="status"></span></div></form>
    </div>`;
  }
  function bindNote(el, songId) {
    const id = el.dataset.id;
    const f = $('.note-edit', el);
    const open = () => { f.classList.remove('hidden'); $('.note-body', el).classList.add('hidden'); };
    if (bindDraft(`edit:${id}`, { body: f.body, pos: f.pos })) { open(); $('.status', f).textContent = 'Unsaved edit restored'; }
    $('.edit-btn', el).addEventListener('click', open);
    $('.cancel', f).addEventListener('click', () => { draftClear(`edit:${id}`); openPanel(songId); });
    f.addEventListener('submit', async e => {
      e.preventDefault();
      try {
        await api(`/api/notes/${id}`, { method: 'PUT', body: { body: f.body.value, track_pos: f.pos.value } });
        draftClear(`edit:${id}`);
        openPanel(songId);
      } catch (err) { $('.status', f).textContent = err.message; }
    });
  }

  // ---- playlist rendering ----
  const pushable = p => p.items ? p.items.some(i => i.source === 'spotify') : true;
  function playlistHtml(p) {
    return `<div class="playlist" data-id="${p.id}">
      <div class="pl-head"><div><h3>${esc(p.name)}</h3><div class="hint">${esc(p.description || '')}</div>
        <div class="pl-meta">${p.kind === 'prompt' ? `asked: “${esc(p.prompt)}”` : `cluster: ${esc(p.cluster_key)}`} · ${(p.items || []).length || p.size} songs · ${esc(when(p.created_at))} · ${esc(p.model || '')}</div></div>
        <div>${p.spotify_playlist_id ? `<a class="action-btn" target="_blank" href="https://open.spotify.com/playlist/${esc(p.spotify_playlist_id)}"><i class="fab fa-spotify"></i> On Spotify</a>`
          : pushable(p) ? `<button class="action-btn push-btn" data-id="${p.id}"><i class="fab fa-spotify"></i> Push to Spotify</button>` : ''}</div></div>
      ${p.items ? `<ol class="pl-items">${p.items.map(i => `<li><b>${esc(i.title)}</b> — ${esc(i.artist || '')}${i.reason ? ` <span class="hint">(${esc(i.reason)})</span>` : ''}</li>`).join('')}</ol>` : ''}
      <span class="status push-status"></span></div>`;
  }
  function bindPush(root) {
    root.querySelectorAll('.push-btn').forEach(b => b.addEventListener('click', async () => {
      const st = $('.push-status', b.closest('.playlist'));
      st.textContent = 'Pushing to Spotify...';
      const token = new URLSearchParams(location.hash.slice(1)).get('access_token');
      try {
        const r = await api(`/api/playlists/${b.dataset.id}/push-spotify`, { method: 'POST', body: { access_token: token } });
        st.innerHTML = `Created on Spotify (${r.pushed} songs${r.skipped_non_spotify ? `, ${r.skipped_non_spotify} non-Spotify skipped` : ''}).`;
        b.remove();
      } catch (e) { st.textContent = `Not pushed: ${e.message}`; }
    }));
  }

  // ---- ask for a playlist ----
  const askPrompt = $('#ask-prompt');
  if (bindDraft('ask', { prompt: askPrompt, max: $('#ask-max') })) $('#ask-status').textContent = 'Draft restored';
  $('#ask-btn').addEventListener('click', async () => {
    const btn = $('#ask-btn');
    btn.disabled = true;
    $('#ask-status').innerHTML = '<span class="spinner small"></span> Asking Claude (10-40 s)...';
    try {
      const p = await api('/api/playlists/prompt', { method: 'POST', body: { prompt: askPrompt.value, max_songs: Number($('#ask-max').value) } });
      $('#ask-status').textContent = `Saved${p.criteria && p.criteria.rejected_ids ? ` (${p.criteria.rejected_ids} suggestion(s) not in your library were dropped)` : ''}.`;
      $('#ask-result').innerHTML = playlistHtml(p);
      bindPush($('#ask-result'));
    } catch (e) { $('#ask-status').textContent = `Failed: ${e.message}`; }
    btn.disabled = false;
  });

  // ---- auto playlists ----
  async function loadClusters() {
    const d = await api('/api/clusters');
    const s = d.summary;
    $('#auto-summary').innerHTML = `${s.events} plays (${s.skips_ignored || 0} skips under 30 s ignored), ${s.songs} songs, ${s.days} day(s).` +
      (s.note ? ` <span class="warn"><i class="fas fa-exclamation-triangle"></i> ${esc(s.note)}</span>` : '');
    $('#auto-clusters').innerHTML = d.clusters.map(c => `<div class="playlist cluster">
      <h3>${esc(c.key)}</h3><div class="pl-meta">${esc(c.criteria.rule)}${c.criteria.local_start ? ` · ${esc(c.criteria.local_start)}` : ''}${c.type === 'time' && !c.criteria.trustworthy ? ' · <span class="warn">thin data</span>' : ''}</div>
      <ol class="pl-items">${c.songs.map(x => `<li><b>${esc(x.title)}</b> — ${esc(x.artist || '')}</li>`).join('')}</ol></div>`).join('') || '<p class="no-tracks">No clusters yet.</p>';
  }
  $('#auto-btn').addEventListener('click', async () => {
    $('#auto-btn').disabled = true;
    $('#auto-status').innerHTML = '<span class="spinner small"></span> Naming clusters with Claude...';
    try {
      const r = await api('/api/playlists/auto', { method: 'POST', body: {} });
      $('#auto-status').textContent = `Saved ${r.playlists.length} playlists (named by ${r.named_by}).`;
      $('#auto-clusters').innerHTML = r.playlists.map(playlistHtml).join('');
      bindPush($('#auto-clusters'));
    } catch (e) { $('#auto-status').textContent = `Failed: ${e.message}`; }
    $('#auto-btn').disabled = false;
  });

  // ---- saved playlists ----
  async function loadSaved() {
    const list = await api('/api/playlists');
    const full = await Promise.all(list.map(p => api(`/api/playlists/${p.id}`)));
    $('#saved-list').innerHTML = full.map(playlistHtml).join('') || '<p class="no-tracks">No playlists yet.</p>';
    bindPush($('#saved-list'));
  }

  loadLibrary().then(() => {
    const s = localStorage.getItem('ddms-open-song');
    if (s && library.some(x => x.id === s)) openPanel(s);
  });
  showTab(localStorage.getItem('ddms-tab') || 'library');
});
