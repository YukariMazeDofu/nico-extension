# 構成

`server/` に置く。開発と動作の確認では Node（`mise.toml` の版）が TypeScript をそのまま実行し、本番では 1 つのファイルに束ねたものを distroless のコンテナで動かす。

## 依存

| 用途 | 使うもの |
| --- | --- |
| HTTP | Hono（`@hono/node-server`） |
| DB | `node:sqlite` |
| HTML | `hono/html` のテンプレート（サーバーで組み立てる）と `server/public/` の静的なファイル |
| ビルド | esbuild（`devDependencies`） |

`dependencies` は Hono と `@hono/node-server` だけ。

- `server/` は拡張と別の pnpm のプロジェクト（`package.json`・`pnpm-lock.yaml`・`pnpm-workspace.yaml`）。依存は厳密な版で書く。
- `pnpm-workspace.yaml` の `allowBuilds` で esbuild の build script を許さない（`esbuild: false`）。
- TypeScript は Node が型を除いてそのまま実行できる形に限る（`erasableSyntaxOnly`、相対 import は `.ts` を付ける）。`tsconfig.json` は `module`・`moduleResolution` が `NodeNext`、`lib` が `ESNext`、`types` が `node`。
- `src/types.ts` は import を持たない。

## モジュール

| ファイル | 役割 |
| --- | --- |
| `server/src/main.ts` | 起動。環境変数を読み、DB を開き、HTTP と定期取得を始める |
| `server/src/types.ts` | API の型（`Subscription`・`Video`・`UnwatchedGroup`・`View`・`Position`・`Settings`・`ExportData`・`LogEntry`・`LogSettings`）。拡張の `lib/sync/` も import する |
| `server/src/db.ts` | スキーマの作成と読み書き。prepared statement は起動時に 1 回だけ作る |
| `server/src/nico.ts` | [一覧の API](../niconico/lists.md#api) の呼び出しと、動画の形の変換 |
| `server/src/account.ts` | 通信からアカウントを決める（常に `default`） |
| `server/src/log.ts` | ログの記録。記録するレベルで振り分け、DB と標準出力に書く |
| `server/src/fetcher.ts` | 一覧の取得。取得の待ち行列（今すぐ取得を先にする）とリクエストの間隔 |
| `server/src/scheduler.ts` | `SCHEDULER_TICK_SEC` ごとに `next_fetch_at` の来た一覧を待ち行列に入れ、古い履歴とログを消す |
| `server/src/transfer.ts` | 書き出し・取り込み・すべて消す |
| `server/src/api.ts` | `/api` の通信 |
| `server/src/webui.ts` | Web UI の HTML。上端のタブの未視聴の件数のバッジに今の件数を入れる |
| `server/public/` | Web UI のスクリプト・CSS・`manifest.webmanifest`・アイコン |
| `server/scripts/build.ts` | 本番のビルド |
| `server/Dockerfile`・`server/compose.yaml` | コンテナのイメージと起動の設定 |

## DB

一覧・一覧の動画・動画の情報はアカウントどうしで共有し、登録・視聴済み・履歴・再生位置の記録・設定はアカウントごとに持つ。ログとログの設定はサーバーに 1 つ持つ。アカウントごとの表は `account_id` を主キーの先頭に置く。

| 表 | 列 | 持ち主 |
| --- | --- | --- |
| `accounts` | `id`（主キー）・`created_at` | |
| `settings` | `account_id`（主キー）・`default_interval_sec`・`stale_days`・`views_max_count`・`views_max_days` | アカウント |
| `subscriptions` | `account_id`・`type`・`list_id`（主キーの組）・`include_existing`・`enabled`・`interval_sec`（`NULL` は既定）・`created_at`・`baseline_at`（最初の取得が終わった日時） | アカウント |
| `watched` | `account_id`・`video_id`（主キーの組）・`at` | アカウント |
| `views` | `account_id`・`video_id`・`at`（主キーの組）・`title`・`thumbnail_url`・`source` | アカウント |
| `positions` | `account_id`・`video_id`（主キーの組）・`sec`・`at` | アカウント |
| `lists` | `type`・`id`（主キーの組）・`name`・`thumbnail_url`・`owner_id`・`owner_name`・`owner_icon_url`・`fetched_at`・`next_fetch_at`・`latest_item_at`・`error_status`・`error_code`・`error_at` | 共有 |
| `list_items` | `type`・`list_id`・`video_id`（主キーの組）・`position`・`added_at`・`first_seen_at` | 共有 |
| `videos` | `id`（主キー）・`title`・`duration`・`registered_at`・`thumbnail_url`・`updated_at` | 共有 |
| `logs` | `id`（`INTEGER PRIMARY KEY`）・`at`・`level`（0: debug・1: info・2: warn・3: error）・`message` | サーバー |
| `server_settings` | `id`（主キー。常に 1）・`log_level`・`logs_max_count`・`logs_max_days`（`NULL` は無制限） | サーバー |

- 日時は ms の整数。
- 起動時に `accounts` と `settings` に `default` の行を、`server_settings` に `id = 1` の行を作る。
- 既存の動画は、`list_items.first_seen_at` が `subscriptions.baseline_at` 以前のもの。
- `lists.next_fetch_at` は、取得のたびと、登録の追加・削除・新着チェック・間隔・既定の間隔を変えたときに計算し直す。新着チェックがオンの登録がなければ `NULL`。
- 索引は `subscriptions(type, list_id)`・`list_items(video_id)`・`lists(next_fetch_at)`・`views(account_id, at)`・`positions(account_id, at)`・`logs(at)`。
- 開いたときに `journal_mode=WAL`・`synchronous=NORMAL`・`temp_store=MEMORY`・`busy_timeout=5000`・`foreign_keys=ON` にする。一時ファイルは作らず、書くのは `DB_PATH` と同じディレクトリ（`-wal`・`-shm`）だけ。
- 一覧の取得の結果は、一覧 1 つにつき 1 つのトランザクションで書く。
- スキーマの版を `PRAGMA user_version` に持ち、起動時に足りない版の変更を順に当てる。
- 版 2 は、`lists` の `thumbnail_url`・`owner_id`・`owner_name`・`owner_icon_url` と `views` の `thumbnail_url` を `ALTER TABLE` で足す（どれも `NULL` を許す）。
- 版 3 は、`settings` の `views_max_count`（`DEFAULT 1000`）と `views_max_days`（`DEFAULT 7`）を `ALTER TABLE` で足す。`NULL` は無制限。
- 版 4 は、`logs` と `server_settings`、`logs(at)` の索引を作る。
- 版 5 は、`positions` と `positions(account_id, at)` の索引を作る。
- `views.thumbnail_url` が `NULL` の履歴は、`videos.thumbnail_url` を返す。

## 環境変数

| 変数 | 既定 | 意味 |
| --- | --- | --- |
| `PORT` | `21480` | 待ち受けるポート |
| `DB_PATH` | `/data/nico-list.db` | SQLite のファイル |
| `SCHEDULER_TICK_SEC` | `30` | 取得の時機を調べる間隔 |
| `MIN_INTERVAL_SEC` | `3600` | 受け付ける取得の間隔の最小 |
| `REQUEST_GAP_MS` | `1000` | ニコニコへのリクエストの最小の間隔 |

## 開発

```sh
cd server
mise exec -- pnpm install
mise exec -- pnpm compile   # tsc --noEmit
mise exec -- pnpm dev       # node src/main.ts（DB_PATH を一時ディレクトリに向ける）
```

## 本番のビルド

`mise exec -- pnpm build` で `server/dist/` に出す。

- サーバー: `src/main.ts` を esbuild で `dist/server.mjs` 1 つに束ねる。依存を含め、`node_modules` を要らなくする。

    | 項目 | 値 |
    | --- | --- |
    | `platform`・`format`・`target` | `node`・`esm`・`node26` |
    | `minifySyntax`・`minifyWhitespace` | `true`（識別子は縮めない） |
    | `treeShaking` | `true` |
    | `define` | `process.env.NODE_ENV` を `"production"` |
    | `legalComments` | `none` |
    | `sourcemap` | なし |

- Web UI: `public/` のスクリプトと CSS を esbuild で縮め、ファイル名に内容のハッシュを付けて `dist/public/` に出す。各ファイルの `.br`・`.gz` も作る。
- 配信: `dist/public/` を `Accept-Encoding` に合わせて圧縮済みのファイルで返す（Hono の `serveStatic` の `precompressed`）。ハッシュ付きのファイルは `Cache-Control: public, max-age=31536000, immutable`、HTML と `manifest.webmanifest` は `no-cache`。
- `/api` の応答は 1 KiB を超えたら圧縮して返す（Hono の `compress`）。

## コンテナ

`server/Dockerfile` は 2 段。ビルドの文脈はリポジトリの根。

| 段 | イメージ | 行うこと |
| --- | --- | --- |
| ビルド | `node:26-slim` | `pnpm install --frozen-lockfile`、`pnpm compile`、`pnpm build` |
| 実行 | `gcr.io/distroless/nodejs26-debian13:nonroot`（digest で固定） | `dist/` だけを複写し、`dist/server.mjs` を実行する。シェル・パッケージ管理・`node_modules` を持たない |

`server/compose.yaml` で次のとおり起動する。

- `restart: unless-stopped`。
- `read_only: true`。書けるのは `/data` のボリュームだけ（tmpfs も持たない）。
- ユーザーは distroless の `nonroot`（UID 65532）。`/data` はこの UID が書ける。
- `cap_drop: [ALL]`、`security_opt: [no-new-privileges:true]`。
- ポートはホストの `127.0.0.1:21480` だけに出す。HTTPS と tailnet への公開はコンテナの外で行う。
- 死活の確認は `GET /healthz`（DB を読めたら 200）。`HEALTHCHECK` は `dist/healthcheck.mjs` を Node で実行する。

## 検証

| プローブ | 確かめること |
| --- | --- |
| `scripts/server_probe.py [--url <URL>]` | 一時ディレクトリの DB で `pnpm dev` のサーバーを起動し（`--url` を渡したときは起動せずにその URL を使う）、[登録](behavior.md#登録)・[一覧の取得](behavior.md#一覧の取得)・[視聴済みと履歴](behavior.md#視聴済みと履歴)・[再生位置の記録](behavior.md#再生位置の記録未実装)・[書き出しと取り込み](behavior.md#書き出しと取り込み)・[API](behavior.md#api) の確かめ方 |
| `scripts/webui_probe.py [--url <URL>]` | 同じくサーバーの Web UI を headless Chromium で開き、[Web UI](behavior.md#web-ui) の確かめ方 |

- どちらも `run_probes.sh` に入れず、単独で流す。
- サーバーへの通信（Python と Chromium）は、環境変数 `HTTPS_PROXY` があってもプロキシを通さない。
- ネットワークの許可が要る環境では `nvapi.nicovideo.jp`・`*.nimg.jp` を許可する。
- コンテナは、Docker のあるホストで `MIN_INTERVAL_SEC=1 SCHEDULER_TICK_SEC=1 docker compose -f server/compose.yaml up --build` で起動し（`compose.yaml` はこの 2 つをホストで設定したときだけ渡す）、`server_probe.py --url http://127.0.0.1:21480` を流す。あわせて `docker inspect` の `State.Health.Status` が `healthy`、`HostConfig.ReadonlyRootfs` が `true` であることを見る。
