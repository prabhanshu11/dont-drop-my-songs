# Deployment (2026-12-18, multi-user)

The app runs on the desktop (omarchy-desktop), where his Claude login lives, so the Ask
agent (`claude -p`) works and every database stays at home. The website shows it at
https://prabhanshu.space/songs/.

```
browser -> prabhanshu.space nginx: location /songs/ (public; the app is the gate)
        -> VPS 127.0.0.1:9012 -> ssh reverse tunnel (ssh-songs.service on the desktop)
        -> desktop 127.0.0.1:51912 (dont-drop-my-songs.service)
```

- Since the multi-user branch the app has its own login (Spotify, per person) and treats every
  route as reachable from the internet. It still binds to 127.0.0.1 only.
- `deploy/desktop/*.service` are systemd user units: copy to `~/.config/systemd/user/`,
  `systemctl --user daemon-reload`, `systemctl --user enable --now dont-drop-my-songs ssh-songs`.
- Update: `git pull` in `~/Programs/dont-drop-my-songs` on the desktop, `npm ci` if packages
  changed, `systemctl --user restart dont-drop-my-songs`.
- Only ONE running copy may hold a Spotify login: refresh tokens rotate, a second copy would
  invalidate the first. Test copies use a database copy with the `spotify_refresh_token` kv row deleted.

## Data

| File | What | Notes |
|---|---|---|
| `data/songs.db` | the owner's library, unchanged schema | never migrated, never deleted |
| `data/users/<spotify_id>.db` | one library per guest, same schema | created at their first working login; kept after Remove access |
| `data/registry.db` | users, access requests, worker jobs, sessions (SHA-256 of the id), login states | kept out of songs.db so the Ask agent's SQL cannot read names/emails |

## `.env` on the desktop (not in git; the unit stays free of secrets)

| Variable | Needed | What |
|---|---|---|
| `CLIENT_ID` | yes | Spotify app client id (PKCE, no secret) |
| `REDIRECT_URI` | yes | `https://prabhanshu.space/songs/callback` (listed in the Spotify app) |
| `PUBLIC_URL` | yes | `https://prabhanshu.space/songs` (link in the notification) |
| `OWNER_SPOTIFY_ID` | recommended | his Spotify user id. If unset: learnt once from the login already stored in songs.db (kv `owner_spotify_id`), or bound at his first Spotify login made after `/owner-login` |
| `OWNER_PROXY_SECRET` | yes | long random string; nginx sends it as `X-Songs-Owner` on `/songs/owner-login` only. Unset = owner header login refused |
| `SESSION_SECRET` | recommended | signs cookies/CSRF. If unset one is generated into songs.db kv `session_secret` |
| `SONGS_WORKER_TOKEN` | for the worker | the Chrome worker's token (`X-Worker-Token`). Unset = worker endpoints refused |
| `SONGS_NOTIFY_CMD` | for Telegram | command that sends one message, message appended as the LAST argument, no shell. Space-separated (`/usr/bin/python3 /path/tg_plain.py -m`; "quotes" keep a part with spaces together) or a JSON array. Unset = logged only. Links in what guests typed arrive defanged (`[:]//`, `www[.]`) |
| `SPOTIFY_USER_SLOTS` | no | places on the Spotify app's User Management list, default 5 (he does not count) |
| `COOKIE_SECURE=1` | if nginx does not send `X-Forwarded-Proto` | forces the Secure cookie flag |
| `SONGS_REQUESTS_PER_IP_HOUR` / `SONGS_MAX_PENDING` | no | access-request limits, default 3 / 20 |
| `SONGS_MAX_LOGIN_STATES` | no | live "Log in with Spotify" starts allowed at once, default 2000 |
| `SONGS_AGENT_SQL_TIMEOUT_MS` | no | the Ask agent's SQL runs in a child process killed after this, default 10000 |
| `NODE_ENV=production` | in the unit | Express hides error details |
| `SONGS_REGISTRY_DB`, `SONGS_USERS_DIR`, `SONGS_DB` | no | paths (defaults under `data/`) |
| `SPOTIFY_API_BASE`, `SPOTIFY_ACCOUNTS_BASE` | tests only | point Spotify at a mock |

## nginx (personal-website repo) requirements

1. `location /songs/` is **public** now (no `auth_request`), proxied to `127.0.0.1:9012/` and it MUST set
   `proxy_set_header X-Forwarded-For $remote_addr;` (overwrite, not `$proxy_add_x_forwarded_for`, so a client
   cannot plant addresses; the app refuses its agent and worker endpoints to anything carrying
   X-Forwarded-For, and rate-limits access requests by that address, IPv6 by its /64),
   `proxy_set_header X-Forwarded-Proto $scheme;` (Secure cookies) and
   `proxy_set_header X-Songs-Owner "";` (strips any client-sent owner header; nginx drops empty headers).
   It has `limit_req` (a general zone on /songs/, stricter ones on `/songs/login` and
   `/songs/api/access-requests`). The app adds its own caps: 3 requests per IP or /64 per hour, 20 pending,
   2000 live login states (`/login` answers 503 above that).
2. `location = /songs/owner-login` keeps the website's GitHub login (`auth_request /auth/check`, same 401 ->
   login redirect as before), proxies to `127.0.0.1:9012/owner-login$is_args$args`, sets the same
   X-Forwarded-* headers, and takes `proxy_set_header X-Songs-Owner "<OWNER_PROXY_SECRET>";` from
   `include /etc/nginx/snippets/songs-owner.conf;` (outside git: the website repo is public). The owner
   session it creates lasts 1 day.
3. Nothing else under /songs/ needs special handling. `/songs/owner/requests/<id>` (the Telegram link)
   redirects to `/songs/owner-login?next=...` when there is no owner session.

## Routes

| Group | Routes |
|---|---|
| public | `GET /` + static files, `GET /api/me`, `GET /login`, `GET /callback`, `POST /logout`, `POST /api/access-requests`, `GET /api/access-requests/status` (X-Request-Token), `GET /owner-login` (X-Songs-Owner) |
| any logged-in person, own database only | `GET /api/liked-tracks`, `/api/snapshots`, `/api/library`, `/api/dropped`, `/api/removed`, `/api/songs/:id`, `/api/songs/:id/notes`, `POST /api/songs/:id/notes`, `PUT /api/notes/:id`, `GET /api/listening/summary`, `/api/listening/recent`, `/api/playlists`, `/api/playlists/:id`, `/api/clusters`, `POST /api/playlists/auto` (Claude names only the owner's), `POST /api/playlists/:id/push-spotify` |
| owner only | `POST /api/playlists/prompt` (Ask), `POST /api/import/local-history`, `POST /api/import/recently-played`, `GET /api/history-test`, `GET /owner/requests`, `GET /owner/requests/:id`, `POST /owner/requests/:id/(approve|decline|retry|remove)`, `GET /api/owner/people`, `POST /api/owner/requests/:id/(approve|decline|retry|remove)`, `POST /api/owner/users/:id/remove` |
| agent (loopback, no X-Forwarded-For, one-run token) | `POST /api/agent/sql`, `POST /api/agent/spotify` (owner's data and login only) |
| worker (loopback, no proxy headers, X-Worker-Token) | `GET /api/worker/next-approval`, `POST /api/worker/approval/:id` |
| removed | `POST /api/store-refresh-token` (the callback stores the login itself) |

## Worker contract (the Chrome worker that edits Spotify's User Management)

- `GET /api/worker/next-approval` -> `204` (nothing to do) or `200 {"id", "kind": "add"|"remove", "name", "email"}`.
  The job is leased for 10 minutes (an add shows the person "being added"); unreported, it returns to the queue.
- `POST /api/worker/approval/<id>` with `{"ok": true|false, "detail": "..."}` (detail <= 500 chars, shown to him):
  add ok -> `active`, add fail -> `failed` (he can press Try again); remove ok -> `removed` (place freed),
  remove fail -> stays `removing` (place still counted; Try again re-queues). He gets a notification each time.
- CLI on the desktop: `SONGS_WORKER_TOKEN=... bin/songs-approvals next | done <id> ["detail"] | fail <id> "<detail>"`
  (`next` exits 3 when there is no job).
- Name: at most 4 words; each word a letter, then letters (any script, with combining marks), `'` or `-`; single
  spaces; no dots, no digits; 2-60 characters (`server.js` NAME_RE = `approval_worker.py` NAME_RE). Email: one plain
  address, <= 120 characters. Both are validated before they are stored, so a name cannot carry a sentence into
  the worker's browser agent.
- An access request sent right after a Spotify login whose Spotify email matches replaces an unverified pending
  request for that email (someone else may have filed it to block them).

## The Ask agent's limits

- Its `claude -p` child gets PATH, HOME, LANG/TMPDIR/XDG_*, CLAUDE_CODE_*, OTEL_* and its own SONGS_AGENT_*
  only: none of the app's secrets.
- On Spotify: any GET; POST to create a playlist (always private, id remembered for the run); POST to append
  songs to any playlist; PUT only on a playlist created in the same run. No DELETE, no PUT on his playlists.
- Its SQL runs read-only in a child process (`agent-sql.js`), wrapped as `SELECT * FROM (<q>) LIMIT 301`,
  rows pulled with a deadline, SQLite heap capped, process killed after `SONGS_AGENT_SQL_TIMEOUT_MS`.

## Request states

`pending` -> (he approves) `approved` -> (worker leases) `adding` -> `active` | `failed`;
`pending` -> `declined`; Remove access (on a person under People, or on a request in approved/active/failed,
also for someone who never logged in): -> `removing` -> `removed`.
Places used = requests in approved/adding/active/removing + guests he added on the dashboard himself.
When none is free the public page takes no requests and Approve is off.
