# 一覧

マイリスト・シリーズ・ユーザーの投稿動画の一覧のページと API。[同期サーバー](../server/behavior.md#一覧の取得)が API を呼び、拡張の[登録ボタン](../extension/behavior.md#登録ボタン)がページの URL を読む。

## ページ

| 一覧 | URL | 別の形 |
| --- | --- | --- |
| マイリスト | `https://www.nicovideo.jp/user/{ユーザー ID}/mylist/{マイリスト ID}` | `/mylist/{マイリスト ID}` は 301 でこの形に移る |
| シリーズ | `https://www.nicovideo.jp/user/{ユーザー ID}/series/{シリーズ ID}` | `/series/{シリーズ ID}` は 301 でこの形に移る |
| ユーザーの投稿動画 | `https://www.nicovideo.jp/user/{ユーザー ID}/video` | `/user/{ユーザー ID}` はユーザーのトップ |

ID はどれも数字。ユーザーのページのタブ（投稿動画・マイリスト・シリーズ）は、ページ内の遷移で切り替わる。

- **確認**: 2026-12-03、`curl` で `/series/22154`・`/mylist/2973737` が 301、`/user/2/series/22154`・`/user/2/mylist/2973737`・`/user/2/video` が 200。
- **コード**: `lib/sync/target.ts`。
- **確かめ方**: `subscribe_probe.py` で各ページに登録ボタンが出ること。
- **壊れたとき**: 一覧のページに登録ボタンが出ない。

## API

どれも `GET`、`X-Frontend-Id: 6` を付ける。公開の一覧は Cookie なしで取れる。

| 一覧 | 通信 | 動画の並び | 動画 |
| --- | --- | --- | --- |
| マイリスト | `nvapi /v2/mylists/{マイリスト ID}?page={n}&pageSize=100` | マイリストの既定の並び（`data.mylist.defaultSortKey`・`defaultSortOrder`） | `data.mylist.items[].video` |
| シリーズ | `nvapi /v2/series/{シリーズ ID}?page={n}&pageSize=100` | シリーズの順 | `data.items[].video` |
| ユーザーの投稿動画 | `nvapi /v3/users/{ユーザー ID}/videos?sortKey=registeredAt&sortOrder=desc&page={n}&pageSize=100` | 投稿日時の新しい順 | `data.items[].essential` |

- ページは 1 から数える。件数はマイリストが `data.mylist.totalItemCount`（続きの有無は `hasNext`）、シリーズとユーザーの投稿動画が `data.totalCount`。範囲の外のページは `items` が空。
- ユーザーの投稿動画の `pageSize` は 100 まで（101 で 400 `INVALID_PARAMETER`）。
- 存在しない一覧は 404 `NOT_FOUND`。
- 動画の形は 3 つとも同じ。拡張と同期サーバーが使うのは `id`（動画 ID）・`title`・`duration`（秒）・`registeredAt`（投稿日時、ISO 8601）・`thumbnail.listingUrl`。
- マイリストの項目の `addedAt` はマイリストに入れた日時。
- 一覧の名前は、マイリストが `data.mylist.name`、シリーズが `data.detail.title`。ユーザーの名前は `nvapi /v1/users/{ユーザー ID}` の `data.user.nickname`。非公開のユーザー（投稿動画の `owner.visibility` が `hidden`）は 404 `NOT_FOUND` で、投稿動画は取れる。

- **確認**: 2026-12-03、Cookie なしの `curl` で、`/v2/mylists/2973737`・`/v2/series/153335`（72 件）・`/v3/users/29/videos`（2 件）・`/v1/users/2` の応答の形。`/v2/mylists/1`・`/v2/series/1`・`/v1/users/29` が 404 `NOT_FOUND`。
- **コード**: `server/src/nico.ts`。
- **確かめ方**: `server_probe.py` で、シリーズ `153335` とユーザー `29` を登録して、動画の件数が `totalCount` と一致すること。
- **壊れたとき**: Web UI の登録の欄に「取得に失敗しました (…)」が出て、未視聴に新しい動画が増えない。

## 一覧のサムネイルと投稿者

[API](#api) の応答のうち、[同期サーバー](../server/behavior.md#一覧の取得)が一覧のサムネイルと投稿者に使う値。

| 一覧 | サムネイル | 投稿者 |
| --- | --- | --- |
| マイリスト | なし。同期サーバーは一覧の中の順で先頭の動画の `thumbnail.listingUrl` を使う | `data.mylist.owner`（`id`・`name`・`iconUrl`） |
| シリーズ | `data.detail.thumbnailUrl` | `data.detail.owner`。`type` が `user` のとき `id`・`user.nickname`・`user.icons.small` |
| ユーザーの投稿動画 | なし | `nvapi /v1/users/{ユーザー ID}` の `data.user.nickname`・`icons.small`。非公開のユーザーは 404 `NOT_FOUND` で取れない |

- 投稿者の `id` はどれも文字列（`/v1/users` の `data.user.id` は数）。
- 動画の項目の `owner`（`ownerType`・`visibility`・`id`・`name`・`iconUrl`）は使わない。非公開のユーザーの投稿動画では `name`・`iconUrl` が `null`。
- `data.detail.owner.type` が `user` でないシリーズ（チャンネルのシリーズ）は、同期サーバーは投稿者を持たない。

- **確認**: 2026-12-04、Cookie なしの `curl` で、`/v2/series/153335`・`/v2/mylists/2973737`・`/v1/users/2`・`/v3/users/29/videos`。
- **コード**: `server/src/nico.ts`。
- **確かめ方**: `server_probe.py` で、シリーズ `153335`・マイリスト `2973737`・ユーザー `29` の `thumbnailUrl` と `owner`。
- **壊れたとき**: Web UI の一覧のサムネイルが代わりの枠に、投稿者が出なくなる。
