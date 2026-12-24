# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""登録ボタン・視聴の記録・同期サーバーの設定・Web UI で開いた動画を確かめる。
`server/` の同期サーバーを一時ディレクトリの DB で起動し、拡張の同期サーバーの URL に `http://127.0.0.1:{port}` を使う。
サーバーへの通信は環境変数 `HTTPS_PROXY` があってもプロキシを通さない。
usage: PLAYWRIGHT_BROWSERS_PATH=<dir> uv run --with-requirements scripts/requirements.txt scripts/subscribe_probe.py .output/chrome-mv3 sm9"""
import argparse
import asyncio
import inspect
import shutil
import sqlite3
import sys
import tempfile
import time

from playwright.async_api import Error as PlaywrightError

from probe_common import launch
from server_common import Server, check, finish

SERIES = "https://www.nicovideo.jp/user/73/series/153335"
MYLIST = "https://www.nicovideo.jp/user/73/mylist/2973737"
USER_VIDEO = "https://www.nicovideo.jp/user/73/video"
LINK_VIDEO = "sm27201969"
PENDING_VIDEO = "sm46871555"
HOST = "nico-ext-subscribe"


async def await_until(fn, timeout: float, interval: float = 0.3):
    """同期・非同期の `fn` を真になるまで繰り返す。"""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        r = fn()
        if inspect.isawaitable(r):
            r = await r
        if r:
            return r
        await asyncio.sleep(interval)
    return None


async def worker_eval(ctx, expression: str, arg, timeout: float = 30):
    """拡張の service worker で `expression` を `arg` で評価し、`(True, 結果)` を返す。
    service worker が見つかるまで繰り返す。見つからないまま終われば `None`。"""

    async def once():
        for w in ctx.service_workers:
            if not w.url.startswith("chrome-extension://"):
                continue
            try:
                return True, await w.evaluate(expression, arg)
            except Exception:
                continue
        return None

    return await await_until(once, timeout)


async def storage_get(ctx, key: str, timeout: float = 30):
    """拡張の `chrome.storage.local` を読み、`(キーがあるか, 値)` の組で返す。読めなければ `(False, None)`。"""
    got = await worker_eval(ctx, "(k) => chrome.storage.local.get(k)", key, timeout)
    return (key in got[1], got[1].get(key)) if got else (False, None)


async def open_video_link(page, video_id: str) -> None:
    """リンクを差し込んでクリックしてオーバーレイを開く。"""
    await page.evaluate(
        """(id) => {
            document.getElementById('probe-link')?.remove();
            const a = document.createElement('a');
            a.id = 'probe-link';
            a.href = `https://www.nicovideo.jp/watch/${id}`;
            a.textContent = 'probe';
            a.style.cssText = 'position:fixed;top:200px;left:0;z-index:2147483646;background:#fff;color:#000;padding:4px';
            document.body.append(a);
        }""",
        video_id,
    )
    await page.click("#probe-link")


async def set_storage(ctx, key: str, value) -> None:
    """拡張の `chrome.storage.local` に書く。"""
    if not await worker_eval(ctx, "([k, v]) => chrome.storage.local.set({ [k]: v })", [key, value]):
        raise RuntimeError("service worker not found")


def view_of(views, video_id: str):
    if not views:
        return None
    return next((v for v in views if v["videoId"] == video_id), None)


async def watch_thumbnail(page, video_id: str):
    """watch データの `video.thumbnail` の `middle` と `normal` を読む（`docs/spec/niconico/watch-page.md` の取り方）。"""
    return await page.evaluate(
        """async (id) => {
            const res = await fetch(`https://www.nicovideo.jp/watch/${id}`, { credentials: 'include' });
            const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
            const content = doc.querySelector('meta[name="server-response"]')?.getAttribute('content');
            const thumbnail = (content ? JSON.parse(content) : null)?.data?.response?.$watchV4?.data?.video?.thumbnail;
            return { middle: thumbnail?.middle ?? null, normal: thumbnail?.normal ?? null };
        }""",
        video_id,
    )


def watched_in_db(db: str, video_id: str) -> bool:
    conn = sqlite3.connect(db, timeout=15)
    try:
        return conn.execute("SELECT 1 FROM watched WHERE video_id = ?", (video_id,)).fetchone() is not None
    finally:
        conn.close()


async def main(a) -> None:
    tmpdir = tempfile.mkdtemp(prefix="subscribe-probe-")
    server = Server(tmpdir, {"MIN_INTERVAL_SEC": "1", "SCHEDULER_TICK_SEC": "5"})
    url = f"http://127.0.0.1:{server.port}"
    try:
        server.start()
        check("サーバー起動", server.wait_up(90))

        async with launch(a.ext) as ctx:
            page = await ctx.new_page()
            overlay = page.locator("nico-ext-overlay")
            sync_input = overlay.locator("input[type='url']").first
            hint = overlay.locator(".setting-field .setting-hint").first
            status = overlay.locator(".sync-status").first

            async def set_sync_url(value: str) -> None:
                await sync_input.fill(value)
                await sync_input.press("Enter")

            async def wait_storage(key: str, pred, timeout: float = 30):
                """storage の `(キーがあるか, 値)` が `pred` を満たすまで待つ。直前の組を返す。"""
                last = (False, None)

                async def once():
                    nonlocal last
                    last = await storage_get(ctx, key, timeout=5)
                    return pred(last) or None

                await await_until(once, timeout)
                return last

            async def wait_input_value(locator, value: str, timeout: float = 30) -> bool:
                async def once():
                    return (await locator.input_value()) == value

                return bool(await await_until(once, timeout))

            async def subscribe_hidden():
                return await page.evaluate(f"document.querySelector('{HOST}')?.shadowRoot?.querySelector('.subscribe')?.hidden")

            async def wait_subscribe_hidden(expected: bool, timeout: float = 30) -> bool:
                async def once():
                    return (await subscribe_hidden()) is expected

                return bool(await await_until(once, timeout))

            async def click_check() -> None:
                await overlay.locator(".setting-button", has_text="接続を確かめる").click()

            async def wait_status(fragment: str, timeout: float = 30) -> str:
                async def once():
                    t = (await status.text_content()) or ""
                    return t if fragment in t else None

                return await await_until(once, timeout) or (await status.text_content()) or ""

            print("== 同期サーバーの設定")
            await page.goto(f"https://www.nicovideo.jp/watch/{a.video_id}", wait_until="domcontentloaded")
            await page.wait_for_selector("nico-ext-overlay", state="attached", timeout=30000)
            await overlay.locator(".tab").nth(2).click()

            for bad in ["ftp://nico.example.ts.net", "https://example.com"]:
                await set_sync_url(bad)
                _, saved = await storage_get(ctx, "syncServer")
                check(f"「{bad}」は保存されない", not saved and await hint.is_visible(), f"(hint={await hint.is_visible()})")

            tailnet = "https://host.tail0000.ts.net:8443"
            await set_sync_url(tailnet + "/")
            found, saved = await wait_storage("syncServer", lambda got: got == (True, tailnet))
            check(f"「{tailnet}/」を保存", found and saved == tailnet and not await hint.is_visible(), f"({saved})")

            await set_sync_url(url + "/")
            found, saved = await wait_storage("syncServer", lambda got: got == (True, url))
            field_ok = await wait_input_value(sync_input, url)
            check(
                "末尾の / を除いて保存",
                found and saved == url and field_ok and not await hint.is_visible(),
                f"({saved})",
            )

            await click_check()
            got = await wait_status("接続できました（登録 0）")
            check("接続を確かめる", got.startswith("接続できました（登録 0）"), f"({got})")

            server.stop()
            await click_check()
            got = await wait_status("接続できません (")
            check("サーバーを止めると接続できません", got.startswith("接続できません ("), f"({got})")

            server.start()
            server.wait_up(90)
            await page.reload(wait_until="commit")
            await page.wait_for_selector("nico-ext-overlay", state="attached", timeout=30000)
            await overlay.locator(".tab").nth(2).click()
            remains = await wait_input_value(sync_input, url)
            check("開き直して URL が残る", remains, f"({await sync_input.input_value()})")

            print("== 登録ボタン")
            reg = page.locator(f"{HOST} button").first

            async def label() -> str:
                return ((await reg.text_content()) or "").strip()

            async def wait_label(text: str, timeout: float, exact: bool = False) -> bool:
                async def once():
                    got = await label()
                    return got == text if exact else text in got

                return bool(await await_until(once, timeout))

            await page.goto(SERIES, wait_until="domcontentloaded")
            try:
                await reg.wait_for(state="attached", timeout=30000)
                attached = True
            except Exception:
                attached = False
            check("シリーズのページに登録ボタンが出る", attached)
            if not attached:
                sys.exit("subscribe button not found")

            check("未登録の表示", await wait_label("未視聴リストに登録", 30, exact=True), f"({await label()})")
            await reg.click()
            check("押すと登録される", await wait_label("未視聴リストから外す（未視聴 72）", 90), f"({await label()})")
            s, sub = server.api.json("GET", "/api/subscriptions/series/153335")
            check("サーバーにシリーズ 153335 の登録", s == 200 and sub["unwatchedCount"] == 72, f"({s})")

            await page.evaluate(f"history.pushState({{}}, '', '{MYLIST}')")
            check("マイリストのページに移ると問い合わせ直す", await wait_label("未視聴リストに登録", 30, exact=True), f"({await label()})")

            s, _ = server.api.json("PUT", "/api/subscriptions/user/73", body={})
            await page.evaluate(f"history.pushState({{}}, '', '{USER_VIDEO}')")
            check("ユーザーの投稿動画のページにも出る", s == 200 and await wait_label("未視聴リストから外す", 60), f"({await label()})")
            server.api.json("DELETE", "/api/subscriptions/user/73")

            await page.evaluate(f"history.pushState({{}}, '', '{SERIES}')")
            check(
                "別の一覧から移ると問い合わせ直す",
                await wait_label("未視聴リストから外す（未視聴 72）", 60, exact=True),
                f"({await label()})",
            )
            await reg.click()
            ok = await wait_label("未視聴リストに登録", 60, exact=True)
            gone = server.api.json("GET", "/api/subscriptions/series/153335")[0] == 404
            check("押すと登録が消える", ok and gone, f"({await label()} / GET {gone})")

            await open_video_link(page, LINK_VIDEO)
            await page.wait_for_selector("nico-ext-overlay", state="attached", timeout=30000)
            await page.wait_for_function("() => document.querySelector('nico-ext-overlay')?.shadowRoot?.querySelector('video')?.duration > 0", timeout=30000)
            hidden_open = await wait_subscribe_hidden(True)
            await page.keyboard.press("Escape")
            await page.wait_for_selector("nico-ext-overlay", state="detached", timeout=10000)
            hidden_closed = await wait_subscribe_hidden(False)
            check("オーバーレイを開いている間隠す", hidden_open and hidden_closed, f"({hidden_open} -> {hidden_closed})")

            await page.evaluate("history.pushState({}, '', '/')")

            async def detached() -> bool:
                return (await page.locator(HOST).count()) == 0

            check("トップページに移るとボタンが消える", bool(await await_until(detached, 15)))

            await page.evaluate(f"history.pushState({{}}, '', '{SERIES}')")
            check("一覧のページに戻ると出る", await wait_label("未視聴リストに登録", 30, exact=True), f"({await label()})")

            print("== 視聴の記録")

            def views():
                return server.api.json("GET", "/api/views?limit=1000")[1]

            entry = await await_until(lambda: view_of(views(), a.video_id), 60)
            check("直接開いた動画が履歴に入る", bool(entry) and entry["source"] == "extension" and bool(entry["title"]), f"({entry})")

            thumb = await watch_thumbnail(page, a.video_id)
            check(
                "履歴の thumbnailUrl が watch データの video.thumbnail.normal（middle が null）",
                thumb["middle"] is None
                and bool(thumb["normal"])
                and bool(entry)
                and entry.get("thumbnailUrl") == thumb["normal"],
                f"(middle={thumb['middle']} normal={thumb['normal']} thumbnailUrl={entry and entry.get('thumbnailUrl')})",
            )
            entry = await await_until(lambda: view_of(views(), LINK_VIDEO), 60)
            check("リンクのクリックで開いた動画が履歴に入る", bool(entry) and entry["source"] == "extension", f"({entry})")
            watched = await await_until(lambda: watched_in_db(server.db, a.video_id) and watched_in_db(server.db, LINK_VIDEO), 30)
            check("視聴済みになる", bool(watched))

            server.stop()
            await open_video_link(page, PENDING_VIDEO)
            await page.wait_for_selector("nico-ext-overlay", state="attached", timeout=30000)

            def single_pending(got) -> bool:
                _, value = got
                return isinstance(value, list) and len(value) == 1 and value[0]["videoId"] == PENDING_VIDEO and value[0]["source"] == "extension"

            found, pend = await wait_storage("pendingViews", single_pending, 60)
            check("サーバーを止めると local:pendingViews に溜まる", single_pending((found, pend)), f"({pend})")

            server.start()
            await page.goto(SERIES, wait_until="domcontentloaded")
            await page.wait_for_selector(f"{HOST} button", state="attached", timeout=30000)
            entry = await await_until(lambda: view_of(views(), PENDING_VIDEO), 60)

            def emptied(got) -> bool:
                found, value = got
                return not found or value == []

            found_empty, value_empty = await wait_storage("pendingViews", emptied, 30)
            check(
                "サーバー起動後に一覧のページを開くと送り直す",
                bool(entry) and (not found_empty or value_empty == []),
                f"({entry})",
            )

            print("== 接続できません")
            server.stop()
            await page.reload(wait_until="commit")
            await page.wait_for_selector(f"{HOST} button", state="attached", timeout=30000)
            failed = await wait_label("同期サーバーに接続できません", 30, exact=True)
            title = await reg.get_attribute("title")
            check("サーバーを止めると接続できません", failed and bool(title), f"(title={title})")
            server.start()
            server.wait_up(90)
            await reg.click()
            recovered = await wait_label("未視聴リストに登録", 60, exact=True)
            check("押すと問い合わせ直す", recovered, f"({await label()})")

            print("== Web UI で開いた動画")
            webui = await ctx.new_page()

            async def marked() -> bool:
                return await webui.evaluate("document.documentElement.hasAttribute('data-nico-ext-views')")

            await webui.goto(f"{url}/", wait_until="domcontentloaded")
            check("Web UI の <html> に data-nico-ext-views がある", bool(await await_until(marked, 15)))
            await set_storage(ctx, "syncServer", "")
            await webui.reload(wait_until="load")
            await asyncio.sleep(2)
            unmarked = not await marked()
            await set_storage(ctx, "syncServer", url)
            check("同期サーバーの URL が空なら印がない", unmarked)

            s, _ = server.api.json("PUT", "/api/subscriptions/series/153335", body={})
            seen = {v["videoId"] for v in views() or []}
            await webui.goto(f"{url}/", wait_until="domcontentloaded")
            await webui.wait_for_selector(".vrow", timeout=30000)
            await await_until(marked, 15)
            vids = await webui.eval_on_selector_all(".vrow", "rs => rs.map(r => r.dataset.vid)")
            vid = next(v for v in vids if v not in seen)
            async with ctx.expect_page() as info:
                await webui.locator(f'.vrow[data-vid="{vid}"] .vtitle').first.click()
            tab = await info.value
            await tab.wait_for_selector("nico-ext-overlay", state="attached", timeout=30000)
            referrer = await tab.evaluate("document.referrer")
            entry = await await_until(lambda: view_of(views(), vid), 60)
            await asyncio.sleep(3)
            entries = [v for v in views() or [] if v["videoId"] == vid]
            check(
                "Web UI から開いたタブでオーバーレイが開き、履歴は拡張の 1 件だけ",
                s == 200 and bool(entry) and len(entries) == 1 and entries[0]["source"] == "extension",
                f"(referrer={referrer} {entries})",
            )
            await tab.locator("nico-ext-overlay").locator(".series-video").first.click()
            switched = await await_until(lambda: not tab.url.endswith(vid), 10)
            await asyncio.sleep(3)
            check("シリーズの動画に切り替えても履歴が増えない", bool(switched) and await tab.evaluate("history.length") == 1, f"({vid} -> {tab.url})")
            try:
                await tab.keyboard.press("Escape")
            except PlaywrightError:
                pass  # 押した直後にタブが閉じる
            closed = await await_until(lambda: tab.is_closed(), 10)
            check("切り替えたあとオーバーレイを閉じるとタブが閉じる", bool(closed), f"(url={None if tab.is_closed() else tab.url})")
            server.api.json("DELETE", "/api/subscriptions/series/153335")
    finally:
        server.stop()
        shutil.rmtree(tmpdir, ignore_errors=True)

    finish()


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("ext")
    ap.add_argument("video_id")
    asyncio.run(main(ap.parse_args()))
