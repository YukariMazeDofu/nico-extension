# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""同期サーバーの核を HTTP で確かめる（登録・一覧の取得・視聴済みと履歴・再生位置の記録・ログ・設定・書き出しと取り込み・API）。
一時ディレクトリの DB で `pnpm dev` のサーバーを起動する（`--url` を渡したときは起動せずにその URL を使い、
サーバーのログと DB に触れる確かめ方は skip にする）。サーバーへの通信は環境変数 `HTTPS_PROXY` があってもプロキシを通さない。
usage: uv run --with-requirements scripts/requirements.txt scripts/server_probe.py [--url <URL>]"""
import argparse
import json
import re
import shutil
import sqlite3
import sys
import tempfile
import time
import urllib.request

from server_common import Api, Server, check, finish, wait_until

NVAPI = "https://nvapi.nicovideo.jp"
SUB_KEYS = {
    "type", "id", "name", "includeExisting", "enabled", "intervalSec", "createdAt",
    "fetchedAt", "nextFetchAt", "latestItemAt", "error", "unwatchedCount", "videoCount", "thumbnailUrl", "owner",
}
DEFAULT_LOG_SETTINGS = {"level": "info", "maxCount": 10000, "maxDays": 30}
VIDEO_KEYS = {"id", "title", "duration", "registeredAt", "addedAt", "thumbnailUrl", "watched", "existing"}


def nvapi_data(path: str) -> dict:
    """ニコニコから直接の応答の `data`。プロキシ設定に従う。"""
    req = urllib.request.Request(NVAPI + path, headers={"X-Frontend-Id": "6"})
    opener = urllib.request.build_opener()
    with opener.open(req, timeout=60) as res:
        return json.load(res)["data"]


def nvapi_total(path: str) -> int:
    """ニコニコから直接の件数（`lists.md` の `totalCount` などに相当）。"""
    data = nvapi_data(path)
    if "mylist" in data:
        return int(data["mylist"]["totalItemCount"])
    return int(data["totalCount"])


def sub_get(api: Api, type_: str, id_: str) -> dict:
    status, sub = api.json("GET", f"/api/subscriptions/{type_}/{id_}")
    assert status == 200, (status, sub)
    return sub


def subs_of(api: Api) -> dict:
    status, subs = api.json("GET", "/api/subscriptions")
    assert status == 200
    return {(s["type"], s["id"]): s for s in subs}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--url")
    args = ap.parse_args()

    tmpdir = tempfile.mkdtemp(prefix="server-probe-")
    server = None
    if args.url:
        base = args.url.rstrip("/")
        db = None
    else:
        server = Server(tmpdir, {"MIN_INTERVAL_SEC": "1", "SCHEDULER_TICK_SEC": "1"})
        server.start()
        base = server.api.base
        db = server.db
    api = Api(base)
    try:
        ok = wait_until(lambda: api.call("GET", "/healthz")[0] == 200, 60)
        check("healthz", bool(ok))
        if not ok:
            sys.exit(f"server not up at {base}")

        # --- API の基本的な形 ---
        status, headers = api.call("OPTIONS", "/api/subscriptions")[:2]
        check("OPTIONS に CORS ヘッダーがない", "access-control-allow-origin" not in headers, f"(status {status})")

        views_before = api.json("GET", "/api/views")[1]
        status, _, _ = api.call("POST", "/api/views", raw=b"not json", ctype="text/plain")
        views_after = api.json("GET", "/api/views")[1]
        check("text/plain の POST は 415 で履歴が増えない", status == 415 and len(views_after) == len(views_before))

        s1 = api.call("PUT", "/api/subscriptions/foo/1", body={})[0]
        s2 = api.call("PUT", "/api/subscriptions/series/abc", body={})[0]
        s3 = api.json("PUT", "/api/subscriptions/mylist/5", body={"intervalSec": "x"})[0]
        check("誤った種類・ID・ボディは 400", s1 == 400 and s2 == 400 and s3 == 400, f"({s1} {s2} {s3})")
        s4 = api.call("GET", "/api/subscriptions/user/99999999")[0]
        check("未登録の取得は 404", s4 == 404)

        # --- 登録 ---
        series_total = nvapi_total("/v2/series/153335?page=1&pageSize=100")
        user_total = nvapi_total("/v3/users/29/videos?sortKey=registeredAt&sortOrder=desc&page=1&pageSize=100")
        status, series = api.json("PUT", "/api/subscriptions/series/153335", body={})
        shape = status == 200 and set(series) == SUB_KEYS
        defaults = series["includeExisting"] is True and series["enabled"] is True and series["intervalSec"] is None
        check(
            "シリーズ登録と動画の件数",
            shape and defaults and series["videoCount"] == series_total and series["videoCount"] > 0 and series["fetchedAt"],
            f"(videoCount {series['videoCount']} / totalCount {series_total})",
        )
        detail = nvapi_data("/v2/series/153335?page=1&pageSize=1")["detail"]
        check(
            "シリーズの一覧のサムネイルと投稿者",
            series["thumbnailUrl"] == detail["thumbnailUrl"]
            and series["owner"] == {"id": "73", "name": "TaQ", "iconUrl": detail["owner"]["user"]["icons"]["small"]},
            f"({series['thumbnailUrl']} {series['owner']})",
        )
        status, user = api.json("PUT", "/api/subscriptions/user/29")
        check(
            "ユーザーの一覧のサムネイルと投稿者",
            user["thumbnailUrl"] is None and user["owner"] == {"id": "29", "name": "29", "iconUrl": None},
            f"({user['thumbnailUrl']} {user['owner']})",
        )
        check(
            "ユーザーの未視聴は 0 件",
            status == 200 and user["videoCount"] == user_total and user["unwatchedCount"] == 0 and user["includeExisting"] is False,
            f"(videoCount {user['videoCount']} / totalCount {user_total})",
        )
        api.json("PATCH", "/api/subscriptions/user/29", body={"includeExisting": True})
        user = sub_get(api, "user", "29")
        check(
            "「登録前の動画も出す」をオンにすると未視聴が全件",
            user["unwatchedCount"] == user["videoCount"] and user["videoCount"] > 0,
            f"({user['unwatchedCount']}/{user['videoCount']})",
        )
        created_at = series["createdAt"]
        api.json("PUT", "/api/subscriptions/series/153335", body={"enabled": False})
        all_subs = subs_of(api)
        series = sub_get(api, "series", "153335")
        check(
            "2 回登録しても 1 つで変わらない",
            len(all_subs) == 2 and series["createdAt"] == created_at and series["enabled"] is True,
        )

        # --- 視聴済みと履歴 ---
        videos = api.json("GET", "/api/subscriptions/series/153335/videos")[1]
        v0, v1, v2 = (videos[0]["id"], videos[1]["id"], videos[2]["id"])
        api.json("DELETE", f"/api/watched/{v0}")
        before = sub_get(api, "series", "153335")["unwatchedCount"]
        status, _ = api.json(
            "POST", "/api/views",
            body=[{"videoId": v0, "title": "プローブ", "at": int(time.time() * 1000) - 300_000, "source": "webui"}],
        )
        after = sub_get(api, "series", "153335")
        check(
            "履歴で視聴済みになり未視聴から消える",
            status == 204 and after["unwatchedCount"] == before - 1,
            f"({before} -> {after['unwatchedCount']})",
        )
        api.json("DELETE", f"/api/watched/{v0}")
        back = sub_get(api, "series", "153335")["unwatchedCount"]
        check("視聴済みを外すと未視聴に戻る", back == before)
        before = back
        api.json("POST", "/api/watched", body={"videoIds": [v0, v1, v2]})
        after = sub_get(api, "series", "153335")
        flagged = [v for v in api.json("GET", "/api/subscriptions/series/153335/videos")[1] if v["id"] in (v0, v1, v2)]
        check(
            "まとめて視聴済みにした動画が未視聴から消える",
            after["unwatchedCount"] == before - 3 and all(v["watched"] for v in flagged),
            f"({before} -> {after['unwatchedCount']})",
        )
        status, _ = api.json("DELETE", "/api/watched", body={"videoIds": [v0, v1, v2]})
        restored = sub_get(api, "series", "153335")
        unflagged = [v for v in api.json("GET", "/api/subscriptions/series/153335/videos")[1] if v["id"] in (v0, v1, v2)]
        bad = api.json("DELETE", "/api/watched", body={"videoIds": ["x/y"]})[0]
        check(
            "まとめて外すとすべて未視聴に戻る",
            status == 204 and restored["unwatchedCount"] == before and not any(v["watched"] for v in unflagged) and bad == 400,
            f"({after['unwatchedCount']} -> {restored['unwatchedCount']})",
        )
        api.json("POST", "/api/watched", body={"videoIds": [v0, v1, v2]})
        base_at = int(time.time() * 1000)
        api.json(
            "POST", "/api/views",
            body=[
                {"videoId": v1, "title": "T1", "at": base_at - 200_000, "source": "extension"},
                {"videoId": v2, "title": "T2", "at": base_at - 100_000, "source": "webui"},
                {"videoId": v0, "title": "T0", "at": base_at - 50_000, "source": "extension"},
                {"videoId": v2, "title": "T2", "thumbnailUrl": "https://example.invalid/t.jpg", "at": base_at - 20_000, "source": "extension"},
            ],
        )
        views = api.json("GET", "/api/views")[1]
        thumbs = {v["id"]: v["thumbnailUrl"] for v in videos}
        given = next(v for v in views if v["at"] == base_at - 20_000)
        omitted = next(v for v in views if v["at"] == base_at - 50_000)
        check(
            "履歴のサムネイル（付けた値・一覧の動画の値）",
            given["thumbnailUrl"] == "https://example.invalid/t.jpg" and omitted["thumbnailUrl"] == thumbs[v0] and bool(thumbs[v0]),
            f"({given['thumbnailUrl']} {omitted['thumbnailUrl']})",
        )
        check("履歴が新しい順に返る", all(a["at"] >= b["at"] for a, b in zip(views, views[1:])))
        page = api.json("GET", f"/api/views?limit=2&before={base_at - 150000}")[1]
        check(
            "履歴の before・limit",
            len(page) == 2 and all(v["at"] < base_at - 150_000 for v in page) and page[0]["at"] == base_at - 200_000,
        )
        api.json("POST", "/api/views", body=[{"videoId": v1, "title": "T1", "at": base_at - 200_000, "source": "extension"}])
        dupes = [v for v in api.json("GET", "/api/views")[1] if v["videoId"] == v1 and v["at"] == base_at - 200_000]
        check("同じ videoId と at の履歴を重ねない", len(dupes) == 1)

        # 既定の「履歴に残す期間」は 1 週間
        api.json("DELETE", "/api/watched", body={"videoIds": [v0]})
        before = sub_get(api, "series", "153335")["unwatchedCount"]
        old_at = int(time.time() * 1000) - 8 * 86_400_000
        status, _ = api.json(
            "POST", "/api/views",
            body=[{"videoId": v0, "title": "8 日前", "at": old_at, "source": "webui"}],
        )
        after_views = api.json("GET", "/api/views")[1]
        after = sub_get(api, "series", "153335")
        check(
            "8 日前の履歴は残らずその動画は視聴済みになる",
            status == 204 and not any(v["at"] == old_at for v in after_views) and after["unwatchedCount"] == before - 1,
            f"({before} -> {after['unwatchedCount']})",
        )
        if db is not None:
            conn = sqlite3.connect(db, timeout=15)
            conn.execute(
                "INSERT INTO views (account_id, video_id, at, title, source) VALUES ('default', '__probe_tick__', ?, 'tick', 'webui')",
                (int(time.time() * 1000) - 8 * 86_400_000,),
            )
            conn.commit()
            conn.close()
            ticked = wait_until(lambda: "__probe_tick__" not in {v["videoId"] for v in api.json("GET", "/api/views?limit=1000")[1]}, 15)
            check("scheduler の tick ごとに古い履歴が消える", bool(ticked))
        else:
            check("scheduler の tick ごとに古い履歴が消える", True, "(skip: --url)")

        # 「履歴に残す件数」を 100 にして 101 件送ると最も古い 1 件が消える
        status, _ = api.json("PATCH", "/api/settings", body={"viewsMaxCount": 100})
        base_count = int(time.time() * 1000)
        api.json(
            "POST", "/api/views",
            body=[{"videoId": v0, "title": f"C{i}", "at": base_count + i, "source": "webui"} for i in range(101)],
        )
        pruned = api.json("GET", "/api/views?limit=1000")[1]
        check(
            "「履歴に残す件数」100 に 101 件送ると最も古い 1 件が消える",
            status == 200 and len(pruned) == 100 and not any(v["at"] == base_count for v in pruned)
            and all(v["videoId"] == v0 and v["at"] > base_count for v in pruned),
            f"({len(pruned)} 件)",
        )
        status, _ = api.json("PATCH", "/api/settings", body={"viewsMaxCount": 1000})
        check("「履歴に残す件数」を 1,000 に戻せる", status == 200)

        # --- 再生位置の記録 ---
        bad = [
            api.json("PUT", "/api/positions/probe_video", body={"sec": -1})[0],
            api.json("PUT", "/api/positions/probe_video", body={"sec": 1.5})[0],
            api.json("PUT", "/api/positions/probe_video", body={"sec": "x"})[0],
            api.json("PUT", "/api/positions/probe_video", body={})[0],
            api.json("PUT", "/api/positions/x-y", body={"sec": 10})[0],
        ]
        check("再生位置の誤った動画 ID と sec は 400", bad == [400] * 5, f"({bad})")
        status, _ = api.json("PUT", f"/api/positions/{v0}", body={"sec": 10, "at": 1})
        first = api.json("GET", f"/api/positions/{v0}")[1]
        status, _ = api.json("PUT", f"/api/positions/{v0}", body={"sec": 20})
        rewrote = api.json("GET", f"/api/positions/{v0}")[1]
        check(
            "書いた位置が GET で返り、書き直すと新しい位置になる（at はサーバーの時刻）",
            status == 204 and set(first) == {"videoId", "sec", "at"} and first["videoId"] == v0
            and first["sec"] == 10 and isinstance(first["at"], int) and first["at"] > 1_000_000_000_000
            and rewrote["sec"] == 20,
            f"({first} -> {rewrote})",
        )
        del1 = api.json("DELETE", f"/api/positions/{v0}")[0]
        del2 = api.json("DELETE", f"/api/positions/{v0}")[0]
        check(
            "消すと GET は 404（記録がなくても DELETE は 204）",
            del1 == 204 and del2 == 204 and api.json("GET", f"/api/positions/{v0}")[0] == 404,
        )
        status, count_body = api.json("GET", "/api/positions")
        check("GET /api/positions は件数", status == 200 and count_body == {"count": 0}, f"({count_body})")

        api.json("PUT", "/api/positions/probe_position_000", body={"sec": 1})
        time.sleep(0.05)
        for i in range(1, 1001):
            api.call("PUT", f"/api/positions/probe_position_{i:03d}", body={"sec": 1})
        status, count_body = api.json("GET", "/api/positions")
        oldest = api.json("GET", "/api/positions/probe_position_000")[0]
        check(
            "1,001 件を書くと 1,000 件になり、最も古い記録が消える",
            status == 200 and count_body["count"] == 1000 and oldest == 404,
            f"({count_body['count']} 件)",
        )
        status, _ = api.json("DELETE", "/api/positions")
        count_body = api.json("GET", "/api/positions")[1]
        check("DELETE /api/positions で件数が 0", status == 204 and count_body == {"count": 0}, f"({count_body})")

        for video_id, sec in ((v0, 60), (v1, 90), (v2, 180)):
            api.json("PUT", f"/api/positions/{video_id}", body={"sec": sec})
        watched_now = len(api.json("GET", "/api/subscriptions/series/153335/videos?state=watched")[1])
        views_now = len(api.json("GET", "/api/views?limit=1000")[1])
        unw_now = sub_get(api, "series", "153335")["unwatchedCount"]
        api.json("PUT", f"/api/positions/{v0}", body={"sec": 30})
        check(
            "位置を書いても視聴済みと履歴が変わらない",
            len(api.json("GET", "/api/subscriptions/series/153335/videos?state=watched")[1]) == watched_now
            and len(api.json("GET", "/api/views?limit=1000")[1]) == views_now
            and sub_get(api, "series", "153335")["unwatchedCount"] == unw_now
            and api.json("GET", "/api/positions")[1] == {"count": 3},
        )

        # --- 一覧の取得 ---
        series = api.json("PATCH", "/api/subscriptions/series/153335", body={"intervalSec": 5})[1]
        bad0 = api.json("PATCH", "/api/subscriptions/series/153335", body={"intervalSec": 0})[0]
        bad1 = api.json("PATCH", "/api/subscriptions/series/153335", body={"intervalSec": "x"})[0]
        check(
            "取得の間隔 5 秒（許されない値は 400）",
            series["nextFetchAt"] - series["fetchedAt"] == 5000 and bad0 == 400 and bad1 == 400,
        )
        fetched0 = series["fetchedAt"]
        start = time.monotonic()
        refetched = wait_until(lambda: sub_get(api, "series", "153335")["fetchedAt"] > fetched0, 25)
        elapsed = time.monotonic() - start
        check("5 秒ほどで取得し直される", bool(refetched) and 3 <= elapsed <= 25, f"(elapsed {elapsed:.1f}s)")

        api.json("PATCH", "/api/subscriptions/series/153335", body={"enabled": False})
        series = sub_get(api, "series", "153335")
        time.sleep(2)
        fetched0 = sub_get(api, "series", "153335")["fetchedAt"]
        time.sleep(7)
        after = sub_get(api, "series", "153335")
        check("新着チェックをオフにすると取得されない", series["nextFetchAt"] is None and after["fetchedAt"] == fetched0)

        user_fetched0 = sub_get(api, "user", "29")["fetchedAt"]
        status, _ = api.json("POST", "/api/refresh")
        refreshed = wait_until(lambda: sub_get(api, "user", "29")["fetchedAt"] > user_fetched0, 25)
        series_after = sub_get(api, "series", "153335")
        check(
            "「すべて今すぐ取得」はオンの登録だけ",
            status == 202 and bool(refreshed) and series_after["fetchedAt"] == fetched0,
        )
        api.json("PATCH", "/api/subscriptions/series/153335", body={"enabled": True})

        if args.url:
            check("リクエストどうしが 1 秒以上空く", True, "(skip: --url)")
        else:
            stamps = [int(m) for m in re.findall(rb"nico_request (\d+)", open(server.log_path, "rb").read())]
            gaps = [b - a for a, b in zip(stamps, stamps[1:])]
            check("リクエストどうしが 1 秒以上空く", len(stamps) > 5 and min(gaps) >= 1000, f"(n={len(stamps)} min gap {min(gaps) if gaps else '-'}ms)")
        mylist_total = nvapi_total("/v2/mylists/2973737?page=1&pageSize=100")
        status, mylist = api.json("PUT", "/api/subscriptions/mylist/2973737")
        check(
            "マイリストの登録と件数一致",
            status == 200 and mylist["videoCount"] == mylist_total and mylist["videoCount"] > 0,
            f"(videoCount {mylist['videoCount']} / totalItemCount {mylist_total})",
        )
        nv_mylist = nvapi_data("/v2/mylists/2973737?page=1&pageSize=1")["mylist"]
        nv_owner = nv_mylist["owner"]
        check(
            "マイリストの一覧のサムネイルと投稿者",
            mylist["thumbnailUrl"] == nv_mylist["items"][0]["video"]["thumbnail"]["listingUrl"]
            and mylist["owner"] == {"id": nv_owner["id"], "name": nv_owner["name"], "iconUrl": nv_owner["iconUrl"]},
            f"({mylist['thumbnailUrl']} {mylist['owner']})",
        )
        if db is not None:
            conn = sqlite3.connect(db, timeout=15)
            now_ms = int(time.time() * 1000)
            conn.execute(
                "INSERT OR REPLACE INTO videos (id, title, duration, registered_at, thumbnail_url, updated_at) VALUES ('__probe_fake__', 'fake', 1, ?, '', ?)",
                (now_ms, now_ms),
            )
            conn.execute(
                "INSERT OR REPLACE INTO list_items (type, list_id, video_id, position, added_at, first_seen_at) VALUES ('mylist', '2973737', '__probe_fake__', -1, NULL, ?)",
                (now_ms,),
            )
            conn.commit()
            conn.close()
            status, _ = api.json("POST", "/api/subscriptions/mylist/2973737/refresh")
            ids = [v["id"] for v in api.json("GET", "/api/subscriptions/mylist/2973737/videos")[1]]
            check(
                "一覧にない動画が取得し直すと消える",
                status == 200 and "__probe_fake__" not in ids and len(ids) == mylist_total,
                f"(count {len(ids)})",
            )
        else:
            check("一覧にない動画が取得し直すと消える", True, "(skip: --url)")

        status, err = api.json("PUT", "/api/subscriptions/series/1")
        stored = sub_get(api, "series", "1")
        check(
            "存在しない ID の登録は 502",
            status == 502 and err == {"status": 404, "code": "NOT_FOUND"},
            f"({status} {err})",
        )
        check(
            "失敗の内容（404 NOT_FOUND）が残る",
            stored["error"] is not None and stored["error"]["status"] == 404 and stored["error"]["code"] == "NOT_FOUND",
        )

        # --- ログ ---
        def logs(query: str = "") -> list:
            status, entries = api.json("GET", f"/api/logs?limit=1000{query}")
            assert status == 200, status
            return entries

        def has_log(entries: list, level: str, prefix: str) -> bool:
            return any(e["level"] == level and e["message"].startswith(prefix) for e in entries)

        log_settings = api.json("GET", "/api/log-settings")[1]
        check("ログの設定の既定", log_settings == DEFAULT_LOG_SETTINGS, f"({log_settings})")
        entries = logs()
        check(
            "LogEntry の形と新しい順",
            bool(entries) and all(set(e) == {"id", "at", "level", "message"} for e in entries)
            and all(a["id"] > b["id"] for a, b in zip(entries, entries[1:])),
        )
        check(
            "シリーズの登録で info の登録と取得の成功が入る",
            has_log(entries, "info", "登録 series/153335") and has_log(entries, "info", "取得 series/153335"),
        )
        check("シリーズ 1 の登録で warn の取得の失敗が入る", has_log(entries, "warn", "取得の失敗 series/1 HTTP 404 NOT_FOUND"))
        warn_only = logs("&level=warn")
        check("level=warn で warn 以上だけ", bool(warn_only) and all(e["level"] in ("warn", "error") for e in warn_only))
        newest = entries[0]["id"]
        older = entries[-1]["id"]
        check(
            "after・before でその id より後・前だけ",
            all(e["id"] > older for e in logs(f"&after={older}")) and logs(f"&before={newest}&limit=1")[0]["id"] < newest,
        )

        status, changed = api.json("PATCH", "/api/log-settings", body={"level": "debug"})
        api.json("GET", "/api/settings")
        check(
            "記録するレベルを debug にすると API の通信が入る",
            status == 200 and changed["level"] == "debug" and has_log(logs(f"&after={newest}"), "debug", "GET /api/settings 200 "),
        )
        api.json("PATCH", "/api/log-settings", body={"level": "warn"})
        newest = logs()[0]["id"]
        api.json("PUT", "/api/subscriptions/user/73")
        api.json("DELETE", "/api/subscriptions/user/73")
        later = logs(f"&after={newest}")
        check("warn にするとその後の登録で info が入らない", not any(e["level"] in ("debug", "info") for e in later), f"({later[:3]})")

        bad = [
            api.json("PATCH", "/api/log-settings", body={"level": "trace"})[0],
            api.json("PATCH", "/api/log-settings", body={"maxCount": 2000})[0],
            api.json("PATCH", "/api/log-settings", body={"maxDays": 2})[0],
            api.json("GET", "/api/logs?level=trace")[0],
            api.json("GET", "/api/logs?limit=0")[0],
            api.json("GET", "/api/logs?before=x")[0],
        ]
        check("ログの許されない値は 400", bad == [400] * 6, f"({bad})")

        api.json("PATCH", "/api/log-settings", body={"level": "debug", "maxCount": 1000})
        for _ in range(1100):
            api.call("GET", "/api/settings")
        api.json("PATCH", "/api/log-settings", body={"level": "warn"})
        kept = logs()
        ids = [e["id"] for e in kept]
        check(
            "「ログに残す件数」1,000 を超えると古いものから消えて 1,000 件",
            len(kept) == 1000 and ids == list(range(ids[0], ids[0] - 1000, -1)) and logs(f"&before={ids[-1]}") == [],
            f"({len(kept)} 件)",
        )
        if db is not None:
            conn = sqlite3.connect(db, timeout=15)
            conn.execute(
                "INSERT INTO logs (at, level, message) VALUES (?, 1, '__probe_old__')",
                (int(time.time() * 1000) - 31 * 86_400_000,),
            )
            conn.commit()
            conn.close()
            planted = any(e["message"] == "__probe_old__" for e in logs("&limit=1"))
            api.json("PATCH", "/api/log-settings", body={"maxCount": 10000})
            check("31 日前のログはログの設定を変えると消える", planted and not any(e["message"] == "__probe_old__" for e in logs()))
        else:
            check("31 日前のログはログの設定を変えると消える", True, "(skip: --url)")
        status, restored = api.json("PATCH", "/api/log-settings", body=DEFAULT_LOG_SETTINGS)
        check("ログの設定を既定に戻せる", status == 200 and restored == DEFAULT_LOG_SETTINGS)

        # --- 設定 ---
        settings = api.json("GET", "/api/settings")[1]
        bad = api.json("PATCH", "/api/settings", body={"defaultIntervalSec": 7})[0]
        bad_count = api.json("PATCH", "/api/settings", body={"viewsMaxCount": 200})[0]
        bad_days = api.json("PATCH", "/api/settings", body={"viewsMaxDays": 2})[0]
        check(
            "設定の既定値と 400",
            settings == {"defaultIntervalSec": 3600, "staleDays": 180, "viewsMaxCount": 1000, "viewsMaxDays": 7}
            and bad == 400 and bad_count == 400 and bad_days == 400,
            f"({settings} / {bad} {bad_count} {bad_days})",
        )
        status, unlimited = api.json("PATCH", "/api/settings", body={"viewsMaxCount": None, "viewsMaxDays": None})
        check(
            "「履歴に残す件数」と「期間」は無制限を受け付ける",
            status == 200 and unlimited["viewsMaxCount"] is None and unlimited["viewsMaxDays"] is None,
        )
        api.json("PATCH", "/api/settings", body={"viewsMaxCount": 1000, "viewsMaxDays": 7})
        mylist = sub_get(api, "mylist", "2973737")
        before_diff = mylist["nextFetchAt"] - mylist["fetchedAt"]
        status, new_settings = api.json("PATCH", "/api/settings", body={"defaultIntervalSec": 10800})
        mylist = sub_get(api, "mylist", "2973737")
        after_diff = mylist["nextFetchAt"] - mylist["fetchedAt"]
        check(
            "「既定」の登録の次の取得日時が変わる",
            status == 200 and before_diff == 3600000 and after_diff == 10800000,
            f"({before_diff} -> {after_diff})",
        )
        series_fixed = wait_until(
            lambda: (
                s := sub_get(api, "series", "153335")
            )["intervalSec"] == 5 and s["nextFetchAt"] - s["fetchedAt"] == 5000,
            12,
        )
        check("間隔を決めた登録は変わらない", bool(series_fixed))

        # 失敗のあとの取得の時機は、fetched_at と error_at の遅いほうを基準にする
        if db is not None:
            error_at = int(time.time() * 1000)
            conn = sqlite3.connect(db, timeout=15)
            conn.execute(
                "UPDATE lists SET fetched_at = ?, error_at = ?, error_status = 500, error_code = 'PROBE' WHERE type = 'mylist' AND id = '2973737'",
                (error_at - 86_400_000, error_at),
            )
            conn.commit()
            conn.close()
            api.json("PATCH", "/api/settings", body={"defaultIntervalSec": 21600})
            marked = sub_get(api, "mylist", "2973737")
            check(
                "失敗のあとの取得は error_at 基準",
                marked["nextFetchAt"] == error_at + 21600000 and marked["fetchedAt"] == error_at - 86_400_000,
            )
        else:
            check("失敗のあとの取得は error_at 基準", True, "(skip: --url)")
        api.json("PATCH", "/api/subscriptions/series/153335", body={"intervalSec": None})

        # --- 書き出しと取り込み ---
        before_counts = {k: s["videoCount"] for k, s in subs_of(api).items()}
        settings_before = api.json("GET", "/api/settings")[1]
        status, headers, body = api.call("GET", "/api/export")
        exported = json.loads(body)
        disposition = headers.get("content-disposition", "")
        filename_ok = re.fullmatch(r'nico-list-\d{8}-\d{6}\.json', disposition.split('filename="')[-1].rstrip('";')) is not None
        check(
            "書き出しの形・ファイル名・ダウンロード指示",
            status == 200 and filename_ok and exported["format"] == "nico-list" and exported["version"] == 1
            and exported["settings"] == settings_before and len(exported["subscriptions"]) == 4
            and len(exported["positions"]) == 3,
        )
        api.json("DELETE", "/api/data")
        empty_subs = api.json("GET", "/api/subscriptions")[1]
        empty_views = api.json("GET", "/api/views")[1]
        empty_settings = api.json("GET", "/api/settings")[1]
        check(
            "すべて消すと空で設定は既定",
            empty_subs == [] and empty_views == []
            and empty_settings == {"defaultIntervalSec": 3600, "staleDays": 180, "viewsMaxCount": 1000, "viewsMaxDays": 7}
            and api.json("GET", "/api/unwatched")[1] == []
            and api.json("GET", "/api/positions")[1] == {"count": 0},
        )
        check(
            "すべて消してもログは残り、書き出しにログを含めない",
            has_log(logs(), "info", "すべて消す") and not any("log" in k.lower() for k in exported),
        )
        status, counts = api.json("POST", "/api/import", body=exported)
        check(
            "取り込みの件数",
            status == 200 and counts["subscriptions"] == len(exported["subscriptions"])
            and counts["watched"] == len(exported["watched"]) and counts["views"] == len(exported["views"])
            and counts["positions"] == len(exported["positions"]),
            f"({counts})",
        )
        imported_subs = {(s["type"], s["id"]): s for s in api.json("GET", "/api/subscriptions")[1]}
        fields_ok = all(
            (s["includeExisting"], s["enabled"], s["intervalSec"], s["createdAt"])
            == (e["includeExisting"], e["enabled"], e["intervalSec"], e["createdAt"])
            for s, e in ((imported_subs[(e["type"], e["id"])], e) for e in exported["subscriptions"])
        )
        views_now = sorted(json.dumps(v, sort_keys=True) for v in api.json("GET", "/api/views?limit=1000")[1])
        check(
            "取り込み後に設定・登録・履歴が一致",
            api.json("GET", "/api/settings")[1] == exported["settings"] and fields_ok
            and views_now == sorted(json.dumps(v, sort_keys=True) for v in exported["views"]),
        )
        positions_ok = api.json("GET", "/api/positions")[1] == {"count": len(exported["positions"])} and all(
            api.json("GET", f"/api/positions/{p['videoId']}")[1] == p for p in exported["positions"]
        )
        check("取り込み後に再生位置の記録が一致", positions_ok, f"({exported['positions']})")
        def all_fetched():
            subs = subs_of(api)
            return all(
                subs[(t, i)]["videoCount"] == before_counts[(t, i)] and subs[(t, i)]["videoCount"] > 0
                for (t, i) in before_counts
                if (t, i) != ("series", "1")
            )

        fetched_ok = bool(wait_until(all_fetched, 120))
        watched_ok = len(exported["watched"]) == len(api.json("GET", "/api/subscriptions/series/153335/videos?state=watched")[1])
        check("取り込みのあとの取得で一覧の動画と視聴済み状態が戻る", fetched_ok and watched_ok)
        status, again = api.json("POST", "/api/import", body=exported)
        counts_after = (
            len(api.json("GET", "/api/subscriptions")[1]),
            len(api.json("GET", "/api/views?limit=1000")[1]),
        )
        check(
            "同じファイルを 2 回取り込んでも件数が変わらない",
            status == 200 and again == {"subscriptions": 0, "watched": 0, "views": 0, "positions": 0}
            and counts_after == (len(exported["subscriptions"]), len(exported["views"])),
            f"({again})",
        )
        broken = dict(exported, version=2)
        status, _ = api.json("POST", "/api/import", body=broken)
        counts_after2 = (
            len(api.json("GET", "/api/subscriptions")[1]),
            len(api.json("GET", "/api/views?limit=1000")[1]),
        )
        check(
            "version 2 のファイルは 400 でデータが変わらない",
            status == 400 and counts_after2 == counts_after,
        )
        legacy = dict(exported, views=[{"videoId": "sm9", "title": "旧形式", "at": 1, "source": "webui"}])
        status, counts = api.json("POST", "/api/import", body=legacy)
        check("履歴に thumbnailUrl のないファイルを取り込める", status == 200 and counts["views"] == 1, f"({status} {counts})")

        settings_now = api.json("GET", "/api/settings")[1]
        no_views_keys = dict(exported, settings={k: v for k, v in exported["settings"].items() if k not in ("viewsMaxCount", "viewsMaxDays")})
        status, counts = api.json("POST", "/api/import", body=no_views_keys)
        check(
            "settings に viewsMaxCount・viewsMaxDays のないファイルを取り込み、その 2 つは今のまま",
            status == 200 and api.json("GET", "/api/settings")[1] == settings_now,
            f"({status} {counts})",
        )

        p0 = exported["positions"][0]
        older = dict(exported, positions=[{**p0, "sec": 1, "at": p0["at"] - 86_400_000}])
        status, counts = api.json("POST", "/api/import", body=older)
        check(
            "今より古い再生位置の記録を取り込んでも今の値が残る",
            status == 200 and counts["positions"] == 0
            and api.json("GET", f"/api/positions/{p0['videoId']}")[1] == p0,
            f"({status} {counts})",
        )
        no_positions = {k: v for k, v in exported.items() if k != "positions"}
        status, counts = api.json("POST", "/api/import", body=no_positions)
        check("positions のないファイルを取り込める", status == 200 and counts["positions"] == 0, f"({status} {counts})")

        # --- 一覧の API の形 ---
        groups = api.json("GET", "/api/unwatched?order=old")[1]
        shape_ok = bool(groups) and all(set(g) == {"subscription", "videos"} and set(g["subscription"]) == SUB_KEYS for g in groups)
        for g in groups:
            regs = [v["registeredAt"] for v in g["videos"]]
            shape_ok = shape_ok and all(a <= b for a, b in zip(regs, regs[1:]))
        groups_new = api.json("GET", "/api/unwatched?order=new")[1]
        for g in groups_new:
            regs = [v["registeredAt"] for v in g["videos"]]
            shape_ok = shape_ok and all(a >= b for a, b in zip(regs, regs[1:]))
        check("unwatched の形と並び順", shape_ok, f"(groups {len(groups)})")
        series_videos = api.json("GET", "/api/subscriptions/series/153335/videos")[1]
        watched_videos = api.json("GET", "/api/subscriptions/series/153335/videos?state=watched")[1]
        unwatched_videos = api.json("GET", "/api/subscriptions/series/153335/videos?state=unwatched")[1]
        mylist_videos = api.json("GET", "/api/subscriptions/mylist/2973737/videos")[1]
        shape_ok = all(set(v) == VIDEO_KEYS for v in series_videos)
        shape_ok = shape_ok and len(watched_videos) == 3 and all(v["watched"] for v in watched_videos)
        shape_ok = shape_ok and not any(v["watched"] for v in unwatched_videos)
        shape_ok = shape_ok and len(watched_videos) + len(unwatched_videos) == len(series_videos)
        shape_ok = shape_ok and all(v["addedAt"] is not None for v in mylist_videos) and all(v["addedAt"] is None for v in series_videos)
        status_bad = api.json("GET", "/api/subscriptions/mylist/2973737/videos?state=bogus")[0]
        check("videos の state フィルター・Video の形・400", shape_ok and status_bad == 400)

        # --- まとめての操作 ---
        api.json("POST", "/api/subscriptions/batch", body={"action": "disable", "targets": [{"type": "series", "id": "153335"}, {"type": "mylist", "id": "2973737"}]})
        subs = subs_of(api)
        check(
            "まとめて新着チェックをオフ",
            subs[("series", "153335")]["enabled"] is False and subs[("mylist", "2973737")]["enabled"] is False,
        )
        watched_count = None
        if db is not None:
            conn = sqlite3.connect(db, timeout=15)
            watched_count = conn.execute("SELECT COUNT(*) FROM watched").fetchone()[0]
            conn.close()
        api.json("POST", "/api/subscriptions/batch", body={"action": "delete", "targets": [{"type": "series", "id": "153335"}, {"type": "mylist", "id": "2973737"}]})
        subs = subs_of(api)
        gone = ("series", "153335") not in subs and ("mylist", "2973737") not in subs
        if db is not None:
            conn = sqlite3.connect(db, timeout=15)
            lists_left = conn.execute("SELECT COUNT(*) FROM lists WHERE (type, id) IN (('series', '153335'), ('mylist', '2973737'))").fetchone()[0]
            items_left = conn.execute("SELECT COUNT(*) FROM list_items WHERE (type, list_id) IN (('series', '153335'), ('mylist', '2973737'))").fetchone()[0]
            watched_after = conn.execute("SELECT COUNT(*) FROM watched").fetchone()[0]
            conn.close()
            check(
                "まとめて登録解除で一覧の動画も消え、視聴済みが残る",
                gone and lists_left == 0 and items_left == 0 and watched_after == watched_count,
            )
        else:
            check("まとめて登録解除で一覧の動画も消え、視聴済みが残る", gone, "(DB は skip: --url)")

        # --- 後始末 ---
        status, _ = api.json("DELETE", "/api/data")
        empty_ok = api.json("GET", "/api/subscriptions")[1] == [] and api.json("GET", "/api/views")[1] == []
        check("最終のすべて消す", status == 204 and empty_ok)
    finally:
        if server is not None:
            server.stop()
        shutil.rmtree(tmpdir, ignore_errors=True)

    finish()


if __name__ == "__main__":
    main()
