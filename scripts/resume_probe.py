# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""拡張を読み込んだ headless Chromium（未ログイン）で、前回の再生位置を確かめる。
記録は `server/` の同期サーバーに持つ。一時ディレクトリの DB でサーバーを起動し、拡張の同期サーバーの URL に `http://127.0.0.1:{port}` を使う。
別のプロファイルは 2 つ目の `launch` で作る。応答の遅れは、サーバーの前に置き `GET /api/positions/{動画 ID}` だけを遅らせる中継の HTTP サーバーで作る。
usage: PLAYWRIGHT_BROWSERS_PATH=<dir> uv run --with-requirements scripts/requirements.txt scripts/resume_probe.py .output/chrome-mv3 sm9"""
import argparse
import asyncio
import re
import shutil
import tempfile
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from probe_common import SHADOW, click_injected_link, launch
from server_common import Server, await_until, check, finish, free_port, set_storage

STATE = f"""() => {{ const r = {SHADOW}; const v = r?.querySelector('video'); const m = r?.querySelector('.seek-resume');
    const track = r?.querySelector('.seek-track')?.getBoundingClientRect();
    const box = m && !m.hidden ? m.getBoundingClientRect() : null;
    return {{t: v?.currentTime, d: v?.duration, paused: v?.paused, ended: v?.ended,
      marker: box && {{center: box.x + box.width / 2, top: box.y, bottom: box.bottom, title: m.title}},
      expected: track && {{x: track.x, width: track.width, y: track.y}}}}; }}"""

DURATION_READY = f"() => {SHADOW}?.querySelector('video')?.duration > 0"
MARKER_SHOWN = f"() => {{ const m = {SHADOW}.querySelector('.seek-resume'); return m && !m.hidden; }}"


class Relay(BaseHTTPRequestHandler):
    """同期サーバーの前に置く中継。`GET /api/positions/{動画 ID}` を `delay` 秒遅らせ、ほかはそのまま送る。"""

    backend = ""
    video_id = ""
    delay = 0.0
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def relay(self):
        if self.delay and self.command == "GET" and self.path.startswith(f"/api/positions/{self.video_id}"):
            time.sleep(self.delay)
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0)) or None
        req = urllib.request.Request(self.backend + self.path, data=body, method=self.command)
        if body is not None:
            req.add_header("Content-Type", self.headers.get("Content-Type") or "application/json")
        try:
            with self.opener.open(req, timeout=60) as res:
                status, data, headers = res.status, res.read(), res.headers.items()
        except urllib.error.HTTPError as e:
            status, data, headers = e.code, e.read(), e.headers.items()
        self.send_response(status)
        for k, v in headers:
            if k.lower() not in ("transfer-encoding", "connection", "content-length"):
                self.send_header(k, v)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    do_GET = do_POST = do_PUT = do_DELETE = do_OPTIONS = relay

    def log_message(self, *args):
        pass


def watch_url(video_id: str) -> str:
    return f"https://www.nicovideo.jp/watch/{video_id}"


async def state(page):
    return await page.evaluate(STATE)


async def pause(page):
    """再生中なら Space で止める"""
    if not (await state(page))["paused"]:
        await page.keyboard.press("Space")
    await page.wait_for_function(f"() => {SHADOW}.querySelector('video').paused", timeout=10000)


async def play(page, seconds: float, at: float | None = None):
    if at is not None:
        await page.evaluate(f"() => {{ const v = {SHADOW}.querySelector('video'); v.currentTime = {at}; }}")
    if (await state(page))["paused"]:
        await page.keyboard.press("Space")
    await page.wait_for_function(f"() => !{SHADOW}.querySelector('video').paused", timeout=10000)
    await page.wait_for_timeout(seconds * 1000)


async def goto_watch(page, url: str):
    await page.goto(url, wait_until="domcontentloaded")
    await page.wait_for_function(DURATION_READY, timeout=30000)


async def reload_watch(page):
    await page.reload(wait_until="domcontentloaded")
    await page.wait_for_function(DURATION_READY, timeout=30000)


async def click_link(page, href: str):
    """トップページにリンクを差し込んでクリックし、オーバーレイの動画が出るまで待つ。"""
    await page.goto("https://www.nicovideo.jp/", wait_until="domcontentloaded")
    await page.wait_for_timeout(3000)
    await click_injected_link(page, href)
    await page.wait_for_function(DURATION_READY, timeout=30000)


async def open_settings(page, overlay):
    await overlay.locator(".tab").nth(2).click()


async def main(a):
    vid = a.video_id
    tmpdir = tempfile.mkdtemp(prefix="resume-probe-")
    server = Server(tmpdir)
    url = f"http://127.0.0.1:{server.port}"
    Relay.backend, Relay.video_id = url, vid
    relay = ThreadingHTTPServer(("127.0.0.1", free_port()), Relay)
    threading.Thread(target=relay.serve_forever, daemon=True).start()
    relay_url = f"http://127.0.0.1:{relay.server_address[1]}"

    def record():
        """サーバーにある記録の秒数。なければ None。"""
        s, body = server.api.json("GET", f"/api/positions/{vid}")
        return body["sec"] if s == 200 else None

    async def wait_record(pred, timeout: float = 30):
        """記録の秒数が `pred` を満たすまで待ち、そのときの秒数を返す。"""

        async def once():
            s = record()
            return s if s is not None and pred(s) else None

        return await await_until(once, timeout)

    try:
        server.start()
        check("サーバー起動", server.wait_up(90))
        async with launch(a.ext, viewport={"width": 1280, "height": 720}) as ctx:
            await set_storage(ctx, "syncServer", url)
            await set_storage(ctx, "resumeStart", "head")
            page = await ctx.new_page()
            page.on("pageerror", lambda e: print("pageerror", e))
            overlay = page.locator("nico-ext-overlay")

            await goto_watch(page, watch_url(vid))
            await pause(page)
            await play(page, 11, at=60)
            await pause(page)
            paused_at = int((await state(page))["t"])
            sec = await wait_record(lambda s: s == paused_at and 69 <= s <= 73)
            check("60 秒から 10 秒再生して一時停止で 70 秒前後を書く", sec is not None, f"(sec={sec})")

            await reload_watch(page)
            st = await state(page)
            m, e = st["marker"], st["expected"]
            want = e["x"] + e["width"] * sec / st["d"]
            check("開き直すと先頭から再生", st["t"] < 1, f"(t={st['t']:.2f})")
            check("印の位置が記録の秒数 / 長さ", bool(m) and abs(m["center"] - want) < 1.5, f"(center={m and round(m['center'], 1)} want={round(want, 1)})")
            check("印の title が「前回 1:10」前後", bool(m) and bool(re.fullmatch(r"前回 1:(0[5-9]|1[0-4])", m["title"])), f"(title={m and m['title']})")
            await overlay.locator(".seek-resume").click()
            await page.wait_for_timeout(300)
            st = await state(page)
            check("印のクリックで記録の位置へ移る", abs(st["t"] - sec) < 0.5, f"(t={st['t']:.2f} sec={sec})")
            await pause(page)

            async with launch(a.ext, viewport={"width": 1280, "height": 720}) as ctx2:
                await set_storage(ctx2, "syncServer", url)
                page2 = await ctx2.new_page()
                await goto_watch(page2, watch_url(vid))
                st2 = await state(page2)
                m2 = st2["marker"]
                want2 = st2["expected"]["x"] + st2["expected"]["width"] * sec / st2["d"]
                check(
                    "別のプロファイルで印が同じ位置に出る",
                    bool(m) and bool(m2) and m2["title"] == m["title"] and abs(m2["center"] - want2) < 1.5,
                    f"(title={m2 and m2['title']})",
                )
                await play(page2, 2)
                await page2.close()
                await asyncio.sleep(2)
                check("開いて 2 秒再生して閉じても記録が変わらない", record() == sec, f"(sec={record()} want={sec})")

            await click_link(page, f"/watch/{vid}")
            await play(page, 11, at=150)
            await overlay.locator("button.close").click()
            await page.wait_for_function("() => !document.querySelector('nico-ext-overlay')", timeout=10000)
            sec = await wait_record(lambda s: 158 <= s <= 163)
            check("リンクのクリックで開いて ✕ で閉じると 160 秒前後", sec is not None, f"(sec={sec})")

            page = await ctx.new_page()
            await goto_watch(page, watch_url(vid))
            await play(page, 11, at=60)
            await page.close()
            sec = await wait_record(lambda s: 65 <= s <= 72)
            check("直接開いたタブを閉じると 65〜72 秒", sec is not None, f"(sec={sec})")

            page = await ctx.new_page()
            overlay = page.locator("nico-ext-overlay")
            await goto_watch(page, watch_url(vid))
            st = await state(page)
            await play(page, 4, at=st["d"] - 2)
            await page.wait_for_function(f"() => {SHADOW}.querySelector('video').ended", timeout=15000)
            deleted = await await_until(lambda: record() is None, 30)
            await reload_watch(page)
            await asyncio.sleep(2)
            st = await state(page)
            check("末尾で ended にすると記録が消え、開き直すと印が出ない", deleted is not None and st["marker"] is None and record() is None, f"(marker={st['marker']})")

            await play(page, 4, at=66)
            await pause(page)
            check("一時停止でもう一度記録を書く", await wait_record(lambda s: 69 <= s <= 73) is not None)
            await reload_watch(page)
            st = await state(page)
            await pause(page)
            await open_settings(page, overlay)
            count = overlay.locator(".setting-value").last

            async def wait_count(pred, timeout: float = 30):
                """件数の表示が `pred` を満たすまで待ち、その文字を返す。"""

                async def once():
                    t = (await count.text_content()) or ""
                    return t if pred(t) else None

                return await await_until(once, timeout)

            txt = await wait_count(lambda t: "件" in t) or (await count.text_content())
            check("設定タブに件数が出る（開くたびに読む）", txt == "1 件", f"({txt})")
            clear = overlay.locator(".setting-button", has_text="すべて消す").first
            await clear.click()
            await wait_count(lambda t: t == "0 件")
            st = await state(page)
            s, body = server.api.json("GET", "/api/positions")
            check(
                "すべて消すで件数が 0 になり印が消える",
                (await count.text_content()) == "0 件" and st["marker"] is None and body.get("count") == 0,
                f"(count={await count.text_content()} marker={st['marker']} api={body})",
            )

            server.api.json("PUT", f"/api/positions/{vid}", body={"sec": 70})
            await overlay.locator(".resume-start button", has_text="前回の位置から").click()
            await page.reload(wait_until="domcontentloaded")
            await page.wait_for_function(f"() => {SHADOW}?.querySelector('video')?.currentTime >= 69", timeout=30000)
            st = await state(page)
            check("「前回の位置から」では記録の秒数から始まる", 69 <= st["t"] < 73 and st["marker"], f"(t={st['t']:.1f})")
            await pause(page)
            await open_settings(page, overlay)
            pressed = await overlay.locator(".resume-start [aria-pressed=true]").text_content()
            check("開き直しても選択が残る", pressed == "前回の位置から", f"({pressed})")

            Relay.delay = 3.0
            await set_storage(ctx, "syncServer", relay_url)
            await goto_watch(page, watch_url(vid))
            st = await state(page)
            check("応答を 3 秒遅らせると先頭から再生が始まる", st["t"] < 3, f"(t={st['t']:.2f})")
            await pause(page)
            await page.wait_for_function(MARKER_SHOWN, timeout=15000)
            st = await state(page)
            check("遅れた応答のあとに印が出る", st["marker"] and st["marker"]["title"] == "前回 1:10", f"(marker={st['marker']})")
            Relay.delay = 0.0

            async def start_at(link: str | None = None, direct: str | None = None):
                server.api.json("PUT", f"/api/positions/{vid}", body={"sec": 70})
                if link:
                    await click_link(page, link)
                else:
                    await goto_watch(page, direct)
                await page.wait_for_function(MARKER_SHOWN, timeout=15000)
                await page.wait_for_function(f"() => {SHADOW}.querySelector('video').readyState >= 3", timeout=15000)
                st = await state(page)
                await pause(page)
                return st

            def check_from(label: str, st, want: float):
                m = st["marker"]
                check(f"from {label}", bool(m) and want <= st["t"] < want + 3, f"(t={st['t']:.1f} marker={m and m['title']})")

            check_from("リンク ?from=30 前回の位置から", await start_at(link=f"/watch/{vid}?from=30&ref=my_nicoru_passive"), 30)
            check_from("直接 ?from=30 前回の位置から", await start_at(direct=f"{watch_url(vid)}?from=30"), 30)
            check_from("直接 ?from=12.5", await start_at(direct=f"{watch_url(vid)}?from=12.5"), 12)
            check_from("直接 ?from=0 前回の位置から（先頭）", await start_at(direct=f"{watch_url(vid)}?from=0"), 0)
            check_from("直接 ?from=1:23 前回の位置から", await start_at(direct=f"{watch_url(vid)}?from=1:23"), 70)
            check_from("直接 ?from=99999 前回の位置から", await start_at(direct=f"{watch_url(vid)}?from=99999"), 70)

            await open_settings(page, overlay)
            await overlay.locator(".resume-start button", has_text="先頭から").click()
            check_from("リンク ?from=30 先頭から", await start_at(link=f"/watch/{vid}?from=30&ref=my_nicoru_passive"), 30)
            check_from("直接 ?from=1:23 先頭から", await start_at(direct=f"{watch_url(vid)}?from=1:23"), 0)

            server.stop()
            await set_storage(ctx, "syncServer", url)
            await set_storage(ctx, "resumeStart", "resume")
            await goto_watch(page, watch_url(vid))
            st = await state(page)
            await open_settings(page, overlay)

            async def dash_shown():
                return "—" in (await count.text_content() or "")

            dash = bool(await await_until(dash_shown, 30))
            disabled = await clear.is_disabled()
            check(
                "サーバーを止めると「前回の位置から」でも先頭から再生し、印が出ず、件数が「—」",
                st["t"] < 1 and st["marker"] is None and dash and disabled,
                f"(t={st['t']:.2f} marker={st['marker']} dash={dash} disabled={disabled})",
            )
            server.start()
            check("サーバーを起動し直す", server.wait_up(90))
            await play(page, 0)
            sec = await wait_record(lambda s: s >= 5, 60)
            check("サーバーを起動して再生を続けると記録が入る", sec is not None, f"(sec={sec})")
    finally:
        relay.shutdown()
        server.stop()
        shutil.rmtree(tmpdir, ignore_errors=True)

    finish()


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("ext")
    ap.add_argument("video_id")
    asyncio.run(main(ap.parse_args()))
