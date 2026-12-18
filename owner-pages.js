// Server-rendered owner pages: /owner/requests and /owner/requests/<id>. They are the target of the
// Telegram link, so they work without the single-page app. Every value a guest typed is escaped.
// Buttons are real POST forms with the CSRF token; a GET (Telegram's link preview) changes nothing.
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const when = iso => (iso ? new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: process.env.DISPLAY_TZ || 'Asia/Kolkata' }) : '');

const STATUS_WORDS = {
  pending: 'Waiting for you',
  approved: 'Approved, waiting for the worker to add them on Spotify',
  adding: 'Being added on Spotify now',
  active: 'Active: on Spotify\'s list',
  declined: 'Declined',
  failed: 'Adding on Spotify failed',
  removing: 'Access removed here; being taken off Spotify\'s list',
  removed: 'Removed (place on Spotify\'s list freed)',
};

function shell(base, title, body) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
<meta name="color-scheme" content="light dark"><meta name="robots" content="noindex">
<title>${esc(title)} - Don't Drop My Songs</title>
<script src="${base}/theme.js"></script><link rel="stylesheet" href="${base}/styles.css"></head>
<body><div class="page owner-page">
<header class="top"><h1 class="wordmark"><a href="${base}/">Don't Drop My Songs</a></h1>
<nav class="owner-nav" aria-label="Owner"><a class="btn" href="${base}/owner/requests">All requests</a><a class="btn" href="${base}/#people">People</a></nav></header>
<main class="atab-content active">${body}</main></div></body></html>`;
}

function actions(base, r, csrf, slots, job) {
  const form = (action, label, cls = '', disabled = '') => `<form method="post" action="${base}/owner/requests/${r.id}/${action}">
    <input type="hidden" name="_csrf" value="${esc(csrf)}"><button class="btn ${cls}" type="submit" ${disabled ? 'disabled' : ''}>${label}</button></form>`;
  const out = [];
  if (['pending', 'declined'].includes(r.status)) {
    const full = slots.free <= 0;
    out.push(form('approve', 'Approve', 'btn-primary', full));
    if (full) out.push(`<p class="hint">Approve is off: all ${slots.total} places on Spotify's list are used. Remove someone under People first.</p>`);
  }
  if (['pending', 'approved'].includes(r.status)) out.push(form('decline', 'Decline'));
  if (r.status === 'failed' || (r.status === 'removing' && job && job.status === 'failed')) out.push(form('retry', 'Try again', 'btn-primary'));
  // Approved, active, or failed after an add: there may be an entry on Spotify's list, so the place can be freed.
  // A tick before the button, so one stray tap on a phone does not remove anyone.
  if (['approved', 'active', 'failed'].includes(r.status)) {
    out.push(`<form method="post" action="${base}/owner/requests/${r.id}/remove" class="remove-form">
      <input type="hidden" name="_csrf" value="${esc(csrf)}">
      <label class="sure"><input type="checkbox" name="sure" value="1" required> Yes, remove</label>
      <button class="btn" type="submit">Remove access</button></form>`);
  }
  const rows = out.length ? `<div class="row owner-actions">${out.join('')}</div>` : '';
  return rows + (['approved', 'active', 'failed'].includes(r.status) ? '<p class="hint">Remove access stops them here at once; the worker then takes them off Spotify\'s list and the place frees up when it reports done.</p>' : '');
}

function requestPage(base, r, { csrf, slots, job, flash }) {
  const body = `
    <p class="hint"><a href="${base}/owner/requests">All requests</a></p>
    <h2 class="view-title">Access request #${r.id}</h2>
    ${flash ? `<p class="notice" role="status">${esc(flash)}</p>` : ''}
    <dl class="watch request-facts">
      <div><dt>Name</dt><dd><b>${esc(r.name)}</b></dd></div>
      <div><dt>Spotify email</dt><dd><b class="breakable">${esc(r.email)}</b></dd></div>
      <div><dt>Status</dt><dd><b>${esc(STATUS_WORDS[r.status] || r.status)}</b><span>since ${esc(when(r.updated_at))}</span></dd></div>
      <div><dt>Asked</dt><dd><b>${esc(when(r.created_at))}</b>${r.spotify_id ? `<span>Spotify id ${esc(r.spotify_id)}</span>` : ''}</dd></div>
      <div><dt>Places used</dt><dd><b>${slots.used} of ${slots.total}</b><span>on Spotify's list</span></dd></div>
    </dl>
    <h3 class="sec-title">Their note to you</h3>
    <p class="note-text">${r.note ? esc(r.note) : '<span class="hint">No note.</span>'}</p>
    ${r.detail ? `<p class="notice"><strong>Worker said:</strong> ${esc(r.detail)}</p>` : ''}
    ${job ? `<p class="hint">Last worker job: ${esc(job.kind)}, ${esc(job.status)}, ${job.attempts} attempt(s), ${esc(when(job.updated_at))}.</p>` : ''}
    ${actions(base, r, csrf, slots, job)}`;
  return shell(base, `Request #${r.id}`, body);
}

function listPage(base, requests, { slots }) {
  const rows = requests.map(r => `<li><a class="request-row" href="${base}/owner/requests/${r.id}">
      <span class="rq-name">${esc(r.name)}</span><span class="rq-email breakable">${esc(r.email)}</span>
      <span class="tag">${esc(STATUS_WORDS[r.status] || r.status)}</span><span class="hint">${esc(when(r.created_at))}</span></a></li>`).join('');
  return shell(base, 'Access requests', `<h2 class="view-title">Access requests</h2>
    <p class="lede">${slots.used} of ${slots.total} places on Spotify's list are used.</p>
    ${rows ? `<ol class="request-list">${rows}</ol>` : '<p class="hint">No requests yet.</p>'}`);
}

module.exports = { requestPage, listPage, esc, STATUS_WORDS };
