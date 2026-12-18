# /// script
# dependencies = ["playwright", "pillow"]
# requires-python = ">=3.11"
# ///
"""Headless-browser check of the features, one feature per run.

    uv run tests/browser_verify.py notes|ask|auto|removed|library|today  [--base http://127.0.0.1:51923] [--out DIR]

Run it against a server on a COPY of the DB (it writes a clearly marked verification note).
"removed" needs the fixture copy from tests/fixtures/make-removed-fixture.js (simulated removals).
"ask" starts ONE real agent run (about USD 0.05 to 0.10).
Each screenshot carries PNG tEXt provenance: source, pipeline, created.
"""
import argparse
import glob
import os
import datetime as dt
import pathlib
import re
import sys

from PIL import Image
from PIL.PngImagePlugin import PngInfo
from playwright.sync_api import sync_playwright, expect

ap = argparse.ArgumentParser()
ap.add_argument("feature", choices=["notes", "ask", "auto", "removed", "library", "today"])
ap.add_argument("--base", default="http://127.0.0.1:51923")
ap.add_argument("--width", type=int, default=1400, help="viewport width; 390 checks the phone layout")
ap.add_argument("--out", default=str(pathlib.Path.home() / "Programs/lanes/overnight-1211/songs"))
a = ap.parse_args()
out = pathlib.Path(a.out)
out.mkdir(parents=True, exist_ok=True)


def shot(page, name, what, locator=None):
    p = out / f"{name}{'' if a.width >= 700 else '-phone'}.png"
    page.evaluate("document.getElementById('archive-section').scrollIntoView()")
    (locator or page).screenshot(path=str(p))
    meta = PngInfo()
    meta.add_text("source", f"{a.base}/ ({what})")
    meta.add_text("pipeline", f"dont-drop-my-songs/tests/browser_verify.py {a.feature}")
    meta.add_text("created", dt.datetime.now().astimezone().isoformat(timespec="seconds"))
    im = Image.open(p)
    im.save(p, pnginfo=meta)
    print("screenshot", p)


with sync_playwright() as pw:
    # Use a browser already on disk (no download): newest cached headless shell, else Playwright's own.
    shells = sorted(glob.glob(str(pathlib.Path.home() / ".cache/ms-playwright/chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell")))
    exe = os.environ.get("BROWSER_EXE") or (shells[-1] if shells else None)
    b = pw.chromium.launch(executable_path=exe) if exe else pw.chromium.launch()
    page = b.new_page(viewport={"width": a.width, "height": 1000 if a.width >= 700 else 844})
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.goto(a.base + "/")

    if a.feature == "notes":
        page.click(".archive-tab[data-atab=library]")
        row = page.locator(".lib-row", has_text="Rasputin").first
        row.click()
        form = page.locator("#note-form")
        text = "[verification note, overnight lane] the chorus kicks in here" + " and it keeps going" * 14
        assert len(text) >= 300  # typed text is sacred: a long draft must survive
        form.locator("textarea").fill(text)
        bar = form.locator(".trackline-bar")   # tapping the track line picks the moment
        bar.click(position={"x": bar.bounding_box()["width"] / 2, "y": 22})
        expect(form.locator("input[name=pos]")).to_have_value("1:50")  # Rasputin is 3:40; the middle is 1:50
        print("tap on the track line set the moment: OK")
        form.locator("input[name=pos]").fill("0:45")
        page.reload()  # typed, not saved: must survive a refresh
        form = page.locator("#note-form")
        expect(form.locator("textarea")).to_have_value(text, timeout=5000)
        expect(form.locator("input[name=pos]")).to_have_value("0:45")
        print("draft survived reload: OK")
        form.locator("button[type=submit]").click()
        note = page.locator(".note", has_text="chorus kicks in").first
        expect(note.locator(".pos")).to_have_text("@0:45", timeout=5000)
        expect(form.locator("textarea")).to_have_value("")
        print("note saved with position: OK")
        note.locator(".edit-btn").click()
        note.locator(".note-edit textarea").fill(text + " (edited)")
        page.reload()  # unsaved edit must survive a refresh too
        note = page.locator(".note", has_text="chorus kicks in").first
        expect(note.locator(".note-edit textarea")).to_have_value(text + " (edited)", timeout=5000)
        note.locator(".note-edit button[type=submit]").click()
        expect(page.locator(".note", has_text="(edited)").first.locator(".note-time")).to_contain_text("edited", timeout=5000)
        print("edit survived reload and saved: OK")
        shot(page, "feature3-notes", "Saved Library > Rasputin > notes")

    elif a.feature == "ask":
        page.click(".archive-tab[data-atab=ask]")
        page.fill("#ask-prompt", "upbeat songs to dance to in the kitchen, no slow ones")
        page.fill("#ask-max", "8")
        page.reload()  # typed prompt, not sent: must survive a refresh
        expect(page.locator("#ask-prompt")).to_have_value("upbeat songs to dance to in the kitchen, no slow ones", timeout=5000)
        expect(page.locator("#ask-max")).to_have_value("8")
        print("prompt draft survived reload: OK")
        assert page.locator("#ask-result .push-btn").count() == 0
        page.click("#ask-btn")
        # The wait is honest: a running clock, and it survives a reload while the agent works.
        expect(page.locator(".agent-wait .wait-clock")).to_be_visible(timeout=3000)
        page.wait_for_timeout(2500)
        assert page.inner_text(".agent-wait .wait-clock") != "0:00", "the clock must run"
        page.reload()
        expect(page.locator(".agent-wait .wait-clock")).to_be_visible(timeout=5000)
        expect(page.locator("#ask-prompt")).to_have_value("upbeat songs to dance to in the kitchen, no slow ones")
        print("waiting state survived reload: OK")
        expect(page.locator("#ask-result .playlist")).to_be_visible(timeout=320000)
        expect(page.locator("#ask-result .pl-meta", has_text="Agent run")).to_be_visible()   # steps and cost are shown
        print("status:", page.inner_text("#ask-status"))
        expect(page.locator("#ask-prompt")).to_have_value("upbeat songs to dance to in the kitchen, no slow ones")  # kept after the answer
        expect(page.locator("#ask-result .push-btn")).to_be_visible()  # offered, never pressed here
        print(page.inner_text("#ask-result")[:800])
        # From the answer to a song and back: tap a picked song, its record opens and names this answer.
        name = page.inner_text("#ask-result .pl-name")
        page.locator("#ask-result .pl-items li").first.click()
        expect(page.locator("#song-panel #note-form")).to_be_visible(timeout=5000)
        expect(page.locator("#song-panel .in-lists")).to_contain_text(name)
        page.locator("#song-panel .close-btn").click()
        expect(page.locator("#ask-earlier details.playlist", has_text=name).first).to_be_visible()   # kept where he asked
        print("answer -> song record -> names the answer; answer kept under Earlier answers: OK")
        shot(page, "feature1-prompt-playlist", "Ask for a Playlist")

    elif a.feature == "auto":
        page.click(".archive-tab[data-atab=listening]")
        expect(page.locator("#auto-clusters .playlist").first).to_be_visible(timeout=10000)
        print("summary:", page.inner_text("#auto-summary"))
        page.click("#auto-btn")
        expect(page.locator("#auto-status")).to_contain_text("Saved", timeout=90000)
        print("status:", page.inner_text("#auto-status"))
        print(page.inner_text("#auto-clusters")[:1200])
        shot(page, "feature2-auto-playlists", "Auto Playlists after naming")

    elif a.feature == "removed":
        import json, urllib.request
        api = json.load(urllib.request.urlopen(a.base + "/api/removed"))
        assert api["removed"], "run this against the fixture copy with simulated removals"
        expect(page.locator("#nav-removed")).to_have_text(str(len(api["removed"])), timeout=10000)
        page.click(".archive-tab[data-atab=removed]")
        cards = page.locator(".removed-card")
        expect(cards).to_have_count(len(api["removed"]), timeout=10000)
        expect(page.locator("#removed-view .watch")).to_contain_text("Watching since")
        expect(page.locator("#removed-view")).to_contain_text("out of reach")   # the honesty line about earlier removals
        noted = next(r for r in api["removed"] if r["notes"])
        card = page.locator(f'.removed-card[data-id="{noted["id"]}"]')
        for word in ("Removed from Spotify likes, kept here", "Noticed", "between the check of", "Liked", "in your likes for", "Played", noted["notes"][0]["body"][:40]):
            expect(card).to_contain_text(word)
        href = card.locator("a", has_text="Find it again on Spotify").get_attribute("href")
        assert href.startswith("https://open.spotify.com/search/"), href
        assert card.locator("a", has_text="Old link").get_attribute("href") == noted["url"]
        print("removed card shows noticed / liked / plays / notes / links: OK")
        small = page.evaluate("[...document.querySelectorAll('#atab-removed .btn, #atab-removed summary, .sections .archive-tab, .tool-btn')].filter(e => e.offsetParent && e.getBoundingClientRect().height < 44).map(e => e.textContent.trim().slice(0, 30))")
        assert not small, f"touch targets under 44 px: {small}"
        card.locator(".open-record").click()
        expect(page.locator("#song-panel .song-title")).to_have_text(noted["title"], timeout=5000)
        expect(page.locator("#song-panel .fact-removed")).to_contain_text("Removed from your likes, kept here")
        expect(page.locator("#song-panel .note")).to_have_count(len(noted["notes"]))
        print("its record opens with the removal and the notes: OK")
        shot(page, "removed-record", "Removed > Open its record (fixture copy, simulated removal)")

    elif a.feature == "library":
        import json, urllib.request
        total = json.load(urllib.request.urlopen(a.base + "/api/library"))["total"]
        expect(page.locator(".lib-row").first).to_be_visible(timeout=10000)
        page.click(".archive-tab[data-atab=library]")
        assert page.locator("#lib-list .lib-row").count() == total, "every kept song is in the list"
        expect(page.locator("#lib-total")).to_have_text(f"{total:,}")
        bar = page.locator(".year-bar:not([disabled])").first
        year = bar.get_attribute("data-year")
        bar.click()
        page.wait_for_timeout(400)
        top = page.evaluate(f"document.getElementById('year-{year}').getBoundingClientRect().top")
        assert 0 <= top < 200, f"tapping {year} should bring that year to the top, got {top}"
        print(f"year bar {year} jumps to the year: OK")
        page.fill("#lib-search", "zzzz-no-such-song")
        expect(page.locator("#lib-list .empty")).to_be_visible(timeout=3000)
        page.fill("#lib-search", "")
        page.click(".archive-tab[data-atab=listening]")
        expect(page.locator("#listening-banner")).to_contain_text("Listening history is thin", timeout=5000)   # the honesty line
        expect(page.locator("#recent-plays .lib-row").first).to_be_visible()
        played = page.locator("#recent-plays .lib-row").count()
        title = page.locator("#recent-plays .lib-row .lib-title").first.inner_text()
        page.locator("#recent-plays .lib-row").first.click()                       # a play opens that song's record
        expect(page.locator("#song-panel .song-title")).to_have_text(title, timeout=5000)
        page.locator("#song-panel .close-btn").click()
        page.click(".archive-tab[data-atab=library]")
        small = page.evaluate("[...document.querySelectorAll('.chip, .year-bar, .lib-row, #lib-search, .sections .archive-tab, .tool-btn')].filter(e => e.offsetParent && e.getBoundingClientRect().height < 44).length")
        assert small == 0, f"{small} touch targets under 44 px"
        print(f"library: {total} songs listed; listening: {played} latest plays, a play opens its song, thin-history line shown, targets >= 44 px: OK")

    elif a.feature == "today":
        import json, urllib.request
        api = json.load(urllib.request.urlopen(a.base + "/api/removed"))
        # A first open lands on Today and answers "what changed" without a tap.
        expect(page.locator(".archive-tab[data-atab=today]")).to_have_class(re.compile("active"))
        guard = page.locator("#today-view .guard")
        expect(guard).to_contain_text(f"{len(api['removed'])} removed from your likes" if api["removed"] else "Nothing removed", timeout=10000)
        expect(guard).to_contain_text("Last check")
        blocks = page.locator("#today-view .today-block")
        expect(blocks.filter(has_text="Newly liked").locator(".lib-row")).to_have_count(7)
        expect(blocks.filter(has_text="Lately played").locator(".lib-row").first).to_be_visible()
        first = blocks.filter(has_text="Newly liked").locator(".lib-row").first
        title = first.locator(".lib-title").inner_text()
        first.click()
        expect(page.locator("#song-panel .song-title")).to_have_text(title, timeout=5000)
        expect(page.locator("#song-panel .facts")).to_contain_text("Liked")
        page.locator("#song-panel .close-btn").click()
        if api["removed"]:
            guard.locator("[data-goto=removed]").click()
            expect(page.locator(".removed-card").first).to_be_visible(timeout=5000)
            page.click(".archive-tab[data-atab=today]")
        page.locator("#today-view [data-goto=library]").click()
        expect(page.locator("#lib-list .lib-row").first).to_be_visible()
        small = page.evaluate("[...document.querySelectorAll('#today-view .btn, #today-view .lib-row')].filter(e => e.getBoundingClientRect().height && e.getBoundingClientRect().height < 44).length")
        assert small == 0
        print("today: lands first, removed / new likes / plays shown, row opens record, links work: OK")
        shot(page, "today", "Today")

    b.close()
    if errors:
        print("PAGE ERRORS:", errors)
        sys.exit(1)
