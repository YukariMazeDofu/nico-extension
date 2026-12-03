// Web UI の HTML。`hono/html` のテンプレートで組み立て、画面ごとのパスを返す。
// 一覧のデータはブラウザが `/api` から読む。静的なファイルは `public/` から配信する。
// 本番のビルドでは esbuild の `define` がハッシュ付きのファイル名を `__WEBUI_ASSETS__` に入れる。
import { Hono } from "hono";
import type { Context } from "hono";
import { html } from "hono/html";
import { serveStatic } from "@hono/node-server/serve-static";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

declare const __WEBUI_ASSETS__: { js: string; css: string };

const assets = typeof __WEBUI_ASSETS__ === "undefined" ? { js: "/app.js", css: "/app.css" } : __WEBUI_ASSETS__;

const here = dirname(fileURLToPath(import.meta.url));
const publicDir = existsSync(join(here, "public")) ? join(here, "public") : join(here, "..", "public");

const LIST_TYPES = ["mylist", "series", "user"];

const logoIcon = html`<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"></rect><path d="M10 9.5v5l4.5-2.5z"></path></svg>`;
const iconUnwatched = html`<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"></rect><path d="M10 9.5v5l4.5-2.5z"></path></svg>`;
const iconSubscriptions = html`<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6h11M4 12h11M4 18h7M18 15v6M15 18h6"></path></svg>`;
const iconHistory = html`<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"></circle><path d="M12 7.5V12l3 2"></path></svg>`;
const iconSettings = html`<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h10M18 7h2M4 17h4M12 17h8"></path><circle cx="16" cy="7" r="2"></circle><circle cx="10" cy="17" r="2"></circle></svg>`;
const iconDownload = html`<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11M7 10l5 5 5-5M5 20h14"></path></svg>`;
const iconUpload = html`<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15V4M7 9l5-5 5 5M5 20h14"></path></svg>`;

const screens = [
  { key: "unwatched", href: "/", label: "未視聴", icon: iconUnwatched },
  { key: "subscriptions", href: "/subscriptions", label: "登録", icon: iconSubscriptions },
  { key: "history", href: "/history", label: "履歴", icon: iconHistory },
  { key: "settings", href: "/settings", label: "設定", icon: iconSettings },
];

function topNav(current: string) {
  return html`<nav class="topnav" aria-label="画面">
    ${screens.map(
      (screen) => html`<a href="${screen.href}"${current === screen.key ? html` aria-current="page"` : ""}>${screen.label}${
        screen.key === "unwatched" ? html`<span class="badge" id="nav-count" hidden></span>` : ""
      }</a>`,
    )}
  </nav>`;
}

function bottomNav(current: string) {
  return html`<nav class="bottomnav" aria-label="画面">
    ${screens.map(
      (screen) => html`<a href="${screen.href}"${current === screen.key ? html` aria-current="page"` : ""}>${screen.icon}${screen.label}</a>`,
    )}
  </nav>`;
}

function layout(options: { title: string; current: string; nav?: string; mobileTitle: ReturnType<typeof html>; body: ReturnType<typeof html>; dialogs?: ReturnType<typeof html> }) {
  const nav = options.nav ?? options.current;
  return html`<!doctype html>
<html lang="ja">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light dark" />
    <meta name="theme-color" media="(prefers-color-scheme: light)" content="#ffffff" />
    <meta name="theme-color" media="(prefers-color-scheme: dark)" content="#252525" />
    <title>${options.title} - 未視聴リスト</title>
    <link rel="stylesheet" href="${assets.css}" />
    <link rel="manifest" href="/manifest.webmanifest" />
    <link rel="icon" href="/icon-192.png" />
  </head>
  <body data-screen="${options.current}">
    <header class="apphead">
      <div class="wrap head-pc">
        <a class="brand" href="/">${logoIcon}未視聴リスト</a>
        ${topNav(nav)}
      </div>
      <div class="wrap head-m">${options.mobileTitle}</div>
    </header>
    <main class="wrap">${options.body}</main>
    ${bottomNav(nav)}
    <dialog id="confirm" aria-labelledby="confirm-title">
      <h2 id="confirm-title"></h2>
      <p id="confirm-msg"></p>
      <form method="dialog">
        <div class="dlg-actions">
          <button type="submit" value="cancel" autofocus class="btn-fill">キャンセル</button>
          <button type="submit" value="ok" id="confirm-ok" class="btn-danger"></button>
        </div>
      </form>
    </dialog>
    ${options.dialogs ?? ""}
    <script type="module" src="${assets.js}"></script>
  </body>
</html>`;
}

function page(c: Context, options: Parameters<typeof layout>[0]) {
  c.header("Cache-Control", "no-cache");
  return c.html(layout(options));
}

function unwatchedPage(c: Context) {
  return page(c, {
    title: "未視聴",
    current: "unwatched",
    mobileTitle: html`<h1>未視聴 <span class="muted" id="m-unw-count"></span></h1>
      <label>
        <span class="sr-only">グループの中の並び</span>
        <select id="order-m">
          <option value="new">新しい順</option>
          <option value="old">古い順</option>
        </select>
      </label>`,
    body: html`<div class="toolbar">
      <div role="group" aria-label="グループの中の並び" class="seg" id="order-seg">
        <button type="button" data-order="new" aria-pressed="true">新しい順</button>
        <button type="button" data-order="old" aria-pressed="false">古い順</button>
      </div>
      <span class="summary" id="unw-summary"></span>
    </div>
    <div id="kinds" class="kinds"></div>`,
  });
}

function subscriptionsPage(c: Context) {
  return page(c, {
    title: "登録",
    current: "subscriptions",
    mobileTitle: html`<h1>登録</h1>`,
    body: html`<form id="reg-form" class="card formcard">
      <label for="url" class="strong">一覧の URL で登録</label>
      <div class="regrow">
        <input id="url" type="url" placeholder="https://www.nicovideo.jp/user/73/series/153335" aria-describedby="url-hint url-error" />
        <button type="submit" class="btn-primary">登録</button>
      </div>
      <p id="url-hint" class="muted small">マイリスト・シリーズ・ユーザーの投稿動画のページの URL。拡張を入れた PC では、それぞれのページの右下のボタンからも登録できます。</p>
      <p id="url-error" class="errtext" role="alert" hidden></p>
    </form>

    <section aria-labelledby="subs-h" class="kinds">
      <div class="toolbar">
        <h2 id="subs-h">登録 <span class="muted" id="subs-count"></span></h2>
        <label class="cklabel"><input class="ck" type="checkbox" id="stale-only" /> <span id="stale-label">新着のない登録だけ</span></label>
        <span class="spacer"></span>
        <button type="button" class="btn-outline" id="refresh-all">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6"></path></svg>
          すべて今すぐ取得
        </button>
      </div>
      <div class="batchbar" id="batchbar" data-selected="false">
        <label class="cklabel"><input class="ck" type="checkbox" id="select-all" /> すべて選ぶ</label>
        <span id="sel-count" class="strong" hidden></span>
        <span class="spacer"></span>
        <button type="button" class="btn-outline" id="batch-enable" hidden>新着チェックをオン</button>
        <button type="button" class="btn-outline" id="batch-disable" hidden>新着チェックをオフ</button>
        <button type="button" class="btn-danger" id="batch-delete" hidden>登録解除</button>
      </div>
      <ul id="sub-list" class="card sublist"></ul>
    </section>`,
  });
}

function subscriptionVideosPage(c: Context) {
  return page(c, {
    title: "登録の動画",
    current: "subscription-videos",
    nav: "subscriptions",
    mobileTitle: html`<h1 id="sv-mtitle"></h1>`,
    body: html`<a class="backlink" href="/subscriptions">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6"></path></svg>
      登録
    </a>
    <div class="subheadline">
      <span class="kindbadge" id="sv-kind"></span>
      <h1 id="sv-name"></h1>
      <a class="link" id="sv-ext" href="#" target="_blank" rel="noopener" style="display: inline-flex; align-items: center; gap: 4px; font-size: 13px; flex: none">
        ニコニコ動画で開く
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 5h5v5M19 5l-8 8M18 14v5H5V6h5"></path></svg>
      </a>
    </div>
    <div class="toolbar">
      <span class="muted" id="sv-count">未視聴 …</span>
      <div role="group" aria-label="絞り込み" class="seg" id="sv-filter" style="margin-left: auto">
        <button type="button" data-state="all" aria-pressed="true">すべて</button>
        <button type="button" data-state="unwatched" aria-pressed="false">未視聴</button>
        <button type="button" data-state="watched" aria-pressed="false">視聴済み</button>
      </div>
    </div>
    <p class="missing" id="sv-missing" hidden>登録されていません。<a class="link" href="/subscriptions">登録</a>へ。</p>
    <div class="tablewrap card">
      <table class="tbl" id="sv-table">
        <thead>
          <tr>
            <th scope="col" style="width: 150px">状態</th>
            <th scope="col" style="width: 120px"><span class="sr-only">サムネイル</span></th>
            <th scope="col">タイトル</th>
            <th scope="col" style="width: 64px">長さ</th>
            <th scope="col" style="width: 150px">投稿日時</th>
          </tr>
        </thead>
        <tbody id="sv-body"></tbody>
      </table>
    </div>`,
  });
}

function historyPage(c: Context) {
  return page(c, {
    title: "履歴",
    current: "history",
    mobileTitle: html`<h1>履歴</h1>`,
    body: html`<div id="hist" class="hist"></div>`,
  });
}

function settingsPage(c: Context) {
  return page(c, {
    title: "設定",
    current: "settings",
    mobileTitle: html`<h1>設定</h1>`,
    body: html`<section class="card setsection">
      <h2>取得</h2>
      <label class="setrow">
        取得の間隔の既定
        <select id="set-interval">
          <option value="3600">1 時間</option>
          <option value="10800">3 時間</option>
          <option value="21600">6 時間</option>
          <option value="43200">12 時間</option>
          <option value="86400">1 日</option>
          <option value="604800">1 週間</option>
        </select>
      </label>
      <label class="setrow">
        新着のない登録の期間
        <select id="set-stale">
          <option value="30">30 日</option>
          <option value="90">90 日</option>
          <option value="180">180 日</option>
          <option value="365">1 年</option>
        </select>
      </label>
      <p class="small">取得の間隔は登録ごとにも決められます。「既定」の登録はここに従います。</p>
    </section>

    <section class="card setsection">
      <h2>書き出す</h2>
      <p>設定・登録・視聴済み・履歴を JSON のファイルに書き出します。</p>
      <a class="btn-big" href="/api/export" download>${iconDownload}書き出す</a>
    </section>

    <section class="card setsection">
      <h2>取り込む</h2>
      <p>書き出したファイルを今のデータに合わせます。今の登録と履歴は消えません。</p>
      <input type="file" id="import-file" accept="application/json,.json" hidden />
      <button type="button" class="btn-big" id="import-btn">${iconUpload}ファイルを選ぶ</button>
      <p id="import-msg" role="status" hidden></p>
    </section>

    <section class="card setsection">
      <h2>すべて消す</h2>
      <p>登録・視聴済み・履歴をすべて消して、最初の状態に戻します。</p>
      <button type="button" class="btn-danger-outline" id="wipe-btn">すべて消す</button>
    </section>`,
    dialogs: html`<dialog id="wipe" aria-labelledby="wipe-title">
      <h2 id="wipe-title">すべて消しますか？</h2>
      <p>登録・視聴済み・履歴をすべて消します。元に戻せません。</p>
      <a class="btn-outline" href="/api/export" download style="align-self: flex-start">${iconDownload}先に書き出す</a>
      <form method="dialog">
        <div class="dlg-actions">
          <button type="submit" value="cancel" autofocus class="btn-fill">キャンセル</button>
          <button type="submit" value="ok" class="btn-danger">すべて消す</button>
        </div>
      </form>
    </dialog>`,
  });
}

const HASHED_ASSET = /^\/app\.[0-9a-f]{8,}\.(?:js|css)$/;
const STATIC_ASSET = /^\/(?:app(?:\.[0-9a-f]{8,})?\.(?:js|css)|manifest\.webmanifest|icon-\d+\.png)$/;

export function createWebui(): Hono {
  const webui = new Hono();

  // 静的なファイル: ハッシュ付きは永遠に、開発の `app.js` と `app.css` と `manifest.webmanifest` とアイコンはそのつど確認する。
  webui.use("*", async (c, next) => {
    await next();
    if (!STATIC_ASSET.test(c.req.path)) return;
    if (c.res.status !== 200 && c.res.status !== 206) return;
    c.res.headers.set(
      "Cache-Control",
      HASHED_ASSET.test(c.req.path) ? "public, max-age=31536000, immutable" : "no-cache",
    );
  });

  webui.get("/", unwatchedPage);
  webui.get("/subscriptions", subscriptionsPage);
  webui.get("/subscriptions/:type/:id", (c) => {
    const type = c.req.param("type");
    if (!LIST_TYPES.includes(type) || !/^\d+$/.test(c.req.param("id") ?? "")) return c.notFound();
    return subscriptionVideosPage(c);
  });
  webui.get("/history", historyPage);
  webui.get("/settings", settingsPage);

  webui.get("*", serveStatic({ root: publicDir, precompressed: true }));

  return webui;
}
