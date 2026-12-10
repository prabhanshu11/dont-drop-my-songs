# /// script
# dependencies = ["playwright", "pillow"]
# requires-python = ">=3.11"
# ///
"""Headless screenshots of the interface: phone (390) and laptop (1400), light and dark.

    uv run tests/ui_screenshots.py [--base http://localhost:51922] [--out DIR] [--song Rasputin]

Read-only against the server: it writes no note and no playlist. The "ask" view replays a
playlist that is already saved (the POST is answered in the browser from GET /api/playlists/:id),
so no Claude call is made. The state shots (waiting, removed song, empty library, before login)
answer some /api routes in the browser with marked stand-in data; their metadata says so.
Every PNG carries tEXt provenance: source, pipeline, created.
"""
import argparse
import datetime as dt
import glob
import json
import os
import pathlib
import urllib.request

from PIL import Image
from PIL.PngImagePlugin import PngInfo
from playwright.sync_api import sync_playwright, expect

ap = argparse.ArgumentParser()
ap.add_argument("--base", default="http://localhost:51922")
ap.add_argument("--out", default=str(pathlib.Path.home() / "Programs/lanes/overnight-1211/songs-ui"))
ap.add_argument("--song", default="Rasputin")
a = ap.parse_args()
out = pathlib.Path(a.out)
out.mkdir(parents=True, exist_ok=True)


def get(path):
    with urllib.request.urlopen(a.base + path) as r:
        return json.load(r)


saved = [get(f"/api/playlists/{p['id']}") for p in get("/api/playlists")]
prompt_pl = next((p for p in saved if p.get("kind") == "prompt"), None)
library = get("/api/library")


def stamp(path, what):
    meta = PngInfo()
    meta.add_text("source", f"{a.base}/ ({what})")
    meta.add_text("pipeline", "dont-drop-my-songs/tests/ui_screenshots.py")
    meta.add_text("created", dt.datetime.now().astimezone().isoformat(timespec="seconds"))
    Image.open(path).save(path, pnginfo=meta)
    print("screenshot", path)


def fulfil(data, delay_ms=0):
    def h(route):
        try:
            if delay_ms:
                route.request.frame.page.wait_for_timeout(delay_ms)
            route.fulfill(status=200, content_type="application/json", body=json.dumps(data))
        except Exception:
            pass  # the page was closed while the delayed answer was pending
    return h


with sync_playwright() as pw:
    shells = sorted(glob.glob(str(pathlib.Path.home() / ".cache/ms-playwright/chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell")))
    exe = os.environ.get("BROWSER_EXE") or (shells[-1] if shells else None)
    b = pw.chromium.launch(executable_path=exe) if exe else pw.chromium.launch()
    errors = []

    def new_page(width, theme, tab="library", open_song=False):
        height = 844 if width < 700 else 900
        ctx = b.new_context(viewport={"width": width, "height": height}, color_scheme=theme, has_touch=width < 700)
        song_id = next((s["id"] for s in library["songs"] if a.song in s["title"]), None)
        ctx.add_init_script(
            f"localStorage.setItem('ddms-theme', '{theme}'); localStorage.setItem('ddms-tab', '{tab}');"
            + (f"localStorage.setItem('ddms-open-song', {json.dumps(song_id)});" if open_song and song_id else "localStorage.removeItem('ddms-open-song');")
        )
        page = ctx.new_page()
        page.on("pageerror", lambda e: errors.append(str(e)))
        return ctx, page

    for width, size in ((390, "phone"), (1400, "laptop")):
        for theme in ("light", "dark"):
            tagname = f"{size}-{theme}"

            ctx, page = new_page(width, theme)
            page.goto(a.base + "/")
            expect(page.locator(".lib-row").first).to_be_visible(timeout=10000)
            p = out / f"library-{tagname}.png"
            page.screenshot(path=str(p)); stamp(p, f"Library, {width}px, {theme}")
            ctx.close()

            ctx, page = new_page(width, theme, open_song=True)
            page.goto(a.base + "/")
            expect(page.locator("#note-form")).to_be_visible(timeout=10000)
            p = out / f"song-notes-{tagname}.png"
            page.screenshot(path=str(p)); stamp(p, f"Library > {a.song} > notes, {width}px, {theme}")
            ctx.close()

            if prompt_pl:
                ctx, page = new_page(width, theme, tab="ask")
                page.route("**/api/playlists/prompt", fulfil(prompt_pl))
                page.goto(a.base + "/")
                page.fill("#ask-prompt", prompt_pl["prompt"])
                page.click("#ask-btn")
                expect(page.locator("#ask-result .playlist .pl-items")).to_be_visible(timeout=10000)
                p = out / f"ask-result-{tagname}.png"
                page.screenshot(path=str(p), full_page=True); stamp(p, f"Ask, replay of saved playlist {prompt_pl['id']}, {width}px, {theme}")
                ctx.close()

            ctx, page = new_page(width, theme, tab="auto")
            page.goto(a.base + "/")
            expect(page.locator("#auto-clusters .playlist").first).to_be_visible(timeout=10000)
            p = out / f"automatic-{tagname}.png"
            page.screenshot(path=str(p)); stamp(p, f"Automatic, groups before naming, {width}px, {theme}")
            ctx.close()

            ctx, page = new_page(width, theme, tab="saved")
            page.goto(a.base + "/")
            if True:
                page.wait_for_timeout(600)
                first = page.locator("#saved-list details summary").first
                if first.count():
                    first.click()
                p = out / f"playlists-{tagname}.png"
                page.screenshot(path=str(p)); stamp(p, f"Playlists, first one opened, {width}px, {theme}")
            ctx.close()

    # ---- states (phone, light; one laptop dark) with marked stand-in answers ----
    ctx, page = new_page(390, "light", tab="ask")
    page.route("**/api/playlists/prompt", fulfil(prompt_pl or {}, delay_ms=4000))
    page.goto(a.base + "/")
    page.fill("#ask-prompt", "songs for a late-night drive, nothing sad")
    page.click("#ask-btn")
    page.wait_for_timeout(1500)
    p = out / "state-ask-waiting-phone-light.png"
    page.screenshot(path=str(p)); stamp(p, "Ask while Claude is picking (answer delayed in the browser)")
    expect(page.locator("#ask-result .pl-items")).to_be_visible(timeout=10000)  # let the delayed answer land
    ctx.close()

    for width, theme, size in ((390, "light", "phone"), (1400, "dark", "laptop")):
        ctx, page = new_page(width, theme, tab="spotify")
        page.goto(a.base + "/")
        expect(page.locator(".login-btn")).to_be_visible(timeout=10000)
        page.wait_for_timeout(400)
        p = out / f"state-before-login-{size}-{theme}.png"
        page.screenshot(path=str(p)); stamp(p, "Spotify section before login")
        ctx.close()

    ctx, page = new_page(390, "light")
    page.route("**/api/library", fulfil({"songs": [], "total": 0, "listening": {"events": 0, "songs": 0, "days": 0}}))
    page.goto(a.base + "/")
    expect(page.locator("#lib-list .empty")).to_be_visible(timeout=10000)
    p = out / "state-empty-library-phone-light.png"
    page.screenshot(path=str(p)); stamp(p, "Library with a stand-in EMPTY answer for /api/library")
    ctx.close()

    for width, theme, size in ((390, "dark", "phone"), (1400, "light", "laptop")):
        ctx, page = new_page(width, theme)
        page.route("**/api/dropped", fulfil(library["songs"][1:3]))
        page.route("**/api/snapshots", fulfil([{"id": 1, "date": "2026-12-01", "total_tracks": 40, "created_at": "2026-12-01T10:00:00+05:30"}]))
        page.goto(a.base + "/")
        expect(page.locator(".tag-kept").first).to_be_visible(timeout=10000)
        p = out / f"state-removed-kept-{size}-{theme}.png"
        page.screenshot(path=str(p)); stamp(p, "Library with a STAND-IN /api/dropped answer (2 songs marked removed; not real removals)")
        ctx.close()

    b.close()
    if errors:
        raise SystemExit(f"PAGE ERRORS: {errors}")
