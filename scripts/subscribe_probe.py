# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""登録ボタン・視聴の記録・同期サーバーの設定を確かめる。
`server/` の同期サーバーを一時ディレクトリの DB で起動し、拡張の同期サーバーの URL に `http://127.0.0.1:{port}` を使う。
サーバーへの通信は環境変数 `HTTPS_PROXY` があってもプロキシを通さない。
usage: PLAYWRIGHT_BROWSERS_PATH=<dir> uv run --with-requirements scripts/requirements.txt scripts/subscribe_probe.py .output/chrome-mv3 sm9"""
import argparse
import asyncio
import inspect
import json
import os
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

from probe_common import launch

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SERIES = "https://www.nicovideo.jp/user/73/series/153335"
MYLIST = "https://www.nicovideo.jp/user/73/mylist/2973737"
USER_VIDEO = "https://www.nicovideo.jp/user/73/video"
LINK_VIDEO = "sm27201969"
PENDING_VIDEO = "sm46871555"
HOST = "nico-ext-subscribe"
INVALID_HINT = "https://….ts.net の URL を入れてください"

failures: list[str] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    print(f"{name:42} {'ok' if ok else 'FAIL'} {detail}")
    if not ok:
        failures.append(name)


class Api:
    """同期サーバーへの通信。プロキシを通さない。"""

    def __init__(self, port: int) -> None:
        self.base = f"http://127.0.0.1:{port}"
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def json(self, method: str, path: str, body=None):
        data = None if body is None else json.dumps(body).encode()
        headers = {"Content-Type": "application/json"} if data is not None else {}
        req = urllib.request.Request(self.base + path, data=data, method=method, headers=headers)
        try:
            with self.opener.open(req, timeout=120) as res:
                raw = res.read()
        except urllib.error.HTTPError as e:
            return e.code, None
        except urllib.error.URLError:
            return 0, None
        try:
            return res.status, json.loads(raw) if raw else None
        except json.JSONDecodeError:
            return res.status, None


class Server:
    """一時ディレクトリの DB で `pnpm dev` の同期サーバーを起動する（`server_probe.py` の起動の仕方にならう）。"""

    def __init__(self, tmpdir: str) -> None:
        self.tmpdir = tmpdir
        self.port = self.free_port()
        self.api = Api(self.port)
        self.db = os.path.join(tmpdir, "nico-list.db")
        self.proc = None

    @staticmethod
    def free_port() -> int:
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            return s.getsockname()[1]

    def start(self) -> None:
        env = dict(os.environ, PORT=str(self.port), DB_PATH=self.db, MIN_INTERVAL_SEC="1", SCHEDULER_TICK_SEC="5")
        log = open(os.path.join(self.tmpdir, "server.log"), "ab")
        pnpm = shutil.which("pnpm")
        cmd = [pnpm, "dev"] if pnpm else ["mise", "exec", "--", "pnpm", "dev"]
        self.proc = subprocess.Popen(cmd, cwd=os.path.join(ROOT, "server"), env=env, stdout=log, stderr=subprocess.STDOUT)

    async def wait_up(self, timeout=90) -> bool:
        return bool(await await_until(lambda: self.api.json("GET", "/healthz")[0] == 200, timeout))

    def stop(self) -> None:
        if not self.proc:
            return
        self.proc.terminate()
        try:
            self.proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self.proc.kill()
        self.proc = None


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


async def storage_get(ctx, key: str, timeout: float = 30):
    """拡張の service worker から `chrome.storage.local` の値を読む（無ければ None）。"""

    async def once():
        for w in ctx.service_workers:
            if not w.url.startswith("chrome-extension://"):
                continue
            try:
                res = await w.evaluate("(k) => chrome.storage.local.get(k)", key)
            except Exception:
                continue
            return res.get(key)
        return None

    return await await_until(once, timeout)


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


def view_of(views, video_id: str):
    if not views:
        return None
    return next((v for v in views if v["videoId"] == video_id), None)


def watched_in_db(db: str, video_id: str) -> bool:
    conn = sqlite3.connect(db, timeout=15)
    try:
        return conn.execute("SELECT 1 FROM watched WHERE video_id = ?", (video_id,)).fetchone() is not None
    finally:
        conn.close()


async def main(a) -> None:
    tmpdir = tempfile.mkdtemp(prefix="subscribe-probe-")
    server = Server(tmpdir)
    url = f"http://127.0.0.1:{server.port}"
    try:
        server.start()
        check("サーバー起動", await server.wait_up())

        async with launch(a.ext) as ctx:
            page = await ctx.new_page()
            overlay = page.locator("nico-ext-overlay")
            sync_input = overlay.locator("input[type='url']").first
            hint = overlay.locator(".setting-field .setting-hint").first
            status = overlay.locator(".sync-status").first

            async def set_sync_url(value: str) -> None:
                await sync_input.evaluate(
                    "(el, v) => { el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); }", value
                )
                await page.wait_for_timeout(300)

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
                saved = await storage_get(ctx, "syncServer", timeout=3)
                check(f"「{bad}」は保存されない", not saved and await hint.is_visible(), f"(hint={await hint.is_visible()})")

            tailnet = "https://host.tail0000.ts.net:8443"
            await set_sync_url(tailnet + "/")
            saved = await storage_get(ctx, "syncServer", timeout=10)
            check(f"「{tailnet}/」を保存", saved == tailnet and not await hint.is_visible(), f"({saved})")

            await set_sync_url(url + "/")
            saved = await storage_get(ctx, "syncServer", timeout=10)
            check(
                "末尾の / を除いて保存",
                saved == url and await sync_input.input_value() == url and not await hint.is_visible(),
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
            await server.wait_up()
            await page.reload(wait_until="commit")
            await page.wait_for_selector("nico-ext-overlay", state="attached", timeout=30000)
            await overlay.locator(".tab").nth(2).click()
            check("開き直して URL が残る", await sync_input.input_value() == url, f"({await sync_input.input_value()})")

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
            hidden_open = await page.evaluate(f"document.querySelector('{HOST}')?.shadowRoot?.querySelector('.subscribe')?.hidden")
            await page.keyboard.press("Escape")
            await page.wait_for_selector("nico-ext-overlay", state="detached", timeout=10000)
            await page.wait_for_timeout(500)
            hidden_closed = await page.evaluate(f"document.querySelector('{HOST}')?.shadowRoot?.querySelector('.subscribe')?.hidden")
            check("オーバーレイを開いている間隠す", hidden_open is True and hidden_closed is False, f"({hidden_open} -> {hidden_closed})")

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
            entry = await await_until(lambda: view_of(views(), LINK_VIDEO), 60)
            check("リンクのクリックで開いた動画が履歴に入る", bool(entry) and entry["source"] == "extension", f"({entry})")
            await page.wait_for_timeout(2000)
            check(
                "視聴済みになる",
                watched_in_db(server.db, a.video_id) and watched_in_db(server.db, LINK_VIDEO),
            )

            server.stop()
            await open_video_link(page, PENDING_VIDEO)
            await page.wait_for_selector("nico-ext-overlay", state="attached", timeout=30000)
            pend = await storage_get(ctx, "pendingViews", timeout=60)
            check(
                "サーバーを止めると local:pendingViews に溜まる",
                isinstance(pend, list) and len(pend) == 1 and pend[0]["videoId"] == PENDING_VIDEO and pend[0]["source"] == "extension",
                f"({pend})",
            )

            server.start()
            await page.goto(SERIES, wait_until="domcontentloaded")
            await page.wait_for_selector(f"{HOST} button", state="attached", timeout=30000)
            entry = await await_until(lambda: view_of(views(), PENDING_VIDEO), 60)

            async def emptied() -> bool:
                return (await storage_get(ctx, "pendingViews", timeout=5)) in ([], None)

            check("サーバー起動後に一覧のページを開くと送り直す", bool(entry) and bool(await await_until(emptied, 30)), f"({entry})")

            print("== 接続できません")
            server.stop()
            await page.reload(wait_until="commit")
            await page.wait_for_selector(f"{HOST} button", state="attached", timeout=30000)
            failed = await wait_label("同期サーバーに接続できません", 30, exact=True)
            title = await reg.get_attribute("title")
            check("サーバーを止めると接続できません", failed and bool(title), f"(title={title})")
            server.start()
            await server.wait_up()
            await reg.click()
            recovered = await wait_label("未視聴リストに登録", 60, exact=True)
            check("押すと問い合わせ直す", recovered, f"({await label()})")
    finally:
        server.stop()
        shutil.rmtree(tmpdir, ignore_errors=True)

    print("FAILED: " + ", ".join(failures) if failures else "all checks passed")
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("ext")
    ap.add_argument("video_id")
    asyncio.run(main(ap.parse_args()))
