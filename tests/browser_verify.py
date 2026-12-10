# /// script
# dependencies = ["playwright", "pillow"]
# requires-python = ">=3.11"
# ///
"""Headless-browser check of the three 2026-12-11 features, one feature per run.

    uv run tests/browser_verify.py notes|ask|auto  [--base http://localhost:51922] [--out DIR]

Run it against a server on a COPY of the DB (it writes a clearly marked verification note).
Each screenshot carries PNG tEXt provenance: source, pipeline, created.
"""
import argparse
import glob
import os
import datetime as dt
import pathlib
import sys

from PIL import Image
from PIL.PngImagePlugin import PngInfo
from playwright.sync_api import sync_playwright, expect

ap = argparse.ArgumentParser()
ap.add_argument("feature", choices=["notes", "ask", "auto"])
ap.add_argument("--base", default="http://localhost:51922")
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
        expect(page.locator("#ask-result .playlist")).to_be_visible(timeout=90000)
        print("status:", page.inner_text("#ask-status"))
        expect(page.locator("#ask-prompt")).to_have_value("upbeat songs to dance to in the kitchen, no slow ones")  # kept after the answer
        expect(page.locator("#ask-result .push-btn")).to_be_visible()  # offered, never pressed here
        print(page.inner_text("#ask-result")[:800])
        shot(page, "feature1-prompt-playlist", "Ask for a Playlist")

    elif a.feature == "auto":
        page.click(".archive-tab[data-atab=auto]")
        expect(page.locator("#auto-clusters .playlist").first).to_be_visible(timeout=10000)
        print("summary:", page.inner_text("#auto-summary"))
        page.click("#auto-btn")
        expect(page.locator("#auto-status")).to_contain_text("Saved", timeout=90000)
        print("status:", page.inner_text("#auto-status"))
        print(page.inner_text("#auto-clusters")[:1200])
        shot(page, "feature2-auto-playlists", "Auto Playlists after naming")

    b.close()
    if errors:
        print("PAGE ERRORS:", errors)
        sys.exit(1)
