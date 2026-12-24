// Web UI の画面のデータ。`/api` から読み、DOM に描画する。
// 画面は body の data-screen で決まり、1 分ごととタブが前面に戻ったときに読み直す。応答が前と同じなら描き直さない。

"use strict";

const KIND_ORDER = ["user", "series", "mylist"];
const KIND_LABEL = { user: "ユーザー", series: "シリーズ", mylist: "マイリスト" };
const KIND_KINDBADGE = { user: "投稿動画", series: "シリーズ", mylist: "マイリスト" };
const INTERVAL_OPTIONS = [
  [3600, "1 時間"],
  [10800, "3 時間"],
  [21600, "6 時間"],
  [43200, "12 時間"],
  [86400, "1 日"],
  [604800, "1 週間"],
];
const COLLAPSED_KEY = "nicolist.collapsed";
const ORDER_KEY = "nicolist.order";
const SUB_ORDER_KEY = "nicolist.suborder";
const SV_ORDER_KEY = "nicolist.videosorder";
const LOG_LEVEL_KEY = "nicolist.loglevel";
const LOG_LEVELS = ["debug", "info", "warn", "error"];
const LOG_PAGE = 200;
const SUB_ORDER_FIELDS = ["created", "owner", "name", "latest"];
const SV_ORDER_FIELDS = ["list", "posted", "added"];
const GROUP_LIMIT = 10;

const ICONS = {
  chev: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"></path></svg>',
  list: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"></path></svg>',
  checkSmall: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"></path></svg>',
  checkCircle: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><path d="M8 12.5l2.8 2.8L16.5 9.5"></path></svg>',
  checkDouble: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12.5l4.5 4.5L15 8.5M10 16l1 1 9.5-9.5"></path></svg>',
  refresh: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6"></path></svg>',
};

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "text") node.textContent = String(value);
    else if (key === "html") node.innerHTML = String(value);
    else if (key === "dataset")
      for (const [dataKey, dataValue] of Object.entries(value)) {
        if (dataValue === undefined || dataValue === null || dataValue === false) continue;
        node.dataset[dataKey] = String(dataValue);
      }
    else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2), value);
    else if (value === true) node.setAttribute(key, "");
    else node.setAttribute(key, String(value));
  }
  for (const child of [].concat(children)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

function icon(name, cls) {
  const node = el("span", { html: ICONS[name] });
  const svg = node.firstElementChild;
  if (cls) svg.setAttribute("class", cls);
  return svg;
}

const store = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // localStorage が使えない環境ではその場でだけ効く。
    }
  },
};

// ブラウザに残す並び（項目と向き）。値が違えば既定にする。
function loadOrder(key, fields, fallback) {
  const value = store.get(key, null);
  if (value === null || typeof value !== "object") return { ...fallback };
  return {
    field: fields.includes(value.field) ? value.field : fallback.field,
    dir: value.dir === "desc" ? "desc" : "asc",
  };
}

// `data-<attr>` が `value` に等しいボタンだけを aria-pressed=true にする。
function setPressed(root, attr, value) {
  for (const button of root.querySelectorAll("button")) button.setAttribute("aria-pressed", String(button.dataset[attr] === value));
}

// 並びの選択と昇順・降順のボタンを `order`（その場で読み書きし、`key` でブラウザに残す）に配線する。
// 選択の初めの表示は `initialField`。変えたら `onChange` で描き直す。
function wireOrder(key, select, dirRoot, order, initialField, onChange) {
  select.addEventListener("change", () => {
    order.field = select.value;
    store.set(key, order);
    onChange();
  });
  for (const button of dirRoot.querySelectorAll("button")) {
    button.addEventListener("click", () => {
      if (order.dir === button.dataset.dir) return;
      order.dir = button.dataset.dir;
      store.set(key, order);
      setPressed(dirRoot, "dir", order.dir);
      onChange();
    });
  }
  select.value = initialField;
  setPressed(dirRoot, "dir", order.dir);
}

async function api(path, options = {}) {
  const res = await fetch(path, options);
  if (!res.ok) {
    let body = null;
    try {
      body = await res.json();
    } catch {
      // ボディなし・JSON でない
    }
    throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status, body });
  }
  if (res.status === 204) return null;
  return res.json();
}

function jsend(method, path, body) {
  return api(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

// 登録の部分更新を送り、応答をその登録に反映する。
async function patchSub(sub, body) {
  Object.assign(sub, await jsend("PATCH", `/api/subscriptions/${sub.type}/${sub.id}`, body));
}

const pad = (n) => String(n).padStart(2, "0");

function fmtDateTime(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fmtDateTimeSec(ms) {
  return `${fmtDateTime(ms)}:${pad(new Date(ms).getSeconds())}`;
}

// 今からの経過。
function fmtAgo(ms) {
  const min = Math.floor((Date.now() - ms) / 60000);
  if (min < 1) return "たった今";
  if (min < 60) return `${min} 分前`;
  if (min < 1440) return `${Math.floor(min / 60)} 時間前`;
  return `${Math.floor(min / 1440)} 日前`;
}

function fmtDate(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
}

function fmtClock(ms) {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fmtDuration(sec) {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

function intervalLabel(sec) {
  const found = INTERVAL_OPTIONS.find(([value]) => value === sec);
  return found ? found[1] : `${sec} 秒`;
}

// 登録の名前。名前がなければ種類のラベルと ID。
function displayName(sub) {
  return sub.name || `${KIND_LABEL[sub.type]} ${sub.id}`;
}

function watchUrl(videoId) {
  return `https://www.nicovideo.jp/watch/${videoId}`;
}

function listUrl(type, id) {
  if (type === "mylist") return `https://www.nicovideo.jp/mylist/${id}`;
  if (type === "series") return `https://www.nicovideo.jp/series/${id}`;
  return `https://www.nicovideo.jp/user/${id}`;
}

// 一覧のページの URL から種類と ID を決める。
function parseListUrl(text) {
  const t = text.trim();
  let m = t.match(/\/mylist\/(\d+)/);
  if (m) return { type: "mylist", id: m[1] };
  m = t.match(/\/series\/(\d+)/);
  if (m) return { type: "series", id: m[1] };
  m = t.match(/^https?:\/\/(?:www\.)?nicovideo\.jp\/user\/(\d+)(?:\/video)?\/?(?:[?#].*)?$/);
  if (m) return { type: "user", id: m[1] };
  return null;
}

/* 確認のダイアログ（`<dialog>` の `showModal()`。安全な側のボタンに `autofocus`） */

function confirmDialog(title, message, okLabel) {
  const dialog = document.getElementById("confirm");
  document.getElementById("confirm-title").textContent = title;
  document.getElementById("confirm-msg").textContent = message;
  document.getElementById("confirm-ok").textContent = okLabel;
  return new Promise((resolve) => {
    dialog.addEventListener(
      "close",
      () => {
        const ok = dialog.returnValue === "ok";
        dialog.returnValue = "";
        resolve(ok);
      },
      { once: true },
    );
    dialog.showModal();
  });
}

/* 動画のリンクを開くと履歴を送る（クリック・中クリック・Enter） */

document.addEventListener("click", (event) => {
  const link = event.target.closest?.("a[data-vid]");
  if (link) sendView(link);
});

document.addEventListener("auxclick", (event) => {
  if (event.button !== 1) return;
  const link = event.target.closest?.("a[data-vid]");
  if (link) sendView(link);
});

// `<html>` に `data-nico-ext-views` がなければ履歴を送る。どちらでも視聴済みとして画面に反映する。サムネイルの URL はその行のものがあれば入れる。
function sendView(link) {
  if (!document.documentElement.hasAttribute("data-nico-ext-views")) {
    const view = { videoId: link.dataset.vid, title: link.dataset.title, at: Date.now(), source: "webui" };
    if (link.dataset.thumb) view.thumbnailUrl = link.dataset.thumb;
    jsend("POST", "/api/views", [view]).catch(() => {});
  }
  document.dispatchEvent(new CustomEvent("watched", { detail: { videoId: link.dataset.vid } }));
}

/* 共通 */

// 未視聴の件数のバッジ。サーバーが HTML に今の件数を入れて返す。件数が変わったときだけ書き換える。
const badgeEl = document.getElementById("nav-count");

function setBadge(total) {
  const text = String(total);
  if (badgeEl.textContent === text) return;
  badgeEl.hidden = total <= 0;
  badgeEl.textContent = text;
}

async function updateBadge() {
  try {
    const subs = await api("/api/subscriptions");
    setBadge(subs.reduce((sum, sub) => sum + sub.unwatchedCount, 0));
  } catch {
    // 失敗したらバッジを変えない
  }
}

// 視聴ページのリンク。押すと履歴を送るための data 属性（動画 ID・タイトル・行のサムネイルの URL）を付ける。
function videoLink(video, cls, props = {}, children = []) {
  return el(
    "a",
    { class: cls, href: watchUrl(video.id), target: "_blank", rel: "noopener", dataset: { vid: video.id, title: video.title, thumb: video.thumbnailUrl }, ...props },
    children,
  );
}

function videoThumb(video, cls) {
  return videoLink(video, cls, { "aria-label": video.title }, [
    video.thumbnailUrl ? el("img", { src: video.thumbnailUrl, alt: "", loading: "lazy" }) : null,
    cls === "thumb" ? el("span", { class: "dur", text: fmtDuration(video.duration) }) : null,
  ]);
}

// 16:9 の一覧のサムネイル。ユーザーの投稿動画は持たない。URL がなければ空の span が代わりの枠になる。
function listThumb(sub) {
  if (sub.type === "user") return null;
  return el("span", { class: "listthumb", "aria-hidden": "true" }, [
    sub.thumbnailUrl ? el("img", { src: sub.thumbnailUrl, alt: "", loading: "lazy" }) : null,
  ]);
}

// 丸いアイコンと投稿者の名前。ユーザーの投稿動画はアイコンだけ。投稿者がなければ何も出さない。
function ownerChip(sub) {
  if (!sub.owner) return null;
  return el("span", { class: "owner" }, [
    sub.owner.iconUrl
      ? el("img", { class: "ownericon", src: sub.owner.iconUrl, alt: "", loading: "lazy" })
      : el("span", { class: "ownericon", "aria-hidden": "true" }),
    sub.type === "user" ? null : el("span", { class: "ownername", text: sub.owner.name }),
  ]);
}

// 一覧のサムネイルと投稿者の node。登録の動画の上端に並べる。
function listMediaNodes(sub) {
  return [listThumb(sub), ownerChip(sub)].filter((node) => node !== null);
}

// アイコンだけのボタン・リンクの名前のツールチップ。名前ごとに 1 つを作り、同じ名前のボタン・リンクで使い回す。
const tips = new Map();

function tipId(label) {
  let tip = tips.get(label);
  if (!tip) {
    tip = el("div", { class: "tip", id: `tip-${tips.size}`, popover: "hint", text: label });
    document.body.append(tip);
    tips.set(label, tip);
  }
  return tip.id;
}

// アイコンだけのボタン。押すとツールチップを閉じる。
function iconButton(label, iconName, onClick, cls) {
  return el(
    "button",
    {
      type: "button",
      class: cls ? `icon-btn ${cls}` : "icon-btn",
      "aria-label": label,
      interestfor: tipId(label),
      onclick: () => {
        const tip = tips.get(label);
        if (tip.matches(":popover-open")) tip.hidePopover();
        onClick();
      },
    },
    [icon(iconName)],
  );
}

/* 未視聴 */

function createUnwatched() {
  const kindsEl = document.getElementById("kinds");
  const summaryEl = document.getElementById("unw-summary");
  const countEl = document.getElementById("m-unw-count");
  const orderSelect = document.getElementById("order-m");
  const orderSeg = document.getElementById("order-seg");
  let groups = [];
  let order = store.get(ORDER_KEY, "new") === "old" ? "old" : "new";
  let collapsed = store.get(COLLAPSED_KEY, {});
  const expanded = new Set();
  let last = "";

  function applyOrder() {
    setPressed(orderSeg, "order", order);
    orderSelect.value = order;
  }

  function setOrder(value) {
    if (order === value) return;
    order = value;
    store.set(ORDER_KEY, order);
    applyOrder();
    load();
  }

  function setCollapsed(key, value) {
    if (value) collapsed[key] = true;
    else delete collapsed[key];
    collapsed = { ...collapsed };
    store.set(COLLAPSED_KEY, collapsed);
  }

  function removeVideo(videoId) {
    for (const group of groups) group.videos = group.videos.filter((v) => v.id !== videoId);
    groups = groups.filter((g) => g.videos.length > 0);
    render();
  }

  document.addEventListener("watched", (event) => removeVideo(event.detail.videoId));

  async function markWatched(video) {
    await jsend("POST", "/api/watched", { videoIds: [video.id] });
    removeVideo(video.id);
  }

  async function markAll(group) {
    const ok = await confirmDialog("視聴済みにします？", `${group.videos.length} 本を視聴済みにします`, "視聴済みにする");
    if (!ok) return;
    await jsend("POST", "/api/watched", { videoIds: group.videos.map((v) => v.id) });
    groups = groups.filter((g) => g !== group);
    render();
  }

  function videoRow(video) {
    return el("li", { class: "vrow", dataset: { vid: video.id, reg: String(video.registeredAt) } }, [
      videoThumb(video, "thumb"),
      el("div", { class: "vmeta" }, [
        videoLink(video, "vtitle", { text: video.title }),
        el("span", { class: "vdate", text: fmtDateTime(video.registeredAt) }),
      ]),
      iconButton("視聴済みにする", "checkCircle", () => markWatched(video)),
    ]);
  }

  function groupEl(group) {
    const sub = group.subscription;
    const key = `${sub.type}:${sub.id}`;
    const isCollapsed = collapsed[key] === true;
    const shown = expanded.has(key) ? group.videos : group.videos.slice(0, GROUP_LIMIT);
    const rest = group.videos.length - shown.length;
    const name = displayName(sub);
    // 名前。ユーザーの投稿動画は投稿者のアイコンの横に置く。
    const nameEl = el("span", { class: "gname", text: name });
    return el("div", { class: "card group", dataset: { key, collapsed: String(isCollapsed) } }, [
      el("header", {}, [
        el(
          "button",
          {
            type: "button",
            class: "gtoggle",
            "aria-expanded": String(!isCollapsed),
            onclick: () => {
              setCollapsed(key, !isCollapsed);
              render();
            },
          },
          [
            icon("chev", "chev"),
            listThumb(sub) ?? el("span", { class: "listthumb blank", "aria-hidden": "true" }),
            el("span", { class: "ownerslot" }, [ownerChip(sub), sub.type === "user" ? nameEl : null]),
            sub.type === "user" ? null : nameEl,
            el("span", { class: "badge gcount", text: String(group.videos.length) }),
          ],
        ),
        el(
          "a",
          {
            class: "icon-btn",
            href: `/subscriptions/${sub.type}/${sub.id}`,
            "aria-label": "登録の動画",
            interestfor: tipId("登録の動画"),
          },
          [icon("list")],
        ),
        iconButton("すべて視聴済みにする", "checkDouble", () => markAll(group), "markall"),
      ]),
      el("ul", { class: "glist" }, shown.map((video) => videoRow(video))),
      rest > 0
        ? el("button", {
            type: "button",
            class: "morebtn",
            text: `残り ${rest} 本を表示`,
            onclick: () => {
              expanded.add(key);
              render();
            },
          })
        : null,
    ]);
  }

  function render() {
    const total = groups.reduce((sum, g) => sum + g.videos.length, 0);
    setBadge(groups.reduce((sum, g) => sum + g.subscription.unwatchedCount, 0));
    summaryEl.textContent = `${groups.length} 個の登録・${total} 本`;
    countEl.textContent = `${total} 本`;
    const sections = KIND_ORDER.map((type) => {
      const gs = groups.filter((g) => g.subscription.type === type);
      if (gs.length === 0) return null;
      return el("section", { class: "kind", dataset: { type }, "aria-label": KIND_LABEL[type] }, [
        el("h2", { text: KIND_LABEL[type] }),
        ...gs.map(groupEl),
      ]);
    }).filter(Boolean);
    if (sections.length === 0) sections.push(el("p", { class: "emptymsg", text: "未視聴の動画はありません" }));
    kindsEl.replaceChildren(...sections);
  }

  async function load() {
    const next = await api(`/api/unwatched?order=${order}`);
    const json = JSON.stringify(next);
    if (json === last) return;
    last = json;
    groups = next;
    render();
  }

  for (const button of orderSeg.querySelectorAll("button")) {
    button.addEventListener("click", () => setOrder(button.dataset.order));
  }
  orderSelect.addEventListener("change", () => setOrder(orderSelect.value));
  applyOrder();
  load();
  return load;
}

/* 登録 */

function createSubscriptions() {
  const form = document.getElementById("reg-form");
  const urlInput = document.getElementById("url");
  const urlError = document.getElementById("url-error");
  const submitBtn = form.querySelector("button[type=submit]");
  const refreshAllBtn = document.getElementById("refresh-all");
  const lastFetchEl = document.getElementById("last-fetch");
  const countEl = document.getElementById("subs-count");
  const staleOnly = document.getElementById("stale-only");
  const staleLabel = document.getElementById("stale-label");
  const listEl = document.getElementById("sub-list");
  const bar = document.getElementById("batchbar");
  const selectAll = document.getElementById("select-all");
  const selCount = document.getElementById("sel-count");
  const batchEnable = document.getElementById("batch-enable");
  const batchDisable = document.getElementById("batch-disable");
  const batchDelete = document.getElementById("batch-delete");
  const sortSelect = document.getElementById("sub-sort");
  const dirEl = document.getElementById("sub-dir");

  let subs = [];
  let settings = { defaultIntervalSec: 3600, staleDays: 180 };
  const order = loadOrder(SUB_ORDER_KEY, SUB_ORDER_FIELDS, { field: "created", dir: "asc" });
  const selected = new Set();
  let last = "";

  const keyOf = (sub) => `${sub.type}:${sub.id}`;

  // 並びの項目ごとの値。値のない登録は null。
  const SUB_VALUE = {
    created: (sub) => sub.createdAt,
    latest: (sub) => sub.latestItemAt,
    owner: (sub) => (sub.owner === null ? null : sub.owner.name),
    name: displayName,
  };

  // 項目の値と向きで並べる。値のない登録は向きによらず末尾、文字列は `localeCompare(…, 'ja')`、数は引き算、同値は名前の昇順。
  function sortSubs(list) {
    const { field, dir } = order;
    const value = SUB_VALUE[field];
    const byName = (a, b) => displayName(a).localeCompare(displayName(b), "ja");
    const sign = dir === "asc" ? 1 : -1;
    return [...list].sort((a, b) => {
      const va = value(a);
      const vb = value(b);
      if (va === null || vb === null) return va === vb ? byName(a, b) : va === null ? 1 : -1;
      const cmp = typeof va === "number" ? va - vb : va.localeCompare(vb, "ja");
      return cmp !== 0 ? sign * cmp : byName(a, b);
    });
  }

  function shownSubs() {
    if (!staleOnly.checked) return sortSubs(subs);
    const cutoff = Date.now() - settings.staleDays * 86400000;
    return sortSubs(subs.filter((sub) => sub.latestItemAt !== null && sub.latestItemAt < cutoff));
  }

  function intervalSelect(sub) {
    const current = sub.intervalSec === null ? "" : String(sub.intervalSec);
    return el(
      "label",
      {},
      [
        "取得の間隔",
        el(
          "select",
          {
            "aria-label": `${displayName(sub)} の取得の間隔`,
            onchange: async (event) => {
              const value = event.target.value === "" ? null : Number(event.target.value);
              await patchSub(sub, { intervalSec: value });
              render();
            },
          },
          [
            el("option", { value: "", text: `既定（${intervalLabel(settings.defaultIntervalSec)}）`, selected: current === "" }),
            ...INTERVAL_OPTIONS.map(([value, label]) => el("option", { value: String(value), text: label, selected: current === String(value) })),
          ],
        ),
      ],
    );
  }

  function subRow(sub) {
    const key = keyOf(sub);
    const isSelected = selected.has(key);
    const name = displayName(sub);
    // 名前（「登録の動画」へのリンク）。ユーザーの投稿動画は投稿者のアイコンの横に置く。
    const nameLink = el("a", { class: "subname", href: `/subscriptions/${sub.type}/${sub.id}`, text: name });
    const row = el("div", { class: "subrow", dataset: { selected: String(isSelected) } }, [
      el("input", {
        class: "ck sub-check",
        type: "checkbox",
        "aria-label": `${name} を選ぶ`,
        checked: isSelected,
        onchange: (event) => {
          if (event.target.checked) selected.add(key);
          else selected.delete(key);
          row.dataset.selected = String(event.target.checked);
          updateBatchBar();
        },
      }),
      listThumb(sub) ?? el("span", { class: "listthumb blank", "aria-hidden": "true" }),
      el("div", { class: "subbody" }, [
        el("div", { class: "subtitlerow" }, [
          el("span", { class: "ownerslot" }, [ownerChip(sub), sub.type === "user" ? nameLink : null]),
          el("span", { class: "kindbadge", text: KIND_KINDBADGE[sub.type] }),
          sub.type === "user" ? null : nameLink,
          el("span", { class: "muted small subcount" }, [
            "未視聴 ",
            el("b", { class: "num strong", text: String(sub.unwatchedCount) }),
            ` / ${sub.videoCount}`,
          ]),
        ]),
        el("div", { class: "submeta" }, [
          el("span", {}, ["新着 ", el("span", { class: "num", text: sub.latestItemAt === null ? "—" : fmtDate(sub.latestItemAt) })]),
          el("span", {}, ["最後に取得 ", el("span", { class: "num", text: sub.fetchedAt === null ? "—" : fmtDateTime(sub.fetchedAt) })]),
          el("span", {}, ["次の取得 ", el("span", { class: "num", text: sub.nextFetchAt === null ? "—" : fmtDateTime(sub.nextFetchAt) })]),
        ]),
        sub.error === null
          ? null
          : el("p", {
              class: "errbox",
              role: "status",
              text: `取得に失敗しました（${sub.error.status} ${sub.error.code}）・${fmtDateTime(sub.error.at)}`,
            }),
        el("div", { class: "subops" }, [
          el("label", {}, [
            el("input", {
              class: "sw sw-enabled",
              type: "checkbox",
              checked: sub.enabled,
              "aria-label": `${name} の新着チェック`,
              onchange: async (event) => {
                await patchSub(sub, { enabled: event.target.checked });
                render();
              },
            }),
            "新着チェック",
          ]),
          el("label", {}, [
            el("input", {
              class: "sw",
              type: "checkbox",
              checked: sub.includeExisting,
              "aria-label": `${name} の登録前の動画も出す`,
              onchange: async (event) => {
                await patchSub(sub, { includeExisting: event.target.checked });
                render();
              },
            }),
            "登録前の動画も出す",
          ]),
          intervalSelect(sub),
        ]),
      ]),
      el("div", { class: "subactions" }, [
        el(
          "button",
          {
            type: "button",
            class: "btn-outline",
            onclick: async (event) => {
              event.target.closest("button").disabled = true;
              try {
                Object.assign(sub, await api(`/api/subscriptions/${sub.type}/${sub.id}/refresh`, { method: "POST" }));
              } finally {
                render();
              }
            },
          },
          [icon("refresh"), "今すぐ取得"],
        ),
        el("button", {
          type: "button",
          class: "btn-flat",
          text: "登録解除",
          onclick: async () => {
            await api(`/api/subscriptions/${sub.type}/${sub.id}`, { method: "DELETE" });
            subs = subs.filter((s) => s !== sub);
            selected.delete(key);
            render();
          },
        }),
      ]),
    ]);
    return el("li", { class: "subrow-wrap", dataset: { key } }, [row]);
  }

  function render() {
    const shown = shownSubs();
    countEl.textContent = String(shown.length);
    setBadge(subs.reduce((sum, sub) => sum + sub.unwatchedCount, 0));
    listEl.replaceChildren(...shown.map(subRow));
    updateBatchBar();
  }

  // 一括操作のバーと「すべて選ぶ」の状態を書き換える。
  function updateBatchBar() {
    const shown = shownSubs();
    const selectedShown = shown.filter((sub) => selected.has(keyOf(sub)));
    bar.dataset.selected = String(selectedShown.length > 0);
    selCount.hidden = selectedShown.length === 0;
    selCount.textContent = `${selectedShown.length} 件を選択中`;
    for (const button of [batchEnable, batchDisable, batchDelete]) button.hidden = selectedShown.length === 0;
    selectAll.checked = shown.length > 0 && selectedShown.length === shown.length;
  }

  // すべての登録の最後に取得した日時のうち最も新しいものと、その経過。
  function renderLastFetch(subs) {
    const fetched = subs.map((sub) => sub.fetchedAt).filter((at) => at !== null);
    const at = fetched.length === 0 ? null : Math.max(...fetched);
    lastFetchEl.textContent = at === null ? "最後の取得 —" : `最後の取得 ${fmtDateTime(at)}（${fmtAgo(at)}）`;
  }

  async function load() {
    const next = await Promise.all([api("/api/settings"), api("/api/subscriptions")]);
    const json = JSON.stringify(next);
    renderLastFetch(next[1]);
    if (json === last) return;
    last = json;
    [settings, subs] = next;
    staleLabel.textContent = `新着が ${settings.staleDays} 日ない登録だけ`;
    render();
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const target = parseListUrl(urlInput.value);
    if (target === null) {
      urlError.textContent = "マイリスト・シリーズ・ユーザーの投稿動画の URL を入れてください";
      urlError.hidden = false;
      return;
    }
    urlError.hidden = true;
    submitBtn.disabled = true;
    try {
      await jsend("PUT", `/api/subscriptions/${target.type}/${target.id}`, {});
      urlInput.value = "";
      await load();
    } catch (error) {
      const body = error.body;
      urlError.textContent =
        error.status === 502 && body
          ? `取得に失敗しました（${body.status} ${body.code}）`
          : "登録できませんでした";
      urlError.hidden = false;
    } finally {
      submitBtn.disabled = false;
    }
  });

  staleOnly.addEventListener("change", render);

  wireOrder(SUB_ORDER_KEY, sortSelect, dirEl, order, order.field, render);

  selectAll.addEventListener("change", () => {
    const shown = shownSubs();
    if (selectAll.checked) for (const sub of shown) selected.add(keyOf(sub));
    else for (const sub of shown) selected.delete(keyOf(sub));
    for (const wrap of listEl.children) {
      const isSelected = selected.has(wrap.dataset.key);
      wrap.querySelector(".sub-check").checked = isSelected;
      wrap.querySelector(".subrow").dataset.selected = String(isSelected);
    }
    updateBatchBar();
  });

  async function batch(action) {
    const targets = [...selected].map((key) => {
      const [type, id] = key.split(":");
      return { type, id };
    });
    if (targets.length === 0) return;
    if (action === "delete") {
      const ok = await confirmDialog("登録解除します？", `${targets.length} 件の登録を解除します`, "登録解除");
      if (!ok) return;
    }
    await jsend("POST", "/api/subscriptions/batch", { action, targets });
    if (action === "delete") selected.clear();
    await load();
  }

  batchEnable.addEventListener("click", () => batch("enable"));
  batchDisable.addEventListener("click", () => batch("disable"));
  batchDelete.addEventListener("click", () => batch("delete"));

  refreshAllBtn.addEventListener("click", async () => {
    refreshAllBtn.disabled = true;
    try {
      await api("/api/refresh", { method: "POST" });
    } catch {
      // 失敗しても 5 秒後にボタンを戻して読み直す
    }
    setTimeout(() => {
      refreshAllBtn.disabled = false;
      load();
    }, 5000);
  });

  load();
  return load;
}

/* 登録の動画 */

function createSubscriptionVideos(type, id) {
  const kindEl = document.getElementById("sv-kind");
  const nameEl = document.getElementById("sv-name");
  const mTitleEl = document.getElementById("sv-mtitle");
  const extEl = document.getElementById("sv-ext");
  const mediaEl = document.getElementById("sv-media");
  const countEl = document.getElementById("sv-count");
  const filterEl = document.getElementById("sv-filter");
  const selectWrap = document.getElementById("sv-selectwrap");
  const selectAll = document.getElementById("sv-select");
  const sortWrap = document.getElementById("sv-sortwrap");
  const sortSelect = document.getElementById("sv-sort");
  const dirEl = document.getElementById("sv-dir");
  const batchBar = document.getElementById("sv-batchbar");
  const selCount = document.getElementById("sv-sel-count");
  const batchWatchBtn = document.getElementById("sv-batch-watched");
  const batchUnwatchBtn = document.getElementById("sv-batch-unwatched");
  const bodyEl = document.getElementById("sv-body");
  const missingEl = document.getElementById("sv-missing");
  const tableEl = document.getElementById("sv-table");
  // テーブルと上端に並ぶ操作。404 と成功の両方で hidden を一括で書く。
  const panelEls = [tableEl, countEl, filterEl, selectWrap, sortWrap, dirEl];

  let sub = null;
  let videos = [];
  let filter = "all";
  const order = loadOrder(SV_ORDER_KEY, SV_ORDER_FIELDS, { field: "list", dir: "asc" });
  const selected = new Set();
  let last = "";

  // 「登録前の動画も出す」がオフで出さない既存の動画。
  const isExcluded = (video) => video.existing && !sub.includeExisting;

  // 「入れた日時」はマイリストだけ。ほかの登録は一覧の順に読み替える。
  const orderField = () => (type === "mylist" || order.field !== "added" ? order.field : "list");

  // 未視聴の件数は動画から導く。「対象外」の動画は数えない。
  const unwatchedTotal = () => videos.filter((video) => !video.watched && !isExcluded(video)).length;

  function updateCount() {
    countEl.replaceChildren("未視聴 ", el("b", { class: "num strong", text: String(unwatchedTotal()) }), ` / 全 ${sub.videoCount}`);
  }

  // 今の並びの動画。sort は安定なので、値の同じ動画は一覧の順のまま。
  function orderedVideos() {
    const field = orderField();
    const ordered = [...videos];
    if (field === "list") return order.dir === "desc" ? ordered.reverse() : ordered;
    const sign = order.dir === "asc" ? 1 : -1;
    const value = field === "posted" ? (video) => video.registeredAt : (video) => video.addedAt ?? 0;
    ordered.sort((a, b) => sign * (value(a) - value(b)));
    return ordered;
  }

  // 絞り込みで表示する動画と、今の並びでの行の添字。「未視聴」は対象でまだ視聴していない動画。
  function shownVideos(ordered) {
    const keep =
      filter === "unwatched"
        ? (video) => !video.watched && !isExcluded(video)
        : filter === "watched"
          ? (video) => video.watched
          : () => true;
    const shown = [];
    ordered.forEach((video, index) => {
      if (keep(video)) shown.push({ video, index });
    });
    return shown;
  }

  // 今の並びの先頭からその行までの視聴済みでない動画。絞り込みで隠れた行と「対象外」を含む。
  function upToTargets(ordered, index) {
    return ordered.slice(0, index + 1).filter((video) => !video.watched);
  }

  async function markUpTo(index) {
    const targets = upToTargets(orderedVideos(), index);
    const ok = await confirmDialog("視聴済みにします？", `${targets.length} 本を視聴済みにします`, "視聴済みにする");
    if (!ok) return;
    await sendWatched(targets, true);
  }

  // 視聴済みの付け外しをローカルに反映して描き直す。
  function applyWatched(targets, watched) {
    for (const video of targets) video.watched = watched;
    render();
    updateBadge();
  }

  // 視聴済みのまとめての付け外しを送り、ローカルに反映する。履歴は送らない。
  async function sendWatched(targets, watched) {
    await jsend(watched ? "POST" : "DELETE", "/api/watched", { videoIds: targets.map((video) => video.id) });
    applyWatched(targets, watched);
  }

  // 選んだ動画をまとめて付け外しする。確認は出さず、履歴は送らない。
  async function batch(watched) {
    const targets = videos.filter((video) => selected.has(video.id) && video.watched !== watched);
    selected.clear();
    if (targets.length === 0) {
      render();
      return;
    }
    await sendWatched(targets, watched);
  }

  async function toggleWatched(video) {
    await sendWatched([video], !video.watched);
  }

  function rowEl(video, index) {
    const isSelected = selected.has(video.id);
    const excluded = isExcluded(video);
    return el("tr", { class: "svrow", dataset: { vid: video.id, watched: String(video.watched) } }, [
      el("td", { class: "c-select" }, [
        el("input", {
          class: "ck sv-check",
          type: "checkbox",
          "aria-label": `${video.title} を選ぶ`,
          checked: isSelected,
          onchange: (event) => {
            if (event.target.checked) selected.add(video.id);
            else selected.delete(video.id);
            updateBatchBar(shownVideos(orderedVideos()));
          },
        }),
      ]),
      el("td", { class: "c-state" }, [
        el("div", { class: "stateline" }, [
          el(
            "button",
            {
              type: "button",
              class: "statebtn",
              "aria-pressed": String(video.watched),
              title: "押して切り替え",
              onclick: () => toggleWatched(video),
            },
            [video.watched ? icon("checkSmall") : null, video.watched ? "視聴済み" : "未視聴"],
          ),
          excluded ? el("span", { class: "excluded", text: "対象外" }) : null,
        ]),
        video.watched
          ? null
          : el("button", {
              type: "button",
              class: "uptobtn",
              text: "ここまで視聴",
              onclick: () => markUpTo(index),
            }),
      ]),
      el("td", { class: "c-thumb" }, [videoThumb(video, "thumb-sm")]),
      el("td", { class: "c-title" }, [videoLink(video, "rowtitle", { text: video.title })]),
      el("td", { class: "c-dur", text: fmtDuration(video.duration) }),
      el("td", { class: "c-date datecell" }, [
        fmtDateTime(video.registeredAt),
        type === "mylist" && video.addedAt !== null ? el("div", { class: "added", text: `マイリスト ${fmtDateTime(video.addedAt)}` }) : null,
      ]),
    ]);
  }

  function render() {
    updateCount();
    const shown = shownVideos(orderedVideos());
    bodyEl.replaceChildren(...shown.map((entry) => rowEl(entry.video, entry.index)));
    updateBatchBar(shown);
  }

  // 一括操作のバーと「すべて選ぶ」の状態を書き換える。バーは 0 件で隠れる。
  function updateBatchBar(shown) {
    const count = videos.filter((video) => selected.has(video.id)).length;
    batchBar.hidden = count === 0;
    selCount.textContent = `${count} 件を選択中`;
    selectAll.checked = shown.length > 0 && shown.every((entry) => selected.has(entry.video.id));
  }

  async function load() {
    let nextSub;
    try {
      nextSub = await api(`/api/subscriptions/${type}/${id}`);
    } catch (error) {
      if (error.status === 404) {
        missingEl.hidden = false;
        for (const element of panelEls) element.hidden = true;
        batchBar.hidden = true;
      }
      return;
    }
    const nextVideos = await api(`/api/subscriptions/${type}/${id}/videos?state=all`);
    const json = JSON.stringify([nextSub, nextVideos]);
    if (json === last) return;
    last = json;
    sub = nextSub;
    videos = nextVideos;
    missingEl.hidden = true;
    for (const element of panelEls) element.hidden = false;
    kindEl.textContent = KIND_KINDBADGE[type];
    const name = displayName(sub);
    nameEl.textContent = name;
    mTitleEl.textContent = name;
    extEl.href = listUrl(type, sub.id);
    mediaEl.replaceChildren(...listMediaNodes(sub));
    mediaEl.hidden = false;
    render();
    updateBadge();
  }

  // 動画のリンクを開いて履歴を送ったら、その行を視聴済みとして扱い、描き直す。
  document.addEventListener("watched", (event) => {
    const video = videos.find((v) => v.id === event.detail.videoId);
    if (video !== undefined && !video.watched) {
      video.watched = true;
      render();
    }
  });

  for (const button of filterEl.querySelectorAll("button")) {
    button.addEventListener("click", () => {
      if (filter === button.dataset.state) return;
      filter = button.dataset.state;
      setPressed(filterEl, "state", filter);
      selected.clear();
      render();
    });
  }

  selectAll.addEventListener("change", () => {
    const shown = shownVideos(orderedVideos());
    for (const { video } of shown) {
      if (selectAll.checked) selected.add(video.id);
      else selected.delete(video.id);
    }
    for (const row of bodyEl.children) row.querySelector(".sv-check").checked = selected.has(row.dataset.vid);
    updateBatchBar(shown);
  });

  batchWatchBtn.addEventListener("click", () => batch(true));
  batchUnwatchBtn.addEventListener("click", () => batch(false));

  // 残りの並びを選択に出す。「入れた日時」はマイリストだけ。
  sortSelect.querySelector('option[value="added"]').hidden = type !== "mylist";
  wireOrder(SV_ORDER_KEY, sortSelect, dirEl, order, orderField(), render);

  load();
  return load;
}

/* 履歴 */

function createHistory() {
  const histEl = document.getElementById("hist");
  let views = [];
  let last = "";

  function render() {
    const days = new Map();
    const today = fmtDate(Date.now());
    for (const view of views) {
      const day = fmtDate(view.at);
      if (!days.has(day)) days.set(day, []);
      days.get(day).push(view);
    }
    histEl.replaceChildren(
      ...[...days.entries()].map(([day, items]) =>
        el("section", {}, [
          el("h2", { text: day === today ? "今日" : day }),
          el(
            "ul",
            {},
            items.map((view) => {
              const video = { id: view.videoId, title: view.title, thumbnailUrl: view.thumbnailUrl };
              return el("li", { class: "histrow", dataset: { vid: view.videoId } }, [
                videoThumb(video, "thumb-sm"),
                el("div", { class: "histbody" }, [
                  videoLink(video, "vtitle", { text: view.title }),
                  el("div", { class: "histmeta" }, [
                    el("span", { class: "num", text: fmtClock(view.at) }),
                    el("span", { class: view.source === "extension" ? "chip chip-ext" : "chip", text: view.source === "extension" ? "拡張" : "Web UI" }),
                  ]),
                ]),
                el("button", {
                  type: "button",
                  class: "unwatchbtn",
                  text: "未視聴に戻す",
                  onclick: async (event) => {
                    await api(`/api/watched/${view.videoId}`, { method: "DELETE" });
                    const button = event.target.closest("button");
                    button.disabled = true;
                  },
                }),
              ]);
            }),
          ),
        ]),
      ),
    );
  }

  async function load() {
    const next = await api("/api/views");
    const json = JSON.stringify(next);
    if (json === last) return;
    last = json;
    views = next;
    render();
    updateBadge();
  }

  load();
  return load;
}

/* ログ */

function createLogs() {
  const filterEl = document.getElementById("log-filter");
  const listEl = document.getElementById("log-list");
  const moreBtn = document.getElementById("log-more");
  const stored = store.get(LOG_LEVEL_KEY, "debug");
  let level = LOG_LEVELS.includes(stored) ? stored : "debug";

  function logRow(entry) {
    return el("li", { class: "logrow", dataset: { id: entry.id, level: entry.level } }, [
      el("span", { class: "logat num", text: fmtDateTimeSec(entry.at) }),
      el("span", { class: `loglevel loglevel-${entry.level}`, text: entry.level }),
      el("span", { class: "logmsg", text: entry.message }),
    ]);
  }

  const query = (params) => `/api/logs?${new URLSearchParams({ level, limit: String(LOG_PAGE), ...params })}`;

  // 新しい順に 200 件を出し直す。
  async function reset() {
    const entries = await api(query({}));
    listEl.replaceChildren(...entries.map(logRow));
    moreBtn.hidden = entries.length < LOG_PAGE;
  }

  // 出ているものより新しいログを先頭に足す。200 件を超えて新しいものがあれば出し直す。
  async function load() {
    const newest = listEl.firstElementChild?.dataset.id;
    if (newest === undefined) return reset();
    const entries = await api(query({ after: newest }));
    if (entries.length >= LOG_PAGE) return reset();
    listEl.prepend(...entries.map(logRow));
  }

  moreBtn.addEventListener("click", async () => {
    moreBtn.disabled = true;
    try {
      const entries = await api(query({ before: listEl.lastElementChild.dataset.id }));
      listEl.append(...entries.map(logRow));
      moreBtn.hidden = entries.length < LOG_PAGE;
    } finally {
      moreBtn.disabled = false;
    }
  });

  for (const button of filterEl.querySelectorAll("button")) {
    button.addEventListener("click", () => {
      if (level === button.dataset.level) return;
      level = button.dataset.level;
      store.set(LOG_LEVEL_KEY, level);
      setPressed(filterEl, "level", level);
      reset();
    });
  }
  setPressed(filterEl, "level", level);

  reset();
  updateBadge();
  return () => Promise.all([load(), updateBadge()]);
}

/* 設定 */

function createSettings() {
  const intervalEl = document.getElementById("set-interval");
  const staleEl = document.getElementById("set-stale");
  const viewsMaxCountEl = document.getElementById("set-views-max-count");
  const viewsMaxDaysEl = document.getElementById("set-views-max-days");
  const logLevelEl = document.getElementById("set-log-level");
  const logsMaxCountEl = document.getElementById("set-logs-max-count");
  const logsMaxDaysEl = document.getElementById("set-logs-max-days");
  const importBtn = document.getElementById("import-btn");
  const importFile = document.getElementById("import-file");
  const importMsg = document.getElementById("import-msg");
  const wipeBtn = document.getElementById("wipe-btn");
  const wipeDialog = document.getElementById("wipe");
  const valueOrEmpty = (value) => (value === null ? "" : String(value));
  const selectOrNull = (el) => (el.value === "" ? null : Number(el.value));

  function apply(settings) {
    intervalEl.value = String(settings.defaultIntervalSec);
    staleEl.value = String(settings.staleDays);
    viewsMaxCountEl.value = valueOrEmpty(settings.viewsMaxCount);
    viewsMaxDaysEl.value = valueOrEmpty(settings.viewsMaxDays);
  }

  function applyLog(settings) {
    logLevelEl.value = settings.level;
    logsMaxCountEl.value = valueOrEmpty(settings.maxCount);
    logsMaxDaysEl.value = valueOrEmpty(settings.maxDays);
  }

  // `path` の設定を読み書きする。応答が前と違うときだけ `show` で選択に反映する。
  function synced(path, show) {
    let last = "";
    const reflect = (next) => {
      const json = JSON.stringify(next);
      if (json === last) return;
      last = json;
      show(next);
    };
    return {
      load: async () => reflect(await api(path)),
      patch: async (body) => reflect(await jsend("PATCH", path, body)),
    };
  }

  const { load: loadSettings, patch } = synced("/api/settings", apply);
  const { load: loadLogSettings, patch: patchLog } = synced("/api/log-settings", applyLog);

  async function load() {
    await Promise.all([loadSettings(), loadLogSettings()]);
    updateBadge();
  }

  intervalEl.addEventListener("change", () => patch({ defaultIntervalSec: Number(intervalEl.value) }));
  staleEl.addEventListener("change", () => patch({ staleDays: Number(staleEl.value) }));
  viewsMaxCountEl.addEventListener("change", () => patch({ viewsMaxCount: selectOrNull(viewsMaxCountEl) }));
  viewsMaxDaysEl.addEventListener("change", () => patch({ viewsMaxDays: selectOrNull(viewsMaxDaysEl) }));
  logLevelEl.addEventListener("change", () => patchLog({ level: logLevelEl.value }));
  logsMaxCountEl.addEventListener("change", () => patchLog({ maxCount: selectOrNull(logsMaxCountEl) }));
  logsMaxDaysEl.addEventListener("change", () => patchLog({ maxDays: selectOrNull(logsMaxDaysEl) }));

  importBtn.addEventListener("click", () => importFile.click());

  importFile.addEventListener("change", async () => {
    const file = importFile.files[0];
    importFile.value = "";
    if (file === undefined) return;
    try {
      const counts = await jsend("POST", "/api/import", JSON.parse(await file.text()));
      importMsg.className = "okmsg";
      importMsg.textContent = `登録 ${counts.subscriptions}・視聴済み ${counts.watched}・履歴 ${counts.views}・再生位置 ${counts.positions} 件を取り込みました`;
    } catch {
      importMsg.className = "errbox";
      importMsg.textContent = "読み込めないファイルです";
    }
    importMsg.hidden = false;
  });

  wipeBtn.addEventListener("click", () => wipeDialog.showModal());

  wipeDialog.addEventListener("close", async () => {
    const ok = wipeDialog.returnValue === "ok";
    wipeDialog.returnValue = "";
    if (!ok) return;
    await api("/api/data", { method: "DELETE" });
    importMsg.hidden = true;
    await load();
  });

  load();
  return load;
}

/* 起動 */

const screen = document.body.dataset.screen;
let reload = null;
if (screen === "unwatched") reload = createUnwatched();
else if (screen === "subscriptions") reload = createSubscriptions();
else if (screen === "subscription-videos") reload = createSubscriptionVideos(...location.pathname.match(/^\/subscriptions\/(mylist|series|user)\/([^/]+)/).slice(1));
else if (screen === "history") reload = createHistory();
else if (screen === "logs") reload = createLogs();
else if (screen === "settings") reload = createSettings();

function silentReload() {
  if (document.querySelector("dialog[open]") !== null) return;
  Promise.resolve(reload()).catch(() => {});
}

setInterval(() => {
  if (!document.hidden) silentReload();
}, 60000);

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") silentReload();
});
