# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""拡張を読み込んだ headless Chromium（未ログイン、Android の UA・412×915 のモバイルの画面・タッチ有効）で、タッチの操作とメニューを確かめる。
viewport の幅、バーの項目と大きさ・5 秒戻る・進むのボタン、画面を横にして戻したときの再生、タップ・ダブルタップ・長押し・横に動かすシーク、シークバーのドラッグ（指・マウス、離す前の追従、元の位置に戻して離したとき、終わりまで動かして戻したとき）、メニュー（右クリック・長押し・⋮ のボタン、項目、Esc と外の押下）を見る。
タッチは CDP の `Input.dispatchTouchEvent` で送る。
usage: PLAYWRIGHT_BROWSERS_PATH=<dir> uv run --with-requirements scripts/requirements.txt scripts/touch_probe.py .output/chrome-mv3 <video_id>"""
import argparse
import asyncio

from probe_common import SHADOW, launch

ANDROID_UA = "Mozilla/5.0 (Linux; Android 15; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36"
BAR_ITEMS = ["play", "mute", "volume", "time", "back", "forward", "comment-toggle", "rate", "quality", "pin", "fullscreen", "more"]
RECT = f"""(sel) => {{ const r = {SHADOW}.querySelector(sel).getBoundingClientRect();
    return {{x: r.x, y: r.y, w: r.width, h: r.height}}; }}"""
STATE = f"""() => {{ const s = {SHADOW}; const v = s?.querySelector('video'); const m = s?.querySelector('.menu');
    return {{overlay: !!s, t: v ? +v.currentTime.toFixed(1) : null, paused: v?.paused ?? null,
      rate: v?.playbackRate ?? null, fullscreen: !!document.fullscreenElement,
      controlsOpacity: s ? +getComputedStyle(s.querySelector('.controls')).opacity : null,
      menu: !!m && !m.hidden}}; }}"""
BAR = f"""(items) => {{ const s = {SHADOW}; const c = s.querySelector('.controls').getBoundingClientRect();
    const shown = {{}}; let inside = true;
    for (const name of items) {{
      const r = s.querySelector('.bar .' + name).getBoundingClientRect();
      shown[name] = r.width > 0;
      if (r.width > 0 && (r.left < c.left - 0.5 || r.right > c.right + 0.5)) inside = false;
    }}
    const fs = s.querySelector('.fullscreen').getBoundingClientRect();
    return {{controls: Math.round(c.width), inside, shown, button: [fs.width, fs.height]}}; }}"""
MENU = f"""() => {{ const s = {SHADOW}; const m = s.querySelector('.menu'); const p = s.querySelector('.player').getBoundingClientRect();
    const r = m.getBoundingClientRect();
    return {{items: m.children.length, labels: [...m.children].map((c) => c.textContent.trim().split(/\\s/)[0]),
      insidePlayer: r.left >= p.left && r.top >= p.top && r.right <= p.right + 0.5 && r.bottom <= p.bottom + 0.5}}; }}"""


class Touch:
    def __init__(self, cdp):
        self.cdp = cdp

    async def send(self, kind, points):
        await self.cdp.send("Input.dispatchTouchEvent", {"type": kind, "touchPoints": [{"x": x, "y": y} for x, y in points]})

    async def tap(self, x, y, hold=50):
        await self.send("touchStart", [(x, y)])
        await asyncio.sleep(hold / 1000)
        await self.send("touchEnd", [])

    async def taps(self, x, y, n):
        for i in range(n):
            if i:
                await asyncio.sleep(0.08)
            await self.tap(x, y)

    async def long_press(self, x, y):
        await self.send("touchStart", [(x, y)])
        await asyncio.sleep(0.6)
        await self.send("touchEnd", [])

    async def drag(self, x0, x1, y, before_end):
        await self.send("touchStart", [(x0, y)])
        for i in range(1, 11):
            await self.send("touchMove", [(x0 + (x1 - x0) * i / 10, y)])
            await asyncio.sleep(0.02)
        mid = await before_end()
        await self.send("touchEnd", [])
        return mid


async def main(a):
    watch = f"https://www.nicovideo.jp/watch/{a.video_id}"
    async with launch(a.ext, user_agent=ANDROID_UA, viewport={"width": 412, "height": 915}, is_mobile=True, has_touch=True,
                      device_scale_factor=2.625) as ctx:
        page = await ctx.new_page()
        page.on("pageerror", lambda e: print("pageerror", e))
        # 画面の向きの固定は headless では NotSupportedError になり、`[nico-ext] orientation lock: …` が出る
        lock_logs = []
        page.on("console", lambda m: "orientation lock" in m.text and lock_logs.append(m.text))
        await page.goto(f"data:text/html,<a href='{watch}'>link</a>")
        await page.click("a")
        await page.wait_for_timeout(6000)
        touch = Touch(await ctx.new_cdp_session(page))
        state = lambda: page.evaluate(STATE)
        rect = lambda sel: page.evaluate(RECT, sel)

        async def center(sel):
            r = await rect(sel)
            return r["x"] + r["w"] / 2, r["y"] + r["h"] / 2

        print("viewport:", await page.evaluate("() => ({innerWidth, coarse: matchMedia('(pointer: coarse)').matches})"))
        print("bar:     ", await page.evaluate(BAR, BAR_ITEMS))

        # 再生して読み込ませてから止め、5 秒戻る・進むのボタン
        await touch.tap(*await center(".bar .play"))
        await page.wait_for_timeout(4000)
        await touch.tap(*await center(".bar .play"))
        await page.wait_for_timeout(500)
        s0 = await state()
        await touch.tap(*await center(".bar .forward"))
        await page.wait_for_timeout(300)
        s1 = await state()
        await touch.tap(*await center(".bar .back"))
        await page.wait_for_timeout(300)
        s2 = await state()
        print("bar seek: ", {"paused": s0["paused"], "forward": round(s1["t"] - s0["t"], 1), "back": round(s2["t"] - s1["t"], 1)})

        # 再生したまま画面を横にして戻す
        portrait = lambda: page.evaluate(f"() => {SHADOW}.querySelector('.window').classList.contains('portrait')")
        await touch.tap(*await center(".bar .play"))
        await page.wait_for_timeout(500)
        times, shapes = [(await state())["t"]], [await portrait()]
        for w, h in [(915, 412), (412, 915)]:
            await page.set_viewport_size({"width": w, "height": h})
            await page.wait_for_timeout(1500)
            times.append((await state())["t"])
            shapes.append(await portrait())
        print("rotate:   ", {"portrait": shapes, "advances": times[0] < times[1] < times[2], "paused": (await state())["paused"]})
        await touch.tap(*await center(".bar .play"))
        await page.wait_for_timeout(500)

        stage = await rect(".stage")
        cy = stage["y"] + stage["h"] / 2
        cx = stage["x"] + stage["w"] / 2
        right = stage["x"] + stage["w"] * 0.85
        left = stage["x"] + stage["w"] * 0.15

        # タップ: 重ねる表示（H）で再生して隠れるのを待つ。重ねたコントロールに当たらない上端の近くを押す
        top = stage["y"] + stage["h"] * 0.15
        await page.keyboard.press("h")
        await touch.tap(*await center(".bar .play"))
        await page.wait_for_timeout(3500)
        hidden = await state()
        await touch.tap(cx, top)
        await page.wait_for_timeout(600)
        shown = await state()
        await touch.tap(cx, top)
        await page.wait_for_timeout(600)
        toggled = await state()
        print("touch tap:", {"hidden": hidden["controlsOpacity"], "afterTap": shown["controlsOpacity"],
                             "pausedBefore": hidden["paused"], "pausedAfterTap": shown["paused"], "pausedAfterSecondTap": toggled["paused"]})
        await page.keyboard.press("h")

        async def seek_taps(x, n):
            await page.wait_for_timeout(400)
            t0 = (await state())["t"]
            await touch.taps(x, cy, n)
            await page.wait_for_timeout(500)
            return round((await state())["t"] - t0, 1)

        print("touch dbl:", {"right2": await seek_taps(right, 2), "right3": await seek_taps(right, 3), "left2": await seek_taps(left, 2)})

        await touch.taps(cx, cy, 2)
        await page.wait_for_timeout(800)
        print("touch fs: ", {"fullscreen": (await state())["fullscreen"], "orientationLockTried": bool(lock_logs)})

        # 全画面（固定のまま）: 再生して隠れるのを待ち、上端の近くのタップで表示だけ
        await page.evaluate(f"() => {SHADOW}.querySelector('video').play()")
        await page.wait_for_timeout(3500)
        hidden = await state()
        await touch.tap(cx, 100)
        await page.wait_for_timeout(600)
        shown = await state()
        print("touch fs tap:", {"hidden": hidden["controlsOpacity"], "afterTap": shown["controlsOpacity"],
                                "pausedBefore": hidden["paused"], "pausedAfterTap": shown["paused"]})
        await page.evaluate(f"() => {SHADOW}.querySelector('video').pause()")
        await page.evaluate("() => document.exitFullscreen()")
        await page.wait_for_timeout(800)

        await touch.long_press(cx, cy)
        await page.wait_for_timeout(300)
        opened = await state()
        # 長押しの `contextmenu` が動画の枠の外の要素に届いたとき
        outside_prevented = not await page.evaluate(
            "() => document.body.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, composed: true}))")
        panel = await rect(".panel")
        await touch.tap(panel["x"] + panel["w"] / 2, panel["y"] + panel["h"] - 20)
        await page.wait_for_timeout(300)
        print("touch long:", {"menu": opened["menu"], "outsideContextmenuPrevented": outside_prevented,
                              "afterOutsideTap": (await state())["menu"]})

        await page.wait_for_timeout(400)
        t0 = (await state())["t"]
        mid = await touch.drag(stage["x"] + stage["w"] * 0.25, stage["x"] + stage["w"] * 0.75, cy, state)
        await page.wait_for_timeout(500)
        t1 = (await state())["t"]
        print("touch drag:", {"beforeEnd": round(mid["t"] - t0, 1), "afterEnd": round(t1 - t0, 1),
                              "osd": await page.evaluate(f"() => {SHADOW}.querySelector('.osd').textContent")})

        # シークバー: 指で 25% から 75% へ
        bar = await rect(".seek-input")
        by = bar["y"] + bar["h"] / 2
        at = lambda f: bar["x"] + bar["w"] * f
        thumb = lambda: page.evaluate(f"() => +{SHADOW}.querySelector('.seek-input').value")

        async def held():
            await page.wait_for_timeout(1500)
            return {**await state(), "thumb": await thumb()}

        async def report(name, before, mid):
            pos = await thumb()
            await page.wait_for_timeout(1000)
            after = await state()
            await page.wait_for_timeout(1000)
            print(f"seek drag {name}:", {"live": mid["t"] != before["t"] and abs(mid["t"] - mid["thumb"]) < 3, "near": abs(after["t"] - pos) < 3,
                                         "paused": [before["paused"], mid["paused"], after["paused"]], "thumbFollows": await thumb() > pos})

        before = await state()
        await report("touch", before, await touch.drag(at(0.25), at(0.75), by, held))

        # マウス: 再生したまま動かす。続けて、終わりまで動かして戻す。最後に、止めた 0 秒から動かし、0 秒に戻して離してから再生する
        await page.evaluate(f"() => {SHADOW}.querySelector('video').play()")
        for name, path in [("mouse", [0.75, 0.25]), ("end", [0.25, 1.2, 0.5]), ("return", [0, 0.3, -0.2])]:
            if name == "return":
                await page.evaluate(f"() => {{ const v = {SHADOW}.querySelector('video'); v.pause(); v.currentTime = 0; }}")
                await page.wait_for_timeout(1000)
            before = await state()
            await page.mouse.move(at(path[0]), by)
            await page.mouse.down()
            for f in path[1:]:
                await page.mouse.move(at(f), by, steps=10)
                mid = await held()
            await page.mouse.up()
            await page.evaluate(f"() => {SHADOW}.querySelector('video').play()")
            await report(name, before, mid)

        # 3 秒かけて動かし続け、シークの間隔を見る
        await page.evaluate(f"""() => {{ const v = {SHADOW}.querySelector('video'); window.seekLog = [];
            for (const type of ['seeking', 'seeked']) v.addEventListener(type, () => window.seekLog.push([type, performance.now()])); }}""")
        await page.mouse.move(at(0.1), by)
        await page.mouse.down()
        for i in range(60):
            await page.mouse.move(at(0.1 + 0.01 * i), by)
            await page.wait_for_timeout(50)
        seeks = await page.evaluate("() => window.seekLog")
        await page.mouse.up()
        gaps = [b[1] - a[1] for a, b in zip(seeks, seeks[1:]) if (a[0], b[0]) == ("seeked", "seeking")]
        print("seek drag pace:", {"seeks": sum(k == "seeking" for k, _ in seeks), "minGapMs": round(min(gaps, default=0))})
        await page.wait_for_timeout(1000)
        await page.evaluate(f"() => {SHADOW}.querySelector('video').pause()")

        # メニュー: 右クリック（タッチの直後はマウス互換のイベントとして無視するので待つ）
        await page.wait_for_timeout(1000)
        await page.mouse.click(stage["x"] + stage["w"] - 5, stage["y"] + stage["h"] - 5, button="right")
        await page.wait_for_timeout(300)
        print("menu right:", {"menu": (await state())["menu"], **await page.evaluate(MENU)})
        await page.keyboard.press("Escape")
        await page.wait_for_timeout(300)
        s = await state()
        print("menu esc: ", {"menu": s["menu"], "overlay": s["overlay"]})

        more = await center(".bar .more")
        await touch.tap(*more)
        await page.wait_for_timeout(300)
        print("menu more:", {"menu": (await state())["menu"], **await page.evaluate(MENU)})
        await page.locator("nico-ext-overlay").locator(".menu .menu-select").first.select_option("1.5")
        await page.wait_for_timeout(300)
        s = await state()
        print("menu rate:", {"rate": s["rate"], "menu": s["menu"]})
        await touch.tap(*more)
        await page.wait_for_timeout(300)
        await touch.tap(*more)
        await page.wait_for_timeout(300)
        print("menu toggle:", {"menu": (await state())["menu"]})

        await touch.tap(*more)
        await page.wait_for_timeout(300)
        await page.locator("nico-ext-overlay").locator(".menu .menu-item").first.click()
        await page.wait_for_timeout(800)
        s = await state()
        print("menu fs:  ", {"fullscreen": s["fullscreen"], "menu": s["menu"]})
        await touch.tap(*await center(".bar .more"))
        await page.wait_for_timeout(300)
        checked = await page.evaluate(f"() => {SHADOW}.querySelector('.menu .menu-item').ariaChecked")
        print("menu fs checked:", {"fullscreenItem": checked})


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("ext")
    ap.add_argument("video_id")
    asyncio.run(main(ap.parse_args()))
