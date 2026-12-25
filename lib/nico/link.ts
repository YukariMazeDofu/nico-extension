import { HOST, ORIGIN } from './urls';

const WATCH_PATH = /^\/(?:watch\/((?:sm|nm|so|ss)\d+)|shorts\/(ss\d+))\/?$/;
const FROM = /^\d+(?:\.\d+)?$/;
/** `/watch/{id}`・`/shorts/{id}` のページ遷移のリダイレクト先（`request-rules.ts`）のパスとフラグメント */
const DIRECT_PATH = '/robots.txt';
const DIRECT_HASH = /^#nico-ext-watch\/((?:sm|nm|so|ss)\d+)(\?.*)?$/;

export function watchIdFromAnchor(a: HTMLAnchorElement): string | undefined {
  if (a.hostname !== HOST) return undefined;
  const [, watchId, shortsId] = WATCH_PATH.exec(a.pathname) ?? [];
  return watchId ?? shortsId;
}

/** 直接開いたときのリダイレクト先の URL から、動画 ID とクエリ（`?` 付き。なければ `''`）を取る */
export function directWatchOf(url: Pick<Location, 'pathname' | 'hash'>): { videoId: string; search: string } | undefined {
  if (url.pathname !== DIRECT_PATH) return undefined;
  const [, videoId, search = ''] = DIRECT_HASH.exec(url.hash) ?? [];
  return videoId ? { videoId, search } : undefined;
}

/** URL のクエリの `from`（秒、整数）。0 以上の数でなければ `undefined` */
export function fromSecOf(href: string): number | undefined {
  const value = new URL(href, ORIGIN).searchParams.get('from');
  return value !== null && FROM.test(value) ? Math.floor(Number(value)) : undefined;
}
