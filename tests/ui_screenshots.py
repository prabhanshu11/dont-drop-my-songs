# /// script
# dependencies = ["playwright", "pillow"]
# requires-python = ">=3.11"
# ///
"""Headless screenshots of the interface: phone (390) and laptop (1400), light and dark.

    uv run tests/ui_screenshots.py [--base http://127.0.0.1:51923] [--empty-base http://127.0.0.1:51912] [--out DIR]

--base is a server on a FIXTURE COPY of the archive (tests/fixtures/make-removed-fixture.js), so the
Removed section has simulated removals and one song has fixture notes. --empty-base, if given, is
only read (GET) for the Removed section as it really is today. Nothing here writes a note or a
playlist and no agent is called: the Ask shots replay a saved playlist (the POST is answered in the
browser from GET /api/playlists/:id, after a delay for the waiting shot). Each PNG says so in its
tEXt metadata: source, pipeline, created.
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
ap.add_argument("--base", default="http://127.0.0.1:51923")
ap.add_argument("--empty-base", default="")
ap.add_argument("--out", default=str(pathlib.Path.home() / "Programs/lanes/overnight-1211/songs-ui-1218"))
a = ap.parse_args()
out = pathlib.Path(a.out)
out.mkdir(parents=True, exist_ok=True)


def get(path):
    with urllib.request.urlopen(a.base + path) as r:
        return json.load(r)


saved = [get(f"/api/playlists/{p['id']}") for p in get("/api/playlists")]
prompts = [p for p in saved if p.get("kind") == "prompt"]
# Prefer an answer that has suggestions from outside the library: that block must be seen.
prompt_pl = next((p for p in prompts if (p.get("criteria") or {}).get("outside_library")), prompts[0] if prompts else None)
removed = get("/api/removed")["removed"]
with_notes = next((r for r in removed if r["notes"]), None) or next((s for s in get("/api/library")["songs"] if s["note_count"]), None)
assert removed, "--base must be the fixture copy with simulated removals"


def stamp(path, what):
    meta = PngInfo()
    meta.add_text("source", what)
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

    def new_page(width, theme, tab="library", open_song=None):
        ctx = b.new_context(viewport={"width": width, "height": 844 if width < 700 else 900}, color_scheme=theme, has_touch=True)
        ctx.add_init_script(
            f"localStorage.setItem('ddms-theme', '{theme}'); localStorage.setItem('ddms-tab', '{tab}'); localStorage.removeItem('ddms-ask-pending');"
            + (f"localStorage.setItem('ddms-open-song', {json.dumps(open_song)});" if open_song else "localStorage.removeItem('ddms-open-song');")
        )
        page = ctx.new_page()
        page.on("pageerror", lambda e: errors.append(str(e)))
        return ctx, page

    def settle(page):
        page.wait_for_timeout(250)           # lazy cover images start after layout
        page.wait_for_load_state("networkidle")
        page.wait_for_timeout(350)

    def whole(page, path):
        """The whole view in one image. The viewport is grown instead of full_page, which draws the sticky header twice."""
        w = page.viewport_size["width"]
        page.evaluate("window.scrollTo(0, 0)")
        page.set_viewport_size({"width": w, "height": min(7000, page.evaluate("document.documentElement.scrollHeight"))})
        page.wait_for_timeout(200)
        page.screenshot(path=str(path))

    # Shots follow what he comes to do, in this order:
    #   f = first open (Today)        a = did I lose anything, and get it back
    #   b = what did I like and when  c = ask, wait, read the answer, go to a song from it
    #   d = find a song, note a moment in it        e = what have I been playing
    for width, size in ((390, "phone"), (1400, "laptop")):
        for theme in ("light", "dark"):
            tag = f"{size}-{theme}"
            src = f"{a.base}/ fixture copy of the archive, {width}px, {theme}"

            def snap(page, name, what, full=False):
                settle(page)
                p = out / f"{name}-{tag}.png"
                whole(page, p) if full else page.screenshot(path=str(p))
                stamp(p, f"{what}, {src}")

            ctx, page = new_page(width, theme, tab="today")
            page.goto(a.base + "/")
            expect(page.locator("#today-view .guard")).to_be_visible(timeout=10000)
            snap(page, "f1-today-with-simulated-removals", f"Today, first open, {len(removed)} SIMULATED removals", full=True)
            page.locator("#today-view .guard [data-goto=removed]").tap()             # path a: one tap from Today
            expect(page.locator(".removed-card")).to_have_count(len(removed), timeout=10000)
            expect(page.locator(".removed-card").first.locator("a", has_text="Find it again on Spotify")).to_be_visible()
            page.locator(".checks summary").tap()
            snap(page, "a1-removed-simulated", f"Removed with {len(removed)} SIMULATED removals (not real removals)", full=True)
            if with_notes:
                page.set_viewport_size({"width": width, "height": 844 if width < 700 else 900})
                page.locator(f'.removed-card[data-id="{with_notes["id"]}"] .open-record').tap()
                expect(page.locator("#song-panel .fact-removed")).to_be_visible(timeout=5000)
                snap(page, "a2-removed-song-record", f"Removed > its record ({with_notes['title']}, simulated removal)")
                page.evaluate("document.querySelector('.notes-head').scrollIntoView()")
                snap(page, "d2-song-notes", f"Song record scrolled to its FIXTURE notes ({with_notes['title']})")
            ctx.close()

            if a.empty_base:
                ctx, page = new_page(width, theme, tab="today")
                page.goto(a.empty_base + "/")
                expect(page.locator("#today-view .guard")).to_be_visible(timeout=10000)
                settle(page)
                p = out / f"f0-today-real-{tag}.png"
                whole(page, p); stamp(p, f"{a.empty_base}/ Today as it really is (read only), {width}px, {theme}")
                page.locator("#today-view .guard [data-goto=removed]").tap()
                expect(page.locator("#removed-view .watch")).to_be_visible(timeout=10000)
                settle(page)
                p = out / f"a0-removed-empty-real-{tag}.png"
                whole(page, p); stamp(p, f"{a.empty_base}/ Removed as it really is today (read only), {width}px, {theme}")
                ctx.close()

            ctx, page = new_page(width, theme, tab="library")
            page.goto(a.base + "/")
            expect(page.locator("#lib-list .lib-row").first).to_be_visible(timeout=10000)
            n = page.locator("#lib-list .lib-row").count()
            assert n > 1000, "the library shot must be the real-sized library"
            snap(page, "b1-library-log-of-likes", f"Library ({n} songs)")
            page.locator(".year-bar:not([disabled])").nth(2).tap()                   # jump to a year by finger
            snap(page, "b2-library-year-jump", "Library after tapping a year bar")
            page.evaluate("window.scrollTo(0, 0)")
            page.fill("#lib-search", "rasputin")                                     # path d: find one song, open it
            expect(page.locator("#lib-list .lib-row")).to_have_count(1, timeout=5000)   # the search has narrowed the list
            page.locator("#lib-list .lib-row").first.tap()
            expect(page.locator("#song-panel .song-title")).to_have_text("Rasputin", timeout=5000)
            expect(page.locator("#note-form")).to_be_visible(timeout=5000)
            snap(page, "d1-search-song-note-form", "Library search > song record with the note form")
            ctx.close()

            if prompt_pl:
                ctx, page = new_page(width, theme, tab="ask")
                page.route("**/api/playlists/prompt", fulfil(prompt_pl, delay_ms=3500))
                page.goto(a.base + "/")
                page.fill("#ask-prompt", prompt_pl["prompt"])
                page.click("#ask-btn")
                expect(page.locator(".agent-wait .wait-clock")).to_be_visible()
                page.wait_for_timeout(2200)
                p = out / f"c1-ask-waiting-{tag}.png"
                page.screenshot(path=str(p)); stamp(p, f"Ask while waiting (no agent called: a saved answer is replayed after a delay in the browser), {src}")
                expect(page.locator("#ask-result .playlist")).to_be_visible(timeout=10000)
                if (prompt_pl.get("criteria") or {}).get("outside_library"):
                    expect(page.locator("#ask-result .outside li").first).to_be_visible()
                snap(page, "c2-ask-answer", f"Ask, replay of saved playlist {prompt_pl['id']} with outside-library suggestions, earlier answers below", full=True)
                page.set_viewport_size({"width": width, "height": 844 if width < 700 else 900})
                page.locator("#ask-result .pl-items li").first.tap()
                expect(page.locator("#song-panel .in-lists")).to_be_visible(timeout=5000)
                snap(page, "c3-ask-song-from-answer", "A song opened from the answer; its record names the answer")
                ctx.close()

            ctx, page = new_page(width, theme, tab="listening")
            page.goto(a.base + "/")
            expect(page.locator("#recent-plays .lib-row").first).to_be_visible(timeout=10000)
            expect(page.locator("#auto-clusters .playlist").first).to_be_visible(timeout=10000)
            snap(page, "e1-listening", "Listening: latest plays, then groups, then saved groups", full=True)
            ctx.close()

    b.close()
    if errors:
        raise SystemExit(f"PAGE ERRORS: {errors}")
