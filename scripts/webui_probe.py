# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""同期サーバーの Web UI を headless Chromium（拡張を読み込まない）で開いて確かめる（未視聴・登録・登録の動画・履歴・ログ・設定・レイアウトとテーマ）。
一時ディレクトリの DB で `pnpm dev` のサーバーを起動する（`--url` を渡したときは起動せずにその URL を使う）。データの準備は API で行う。
サーバーへの通信は環境変数 `HTTPS_PROXY` があってもプロキシを通さない。
usage: PLAYWRIGHT_BROWSERS_PATH=<dir> uv run --with-requirements scripts/requirements.txt scripts/webui_probe.py [--url <URL>]"""
import argparse
import asyncio
import json
import os
import re
import shutil
import sys
import tempfile
import time
from datetime import datetime

from playwright.async_api import async_playwright

from probe_common import proxy
from server_common import Api, Server, check, finish, wait_until

KIND_LABEL = {"user": "ユーザー", "series": "シリーズ", "mylist": "マイリスト"}
SERIES = "series:153335"
USER73 = "user:73"
USER29 = "user:29"
MYLIST = "mylist:2973737"
PAGE_PATHS = ["/", "/subscriptions", "/history", "/logs", "/settings"]


class WebApi(Api):
    """未視聴のグループをキーで引けるサーバーへの通信。"""

    def unwatched(self) -> dict:
        """未視聴のグループを `種類:ID` のキーで返す。"""
        status, groups = self.json("GET", "/api/unwatched")
        assert status == 200
        return {f"{g['subscription']['type']}:{g['subscription']['id']}": g for g in groups}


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


def video_ids(api: Api, key: str, state: str) -> set[str]:
    """`key`（`種類:ID`）の一覧の動画を `state` で絞った動画 ID の集合。"""
    type_, list_id = key.split(":")
    status, videos = api.json("GET", f"/api/subscriptions/{type_}/{list_id}/videos?state={state}")
    assert status == 200
    return {v["id"] for v in videos}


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

    # --- グループの見出しの一覧のサムネイルと投稿者 ---
    series_media = await page.evaluate(
        """key => {
          const g = document.querySelector(`.group[data-key="${key}"] .gtoggle`);
          return {
            thumb: g.querySelector('.listthumb img')?.getAttribute('src') || null,
            owner: g.querySelector('.ownername')?.textContent || null,
            icon: g.querySelector('.owner img.ownericon')?.getAttribute('src') || null,
          };
        }""",
        SERIES,
    )
    check(
        "シリーズのグループの見出しに一覧のサムネイルと投稿者の名前・アイコンが出る",
        bool(series_media["thumb"]) and series_media["owner"] == "TaQ" and bool(series_media["icon"]),
        f"({series_media})",
    )

    # --- グループの見出しの列をそろえる ---
    columns = await page.eval_on_selector_all(
        ".group",
        """gs => gs.map(g => {
          const x = sel => g.querySelector(sel)?.getBoundingClientRect();
          return { user: g.dataset.key.startsWith('user:'), owner: x('.ownerslot').left,
            name: x('.gname').left, nameInOwner: g.querySelector('.ownerslot .gname') !== null, count: x('.gcount').right };
        })""",
    )
    same = lambda values: len(set(round(v) for v in values)) == 1
    others = [c for c in columns if not c["user"]]
    check(
        "グループの見出しどうしで投稿者と名前の左端・未視聴の件数の右端がそろう",
        len(columns) >= 2
        and same([c["owner"] for c in columns])
        and same([c["count"] for c in columns])
        and same([c["name"] for c in others])
        and all(c["nameInOwner"] == c["user"] for c in columns),
        f"({columns})",
    )

    # --- アイコンだけのボタンのツールチップ ---
    await page.locator(f'.group[data-key="{SERIES}"] .markall').focus()
    tip = await awith(
        lambda: page.evaluate(
            """key => {
              const b = document.querySelector(`.group[data-key="${key}"] .markall`);
              const tip = document.getElementById(b.getAttribute('interestfor'));
              return tip?.matches(':popover-open') ? tip.textContent : null;
            }""",
            SERIES,
        ),
        5,
    )
    check("「すべて視聴済みにする」にフォーカスでツールチップが出る", tip == "すべて視聴済みにする", f"({tip})")
    await page.locator(f'.group[data-key="{SERIES}"] .markall').blur()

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
    link_thumb = await page.eval_on_selector(
        f'.group[data-key="{MYLIST}"] .vrow[data-vid="{link_vid}"] .thumb img', "e => e.getAttribute('src')"
    )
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
    await page.locator(f'.group[data-key="{SERIES}"] .vrow[data-vid="{shared_vid}"] .icon-btn').click()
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
    await page.locator(f'.group[data-key="{SERIES}"] .markall').click()
    await page.wait_for_selector("#confirm[open]")
    msg = await page.locator("#confirm-msg").text_content()
    await page.locator('#confirm [value="cancel"]').click()
    await awith(eq_count(page, "#confirm[open]", 0))
    kept = await page.locator(f'.group[data-key="{SERIES}"]').count() == 1
    check("「すべて視聴済みにする」は確認でキャンセルなら変わらない", msg == f"{series_count} 本を視聴済みにします" and kept, f"({msg})")

    await page.locator(f'.group[data-key="{SERIES}"] .markall').click()
    await page.wait_for_selector("#confirm[open]")
    await page.locator('#confirm [value="ok"]').click()
    removed = await awith(eq_count(page, f'.group[data-key="{SERIES}"]', 0))
    api_gone = SERIES not in api.unwatched()
    check("「すべて視聴済みにする」は確認で OK ならグループが消える", bool(removed) and api_gone)
    return link_vid, link_thumb


async def probe_subscriptions(page, api: Api, base: str) -> None:
    await page.goto(f"{base}/subscriptions")
    await page.wait_for_selector(".subrow-wrap")
    check("登録の一覧が行を出す", await page.locator(".subrow-wrap").count() == 3)

    # --- 「最後の取得」は登録の fetchedAt の最大 ---
    latest = max(s["fetchedAt"] for s in subs_of(api).values())
    last_fetch = await page.locator("#last-fetch").text_content() or ""
    stamp = datetime.fromtimestamp(latest / 1000).strftime("%Y/%m/%d %H:%M")
    check(
        "「最後の取得」の日時が登録の fetchedAt の最大",
        re.fullmatch(rf"最後の取得 {re.escape(stamp)}（(たった今|\d+ 分前|\d+ 時間前|\d+ 日前)）", last_fetch) is not None,
        f"({last_fetch})",
    )

    # --- URL の欄での登録 ---
    await page.fill("#url", "https://www.nicovideo.jp/user/29")
    await page.click('#reg-form button[type="submit"]')
    added = await awith(eq_count(page, '.subrow-wrap[data-key="user:29"]', 1), 60)
    check("URL の欄でユーザーの投稿動画を登録できる", bool(added) and ("user", "29") in subs_of(api))

    # --- ユーザーの投稿動画のグループの見出しは一覧のサムネイルの幅を空け、投稿者のアイコンの横に名前（アイコンがなければ代わりの丸）---
    api.json("PATCH", "/api/subscriptions/user/29", {"includeExisting": True})
    await page.goto(f"{base}/")
    await page.wait_for_selector(f'.group[data-key="{USER29}"]')
    user29_media = await page.evaluate(
        """key => {
          const g = document.querySelector(`.group[data-key="${key}"] .gtoggle`);
          return {
            listthumb: g.querySelector('.listthumb img') !== null,
            blank: g.querySelector('.listthumb.blank') !== null,
            ownername: g.querySelector('.ownername') !== null,
            name: g.querySelector('.ownerslot .gname')?.textContent || null,
            iconImg: g.querySelector('.owner img') !== null,
            fallback: g.querySelector('.owner span.ownericon') !== null,
          };
        }""",
        USER29,
    )
    check(
        "ユーザー 29 のグループの見出しに代わりの丸が出る",
        not user29_media["listthumb"]
        and user29_media["blank"]
        and user29_media["name"] is not None
        and not user29_media["ownername"]
        and not user29_media["iconImg"]
        and user29_media["fallback"],
        f"({user29_media})",
    )
    await page.goto(f"{base}/subscriptions")
    await page.wait_for_selector(".subrow-wrap")

    # --- 誤った URL の文 ---
    await page.fill("#url", "https://example.com/watch/1")
    await page.click('#reg-form button[type="submit"]')
    await page.wait_for_selector("#url-error:not([hidden])")
    text = await page.locator("#url-error").text_content()
    check("誤った URL の文が出る", text == "マイリスト・シリーズ・ユーザーの投稿動画の URL を入れてください", f"({text})")

    # --- 取得に失敗した登録（新着の日時と投稿者を持たない）を並べるために足す ---
    status, _ = api.json("PUT", "/api/subscriptions/series/1")
    await page.reload()
    await page.wait_for_selector('.subrow-wrap[data-key="series:1"]')
    failed = subs_of(api)[("series", "1")]
    check(
        "取得に失敗した登録の行は新着の日時と投稿者を持たない",
        status == 502 and failed["latestItemAt"] is None and failed["owner"] is None,
        f"({status})",
    )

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

    # --- 名前順の降順とブラウザに残ること ---
    await page.select_option("#sub-sort", "name")
    await page.click('#sub-dir button[data-dir="desc"]')
    names = await page.eval_on_selector_all(".subname", "els => els.map(e => e.textContent)")
    expected_names = await page.evaluate("ns => [...ns].sort((a, b) => b.localeCompare(a, 'ja'))", names)
    await page.reload()
    await page.wait_for_selector(".subrow-wrap")
    kept_field = await page.locator("#sub-sort").input_value()
    desc_pressed = await page.locator('#sub-dir button[data-dir="desc"]').get_attribute("aria-pressed")
    names_after = await page.eval_on_selector_all(".subname", "els => els.map(e => e.textContent)")
    check(
        "名前順の降順で行が名前の降順になり、読み直しても残る",
        names == expected_names and kept_field == "name" and desc_pressed == "true" and names_after == names,
        f"({names})",
    )

    # --- 新着順で新着の日時のない登録は向きによらず末尾 ---
    await page.select_option("#sub-sort", "latest")
    keys_asc = await page.eval_on_selector_all(".subrow-wrap", "els => els.map(e => e.dataset.key)")
    await page.click('#sub-dir button[data-dir="desc"]')
    keys_desc = await page.eval_on_selector_all(".subrow-wrap", "els => els.map(e => e.dataset.key)")
    check(
        "新着順で新着の日時のない登録は昇順でも降順でも末尾",
        keys_asc[-1] == "series:1" and keys_desc[-1] == "series:1",
        f"(asc {keys_asc[-1]} / desc {keys_desc[-1]})",
    )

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
    kept = await page.locator(".subrow-wrap").count() == len(all_subs)
    await page.click("#batch-delete")
    await page.wait_for_selector("#confirm[open]")
    await page.locator('#confirm [value="ok"]').click()
    gone = await awith(eq_count(page, ".subrow-wrap", len(all_subs) - 2))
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
        ids = video_ids(api, SERIES, "unwatched")
        return (text == "未視聴" and first in ids) or None

    await page.locator(f'.svrow[data-vid="{first}"] .statebtn').click()
    toggled = await awith(becomes_unwatched)
    check("状態のボタンで視聴済みから未視聴に切り替わる", state_before == "視聴済み" and bool(toggled))

    async def back_watched():
        pressed = await page.locator(f'.svrow[data-vid="{first}"] .statebtn[aria-pressed="true"]').count()
        ids = video_ids(api, SERIES, "watched")
        return (pressed == 1 and first in ids) or None

    await page.locator(f'.svrow[data-vid="{first}"] .statebtn').click()
    checked = await awith(back_watched)
    check("状態のボタンで視聴済みに戻せる", bool(checked))

    # --- 投稿日時の降順（選んだ並びはブラウザに残す）---
    await page.select_option("#sv-sort", "posted")
    await page.click('#sv-dir button[data-dir="desc"]')
    by_reg = {v["id"]: v["registeredAt"] for v in videos}
    shown = await page.eval_on_selector_all("#sv-body .svrow", "els => els.map(e => e.dataset.vid)")
    descending = len(shown) == len(videos) and all(by_reg[a] >= by_reg[b] for a, b in zip(shown, shown[1:]))
    order_stored = await page.evaluate("() => localStorage.getItem('nicolist.videosorder')")
    check(
        "投稿日時の降順で行が投稿日時の新しい順になり、並びをブラウザに残す",
        descending and '"posted"' in (order_stored or "") and '"desc"' in (order_stored or ""),
        f"({order_stored})",
    )

    # --- 「ここまで視聴」---
    await page.select_option("#sv-sort", "list")
    await page.click('#sv-dir button[data-dir="asc"]')
    top3 = [v["id"] for v in videos[:3]]
    api.json("DELETE", "/api/watched", {"videoIds": top3})
    await page.reload()
    await page.wait_for_selector("#sv-body .svrow")
    await page.locator(f'.svrow[data-vid="{top3[2]}"] .uptobtn').click()
    await page.wait_for_selector("#confirm[open]")
    upto_msg = await page.locator("#confirm-msg").text_content()
    await page.locator('#confirm [value="cancel"]').click()
    await awith(eq_count(page, "#confirm[open]", 0))
    kept_ids = video_ids(api, SERIES, "unwatched")
    await page.locator(f'.svrow[data-vid="{top3[2]}"] .uptobtn').click()
    await page.wait_for_selector("#confirm[open]")
    upto_before = subs_of(api)[("series", "153335")]["unwatchedCount"]
    await page.locator("#confirm-ok").click()

    async def upto_done():
        watched_ids = video_ids(api, SERIES, "watched")
        count = subs_of(api)[("series", "153335")]["unwatchedCount"]
        pressed = await page.locator(f'.svrow[data-vid="{top3[2]}"] .statebtn[aria-pressed="true"]').count()
        upto_gone = await page.locator(f'.svrow[data-vid="{top3[2]}"] .uptobtn').count()
        return set(top3) <= watched_ids and count == upto_before - 3 and pressed == 1 and upto_gone == 0 or None

    upto_ok = await awith(upto_done)
    check(
        "3 行目の「ここまで視聴」は確認でキャンセルなら変わらず、OK で先頭から 3 行目が視聴済みになり未視聴の件数が 3 減る",
        upto_msg == "3 本を視聴済みにします" and set(top3) <= kept_ids and bool(upto_ok),
        f"({upto_msg}, {upto_before})",
    )

    # --- 2 行を選んで「未視聴に戻す」---
    await page.check(f'.svrow[data-vid="{top3[0]}"] .sv-check')
    await page.check(f'.svrow[data-vid="{top3[1]}"] .sv-check')
    sv_sel = await page.locator("#sv-sel-count").text_content()
    bar_visible = await page.locator("#sv-batchbar").is_visible()
    await page.click("#sv-batch-unwatched")

    async def reverted():
        unwatched_ids = video_ids(api, SERIES, "unwatched")
        bar_hidden = not await page.locator("#sv-batchbar").is_visible()
        return {top3[0], top3[1]} <= unwatched_ids and bar_hidden or None

    reverted_ok = await awith(reverted)
    check(
        "2 行を選んで「未視聴に戻す」でその 2 行が未視聴になる",
        sv_sel == "2 件を選択中" and bar_visible and bool(reverted_ok),
        f"({sv_sel})",
    )

    # --- 「すべて選ぶ」と「視聴済みにする」---
    await page.check("#sv-select")
    await page.click("#sv-batch-watched")

    async def all_watched():
        watched_ids = video_ids(api, SERIES, "watched")
        cleared = await page.evaluate("() => [...document.querySelectorAll('#sv-body .sv-check')].every(c => !c.checked)")
        return {v["id"] for v in videos} <= watched_ids and cleared or None

    all_watched_ok = await awith(all_watched)
    check("「すべて選ぶ」と「視聴済みにする」で表示しているすべての行が視聴済みになる", bool(all_watched_ok))

    # --- 絞り込み ---
    await page.click('#sv-filter button[data-state="unwatched"]')
    expected = len(api.json("GET", "/api/subscriptions/series/153335/videos?state=unwatched")[1])

    async def rows_equal(expected_count: int):
        return (await page.locator("#sv-body .svrow").count()) == expected_count or None

    filtered = await awith(lambda: rows_equal(expected))
    await page.click('#sv-filter button[data-state="all"]')
    all_rows = await awith(lambda: rows_equal(len(videos)))
    check("絞り込み（未視聴・すべて）で行が出る", bool(filtered) and bool(all_rows), f"(未視聴 {expected})")


async def probe_history(page, api: Api, base: str, clicked_vid: str, clicked_thumb: str) -> None:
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

    thumb_link = page.locator(f'.histrow[data-vid="{clicked_vid}"] a.thumb-sm')
    thumb_href = await thumb_link.get_attribute("href")
    thumb_src = await thumb_link.locator("img").get_attribute("src")
    check(
        "Web UI で開いた動画の行にその動画のサムネイルが出る",
        thumb_href == f"https://www.nicovideo.jp/watch/{clicked_vid}" and thumb_src == clicked_thumb,
        f"({thumb_src})",
    )


async def probe_marked_link(page, api: Api, base: str) -> None:
    """`<html>` に `data-nico-ext-views` を付けたページでは、リンクを開くと行は消え、履歴は増えない。"""
    await page.goto(f"{base}/")
    await page.wait_for_selector(".vrow")
    await page.evaluate("document.documentElement.setAttribute('data-nico-ext-views', '')")
    vid = await page.eval_on_selector(".vrow", "e => e.dataset.vid")
    views_before = len(api.json("GET", "/api/views?limit=1000")[1])
    async with page.expect_popup() as popup_info:
        await page.locator(f'.vrow[data-vid="{vid}"] .vtitle').first.click()
    await (await popup_info.value).close()
    gone = await awith(lambda: count_zero(page, f'.vrow[data-vid="{vid}"]'))
    await asyncio.sleep(2)
    views_after = api.json("GET", "/api/views?limit=1000")[1]
    check(
        "印のあるページでリンクを開くと行は消え、履歴は増えない",
        bool(gone) and len(views_after) == views_before and not any(v["videoId"] == vid for v in views_after),
        f"({views_before} -> {len(views_after)})",
    )


async def probe_logs(page, api: Api, base: str) -> None:
    api.json("PUT", "/api/subscriptions/series/1")
    api.json("DELETE", "/api/subscriptions/series/1")
    await page.goto(f"{base}/logs")
    await page.wait_for_selector(".logrow")
    status, entries = api.json("GET", "/api/logs?limit=200")
    rows = await page.eval_on_selector_all(
        ".logrow",
        """rs => rs.map(r => [+r.dataset.id, r.querySelector('.logat').textContent,
          r.querySelector('.loglevel').textContent, r.querySelector('.logmsg').textContent])""",
    )
    expected = [
        [e["id"], datetime.fromtimestamp(e["at"] / 1000).strftime("%Y/%m/%d %H:%M:%S"), e["level"], e["message"]]
        for e in entries
    ]
    check("ログの行の日時・レベル・メッセージが API と一致", status == 200 and bool(rows) and rows == expected, f"({len(rows)} 行)")

    await page.locator('#log-filter [data-level="warn"]').click()

    async def warn_only():
        levels = await page.eval_on_selector_all(".logrow", "rs => rs.map(r => r.dataset.level)")
        return bool(levels) and set(levels) <= {"warn", "error"}

    filtered = await awith(warn_only)
    await page.reload()
    await page.wait_for_selector(".logrow")
    kept = await awith(warn_only) and await page.locator('#log-filter [data-level="warn"][aria-pressed="true"]').count() == 1
    check("「warn 以上」で warn・error の行だけになり、読み直しても残る", bool(filtered) and bool(kept))
    await page.locator('#log-filter [data-level="debug"]').click()
    await awith(count_of(page, '.logrow[data-level="info"]'))


async def probe_settings(page, api: Api, base: str, tmpdir: str) -> None:
    await page.goto(f"{base}/settings")
    settings = api.json("GET", "/api/settings")[1]
    interval = await page.locator("#set-interval").input_value()
    stale = await page.locator("#set-stale").input_value()
    views_count = await page.locator("#set-views-max-count").input_value()
    views_days = await page.locator("#set-views-max-days").input_value()
    expected_count = "" if settings["viewsMaxCount"] is None else str(settings["viewsMaxCount"])
    expected_days = "" if settings["viewsMaxDays"] is None else str(settings["viewsMaxDays"])
    check(
        "設定の選択が API と一致",
        interval == str(settings["defaultIntervalSec"]) and stale == str(settings["staleDays"])
        and views_count == expected_count and views_days == expected_days,
        f"({interval}, {stale}, {views_count!r}, {views_days!r})",
    )
    log_settings = api.json("GET", "/api/log-settings")[1]
    log_values = [await page.locator(f"#{name}").input_value() for name in ("set-log-level", "set-logs-max-count", "set-logs-max-days")]
    check(
        "「ログ」の 3 つの選択が API と一致",
        log_values == [log_settings["level"], str(log_settings["maxCount"]), str(log_settings["maxDays"])],
        f"({log_values})",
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
    saved = wait_until(
        lambda: api.json("GET", "/api/settings")[1]
        == {"defaultIntervalSec": 10800, "staleDays": 365, "viewsMaxCount": 1000, "viewsMaxDays": 7},
        15,
    )
    check("設定を変えるとすぐに保存する", bool(saved))
    await page.select_option("#set-interval", "3600")
    wait_until(lambda: api.json("GET", "/api/settings")[1]["defaultIntervalSec"] == 3600, 15)

    # --- 「履歴に残す件数」と「履歴に残す期間」は変えるとすぐに保存する（無制限を含む）---
    await page.select_option("#set-views-max-count", "500")
    count_saved = wait_until(lambda: api.json("GET", "/api/settings")[1]["viewsMaxCount"] == 500, 15)
    await page.select_option("#set-views-max-days", "")
    days_saved = wait_until(lambda: api.json("GET", "/api/settings")[1]["viewsMaxDays"] is None, 15)
    check("「履歴に残す件数」と「履歴に残す期間」を変えるとすぐに保存する", bool(count_saved) and bool(days_saved))
    await page.select_option("#set-views-max-count", "1000")
    await page.select_option("#set-views-max-days", "7")
    wait_until(
        lambda: (s := api.json("GET", "/api/settings")[1])["viewsMaxCount"] == 1000 and s["viewsMaxDays"] == 7,
        15,
    )

    # --- 「ログ」の 3 つの選択は変えるとすぐに保存する（無制限を含む）---
    await page.select_option("#set-log-level", "warn")
    level_saved = wait_until(lambda: api.json("GET", "/api/log-settings")[1]["level"] == "warn", 15)
    await page.select_option("#set-logs-max-count", "")
    count_saved = wait_until(lambda: api.json("GET", "/api/log-settings")[1]["maxCount"] is None, 15)
    await page.select_option("#set-logs-max-days", "90")
    days_saved = wait_until(lambda: api.json("GET", "/api/log-settings")[1]["maxDays"] == 90, 15)
    check("「ログ」の 3 つの選択を変えるとすぐに保存する", bool(level_saved) and bool(count_saved) and bool(days_saved))
    await page.select_option("#set-log-level", "info")
    await page.select_option("#set-logs-max-count", "10000")
    await page.select_option("#set-logs-max-days", "30")
    wait_until(lambda: api.json("GET", "/api/log-settings")[1] == {"level": "info", "maxCount": 10000, "maxDays": 30}, 15)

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


async def nav_positions_ok(page, base: str, top: bool) -> bool:
    """各画面へ移ったときにタブが `top` なら上端・そうでなければ下端に出るか。"""
    ok = True
    for path in PAGE_PATHS:
        await page.goto(f"{base}{path}")
        ok = ok and (await page.locator(".topnav").is_visible()) is top and (await page.locator(".bottomnav").is_visible()) is not top
    return ok


async def probe_layout(browser, api: Api, base: str) -> None:
    # --- 各画面の HTML のバッジに今の件数が入っている ---
    total = sum(s["unwatchedCount"] for s in subs_of(api).values())
    badge_ok = total > 0
    for path in PAGE_PATHS:
        page_html = api.call("GET", path)[2].decode()
        m = re.search(r'id="nav-count"([^>]*)>(\d+)<', page_html)
        badge_ok = badge_ok and bool(m) and "hidden" not in m.group(1) and int(m.group(2)) == total
    check("未視聴のある状態で各画面の HTML のバッジに件数が入っている", badge_ok, f"({total})")

    ctx = await browser.new_context(viewport={"width": 1280, "height": 900}, locale="ja-JP", color_scheme="light")
    page = await ctx.new_page()
    await page.goto(f"{base}/")
    await page.wait_for_selector(".group")
    top_visible = await page.locator(".topnav").is_visible()
    bottom_hidden = not await page.locator(".bottomnav").is_visible()
    light_bg = await page.evaluate("getComputedStyle(document.body).backgroundColor")
    check("幅 1280px で上端のタブ", top_visible and bottom_hidden)
    head_height = await page.evaluate("document.querySelector('.head-pc').getBoundingClientRect().height")
    await page.evaluate("window.scrollTo(0, 600)")
    scrolled = await page.evaluate("[window.scrollY, document.querySelector('.apphead').getBoundingClientRect().top]")
    check(
        "上端のタブは高さ 48px で、スクロールしても上端のヘッダーが画面の上端",
        head_height == 48 and scrolled[0] > 0 and scrolled[1] == 0,
        f"(height {head_height}, scrollY {scrolled[0]}, top {scrolled[1]})",
    )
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
    nav_ok_pc = await nav_positions_ok(page, base, True)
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
    nav_ok_m = await nav_positions_ok(page, base, False)
    await ctx.close()
    check("各画面へ切り替えたときにタブの位置が変わらない（1280px は上端・400px は下端）", nav_ok_pc and nav_ok_m)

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
            link_vid, link_thumb = await probe_unwatched(page, api, base)
            await probe_subscriptions(page, api, base)
            await probe_subscription_videos(page, api, base)
            await probe_history(page, api, base, link_vid, link_thumb)
            await probe_marked_link(page, api, base)
            await probe_logs(page, api, base)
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
    server = None
    if args.url:
        base = args.url.rstrip("/")
    else:
        server = Server(tmpdir)
        server.start()
        base = server.api.base
    api = WebApi(base)
    try:
        ok = wait_until(lambda: api.call("GET", "/healthz")[0] == 200, 60)
        check("healthz", bool(ok))
        if not ok:
            sys.exit(f"server not up at {base}")
        await run(base, api, tmpdir)
    finally:
        if server is not None:
            server.stop()
        shutil.rmtree(tmpdir, ignore_errors=True)

    finish()


if __name__ == "__main__":
    asyncio.run(main_async())
