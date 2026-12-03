# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""同期サーバーの Web UI を headless Chromium（拡張を読み込まない）で開いて確かめる（未視聴・登録・登録の動画・履歴・設定・レイアウトとテーマ）。
一時ディレクトリの DB で `pnpm dev` のサーバーを起動する（`--url` を渡したときは起動せずにその URL を使う）。データの準備は API で行う。
サーバーへの通信は環境変数 `HTTPS_PROXY` があってもプロキシを通さない。
usage: PLAYWRIGHT_BROWSERS_PATH=<dir> uv run --with-requirements scripts/requirements.txt scripts/webui_probe.py [--url <URL>]"""
import argparse
import asyncio
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

from playwright.async_api import async_playwright

from probe_common import proxy

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
failures: list[str] = []

KIND_LABEL = {"user": "ユーザー", "series": "シリーズ", "mylist": "マイリスト"}
SERIES = "series:153335"
USER73 = "user:73"
MYLIST = "mylist:2973737"


def check(name: str, ok: bool, detail: str = "") -> None:
    print(f"{name:40} {'ok' if ok else 'FAIL'} {detail}")
    if not ok:
        failures.append(name)


class Api:
    """サーバーへの通信。プロキシを通さない。"""

    def __init__(self, base: str) -> None:
        self.base = base
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def call(self, method: str, path: str, body=None, ctype: str | None = "application/json", raw: bytes | None = None):
        data = raw if raw is not None else (None if body is None else json.dumps(body).encode())
        headers = {"Content-Type": ctype} if (data is not None and ctype) else {}
        req = urllib.request.Request(self.base + path, data=data, method=method, headers=headers)
        try:
            with self.opener.open(req, timeout=180) as res:
                return res.status, {k.lower(): v for k, v in res.headers.items()}, res.read()
        except urllib.error.HTTPError as e:
            return e.code, {k.lower(): v for k, v in e.headers.items()}, e.read()
        except urllib.error.URLError:
            return 0, {}, b""

    def json(self, method: str, path: str, body=None):
        status, _, data = self.call(method, path, body=body)
        try:
            return status, json.loads(data) if data else None
        except json.JSONDecodeError:
            return status, None

    def unwatched(self) -> dict:
        """未視聴のグループを `種類:ID` のキーで返す。"""
        status, groups = self.json("GET", "/api/unwatched")
        assert status == 200
        return {f"{g['subscription']['type']}:{g['subscription']['id']}": g for g in groups}


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def start_server(tmpdir: str):
    port = free_port()
    env = dict(os.environ)
    env.update(PORT=str(port), DB_PATH=os.path.join(tmpdir, "nico-list.db"))
    log = open(os.path.join(tmpdir, "server.log"), "wb")
    pnpm = shutil.which("pnpm")
    cmd = [pnpm, "dev"] if pnpm else ["mise", "exec", "--", "pnpm", "dev"]
    proc = subprocess.Popen(cmd, cwd=os.path.join(ROOT, "server"), env=env, stdout=log, stderr=subprocess.STDOUT)
    return proc, port, log.name


def wait_until(fn, timeout: float, interval: float = 0.5):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = fn()
        if value:
            return value
        time.sleep(interval)
    return None


async def awith(fn, timeout: float = 20.0):
    """`fn`（async）を真になるまで繰り返す。"""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = await fn()
        if value:
            return value
        await asyncio.sleep(0.2)
    return None


def eq_count(page, selector: str, n: int):
    """`selector` の要素数が `n` になるのを待つ async 関数。"""

    async def once():
        return (await page.locator(selector).count()) == n

    return once


def count_of(page, selector: str):
    """`selector` の要素数が 1 以上になるのを待つ async 関数。"""

    async def once():
        return (await page.locator(selector).count()) or None

    return once


def subs_of(api: Api) -> dict:
    status, subs = api.json("GET", "/api/subscriptions")
    assert status == 200
    return {(s["type"], s["id"]): s for s in subs}


async def count_zero(page, selector: str) -> bool:
    return await page.locator(selector).count() == 0


async def probe_unwatched(page, api: Api, base: str) -> str:
    await page.goto(f"{base}/")
    await page.wait_for_selector(".group")

    # --- 種類の見出しとグループの件数が API と一致 ---
    groups = api.unwatched()
    expected: dict[str, list[list]] = {}
    for key, g in groups.items():
        expected.setdefault(g["subscription"]["type"], []).append([key, len(g["videos"])])
    expected_kinds = [k for k in ("user", "series", "mylist") if k in expected]
    actual = await page.eval_on_selector_all(
        "#kinds .kind",
        """secs => secs.map(s => ({ type: s.dataset.type, label: s.querySelector('h2').textContent,
        groups: [...s.querySelectorAll('.group')].map(g => [g.dataset.key, +g.querySelector('.gcount').textContent]) }))""",
    )
    kinds_ok = [s["type"] for s in actual] == expected_kinds and all(s["label"] == KIND_LABEL[s["type"]] for s in actual)
    counts_ok = all(s["groups"] == expected[s["type"]] for s in actual)
    check("未視聴の種類の見出しとグループの件数が API と一致", kinds_ok and counts_ok, f"({[(s['type'], s['groups']) for s in actual]})")

    total = sum(s["unwatchedCount"] for s in api.json("GET", "/api/subscriptions")[1])
    badge = await page.locator("#nav-count").text_content()
    check("未視聴のタブの件数バッジが API と一致", badge == str(total), f"({badge} / {total})")

    # --- 10 本まで出して「残り {件数} 本を表示」 ---
    series_videos = api.json("GET", "/api/subscriptions/series/153335/videos?state=unwatched")[1]
    rows_before = await page.locator(f'.group[data-key="{SERIES}"] .vrow').count()
    more_text = await page.locator(f'.group[data-key="{SERIES}"] .morebtn').text_content()
    check(
        "グループは 10 本まで出して「残り {件数} 本を表示」が出る",
        rows_before == min(10, len(series_videos)) and more_text == f"残り {len(series_videos) - 10} 本を表示",
        f"(rows {rows_before} / {more_text})",
    )
    await page.locator(f'.group[data-key="{SERIES}"] .morebtn').click()
    rows_after = await awith(eq_count(page, f'.group[data-key="{SERIES}"] .vrow', len(series_videos)))
    check("「残り {件数} 本を表示」で残りをすべて出す", bool(rows_after), f"(rows {len(series_videos)})")

    # --- リンクのクリックで行が消えて履歴に入る ---
    link_vid = await page.eval_on_selector(f'.group[data-key="{MYLIST}"] .vrow', "e => e.dataset.vid")
    async with page.expect_popup() as popup_info:
        await page.locator(f'.group[data-key="{MYLIST}"] .vrow[data-vid="{link_vid}"] .vtitle').click()
    popup = await popup_info.value
    await popup.close()
    gone = await awith(lambda: count_zero(page, f'.vrow[data-vid="{link_vid}"]'))
    in_history = wait_until(
        lambda: any(v["videoId"] == link_vid and v["source"] == "webui" for v in api.json("GET", "/api/views?limit=200")[1]),
        20,
    )
    badge_after = await page.locator(f'.group[data-key="{MYLIST}"] .gcount').text_content()
    expected_badge = len(api.unwatched()[MYLIST]["videos"])
    check(
        "リンクのクリックで行が消えて履歴に入る",
        bool(gone) and bool(in_history) and badge_after == str(expected_badge),
        f"(badge {badge_after} / {expected_badge})",
    )

    # --- 2 つの登録にある動画を視聴済みにすると両方のグループから消える ---
    # user 73 のグループも全部出して、共通の動画が両方に見えるようにする
    if await page.locator(f'.group[data-key="{USER73}"] .morebtn').count() > 0:
        await page.locator(f'.group[data-key="{USER73}"] .morebtn').click()
    current = api.unwatched()
    shared = sorted((set(v["id"] for v in current[SERIES]["videos"]) & set(v["id"] for v in current[USER73]["videos"])) - {link_vid})
    assert shared, "シリーズ 153335 とユーザー 73 の共通の未視聴動画がない"
    shared_vid = shared[0]
    rows_shared_before = await page.locator(f'.vrow[data-vid="{shared_vid}"]').count()
    await page.locator(f'.group[data-key="{SERIES}"] .vrow[data-vid="{shared_vid}"] .btn-mark').click()
    both_gone = await awith(lambda: count_zero(page, f'.vrow[data-vid="{shared_vid}"]'))
    unwatched_after = api.unwatched()
    left_both = all(
        shared_vid not in {v["id"] for v in unwatched_after.get(key, {"videos": []})["videos"]} for key in (SERIES, USER73)
    )
    check(
        "2 つの登録にある動画を視聴済みにすると両方のグループから消える",
        rows_shared_before == 2 and bool(both_gone) and left_both,
        f"({rows_shared_before} 行 -> 0 行)",
    )

    # --- 畳んだグループが読み直しても畳まれたまま ---
    await page.locator(f'.group[data-key="{USER73}"] .gtoggle').click()
    folded = await awith(eq_count(page, f'.group[data-key="{USER73}"][data-collapsed="true"]', 1))
    list_hidden = await page.locator(f'.group[data-key="{USER73}"] .glist').is_hidden()
    await page.reload()
    await page.wait_for_selector(".group")
    still_folded = await page.locator(f'.group[data-key="{USER73}"][data-collapsed="true"]').count() == 1
    other_open = await page.locator(f'.group[data-key="{SERIES}"][data-collapsed="false"]').count() == 1
    check("畳んだグループが読み直しても畳まれたまま", bool(folded) and list_hidden and still_folded and other_open)
    await page.locator(f'.group[data-key="{USER73}"] .gtoggle').click()

    # --- 並びの切り替え ---
    await page.locator('#order-seg button[data-order="old"]').click()

    async def regs_sorted(ascending: bool):
        regs = await page.eval_on_selector_all(
            f'.group[data-key="{SERIES}"] .vrow', "els => els.map(e => +e.dataset.reg)"
        )
        if len(regs) < 3:
            return False
        pairs = zip(regs, regs[1:])
        return all(a <= b for a, b in pairs) if ascending else all(a >= b for a, b in pairs)

    old_ok = await awith(lambda: regs_sorted(True))
    await page.locator('#order-seg button[data-order="new"]').click()
    new_ok = await awith(lambda: regs_sorted(False))
    check("グループの中の並びを新しい順・古い順で切り替え、ブラウザに残す", bool(old_ok) and bool(new_ok))
    order_stored = await page.evaluate("localStorage.getItem('nicolist.order')")
    check("並びの変更に従って読み直す", order_stored == '"new"', f"({order_stored})")

    # --- 「すべて視聴済みにする」の確認 ---
    series_count = len(api.json("GET", "/api/subscriptions/series/153335/videos?state=unwatched")[1])
    await page.locator(f'.group[data-key="{SERIES}"] .btn-mark.markall').click()
    await page.wait_for_selector("#confirm[open]")
    msg = await page.locator("#confirm-msg").text_content()
    await page.locator('#confirm [value="cancel"]').click()
    await awith(eq_count(page, "#confirm[open]", 0))
    kept = await page.locator(f'.group[data-key="{SERIES}"]').count() == 1
    check("「すべて視聴済みにする」は確認でキャンセルなら変わらない", msg == f"{series_count} 本を視聴済みにします" and kept, f"({msg})")

    await page.locator(f'.group[data-key="{SERIES}"] .btn-mark.markall').click()
    await page.wait_for_selector("#confirm[open]")
    await page.locator('#confirm [value="ok"]').click()
    removed = await awith(eq_count(page, f'.group[data-key="{SERIES}"]', 0))
    api_gone = SERIES not in api.unwatched()
    check("「すべて視聴済みにする」は確認で OK ならグループが消える", bool(removed) and api_gone)
    return link_vid


async def probe_subscriptions(page, api: Api, base: str) -> None:
    await page.goto(f"{base}/subscriptions")
    await page.wait_for_selector(".subrow-wrap")
    check("登録の一覧が行を出す", await page.locator(".subrow-wrap").count() == 3)

    # --- URL の欄での登録 ---
    await page.fill("#url", "https://www.nicovideo.jp/user/29")
    await page.click('#reg-form button[type="submit"]')
    added = await awith(eq_count(page, '.subrow-wrap[data-key="user:29"]', 1), 60)
    check("URL の欄でユーザーの投稿動画を登録できる", bool(added) and ("user", "29") in subs_of(api))

    # --- 誤った URL の文 ---
    await page.fill("#url", "https://example.com/watch/1")
    await page.click('#reg-form button[type="submit"]')
    await page.wait_for_selector("#url-error:not([hidden])")
    text = await page.locator("#url-error").text_content()
    check("誤った URL の文が出る", text == "マイリスト・シリーズ・ユーザーの投稿動画の URL を入れてください", f"({text})")

    # --- 「新着が {期間} ない登録だけ」 ---
    settings = api.json("GET", "/api/settings")[1]
    cutoff = time.time() * 1000 - settings["staleDays"] * 86400000
    all_subs = subs_of(api)
    expected_stale = {f"{t}:{i}" for (t, i), s in all_subs.items() if s["latestItemAt"] is not None and s["latestItemAt"] < cutoff}
    all_keys = {f"{t}:{i}" for (t, i) in all_subs}
    await page.check("#stale-only")
    label = await page.locator("#stale-label").text_content()

    async def filtered_ok():
        visible = set(await page.eval_on_selector_all(".subrow-wrap", "els => els.map(e => e.dataset.key)"))
        return visible == expected_stale or None

    shown = await awith(filtered_ok)
    final_visible = set(await page.eval_on_selector_all(".subrow-wrap", "els => els.map(e => e.dataset.key)"))
    check(
        f"「新着が {settings['staleDays']} 日ない登録だけ」で期間より前の登録だけが出る",
        bool(shown)
        and label == f"新着が {settings['staleDays']} 日ない登録だけ"
        and len(expected_stale) > 0
        and expected_stale < all_keys,
        f"(visible {sorted(final_visible)} / expected {sorted(expected_stale)} / label {label})",
    )
    await page.uncheck("#stale-only")
    back = await awith(eq_count(page, ".subrow-wrap", len(all_subs)))
    check("絞り込みを外すとすべて戻る", bool(back))

    # --- 2 つを選んでまとめて新着チェックをオフ ---
    await page.check('.subrow-wrap[data-key="mylist:2973737"] .sub-check')
    await page.check('.subrow-wrap[data-key="user:29"] .sub-check')
    sel = await awith(lambda: page.locator("#sel-count").text_content())
    buttons_visible = await page.locator("#batch-disable").is_visible()
    await page.click("#batch-disable")
    disabled = wait_until(
        lambda: all(not s["enabled"] for (t, i), s in subs_of(api).items() if f"{t}:{i}" in ("mylist:2973737", "user:29")),
        20,
    )
    async def ui_off_now():
        return not await page.locator('.subrow-wrap[data-key="mylist:2973737"] .sw-enabled').is_checked()

    ui_off = await awith(ui_off_now)
    check(
        "2 つを選んでまとめて新着チェックをオフ",
        sel == "2 件を選択中" and buttons_visible and bool(disabled) and bool(ui_off),
        f"(sel {sel} / buttons {buttons_visible} / api {bool(disabled)} / ui {bool(ui_off)})",
    )

    # --- まとめての登録解除の確認 ---
    await page.click("#batch-delete")
    await page.wait_for_selector("#confirm[open]")
    msg = await page.locator("#confirm-msg").text_content()
    await page.locator('#confirm [value="cancel"]').click()
    await awith(eq_count(page, "#confirm[open]", 0))
    kept = await page.locator(".subrow-wrap").count() == 4
    await page.click("#batch-delete")
    await page.wait_for_selector("#confirm[open]")
    await page.locator('#confirm [value="ok"]').click()
    gone = await awith(eq_count(page, ".subrow-wrap", 2))
    api_gone = all(k not in subs_of(api) for k in (("mylist", "2973737"), ("user", "29")))
    check(
        "まとめて登録解除の確認（キャンセルで残り、OK で解除）",
        msg == "2 件の登録を解除します" and kept and bool(gone) and api_gone,
        f"({msg})",
    )


async def probe_subscription_videos(page, api: Api, base: str) -> None:
    await page.goto(f"{base}/subscriptions/series/153335")
    videos = api.json("GET", "/api/subscriptions/series/153335/videos")[1]
    rows = await awith(eq_count(page, "#sv-body .svrow", len(videos)))
    check("登録の動画の行の数が一覧の動画の件数と一致", bool(rows), f"({len(videos)} 件)")

    # --- 状態のボタンで視聴済みを切り替える（「すべて視聴済みにする」のあとなので最初は視聴済み）---
    first = videos[0]["id"]
    state_before = await page.locator(f'.svrow[data-vid="{first}"] .statebtn').text_content()

    async def becomes_unwatched():
        text = await page.locator(f'.svrow[data-vid="{first}"] .statebtn').text_content()
        ids = {v["id"] for v in api.json("GET", "/api/subscriptions/series/153335/videos?state=unwatched")[1]}
        return (text == "未視聴" and first in ids) or None

    await page.locator(f'.svrow[data-vid="{first}"] .statebtn').click()
    toggled = await awith(becomes_unwatched)
    check("状態のボタンで視聴済みから未視聴に切り替わる", state_before == "視聴済み" and bool(toggled))

    async def back_watched():
        pressed = await page.locator(f'.svrow[data-vid="{first}"] .statebtn[aria-pressed="true"]').count()
        ids = {v["id"] for v in api.json("GET", "/api/subscriptions/series/153335/videos?state=watched")[1]}
        return (pressed == 1 and first in ids) or None

    await page.locator(f'.svrow[data-vid="{first}"] .statebtn').click()
    checked = await awith(back_watched)
    check("状態のボタンで視聴済みに戻せる", bool(checked))

    # --- 絞り込み ---
    await page.click('#sv-filter button[data-state="unwatched"]')
    expected = len(api.json("GET", "/api/subscriptions/series/153335/videos?state=unwatched")[1])

    async def rows_equal(expected_count: int):
        return (await page.locator("#sv-body .svrow").count()) == expected_count or None

    filtered = await awith(lambda: rows_equal(expected))
    await page.click('#sv-filter button[data-state="all"]')
    all_rows = await awith(lambda: rows_equal(len(videos)))
    check("絞り込み（未視聴・すべて）で行が出る", bool(filtered) and bool(all_rows), f"(未視聴 {expected})")


async def probe_history(page, api: Api, base: str, clicked_vid: str) -> None:
    await page.goto(f"{base}/history")
    rows = await awith(count_of(page, ".histrow"))
    has_clicked = await awith(eq_count(page, f'.histrow[data-vid="{clicked_vid}"]', 1))
    chip = await page.locator(f'.histrow[data-vid="{clicked_vid}"] .chip').text_content()
    first_day = await page.locator(".hist > section > h2").first.text_content()
    unwatch_btns = await page.locator(".histrow .unwatchbtn").count()
    check(
        "履歴に行と開いた場所の表示と「今日」の見出しと「未視聴に戻す」が出る",
        bool(rows) and bool(has_clicked) and chip == "Web UI" and first_day == "今日" and rows is not None and unwatch_btns == rows,
        f"(rows {rows})",
    )


async def probe_settings(page, api: Api, base: str, tmpdir: str) -> None:
    await page.goto(f"{base}/settings")
    settings = api.json("GET", "/api/settings")[1]
    interval = await page.locator("#set-interval").input_value()
    stale = await page.locator("#set-stale").input_value()
    check(
        "設定の選択が API と一致",
        interval == str(settings["defaultIntervalSec"]) and stale == str(settings["staleDays"]),
        f"({interval}, {stale})",
    )

    # --- 書き出したファイルの取り込みの文 ---
    status, headers, body = api.call("GET", "/api/export")
    check("書き出しは Content-Disposition: attachment", status == 200 and "attachment" in headers.get("content-disposition", ""), f"({headers.get('content-disposition')})")
    export_path = os.path.join(tmpdir, "export.json")
    with open(export_path, "wb") as f:
        f.write(body)
    await page.set_input_files("#import-file", export_path)

    async def import_ok():
        if await page.locator("#import-msg[hidden]").count() > 0:
            return None
        text = await page.locator("#import-msg").text_content() or ""
        return re.fullmatch(r"登録 \d+・視聴済み \d+・履歴 \d+ 件を取り込みました", text) or None

    msg = await awith(import_ok)
    check("書き出したファイルの取り込みの文", status == 200 and bool(msg), f"({msg.group(0) if msg else None})")

    # --- 形が違ったファイル ---
    broken_path = os.path.join(tmpdir, "broken.json")
    with open(broken_path, "w") as f:
        f.write('{"format":"other"}')
    await page.set_input_files("#import-file", broken_path)

    async def broken_msg():
        return (await page.locator("#import-msg").text_content()) == "読み込めないファイルです" or None

    check("形が違ったファイルの文", bool(await awith(broken_msg)))

    # --- 変えるとすぐに保存 ---
    await page.select_option("#set-interval", "10800")
    saved = wait_until(lambda: api.json("GET", "/api/settings")[1] == {"defaultIntervalSec": 10800, "staleDays": 365}, 15)
    check("設定を変えるとすぐに保存する", bool(saved))
    await page.select_option("#set-interval", "3600")
    wait_until(lambda: api.json("GET", "/api/settings")[1]["defaultIntervalSec"] == 3600, 15)

    # --- すべて消すの確認（キャンセル）---
    before = len(subs_of(api))
    await page.click("#wipe-btn")
    await page.wait_for_selector("#wipe[open]")
    text = await page.locator("#wipe").text_content() or ""
    has_export = await page.locator('#wipe a[download]').is_visible()
    await page.locator('#wipe [value="cancel"]').click()
    await awith(eq_count(page, "#wipe[open]", 0))
    kept = len(subs_of(api)) == before
    check(
        "すべて消すの確認でキャンセルなら消えない",
        "登録・視聴済み・履歴をすべて消します。元に戻せません。" in text and has_export and kept,
    )


async def probe_layout(browser, api: Api, base: str) -> None:
    ctx = await browser.new_context(viewport={"width": 1280, "height": 900}, locale="ja-JP", color_scheme="light")
    page = await ctx.new_page()
    await page.goto(f"{base}/")
    await page.wait_for_selector(".group")
    top_visible = await page.locator(".topnav").is_visible()
    bottom_hidden = not await page.locator(".bottomnav").is_visible()
    light_bg = await page.evaluate("getComputedStyle(document.body).backgroundColor")
    check("幅 1280px で上端のタブ", top_visible and bottom_hidden)
    check("ライトの背景色", light_bg == "rgb(242, 242, 242)", f"({light_bg})")

    manifest_href = await page.locator('link[rel="manifest"]').get_attribute("href")
    status, _, body = api.call("GET", manifest_href or "/manifest.webmanifest")
    manifest = json.loads(body) if status == 200 else {}
    check(
        "ホーム画面に追加できるマニフェスト",
        status == 200
        and manifest.get("name") == "未視聴リスト"
        and manifest.get("display") == "standalone"
        and len(manifest.get("icons", [])) >= 2,
        f"({manifest_href})",
    )
    await ctx.close()

    ctx = await browser.new_context(viewport={"width": 400, "height": 800}, locale="ja-JP", color_scheme="light")
    page = await ctx.new_page()
    await page.goto(f"{base}/")
    await page.wait_for_selector(".group")
    top_hidden = not await page.locator(".topnav").is_visible()
    bottom_visible = await page.locator(".bottomnav").is_visible()
    card = await page.locator(".group").first.bounding_box()
    row = await page.locator(".vrow").first.bounding_box()
    select_visible = await page.locator("#order-m").is_visible()
    check(
        "幅 400px で下端のタブと 1 列",
        top_hidden and bottom_visible and card is not None and card["width"] > 320 and row is not None and row["width"] > 300 and select_visible,
        f"(card {card and round(card['width'])}, row {row and round(row['width'])})",
    )
    await ctx.close()

    ctx = await browser.new_context(viewport={"width": 1280, "height": 900}, locale="ja-JP", color_scheme="dark")
    page = await ctx.new_page()
    await page.goto(f"{base}/")
    await page.wait_for_selector(".group")
    dark_bg = await page.evaluate("getComputedStyle(document.body).backgroundColor")
    dark_card = await page.evaluate("getComputedStyle(document.querySelector('.group')).backgroundColor")
    check("ダークの背景色", dark_bg == "rgb(13, 13, 13)" and dark_card == "rgb(37, 37, 37)", f"({dark_bg} / {dark_card})")
    await ctx.close()


async def prepare(api: Api) -> None:
    status, series = api.json("PUT", "/api/subscriptions/series/153335")
    check("シリーズ 153335 を登録", status == 200 and series["videoCount"] > 0, f"(videoCount {series and series['videoCount']})")
    status, user73 = api.json("PUT", "/api/subscriptions/user/73")
    check("シリーズの持ち主 user 73 を登録", status == 200 and user73["videoCount"] > 0, f"(videoCount {user73 and user73['videoCount']})")
    api.json("PATCH", "/api/subscriptions/user/73", {"includeExisting": True})
    status, mylist = api.json("PUT", "/api/subscriptions/mylist/2973737")
    check("マイリスト 2973737 を登録", status == 200 and mylist["videoCount"] > 0, f"(videoCount {mylist and mylist['videoCount']})")

    # 絞り込みの期間を 1 年にする（シリーズは 1 年以内の新着、マイリストは 2013 年で止まっている）
    status, _ = api.json("PATCH", "/api/settings", {"staleDays": 365})
    check("設定の期間を 365 日に変更", status == 200)
    cutoff = time.time() * 1000 - 365 * 86400000
    subs = subs_of(api)
    stale = {k for k, s in subs.items() if s["latestItemAt"] is not None and s["latestItemAt"] < cutoff}
    check(
        "新着の日時の古い登録と新しい登録が混在",
        ("mylist", "2973737") in stale and ("series", "153335") not in stale and ("user", "73") not in stale,
        f"(stale {sorted(stale)})",
    )
    shared = {v["id"] for v in api.json("GET", "/api/subscriptions/series/153335/videos")[1]} & {
        v["id"] for v in api.json("GET", "/api/subscriptions/user/73/videos")[1]
    }
    check("シリーズとユーザー 73 の一覧に共通の動画がある", len(shared) > 0, f"({len(shared)} 件)")


async def run(base: str, api: Api, tmpdir: str) -> None:
    await prepare(api)
    async with async_playwright() as p:
        browser = await p.chromium.launch(headless=True, proxy=proxy())
        ctx = await browser.new_context(viewport={"width": 1280, "height": 900}, locale="ja-JP", color_scheme="light")
        # ニコニコ動画本体（ポップアップ）とサムネイルの読み込みは止め、サーバーとだけ通信する
        await ctx.route("https://www.nicovideo.jp/**", lambda route: route.abort())
        await ctx.route("https://*.nimg.jp/**", lambda route: route.abort())
        page = await ctx.new_page()
        page.set_default_timeout(30000)
        try:
            link_vid = await probe_unwatched(page, api, base)
            await probe_subscriptions(page, api, base)
            await probe_subscription_videos(page, api, base)
            await probe_history(page, api, base, link_vid)
            await probe_settings(page, api, base, tmpdir)
            await probe_layout(browser, api, base)
        finally:
            await ctx.close()
            await browser.close()


async def main_async() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--url")
    args = ap.parse_args()

    tmpdir = tempfile.mkdtemp(prefix="webui-probe-")
    proc = None
    if args.url:
        base = args.url.rstrip("/")
    else:
        proc, port, _ = start_server(tmpdir)
        base = f"http://127.0.0.1:{port}"
    api = Api(base)
    try:
        ok = wait_until(lambda: api.call("GET", "/healthz")[0] == 200, 60)
        check("healthz", bool(ok))
        if not ok:
            sys.exit(f"server not up at {base}")
        await run(base, api, tmpdir)
    finally:
        if proc is not None:
            proc.terminate()
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill()
        shutil.rmtree(tmpdir, ignore_errors=True)

    print("FAILED: " + ", ".join(failures) if failures else "all checks passed")
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    asyncio.run(main_async())
