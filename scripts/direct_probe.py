# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""拡張を読み込んだ headless Chromium で、`/watch/{id}` を直接開いたときの動作を確かめる。
新しいタブ・ページ内の遷移・外部ページからの遷移・Ctrl+クリックで開いたときに自作プレイヤーで再生されること、
アドレスバーの URL、サーバーに要求した文書のパス、再読み込み、閉じたときの戻り先、オーバーレイ内の動画リンクでの切り替え、「公式で開く」を順に試す。
`--android` は Android の UA で、外部ページからの遷移だけを試す。
`--shorts` はショート動画の ID を渡し、`/shorts/{id}` の遷移とリンクのクリック、`/shorts` が公式で開くことを試す。
usage: PLAYWRIGHT_BROWSERS_PATH=<dir> uv run --with-requirements scripts/requirements.txt scripts/direct_probe.py .output/chrome-mv3 <video_id> [--android | --shorts]"""
import argparse
import asyncio

from probe_common import SHADOW, click_injected_link, launch

TOP = "https://www.nicovideo.jp/"
# シリーズの前後の動画がある動画
SERIES_VIDEO = "https://www.nicovideo.jp/watch/sm46871555"
ANDROID_UA = "Mozilla/5.0 (Linux; Android 15; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36"
# `doc` はサーバーに要求した文書のパス（直接開いたときは `/robots.txt`）
STATE = f"""() => {{ const v = {SHADOW}?.querySelector('video');
    const nav = performance.getEntriesByType('navigation')[0];
    return {{url: location.href, doc: nav && new URL(nav.name).pathname, title: document.title, overlay: !!v,
      t: v ? +v.currentTime.toFixed(1) : null, officialVideo: !!document.querySelector('video')}}; }}"""


async def state(page, wait=4000):
    await page.wait_for_timeout(wait)
    return await page.evaluate(STATE)


async def open_from_external(page, url):
    """`url` へのリンクだけの外部ページを開き、リンクを押す。"""
    await page.goto(f"data:text/html,<a href='{url}'>link</a>")
    await page.click("a")


async def android(a):
    watch = f"https://www.nicovideo.jp/watch/{a.video_id}"
    async with launch(a.ext, user_agent=ANDROID_UA) as ctx:
        page = await ctx.new_page()
        page.on("pageerror", lambda e: print("pageerror", e))
        print("== Android の UA で外部ページから遷移 → 再生")
        await open_from_external(page, watch)
        print("open   ", await state(page))
        await page.keyboard.press("Space")
        print("play   ", await state(page))
        print("message", await page.evaluate(f"() => {SHADOW}?.querySelector('.message')?.textContent ?? null"))


async def shorts(a):
    url = f"https://www.nicovideo.jp/shorts/{a.video_id}"
    async with launch(a.ext) as ctx:
        page = await ctx.new_page()
        page.on("pageerror", lambda e: print("pageerror", e))
        print("== 外部ページから /shorts/{id} に遷移 → 再生 → 閉じると外部ページ")
        await open_from_external(page, url)
        print("open   ", await state(page))
        await page.keyboard.press("Space")
        print("play   ", await state(page))
        await page.keyboard.press("Escape")
        print("close  ", await state(page, 2000))

        print("== /shorts/{id} のリンクをクリック → 閉じる")
        await page.goto(TOP, wait_until="domcontentloaded")
        await page.wait_for_timeout(3000)
        await click_injected_link(page, url + "?ref=probe")
        print("open   ", await state(page), "url unchanged:", page.url == TOP)
        await page.keyboard.press("Escape")
        print("close  ", await state(page, 2000))

        print("== /shorts → 公式のフィード")
        await page.goto(TOP + "shorts", wait_until="domcontentloaded")
        print("feed   ", await state(page))


async def main(a):
    if a.android:
        return await android(a)
    if a.shorts:
        return await shorts(a)
    watch = f"https://www.nicovideo.jp/watch/{a.video_id}"
    async with launch(a.ext) as ctx:

        page = await ctx.new_page()
        page.on("pageerror", lambda e: print("pageerror", e))

        async def ctrl_click_tab():
            await page.goto(TOP, wait_until="domcontentloaded")
            await page.wait_for_timeout(3000)
            async with ctx.expect_page() as info:
                await page.locator("a[href^='https://www.nicovideo.jp/watch/'], a[href^='/watch/']").first.click(modifiers=["Control"])
            tab = await info.value
            await tab.wait_for_load_state("domcontentloaded")
            return tab

        print("== トップページのリンクを Ctrl+クリックした新しいタブ → 再読み込み → 再生 → 閉じるとトップページ")
        tab = await ctrl_click_tab()
        print("open   ", await state(tab), "history", await tab.evaluate("history.length"))
        await tab.reload(wait_until="domcontentloaded")
        print("reload ", await state(tab))
        await tab.keyboard.press("Space")
        print("play   ", await state(tab))
        await tab.keyboard.press("Escape")
        print("close  ", await state(tab, 2000))

        print("== トップページから遷移 → 閉じると戻る")
        await tab.goto(watch + "?ref=probe", wait_until="domcontentloaded")
        print("open   ", await state(tab))
        await tab.keyboard.press("Escape")
        print("close  ", await state(tab, 2000))

        print("== 戻る先がない位置（新しいタブで開き、別の URL へ移ってから戻った） → 閉じるとトップページ")
        await tab.close()
        tab = await ctrl_click_tab()
        await tab.goto(TOP + "ranking", wait_until="domcontentloaded")
        await tab.go_back(wait_until="domcontentloaded")
        print("open   ", await state(tab))
        await tab.keyboard.press("Escape")
        print("close  ", await state(tab, 2000))
        await tab.close()

        print("== 外部ページから遷移 → 閉じると戻る")
        await open_from_external(page, watch)
        print("open   ", await state(page))
        await page.keyboard.press("Escape")
        print("close  ", await state(page, 2000))

        print("== 外部ページから遷移 → シリーズの動画リンクで切り替え → 閉じると外部ページ")
        await open_from_external(page, SERIES_VIDEO)
        before = await state(page)
        length = await page.evaluate("history.length")
        await page.locator("nico-ext-overlay").locator(".series-video").first.click()
        after = await state(page)
        print("switch ", {"switched": before["url"] != after["url"], "titleChanged": before["title"] != after["title"],
                          "history added": await page.evaluate("history.length") - length}, after)
        await page.reload(wait_until="domcontentloaded")
        print("reload ", {"same": (await state(page))["url"] == after["url"]})
        await page.keyboard.press("Escape")
        print("close  ", await state(page, 2000))

        print("== 「公式で開く」 → 戻ると外部ページ")
        await open_from_external(page, watch)
        await page.wait_for_timeout(3000)
        await page.locator("nico-ext-overlay").locator("button.official").click()
        print("official", await state(page))
        await page.go_back(wait_until="domcontentloaded")
        print("back   ", await state(page, 2000))


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("ext")
    ap.add_argument("video_id")
    mode = ap.add_mutually_exclusive_group()
    mode.add_argument("--android", action="store_true")
    mode.add_argument("--shorts", action="store_true")
    asyncio.run(main(ap.parse_args()))
