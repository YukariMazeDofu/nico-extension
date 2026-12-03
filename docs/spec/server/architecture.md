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

## モジュール

| ファイル | 役割 |
| --- | --- |
| `server/src/main.ts` | 起動。環境変数を読み、DB を開き、HTTP と定期取得を始める |
| `server/src/types.ts` | API の型（`Subscription`・`Video`・`View`・`ExportData`）。拡張の `lib/sync/` も import する |
| `server/src/db.ts` | スキーマの作成と読み書き。prepared statement は起動時に 1 回だけ作る |
| `server/src/nico.ts` | [一覧の API](../niconico/lists.md#api) の呼び出しと、動画の形の変換 |
| `server/src/fetcher.ts` | 一覧の取得（定期・登録したとき・すぐに取得）。リクエストの間隔を守る |
| `server/src/transfer.ts` | 書き出し・取り込み・すべて消す |
| `server/src/api.ts` | `/api` の通信と CORS |
| `server/src/webui.ts` | Web UI の HTML |
| `server/public/` | Web UI のスクリプト・CSS・`manifest.webmanifest`・アイコン |
| `server/scripts/build.ts` | 本番のビルド |
| `server/Dockerfile`・`server/compose.yaml` | コンテナのイメージと起動の設定 |

## DB

| 表 | 列 |
| --- | --- |
| `subscriptions` | `type`・`id`（主キーの組）・`name`・`include_existing`・`created_at`・`fetched_at`・`error_status`・`error_code`・`error_at` |
| `videos` | `id`（主キー）・`title`・`duration`・`registered_at`・`thumbnail_url`・`updated_at` |
| `memberships` | `type`・`sub_id`・`video_id`（主キーの組）・`existing`・`position`（一覧の中の順） |
| `watched` | `video_id`（主キー）・`at` |
| `views` | `video_id`・`at`（主キーの組）・`title`・`source` |

- 日時は ms の整数。
- 索引は `memberships(video_id)`・`views(at)`。
- 開いたときに `journal_mode=WAL`・`synchronous=NORMAL`・`temp_store=MEMORY`・`busy_timeout=5000` にする。一時ファイルは作らず、書くのは `DB_PATH` と同じディレクトリ（`-wal`・`-shm`）だけ。
- 一覧の取得の結果は、登録 1 つにつき 1 つのトランザクションで書く。

## 環境変数

| 変数 | 既定 | 意味 |
| --- | --- | --- |
| `PORT` | `21480` | 待ち受けるポート |
| `DB_PATH` | `/data/nico-list.db` | SQLite のファイル |
| `FETCH_INTERVAL_SEC` | `3600` | 定期取得の間隔 |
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

- `read_only: true`。書けるのは `/data` のボリュームだけ（tmpfs も持たない）。
- ユーザーは distroless の `nonroot`（UID 65532）。`/data` はこの UID が書ける。
- `cap_drop: [ALL]`、`security_opt: [no-new-privileges:true]`。
- ポートはホストの `127.0.0.1:21480` だけに出す。HTTPS と tailnet への公開はコンテナの外で行う。
- 死活の確認は `GET /healthz`（DB を読めたら 200）。`HEALTHCHECK` は `dist/healthcheck.mjs` を Node で実行する。

## 検証

| プローブ | 確かめること |
| --- | --- |
| `scripts/server_probe.py [--url <URL>]` | 一時ディレクトリの DB で `pnpm dev` のサーバーを起動し（`--url` を渡したときは起動せずにその URL を使う）、[登録](behavior.md#登録未実装)・[一覧の取得](behavior.md#一覧の取得未実装)・[視聴済みと履歴](behavior.md#視聴済みと履歴未実装)・[書き出しと取り込み](behavior.md#書き出しと取り込み未実装)・[API](behavior.md#api未実装) の確かめ方 |
| `scripts/webui_probe.py [--url <URL>]` | 同じくサーバーの Web UI を headless Chromium で開き、[Web UI](behavior.md#web-ui未実装) の確かめ方 |

- どちらも `run_probes.sh` に入れず、単独で流す。
- ネットワークの許可が要る環境では `nvapi.nicovideo.jp`・`*.nimg.jp` を許可する。
- コンテナは、Docker のあるホストで `docker compose -f server/compose.yaml up --build` で起動し、`server_probe.py --url http://127.0.0.1:21480` を流す。あわせて `docker inspect` の `State.Health.Status` が `healthy`、`HostConfig.ReadonlyRootfs` が `true` であることを見る。
