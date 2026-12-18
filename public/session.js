// Who is looking, and the parts of the page that depend on it (2026-12-18, multi-user):
//   no login        the public gate: what this is, "Log in with Spotify", "Ask for access", and the
//                   status of a request this browser sent (its token is kept in localStorage)
//   visitor         logged in with Spotify, but Spotify refuses the account (not on his app's list):
//                   the same request form, pre-filled with what Spotify told us
//   user / owner    the archive (archive.js, app.js). Ask is the owner's only; People is the owner's.
// window.ddmsReady resolves with /api/me; archive.js and app.js start from it.
// All URLs are relative: the app lives under /songs/ on the website.
(function () {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const $ = (sel, root = document) => root.querySelector(sel);
  const ago = ts => { const m = Math.floor((Date.now() - new Date(ts)) / 6e4); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 48 * 60 ? `${Math.floor(m / 60)} h ago` : `${Math.floor(m / 1440)} days ago`; };
  const when = ts => (ts ? new Date(ts).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
  const TOKEN = 'ddms-request-token';
  const DRAFT = 'ddms-draft:access';
  const store = { get: k => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } }, del: k => { try { localStorage.removeItem(k); } catch { /* */ } } };

  async function call(url, { method = 'GET', body, headers = {} } = {}) {
    const h = { ...headers };
    if (body !== undefined) h['Content-Type'] = 'application/json';
    if (method !== 'GET' && window.DDMS) h['X-CSRF-Token'] = window.DDMS.csrf;
    const r = await fetch(url, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined, credentials: 'same-origin' });
    const j = r.status === 204 ? {} : await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { status: r.status, fields: j.fields });
    return j;
  }
  window.ddmsCall = call;

  window.ddmsReady = call('api/me').then(me => { window.DDMS = me; return me; });

  document.addEventListener('DOMContentLoaded', () => {
    window.ddmsReady.then(me => {
      const member = !!me.user;
      document.body.classList.toggle('is-gate', !member);
      document.body.classList.toggle('is-owner', !!(me.user && me.user.role === 'owner'));
      document.body.classList.toggle('is-guest', !!(me.user && me.user.role === 'user'));
      $('#logout-btn').classList.toggle('hidden', !(member || me.visitor));
      $('#people-tab').classList.toggle('hidden', !(me.user && me.user.role === 'owner'));
      $('#ask-off').classList.toggle('hidden', me.ask_enabled);
      $('#ask-box').classList.toggle('hidden', !me.ask_enabled);
      $('#foot-text').textContent = me.user && me.user.role === 'owner'
        ? 'Kept on this machine in data/songs.db. Nothing is written to Spotify unless you press Push to Spotify or ask the agent to.'
        : 'Each person\'s archive is kept apart from everyone else\'s. Nothing is written to Spotify unless you press Push to Spotify.';
      if (!member) renderGate(me);
    }).catch(() => {
      document.body.classList.add('is-gate');
      $('#gate').innerHTML = '<div class="empty"><h2>The server did not answer</h2><p>Reload in a minute.</p></div>';
    });
    $('#logout-btn').addEventListener('click', async () => {
      try { await call('logout', { method: 'POST', body: {} }); } catch { /* the cookie may already be gone */ }
      location.replace(location.pathname);
    });
  });

  // ---------- the public gate ----------
  const STATUS = {
    pending: ['Waiting for his approval', 'He has been told. This page shows the answer when it comes; you can close it and come back on this browser.'],
    approved: ['Approved, being added to Spotify (a minute or two)', 'Spotify only lets people in whom he has added to his app. That is being done now.'],
    adding: ['Approved, being added to Spotify (a minute or two)', 'Spotify only lets people in whom he has added to his app. That is being done now.'],
    active: ['You are in: log in with Spotify', 'Use the Spotify account with the email you gave.'],
    declined: ['Declined', 'He said no this time.'],
    failed: ['Approved, but adding you on Spotify did not work yet', 'He has been told and can try again. Nothing for you to do.'],
    removing: ['Your access was switched off', ''],
    removed: ['Your access was switched off', ''],
  };
  const ERRORS = { access_denied: 'You said no on the Spotify page, so nothing happened.', state_mismatch: 'That login was started in another browser or tab. Press Log in with Spotify again.', login_expired: 'That login link is too old. Press Log in with Spotify again.', invalid_token: 'Spotify did not accept the login. Press Log in with Spotify again.', invalid_account: 'Spotify sent an account this app cannot use.', spotify_error: 'Spotify answered with an error. Try again in a minute.' };

  function renderGate(me) {
    const el = $('#gate');
    const hash = new URLSearchParams(location.hash.slice(1));
    const err = hash.get('error');
    const token = store.get(TOKEN);
    const full = me.slots && me.slots.free <= 0;
    const v = me.visitor;
    const intro = `<h2 class="view-title">A safe copy of your Spotify likes</h2>
      <p class="lede">Spotify forgets a song the moment it leaves your liked list. This archive checks your likes every night and keeps every song it has seen, with the day you liked it, your plays and your notes. Each person's archive is separate.</p>`;
    const errHtml = err ? `<p class="notice" role="alert">${esc(ERRORS[err] || 'The login did not finish. Try again.')}</p>` : '';
    let body;
    if (v) {
      body = `${errHtml}<p class="notice" role="status"><strong>${v.removed ? 'Your access was switched off.' : 'Spotify does not let this account in yet.'}</strong> ${v.removed ? 'Ask again below if you think this is a mistake.' : 'His Spotify app only works for people he has added by name and email. Ask for access and he gets a message.'}</p>`;
    } else {
      body = `${intro}${errHtml}<div class="row gate-actions">
        <a class="btn btn-primary" href="login">Log in with Spotify</a>
        ${token || full ? '' : '<button type="button" class="btn" id="ask-access">Ask for access</button>'}</div>
        <p class="hint">Already let in? Log in. New here? Ask for access first: Spotify refuses accounts he has not added.</p>`;
    }
    const fullHtml = full ? `<p class="notice"><strong>All ${me.slots.total} places are taken right now</strong>, so no new requests are accepted. If he already let you in, log in with Spotify.</p>` : '';
    el.innerHTML = `<div class="gate">${body}<div id="gate-status"></div>${full ? fullHtml : '<div id="gate-form-wrap"></div>'}</div>`;
    if (token) return showStatus(token);
    const openForm = () => { if (!full) { renderForm(v || {}); const a = $('#ask-access'); if (a) a.remove(); } };
    // Open by itself after a Spotify refusal, from #request, or when typed text is waiting in a draft.
    if (v || hash.has('request') || store.get(DRAFT)) openForm();
    window.addEventListener('hashchange', () => { if (location.hash === '#request') openForm(); });
    const ask = $('#ask-access');
    if (ask) ask.addEventListener('click', () => { ask.remove(); openForm(); $('#req-name').focus(); });
  }

  function renderForm(prefill) {
    const wrap = $('#gate-form-wrap');
    if (!wrap || $('#req-form')) return;
    wrap.innerHTML = `<form id="req-form" class="req-form" novalidate>
      <h3 class="sec-title">Ask for access</h3>
      <p class="hint">He adds you to his Spotify app by hand, so these two must match your Spotify account exactly.</p>
      <label class="field-label" for="req-name">Your full name</label>
      <input id="req-name" name="name" autocomplete="name" maxlength="60" required>
      <p class="status field-err" id="err-name" role="status"></p>
      <label class="field-label" for="req-email">Email of your Spotify account</label>
      <input id="req-email" name="email" type="email" autocomplete="email" inputmode="email" maxlength="120" required>
      <p class="status field-err" id="err-email" role="status"></p>
      <label class="field-label" for="req-note">A note to him <span class="hint">(optional)</span></label>
      <textarea id="req-note" name="note" rows="3" maxlength="300" placeholder="Who you are, how you know him"></textarea>
      <p class="hint"><span id="note-left">300</span> characters left</p>
      <p class="status field-err" id="err-note" role="status"></p>
      <div class="row"><button class="btn btn-primary" type="submit">Send the request</button><span class="status" id="req-status" role="status"></span></div>
    </form>`;
    const f = $('#req-form');
    let saved = null;
    try { saved = JSON.parse(store.get(DRAFT)); } catch { /* none */ }
    f.name.value = (saved && saved.name) || prefill.name || '';
    f.email.value = (saved && saved.email) || prefill.email || '';
    f.note.value = (saved && saved.note) || '';
    const left = () => { $('#note-left').textContent = String(300 - f.note.value.length); };
    left();
    if (saved && (saved.name || saved.email || saved.note)) $('#req-status').textContent = 'Your typed text was kept';
    f.addEventListener('input', () => { store.set(DRAFT, JSON.stringify({ name: f.name.value, email: f.email.value, note: f.note.value })); left(); });
    f.addEventListener('submit', async e => {
      e.preventDefault();
      ['name', 'email', 'note'].forEach(k => { $(`#err-${k}`).textContent = ''; $(`#err-${k}`).classList.remove('is-error'); });
      const st = $('#req-status'), btn = $('button[type=submit]', f);
      st.classList.remove('is-error');
      st.textContent = 'Sending...';
      btn.disabled = true;
      try {
        const r = await call('api/access-requests', { method: 'POST', body: { name: f.name.value, email: f.email.value, note: f.note.value } });
        store.set(TOKEN, r.token);
        store.del(DRAFT);                                  // only after the server has it
        $('#gate-form-wrap').innerHTML = '';
        const a = $('#ask-access'); if (a) a.remove();
        showStatus(r.token);
      } catch (err) {
        btn.disabled = false;
        st.textContent = `Not sent, your text is still here: ${err.message}`;
        st.classList.add('is-error');
        for (const [k, m] of Object.entries(err.fields || {})) { const x = $(`#err-${k}`); if (x) { x.textContent = m; x.classList.add('is-error'); } }
      }
    });
  }

  let statusTimer = null;
  async function showStatus(token) {
    const el = $('#gate-status');
    if (!el) return;
    let s;
    try { s = await call('api/access-requests/status', { headers: { 'X-Request-Token': token } }); } catch (e) {
      if (e.status === 404) { store.del(TOKEN); el.innerHTML = ''; renderGate(window.DDMS); }
      return;
    }
    const [title, text] = STATUS[s.status] || [s.status, ''];
    el.innerHTML = `<section class="request-state state-${esc(s.status)}" aria-live="polite">
      <p class="tag">Your request, sent ${esc(when(s.created_at))}</p>
      <h3 class="figure small">${esc(title)}</h3>
      ${text ? `<p class="lede">${esc(text)}</p>` : ''}
      <p class="hint">Checked ${esc(ago(new Date()))}, again every 20 seconds while this page is open.</p>
      <div class="row">${s.status === 'active' ? '<a class="btn btn-primary" href="login">Log in with Spotify</a>' : ''}
        ${['declined', 'removed'].includes(s.status) ? '<button type="button" class="btn" id="forget-req">Start again</button>' : ''}</div>
    </section>`;
    const fg = $('#forget-req');
    if (fg) fg.addEventListener('click', () => { store.del(TOKEN); clearTimeout(statusTimer); renderGate(window.DDMS); });
    clearTimeout(statusTimer);
    if (['pending', 'approved', 'adding', 'failed'].includes(s.status)) statusTimer = setTimeout(() => showStatus(token), 20000);
  }

  // ---------- People (owner): requests and users ----------
  const WORDS = { pending: 'Waiting for you', approved: 'Approved, worker next', adding: 'Being added on Spotify', active: 'Active', declined: 'Declined', failed: 'Adding failed', removing: 'Being removed from Spotify', removed: 'Removed' };
  async function loadPeople() {
    const el = $('#people-view');
    let d;
    try { d = await call('api/owner/people'); } catch (e) { el.innerHTML = `<p class="status is-error">${esc(e.message)}</p>`; return; }
    const full = d.slots.free <= 0;
    const reqs = d.requests.filter(r => r.note !== 'added outside this app' || r.status !== 'active');
    // Waiting on the worker: approved/adding/removing (a removal whose job failed waits on you, not on it).
    const waiting = d.requests.some(r => ['approved', 'adding'].includes(r.status) || (r.status === 'removing' && !(r.job && r.job.status === 'failed')));
    const reqHtml = r => {
      const btn = (act, label, cls = '', dis = '') => `<button type="button" class="btn ${cls}" data-act="${act}" data-id="${r.id}" ${dis ? `disabled aria-describedby="full-why"` : ''}>${label}</button>`;
      const acts = [];
      if (['pending', 'declined'].includes(r.status)) acts.push(btn('approve', 'Approve', 'btn-primary', full));
      if (['pending', 'approved'].includes(r.status)) acts.push(btn('decline', 'Decline'));
      if (r.status === 'failed' || (r.status === 'removing' && r.job && r.job.status === 'failed')) acts.push(btn('retry', 'Try again', 'btn-primary'));
      // Approved, active, or failed after an add: an entry on Spotify's list may exist even if they never logged in.
      if (['approved', 'active', 'failed'].includes(r.status)) acts.push(btn('remove', 'Remove access'));
      return `<article class="person">
        <div class="person-main"><h3 class="person-name">${esc(r.name)}</h3><p class="person-mail breakable">${esc(r.email)}</p>
          ${r.note ? `<p class="person-note">${esc(r.note)}</p>` : ''}
          <p class="hint"><span class="tag">${esc(WORDS[r.status] || r.status)}</span> asked ${esc(when(r.created_at))}${r.detail ? `. Worker: ${esc(r.detail)}` : ''}</p></div>
        <div class="row person-acts">${acts.join('')}<a class="btn btn-quiet" href="owner/requests/${r.id}">Its page</a></div></article>`;
    };
    const userHtml = u => {
      const check = u.last_check_at ? `${u.last_check_ok ? 'last check' : 'last check FAILED'} ${ago(u.last_check_at)}${u.last_check_detail ? `: ${u.last_check_detail}` : ''}` : 'no check yet';
      return `<article class="person">
        <div class="person-main"><h3 class="person-name">${esc(u.display_name || u.spotify_id)}${u.role === 'owner' ? ' <span class="tag tag-kept">You</span>' : ''}</h3>
          <p class="person-mail breakable">${esc(u.email || u.spotify_id)}</p>
          <p class="hint"><span class="tag">${u.status === 'active' ? 'Active' : 'Access removed'}</span> ${u.songs == null ? '' : `${Number(u.songs).toLocaleString('en-GB')} songs kept, `}${esc(check)}${u.last_login_at ? `, last login ${esc(ago(u.last_login_at))}` : ''}</p></div>
        <div class="row person-acts">${u.role === 'user' && u.status === 'active' ? `<button type="button" class="btn" data-remove="${esc(u.spotify_id)}">Remove access</button>` : ''}</div></article>`;
    };
    el.innerHTML = `<p class="figure">${d.slots.used} <span class="figure-unit">of ${d.slots.total} places used</span></p>
      <p class="lede">Places on Spotify's list for your app (you do not count). A place frees up only when the worker has taken the person off Spotify.</p>
      ${full ? `<p class="notice" id="full-why"><strong>All places are used.</strong> Approve is off and the public page takes no new requests until you remove someone.</p>` : ''}
      ${waiting ? '<p class="hint">The worker is busy with a request; this page refreshes every 10 seconds until it reports.</p>' : ''}
      <h2 class="sec-title">Requests <span class="count">${reqs.length}</span></h2>
      ${reqs.map(reqHtml).join('') || '<p class="hint">No requests yet.</p>'}
      <h2 class="sec-title">People with an archive <span class="count">${d.users.length}</span></h2>
      ${d.users.map(userHtml).join('') || '<p class="hint">Nobody has logged in yet.</p>'}
      <p class="status" id="people-status" role="status"></p>`;
    clearTimeout(peopleTimer);
    if (waiting) peopleTimer = setTimeout(refreshPeople, 10000);
  }
  // Every 10 s while the worker has something in hand, only while People is the open section and the
  // tab is visible, and never while a "Tap again to remove" is armed (that would undo the first tap).
  let peopleTimer = null;
  function refreshPeople() {
    if (!$('#atab-people') || !$('#atab-people').classList.contains('active')) return;
    if (document.hidden || $('#people-view [data-confirm="1"]')) { peopleTimer = setTimeout(refreshPeople, 10000); return; }
    loadPeople();
  }
  document.addEventListener('click', async e => {
    const a = e.target.closest('#people-view [data-act], #people-view [data-remove]');
    if (!a) return;
    const st = $('#people-status');
    if ((a.dataset.remove || a.dataset.act === 'remove') && a.dataset.confirm !== '1') {     // two taps, no hover, no dialog
      a.dataset.confirm = '1';
      a.textContent = 'Tap again to remove access';
      a.classList.add('btn-primary');
      return;
    }
    a.disabled = true;
    try {
      if (a.dataset.remove) await call(`api/owner/users/${encodeURIComponent(a.dataset.remove)}/remove`, { method: 'POST', body: {} });
      else await call(`api/owner/requests/${a.dataset.id}/${a.dataset.act}`, { method: 'POST', body: {} });
      await loadPeople();
    } catch (err) { a.disabled = false; st.textContent = err.message; st.classList.add('is-error'); }
  });
  window.ddmsPeople = { load: loadPeople };
})();
