# Deployment (2026-12-18)

The app runs on the desktop (omarchy-desktop), where his Claude login lives, so the Ask
agent (`claude -p`) works and the songs database stays at home. The website shows it at
https://prabhanshu.space/songs/ behind the site's own login.

```
browser -> prabhanshu.space nginx: location /songs/ (auth_request /auth/check)
        -> VPS 127.0.0.1:9012 -> ssh reverse tunnel (ssh-songs.service on the desktop)
        -> desktop 127.0.0.1:51912 (dont-drop-my-songs.service)
```

- The app has no login of its own. It binds to 127.0.0.1 only; the nginx route in the
  personal-website repo (`deploy/nginx/personal-website.conf`) is the only way in.
- `deploy/desktop/*.service` are systemd user units: copy to `~/.config/systemd/user/`,
  `systemctl --user daemon-reload`, `systemctl --user enable --now dont-drop-my-songs ssh-songs`.
- `.env` on the desktop (not in git): `CLIENT_ID=...`, `REDIRECT_URI=https://prabhanshu.space/songs/callback`.
  Login uses PKCE, no client secret. That redirect URI must be listed in the Spotify developer app.
- Only ONE running copy may hold the Spotify login: refresh tokens rotate, a second copy
  would invalidate the first. The laptop copy was stopped when this went live.
- Update: `git pull` in `~/Programs/dont-drop-my-songs` on the desktop, `npm ci` if packages
  changed, `systemctl --user restart dont-drop-my-songs`.
- Not on the desktop: the laptop's media history file (`~/.local/state/mpv-history/history.jsonl`),
  so laptop plays are not imported there yet. Spotify plays are still polled every 30 minutes.
