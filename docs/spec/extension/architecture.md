# 構成

Chrome 専用の Manifest V3 拡張。WXT（TypeScript・Vite）でビルドし、`www.nicovideo.jp` の content script（isolated world）で動く。同期サーバーの Web UI のページには印を付けるだけの content script が動く。service worker は同期サーバーへの通信の中継だけを行い、状態を持たない。

## マニフェスト

| 項目 | 値 |
| --- | --- |
| `permissions` | `storage`・`declarativeNetRequest` |
| `host_permissions` | `https://www.nicovideo.jp/*`・`https://*.ts.net/*`・`http://localhost/*`・`http://127.0.0.1/*` |
| `minimum_chrome_version` | 126 |
| content script | `entrypoints/overlay.content/`、`matches: https://www.nicovideo.jp/*`、`cssInjectionMode: 'ui'` |
| content script | `entrypoints/webui.content.ts`、`matches: https://*.ts.net/*`・`http://localhost/*`・`http://127.0.0.1/*`、`runAt: 'document_start'` |
| service worker | `entrypoints/background.ts` |

- CSS は `light-dark()` とネイティブの nesting をそのまま出力する（`vite.build.cssTarget: 'chrome126'`）。変換先を指定しないと、lightningcss が `light-dark()` を空白 1 文字を値にする変数（space toggle）に変換し、Dark Reader が有効な Chrome でオーバーレイの背景色と文字色が消える。
- ニコニコ動画への通信はすべて content script の `fetch` と hls.js の XHR で、`www.nicovideo.jp` のオリジンから行う。Cookie と CORS の条件は公式プレイヤーと同じ。
- 同期サーバーへの通信は service worker の `fetch` で、拡張のオリジンから行う。`www.nicovideo.jp` のオリジンからの tailnet のアドレスへの `fetch` は、Local Network Access の許可がないと応答を返さない。service worker の `fetch` は許可なしで通る（2026-12-03、Windows の Chrome で確認）。
    - content script が `browser.runtime.sendMessage` で `{method, path, body}` を送り、service worker が `local:syncServer` の URL に `path` を付けて送り、`{status, body}` か `{error}` を返す。`path` は `/api/` で始まるものだけを受け付ける。
    - 1 つの通信は 10 秒で打ち切り、`{error}` を返す。
- ルートの `tsconfig.json` は `server` を除く。拡張は `server/src/types.ts` を `import type` で読む。

## 層とモジュール

| 層 | ファイル | 役割 |
| --- | --- | --- |
| API | `lib/nico/api.ts` | `X-Frontend-Id`・`X-Frontend-Version`、`nicoFetch`（応答の `data` を返し、失敗は `meta.errorCode` 付きの `NicoApiError`） |
| API | `lib/nico/urls.ts` | URL の組み立て |
| API | `lib/nico/watch.ts` | watch ページの取得（`WatchData`）、`access-rights/hls` |
| API | `lib/nico/session.ts`・`jwt.ts` | `WatchContext`（トークンの期限が近ければ common で取り直す） |
| API | `lib/nico/heartbeat.ts` | 視聴イベント |
| API | `lib/nico/comment.ts` | コメントの取得、nvcomment への書き込み |
| API | `lib/nico/keys.ts` | `comment/keys/*` の鍵の使い回しと再送 |
| API | `lib/nico/post.ts`・`nicoru.ts` | 投稿、ニコる・取り消し、それぞれの可否 |
| API | `lib/nico/like.ts` | いいね！・取り消し・お礼メッセージの取得 |
| API | `lib/nico/link.ts` | リンク・パスから動画 ID を取る。URL の `from` を読む |
| コメント | `lib/comment/spec.ts` | コマンドの解釈 |
| コメント | `lib/comment/layout.ts` | 配置（1920×1080 の座標系） |
| コメント | `lib/comment/timeline.ts` | `CommentRenderer` と、時刻に応じた出し入れ（`CommentTimeline`） |
| コメント | `lib/comment/raster.ts`・`webgl-renderer.ts` | ビットマップ化と WebGL2 での描画 |
| コメント | `lib/comment/ng.ts`・`heatmap.ts` | 共有 NG レベル、盛り上がりの振り分け |
| 共通 | `lib/settings.ts` | `storage.local` の設定と `bindSetting` |
| 共通 | `lib/resume.ts` | 前回の再生位置の記録（同期サーバーでの読み書き、書き込みと削除を順に送る、件数、すべて消す）と、開いたときの再生の位置（URL の `from`・設定・記録から決める） |
| 未視聴リスト | `lib/sync/target.ts` | 一覧のページの URL から登録の種類と ID を取る |
| 未視聴リスト | `lib/sync/client.ts` | 同期サーバーの API の呼び出し（service worker への `sendMessage`、型は `server/src/types.ts`） |
| 共通 | `entrypoints/background.ts` | 要求の書き換えの規則の登録、同期サーバーへの通信の中継、使わない `local:resume` の削除 |
| API | `lib/nico/request-rules.ts` | watch ページへの要求の書き換えの規則 |
| 未視聴リスト | `lib/sync/relay.ts` | 中継の要求と応答の型 |
| 未視聴リスト | `lib/sync/views.ts` | 履歴の送信と、`local:pendingViews` への溜め・送り直し |
| 未視聴リスト | `entrypoints/webui.content.ts` | 同期サーバーの Web UI のページの `<html>` に `data-nico-ext-views` を付ける |
| 共通 | `lib/log.ts` | `[nico-ext]` 付きのログ（`log.debug`・`info`・`warn`・`error`） |
| UI | `entrypoints/overlay.content/index.ts` | リンクのクリック・直接開いたときの起動、オーバーレイの生成と片付け、Esc、訪問済み、登録ボタンの組み立て |
| UI | `controls.ts` | 上段・動画とコントロール・右パネルの組み立て、コントロールのバー |
| UI | `player.ts` | hls.js・画質・エラーからの復帰・視聴イベントの送信 |
| UI | `comments.ts`・`clock.ts` | コメント層（動画の枠への追従、`requestAnimationFrame`、表示 ON/OFF、共有 NG レベル） |
| UI | `seekbar.ts`・`heatmap.ts`・`resume.ts` | シークバーと盛り上がりの帯、前回の再生位置の印と記録を書く時機 |
| UI | `fit.ts` | 動画の枠を縦横比に合わせる配置 |
| UI | `shortcuts.ts` | キーボードショートカットの表とホイール |
| UI | `menu.ts` | 右クリック・長押し・バーのボタンで開くメニュー |
| UI | `touch.ts` | 動画の枠のタッチの判定（タップ・ダブルタップ・長押し・横に動かすシーク） |
| UI | `info.ts` | 上段と「動画の詳細」、説明文のサニタイズと再生位置のボタン |
| UI | `tags.ts` | タグの並びと開閉 |
| UI | `panel.ts`・`comment-list.ts`・`settings-panel.ts`・`setting-controls.ts` | 右パネル（タブの上の欄とタブ）、コメント一覧、設定 |
| UI | `like.ts` | 右パネルのいいね！の欄（ボタンとお礼メッセージ） |
| UI | `post.ts` | コメントの投稿欄 |
| UI | `theme.ts` | テーマの切り替え |
| UI | `subscribe.ts` | 登録ボタン（一覧のページへの追従、状態、オーバーレイを開いている間は隠す） |
| UI | `dom.ts`・`format.ts`・`icons.ts` | 要素の生成、時刻・日時・件数の書式、アイコン |
| UI | `style.css` | オーバーレイの CSS |

- API 層は DOM の UI に依存しない（`watch.ts` の `DOMParser` を除く）。コメント層の `spec.ts`・`layout.ts`・`ng.ts`・`heatmap.ts` は純粋な関数。
- 描画器は `CommentRenderer`（`setView`・`show`・`hide`・`frame`・`clear`・`destroy`）を実装すれば差し替えられる。

## 要求の書き換え

watch ページへの要求を書き換える declarativeNetRequest の規則 4 つ（公式で開く・ショート動画のフィード・直接開く・User-Agent）は `lib/nico/request-rules.ts` に置く。

- background が、拡張のインストール・更新・再読み込み（`runtime.onInstalled`）とブラウザの起動（`runtime.onStartup`）で、動的な規則（`updateDynamicRules`）として登録する。登録済みの規則はすべて置き換える。
- 規則はブラウザのプロファイルに保存され、background が止まっていても効く。
- マニフェストの `declarative_net_request`（静的な規則）は使わない。Titanium 159（Android）は、静的な規則を持つ拡張をフォルダから読み込めない（`Internal error while parsing rules`）。

- **確かめ方**: `direct_probe.py`（`--android` を含む）。ビルドの `manifest.json` に `declarative_net_request` がない。Titanium で「パッケージ化されていない拡張機能を読み込む」が成功する。

## データの流れ

1. `index.ts` がリンクのクリック（または直接開いたパス）から動画 ID と URL の `from` を得て、`createShadowRootUi` でオーバーレイを作る。オーバーレイごとに `AbortController` を 1 つ作る。
1. `controls.ts` の `mountPlayerUi` が各モジュールを組み立て、`player.ts` が `WatchContext.load(videoId)`（watch ページの取得）を始める。この `Promise<WatchContext>` を各モジュールが受け取る。lazy の応答（投稿者・シリーズ）は `WatchData.ownerAndSeries` の `Promise` で持ち、「動画の詳細」といいね！の欄だけが待つ。
1. `player.ts`: 視聴イベントの `start` → `access-rights/hls` → hls.js で再生。開始の位置は URL の `from`・`local:resumeStart`・前回の再生位置の記録から決める。記録は watch ページの取得と並行して 1 回だけ読み、`player.ts` と `resume.ts` が同じ `Promise` を受け取る。
1. `comments.ts`: コメントの表示と共有 NG レベルの設定を読んだあと、`/v1/threads` を取得する。取得したスレッドを次に渡す。
    - 共有 NG レベルで絞ったスレッド → コメント一覧（`comment-list.ts`）、`toSpec` → `layoutComments` → `CommentTimeline` → WebGL の描画器。
    - 絞る前のスレッドと `voltageZone.heatmap` → シークバー（`heatmap.ts`）。
1. 投稿のあとは `comments.ts` の `reload` でコメントを取り直し、上の流れをやり直す。共有 NG レベルの変更では取り直さずに並べ直す。
1. `player.ts` は `WatchContext` を得たら `lib/sync/views.ts` に履歴を渡す。
1. 閉じると `onRemove` で `abort()` する。`signal` に登録した動画のイベント・設定の追従・`ResizeObserver` が外れ、hls.js を止め、視聴イベントの `end` を送り、WebGL の資源を捨てる。

## コメントの描画

コマンドの解釈（`spec.ts`）→ 配置（`layout.ts`、[comment-render.md](../niconico/comment-render.md)）→ 描画の 3 段で流す。

- コメント 1 件を、表示の開始時に 1 回だけ `OffscreenCanvas` の 2D でビットマップにする（縁取り → 塗り）。毎フレームは位置だけを計算する。
    - 縁取りは黒（文字が黒なら白）の不透明度 0.4、文字の外側に 2.8。
    - 行の帯（高さは行の高さ）を、上から `(文字の大きさ − 行の高さ) / 2 + 行の番号 × 行の高さ` の位置に並べ、各帯の中央にフォントの ascent + descent を置く。
    - 自分の投稿（`isMyPost`）は、配置の矩形の外側を黄色（`#FFFF00`、幅 2）の枠で囲む。
- WebGL2 で重ねる。コメント 1 件につき 1 テクスチャ・1 draw call、頂点バッファは使わず `gl_VertexID` で矩形を作る。premultiplied alpha で重ね、投稿者のレイヤーを上にする。
- canvas は動画の枠（`.stage`）に重ね、その `devicePixelRatio` 倍の解像度にする。配置の座標系は、`.stage` を内側に含む最小の 16:9 の矩形（全画面では画面全体）に対応させ、canvas の外に出た部分は描かない。大きさが変わったら並べ直す。
- 表示の 500ms 前に出し、表示の終わりで捨てる。シークでは、シーク先でも表示するもののビットマップを使い回し、`startMs` の順に重ね直す。表示の切り替え・大きさの変更では、すべて捨てて作り直す。

時刻は平滑化した動画の時刻を使う。実時間 × 再生速度で進め、`currentTime` との差を 1 フレームあたり 5% ずつ詰める。250ms を超えて離れたら `currentTime` に合わせ直し、停止中・シーク中は `currentTime` をそのまま使う。

- **コード**: `lib/comment/raster.ts`、`lib/comment/webgl-renderer.ts`、`lib/comment/timeline.ts`（`CommentTimeline`）、`entrypoints/overlay.content/clock.ts`（`createMediaClock`）、`entrypoints/overlay.content/comments.ts`。
- **確かめ方**: `ext_probe.py` の `comments drawn: True  redrawn after toggle: True`（一時停止中のコメント層の画面が C で消え、もう一度 C で同じ画面に戻る）。

## 設定

- 設定は `storage.local`（WXT の `storage.defineItem`）。キーの一覧は [behavior.md](behavior.md#storagelocal-のキー)。
- `bindSetting(setting, apply, signal)` は保存された値を `apply` に渡し、以後の変更（ほかのタブと同じタブ）にも追従する。`signal` の abort で追従をやめる。
- `local:player`（音量・ミュート・再生速度・画質）は開いたときに読み、変えたら保存する。ほかのタブでの変更には追従しない。
- `local:pendingViews`（送れなかった履歴）は全体の配列を 1 つの値に持ち、書くたびに読み直して書き換える。`thumbnailUrl` のない要素も、そのまま送る。

## ログ

`lib/log.ts` の `log.debug`・`log.info`・`log.warn`・`log.error` で、`[nico-ext]` を付けて同じ名前の `console` のメソッドに出す。表示するレベルは DevTools の console の「Default levels」で選ぶ（`debug` は Verbose。既定では出ない）。拡張に表示の設定は持たない。

| レベル | 出すもの | 例 |
| --- | --- | --- |
| `error` | 再生・コメントの表示が止まる失敗 | `load failed`・`recover failed`・`comments failed`・`comment renderer failed` |
| `warn` | 一部の機能の失敗、検知した変化 | 投稿・ニコる・いいね！・お礼メッセージ・視聴イベント・`resume write`・コメントの取り直し・全画面の失敗、致命的な `hls error`、`watch api v3 detected`・`watch lazy failed` |
| `info` | 主な出来事 | `watch data`・`comments: …`・`access right key expired`・`session recreated`・`comment posted`・`nicoru`・`like`・`play() rejected` |
| `debug` | 細かい経過 | `manifest parsed`・`level switched`・致命的でない `hls error`・`content url acquired`・`watch event … accepted`・`like: thanks message …` |

- **コード**: `lib/log.ts` と各呼び出し。
- **確かめ方**: プローブは `console` の種類を問わず `[nico-ext]` の行を読む（`heatmap_probe.py` は種類が `error` の行も出す）。`run_probes.sh` の前後の出力を `cmp_probes.sh` で比べ、差がないこと。
