import type { OwnerAndSeries, VideoSummary, WatchData } from '@/lib/nico/watch';
import { ORIGIN, watchUrl } from '@/lib/nico/urls';
import { el, link, textButton } from './dom';
import { formatCount, formatDateTime } from './format';
import { type IconName, icon } from './icons';
import { mountTags } from './tags';

const ALLOWED_TAGS = new Set(['A', 'B', 'BR', 'DIV', 'EM', 'FONT', 'I', 'P', 'S', 'SPAN', 'STRONG', 'U']);
const COLOR = /^(#[0-9a-f]{3,8}|[a-z]+)$/i;
const SEEK_TIME = /^(?:(\d+):)?(\d+):(\d{2})$/;

/** `m:ss`・`h:mm:ss` を秒にする。形が違えば `undefined`。 */
function parseSeekTime(text: string): number | undefined {
  const m = SEEK_TIME.exec(text);
  if (!m) return undefined;
  return Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

function seekTimeButton(seconds: number) {
  const b = textButton('seek-time');
  b.title = 'この位置へ移動';
  b.dataset.seconds = String(seconds);
  return b;
}

function watchLink(v: VideoSummary, label: string) {
  const a = link(watchUrl(v.id), '', 'series-video');
  a.title = v.title;
  a.append(el('small', '', label), el('span', '', v.title));
  return a;
}

/**
 * 説明文の HTML を、許可した要素と属性（`a` の http(s) の `href`、`font` の `color`）だけで組み直す。
 * `a.seekTime` は `data-seektime` の秒数を `data-seconds` に持つ `button.seek-time` にする。
 */
function sanitizeDescription(html: string): DocumentFragment {
  const src = new DOMParser().parseFromString(html, 'text/html').body;
  const copy = (from: Node, to: Node) => {
    for (const n of from.childNodes) {
      if (n.nodeType === Node.TEXT_NODE) {
        to.appendChild(document.createTextNode(n.textContent ?? ''));
      } else if (n instanceof Element) {
        if (!ALLOWED_TAGS.has(n.tagName)) {
          copy(n, to);
          continue;
        }
        let e: HTMLElement;
        if (n.tagName === 'A' && n.classList.contains('seekTime')) {
          const seconds = parseSeekTime(n.getAttribute('data-seektime') ?? '');
          if (seconds === undefined) {
            copy(n, to);
            continue;
          }
          e = seekTimeButton(seconds);
        } else if (n.tagName === 'A') {
          const href = URL.parse(n.getAttribute('href') ?? '', ORIGIN);
          if (!href || !/^https?:$/.test(href.protocol)) {
            copy(n, to);
            continue;
          }
          e = link(href.href, '');
        } else {
          e = document.createElement(n.tagName.toLowerCase());
          const color = n.tagName === 'FONT' ? n.getAttribute('color') : null;
          if (color && COLOR.test(color)) e.style.color = color;
        }
        copy(n, e);
        to.appendChild(e);
      }
    }
  };
  const out = document.createDocumentFragment();
  copy(src, out);
  return out;
}

function stat(name: IconName, label: string, value: number) {
  const e = el('span', 'stat');
  e.title = label;
  e.append(icon(name), formatCount(value));
  return e;
}

/** `[動画名](URL)`。動画名の `\`・`[`・`]` は前に `\` を付ける。 */
const markdownLink = (title: string, url: string) => `[${title.replace(/[\\[\]]/g, '\\$&')}](${url})`;

/** 動画名と URL を Markdown のリンクの形でクリップボードにコピーし、結果を `notify` に渡す。 */
export function copyWatchLink(w: WatchData, notify: (msg: string) => void) {
  navigator.clipboard.writeText(markdownLink(w.title, watchUrl(w.videoId))).then(
    () => notify('リンクをコピーしました'),
    () => notify('リンクをコピーできませんでした'),
  );
}

/** 上段: タイトル・投稿日時と各カウント（いいね！を除く）・タグ。タイトルを押すと Markdown のリンクをコピーし、結果を `notify` に渡す。 */
export function renderHeader(root: HTMLElement, w: WatchData, notify: (msg: string) => void, signal: AbortSignal) {
  const { info } = w;
  const meta = el('div', 'meta');
  meta.append(
    el('span', 'date', formatDateTime(info.registeredAt)),
    stat('play', '再生', info.count.view),
    stat('comment', 'コメント', info.count.comment),
    stat('mylist', 'マイリスト', info.count.mylist),
  );
  const title = el('h1', 'title', w.title);
  title.title = `${w.title}\nクリックで Markdown のリンクをコピー`;
  title.addEventListener('click', () => copyWatchLink(w, notify));
  root.replaceChildren(title, meta, mountTags(info.tags, signal));
}

function ownerLink(o: NonNullable<OwnerAndSeries['owner']>) {
  const owner = link(o.url, '', 'owner');
  const avatar = el('img', 'owner-icon');
  avatar.src = o.iconUrl;
  avatar.alt = '';
  const name = el('span', 'owner-name', o.name);
  name.append(el('small', '', o.kind === 'channel' ? 'チャンネル' : '投稿者'));
  owner.append(avatar, name);
  return owner;
}

function seriesFact(s: NonNullable<OwnerAndSeries['series']>) {
  const series = el('dd');
  series.append(link(s.url, s.title));
  const nav = el('div', 'series-nav');
  if (s.prev) nav.append(watchLink(s.prev, '前'));
  if (s.next) nav.append(watchLink(s.next, '次'));
  if (nav.childElementCount) series.append(nav);
  return [el('dt', '', 'シリーズ'), series];
}

/**
 * 右側: 投稿者・ジャンル・シリーズ・説明文。説明文の再生位置を押すと `seekTo` を呼ぶ。
 * 投稿者とシリーズは `ownerAndSeries` が届いたら出す。それまで投稿者の欄は高さだけを空ける。
 */
export function renderPanel(root: HTMLElement, { info, ownerAndSeries }: WatchData, seekTo: (seconds: number) => void) {
  const ownerSlot = el('div', 'owner');
  const facts = el('dl', 'facts');
  if (info.genre) facts.append(el('dt', '', 'ジャンル'), el('dd', '', info.genre));
  facts.hidden = !facts.childElementCount;
  const description = el('div', 'description');
  description.append(sanitizeDescription(info.description));
  description.addEventListener('click', (e) => {
    const b = (e.target as Element).closest<HTMLElement>('.seek-time');
    if (b) seekTo(Number(b.dataset.seconds));
  });
  root.replaceChildren(ownerSlot, facts, description);
  ownerAndSeries.then(({ owner, series }) => {
    if (owner) ownerSlot.replaceWith(ownerLink(owner));
    else ownerSlot.remove();
    if (series) facts.append(...seriesFact(series));
    facts.hidden = !facts.childElementCount;
  });
}
