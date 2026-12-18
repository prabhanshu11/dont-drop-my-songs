# /// script
# dependencies = ["playwright", "pillow"]
# requires-python = ">=3.11"
# ///
"""Headless screenshots + checks of the multi-user screens, on a TEST server only.

    uv run tests/multiuser_screenshots.py --base http://127.0.0.1:51925 --data data \
        --secret <SESSION_SECRET of that server> --owner-secret <OWNER_PROXY_SECRET of that server> \
        --guest-cookie <the ddms_sid=... line printed by tests/fixtures/seed-multiuser-demo.js>

No Spotify login is used: the guest session comes from the demo seed, the visitor session is made
here in the test registry, the owner comes in through /owner-login with the header nginx would add.
It sends one access request (that is the point of the waiting shot). Each PNG carries tEXt
metadata: source, pipeline, created.
"""
import argparse
import base64
import datetime as dt
import glob
import hashlib
import hmac
import json
import os
import pathlib
import secrets
import sqlite3
import time

from PIL import Image
from PIL.PngImagePlugin import PngInfo
from playwright.sync_api import sync_playwright, expect

ap = argparse.ArgumentParser()
ap.add_argument("--base", default="http://127.0.0.1:51925")
ap.add_argument("--data", required=True, help="the test server's data dir (registry.db)")
ap.add_argument("--secret", required=True)
ap.add_argument("--owner-secret", required=True)
ap.add_argument("--guest-cookie", required=True)
ap.add_argument("--out", default=str(pathlib.Path.home() / "Programs/lanes/overnight-1211/songs-multiuser-1218"))
a = ap.parse_args()
out = pathlib.Path(a.out)
out.mkdir(parents=True, exist_ok=True)
host = a.base.split("//")[1].split(":")[0]


def stamp(path, what):
    meta = PngInfo()
    meta.add_text("source", what)
    meta.add_text("pipeline", "dont-drop-my-songs/tests/multiuser_screenshots.py")
    meta.add_text("created", dt.datetime.now().astimezone().isoformat(timespec="seconds"))
    Image.open(path).save(path, pnginfo=meta)
    print("screenshot", path)


def visitor_cookie():
    """A 'visitor' session as the server makes it when Spotify answers 403 for the account."""
    sid = secrets.token_urlsafe(32)
    db = sqlite3.connect(os.path.join(a.data, "registry.db"))
    db.execute("INSERT INTO sessions (sid_hash, spotify_id, role, via, prefill, created_at, expires_at) VALUES (?, NULL, 'visitor', 'spotify', ?, ?, ?)",
               (hashlib.sha256(sid.encode()).hexdigest(), json.dumps({"name": "Kabir Synthetic", "email": "kabir.synthetic@example.com"}),
                dt.datetime.now(dt.timezone.utc).isoformat(), int(time.time() * 1000) + 3600_000))
    db.commit()
    sig = base64.urlsafe_b64encode(hmac.new(a.secret.encode(), sid.encode(), hashlib.sha256).digest()).rstrip(b"=").decode()
    return f"{sid}.{sig}"


errors = []
with sync_playwright() as pw:
    shells = sorted(glob.glob(str(pathlib.Path.home() / ".cache/ms-playwright/chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell")))
    exe = os.environ.get("BROWSER_EXE") or (shells[-1] if shells else None)
    b = pw.chromium.launch(executable_path=exe) if exe else pw.chromium.launch()

    def ctx_for(width, theme, cookie=None, headers=None, tab=None):
        ctx = b.new_context(viewport={"width": width, "height": 844 if width < 700 else 900}, color_scheme=theme, has_touch=True,
                            extra_http_headers=headers or {})
        ctx.add_init_script(f"localStorage.setItem('ddms-theme', '{theme}');" + (f"localStorage.setItem('ddms-tab', '{tab}');localStorage.setItem('ddms-tab-at', String(Date.now()));" if tab else ""))
        if cookie:
            name, value = cookie.split("=", 1)
            ctx.add_cookies([{"name": name, "value": value, "domain": host, "path": "/", "httpOnly": True, "sameSite": "Lax"}])
        page = ctx.new_page()
        page.on("pageerror", lambda e: errors.append(str(e)))
        return ctx, page

    def shot(page, name, what, full=False):
        page.evaluate("window.scrollTo(0, 0)")
        page.wait_for_timeout(300)
        p = out / f"{name}.png"
        if full:
            w = page.viewport_size["width"]
            page.set_viewport_size({"width": w, "height": min(5000, page.evaluate("document.documentElement.scrollHeight"))})
            page.wait_for_timeout(150)
        page.screenshot(path=str(p))
        stamp(p, f"{what}, {a.base} TEST server on a copy of the archive + SYNTHETIC demo people")

    # 1. public page, phone, light: explanation, both buttons; then the form, typed text survives a reload
    ctx, page = ctx_for(390, "light")
    page.goto(a.base + "/")
    expect(page.locator(".gate a", has_text="Log in with Spotify")).to_be_visible()
    expect(page.locator("#ask-access")).to_be_visible()
    shot(page, "01-public-page-390-light", "Public page for a visitor with no session, 390px light")
    page.locator("#ask-access").tap()
    page.fill("#req-name", "Tara Synthetic")
    page.fill("#req-email", f"tara.synthetic.{int(time.time())}@example.com")   # one open request per email
    page.fill("#req-note", "Synthetic test request from the screenshot script.")
    page.reload()                                   # no tap: the waiting draft opens the form by itself
    expect(page.locator("#req-name")).to_have_value("Tara Synthetic")
    expect(page.locator("#req-note")).to_have_value("Synthetic test request from the screenshot script.")
    shot(page, "02-request-form-after-reload-390-light", "Ask for access form after a reload: typed text kept (localStorage draft), 390px light", full=True)
    page.set_viewport_size({"width": 390, "height": 844})
    page.locator("#req-form button[type=submit]").tap()
    expect(page.locator(".request-state h3")).to_have_text("Waiting for his approval", timeout=5000)
    page.reload()
    expect(page.locator(".request-state h3")).to_have_text("Waiting for his approval", timeout=5000)
    shot(page, "03-request-waiting-390-light", "After sending: 'Waiting for his approval', still shown after a reload (token in localStorage), 390px light")
    ctx.close()

    # 2. Spotify answered 403 for the account: the same form, pre-filled (desktop, dark)
    ctx, page = ctx_for(1400, "dark", cookie=f"ddms_sid={visitor_cookie()}")
    page.goto(a.base + "/#request")
    expect(page.locator("#req-email")).to_have_value("kabir.synthetic@example.com")
    shot(page, "04-not-on-spotify-list-prefilled-1400-dark", "Logged in with Spotify but not on the app's list (403): request form pre-filled, 1400px dark")
    ctx.close()

    # 3. owner: the request page (Telegram link target) and People
    for width, theme in ((1400, "light"), (390, "dark")):
        ctx, page = ctx_for(width, theme, headers={"X-Songs-Owner": a.owner_secret})
        page.goto(a.base + "/owner-login?next=/owner/requests/1")
        expect(page.locator("form[action$='/approve'] button")).to_be_visible()
        assert "&lt;b&gt;really&lt;/b&gt;" in page.content(), "the guest's note is escaped"
        if width == 390:
            shot(page, f"05-owner-request-page-{width}-{theme}", f"Owner request page /owner/requests/1 with Approve and Decline (POST forms), {width}px {theme}", full=True)
        page.set_viewport_size({"width": width, "height": 844 if width < 700 else 900})
        page.goto(a.base + "/#people")
        expect(page.locator("#people-view .figure")).to_be_visible(timeout=5000)
        expect(page.locator("#people-view [data-act=approve]").first).to_be_visible()
        shot(page, f"06-people-{width}-{theme}", f"People (owner only): places used, requests, people with an archive, {width}px {theme}", full=True)
        ctx.close()

    # 4. a guest: Today and Ask, phone and desktop
    for width, theme in ((390, "light"), (1400, "dark")):
        ctx, page = ctx_for(width, theme, cookie=a.guest_cookie, tab="today")
        page.goto(a.base + "/")
        expect(page.locator("#today-view .guard")).to_be_visible(timeout=10000)
        expect(page.locator("#people-tab")).to_be_hidden()
        expect(page.locator("#logout-btn")).to_be_visible()
        shot(page, f"07-guest-today-{width}-{theme}", f"Guest 'Demo Guest' (synthetic library) on Today, {width}px {theme}", full=True)
        page.set_viewport_size({"width": width, "height": 844 if width < 700 else 900})
        page.locator(".archive-tab[data-atab=ask]").tap()
        expect(page.locator("#ask-off")).to_be_visible()
        expect(page.locator("#ask-box")).to_be_hidden()
        if width == 390:
            shot(page, f"08-guest-ask-off-{width}-{theme}", f"Guest on Ask: switched off for guests, {width}px {theme}")
        ctx.close()

    b.close()
if errors:
    raise SystemExit(f"PAGE ERRORS: {errors}")
print("ok")
