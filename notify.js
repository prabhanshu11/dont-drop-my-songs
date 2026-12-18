// Tell him about access requests. Runs $SONGS_NOTIFY_CMD with the message as its LAST argument,
// never through a shell. The variable is a JSON array (["/usr/bin/python3", "/path/tg_plain.py", "-m"])
// or a command line split on whitespace, where "double" or 'single' quotes keep a part with spaces
// together (no escapes, no variables, no globbing: nothing a shell would do).
//   SONGS_NOTIFY_CMD=/usr/bin/python3 /home/prabhanshu/bin/tg_plain.py -m   -> ... -m "<message>"
// Unset = the message is only logged.
//
// What a guest typed (name, email, note) is cleaned before it goes in: no control characters or
// newlines, no characters Telegram Markdown/HTML would read as markup, links defanged (:// -> [:]//,
// www. -> www[.]) so a note cannot carry a clickable look-alike approval link, and bounded length.
// The message is one argv element, so nothing typed can become another argument.
const { spawn } = require('child_process');

function command() {
  const raw = (process.env.SONGS_NOTIFY_CMD || '').trim();
  if (!raw) return null;
  if (raw.startsWith('[')) {
    const a = JSON.parse(raw);
    if (!Array.isArray(a) || !a.length || !a.every(x => typeof x === 'string')) throw new Error('SONGS_NOTIFY_CMD JSON must be an array of strings');
    return a;
  }
  const parts = [];
  for (const m of raw.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) parts.push(m[1] ?? m[2] ?? m[3]);
  return parts.length ? parts : null;
}

// Guest text -> one plain line: control characters, line/paragraph separators and Telegram
// markup characters go; < and > become the single angle quotes. Built from a string so the
// separators stay escapes in this file.
const CONTROL = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]+', 'g');
function clean(s, max = 300) {
  return String(s ?? '')
    .replace(CONTROL, ' ')
    .replace(/</g, '‹').replace(/>/g, '›')
    .replace(/[*_`~|\\[\]()#]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}
// Guest text that is shown, not used as an address: links made unclickable.
const defang = s => String(s).replace(/:\/\//g, '[:]//').replace(/(^|[^A-Za-z0-9])www\./gi, '$1www[.]');
const typed = (s, max) => defang(clean(s, max));

let lastRun = Promise.resolve();
const sent = [];   // tests read this

function notify(message) {
  sent.push(message);
  console.log('[notify]', message.replace(/\n/g, ' | '));
  let argv;
  try { argv = command(); } catch (e) { console.error('[notify] bad SONGS_NOTIFY_CMD:', e.message); return Promise.resolve(false); }
  if (!argv) return Promise.resolve(false);
  lastRun = new Promise(resolve => {
    const child = spawn(argv[0], [...argv.slice(1), message], { shell: false, stdio: ['ignore', 'ignore', 'pipe'], timeout: 30000 });
    let err = '';
    child.stderr.on('data', d => { err += d; });
    child.on('error', e => { console.error('[notify] failed to start:', e.message); resolve(false); });
    child.on('close', code => { if (code) console.error(`[notify] exit ${code}: ${err.slice(0, 300)}`); resolve(code === 0); });
  });
  return lastRun;
}

const link = id => `${(process.env.PUBLIC_URL || '').replace(/\/+$/, '')}/owner/requests/${Number(id)}`;

function requestCreated(r) {
  return notify([
    'Songs: new access request (name and note are what they typed; the only genuine link is the last line)',
    `Name: ${typed(r.name, 60)}`,
    `Spotify email: ${clean(r.email, 120)}`,
    r.note ? `Note: ${typed(r.note, 300)}` : 'Note: none',
    `Approve or decline: ${link(r.id)}`,
  ].join('\n'));
}
function jobFinished(kind, r, ok) {
  const who = `${typed(r.name, 60)} (${clean(r.email, 120)})`;
  const what = kind === 'remove'
    ? (ok ? `removed from the Spotify list: ${who}` : `removing ${who} from the Spotify list FAILED: ${typed(r.detail, 200)}`)
    : (ok ? `${who} is active (added on Spotify)` : `adding ${who} on Spotify FAILED: ${typed(r.detail, 200)}`);
  return notify(`Songs: ${what}\n${link(r.id)}`);
}

module.exports = { notify, requestCreated, jobFinished, clean, defang, command, sent, last: () => lastRun };
