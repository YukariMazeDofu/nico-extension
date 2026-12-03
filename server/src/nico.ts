// 一覧の API（docs/spec/niconico/lists.md）の呼び出しと、動画の形の変換。
// ニコニコへのリクエストどうしは `setRequestGapMs` の間隔以上空ける。

const BASE = "https://nvapi.nicovideo.jp";
const MAX_PAGES = 200;

let requestGapMs = 1000;
let lastRequestAt = 0;

export function setRequestGapMs(ms: number): void {
  requestGapMs = ms;
}

export class NicoError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string) {
    super(`nvapi ${status} ${code}`);
    this.status = status;
    this.code = code;
  }
}

interface Json {
  [key: string]: unknown;
}

function asRecord(value: unknown): Json {
  return typeof value === "object" && value !== null ? (value as Json) : {};
}

async function request(path: string): Promise<Json> {
  const wait = lastRequestAt + requestGapMs - Date.now();
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  lastRequestAt = Date.now();
  console.log("nico_request", lastRequestAt, path);
  const response = await fetch(`${BASE}${path}`, { headers: { "X-Frontend-Id": "6" } });
  const text = await response.text();
  let json: Json;
  try {
    json = JSON.parse(text) as Json;
  } catch {
    json = {};
  }
  if (!response.ok) {
    const meta = asRecord(json.meta);
    throw new NicoError(response.status, typeof meta.errorCode === "string" ? meta.errorCode : "UNKNOWN");
  }
  return asRecord(json.data);
}

export interface NicoVideo {
  id: string;
  title: string;
  duration: number;
  registeredAt: number;
  thumbnailUrl: string;
}

function toVideo(raw: unknown): NicoVideo {
  const video = asRecord(raw);
  if (typeof video.id !== "string" || typeof video.title !== "string" || typeof video.registeredAt !== "string") {
    throw new NicoError(0, "BAD_RESPONSE");
  }
  const thumbnail = asRecord(video.thumbnail);
  return {
    id: video.id,
    title: video.title,
    duration: typeof video.duration === "number" ? video.duration : 0,
    registeredAt: Date.parse(video.registeredAt),
    thumbnailUrl: typeof thumbnail.listingUrl === "string" ? thumbnail.listingUrl : "",
  };
}

export interface FetchedItem {
  video: NicoVideo;
  addedAt: number | null;
}

export interface FetchedList {
  name: string;
  total: number;
  items: FetchedItem[];
}

export async function fetchMylist(id: string): Promise<FetchedList> {
  const items: FetchedItem[] = [];
  let name = "";
  let total = 0;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const data = await request(`/v2/mylists/${id}?page=${page}&pageSize=100`);
    const mylist = asRecord(data.mylist);
    if (typeof mylist.name === "string") name = mylist.name;
    if (typeof mylist.totalItemCount === "number") total = mylist.totalItemCount;
    const rawItems = Array.isArray(mylist.items) ? mylist.items : [];
    for (const item of rawItems) {
      const entry = asRecord(item);
      items.push({
        video: toVideo(entry.video),
        addedAt: typeof entry.addedAt === "string" ? Date.parse(entry.addedAt) : null,
      });
    }
    if (mylist.hasNext !== true || rawItems.length === 0) break;
  }
  return { name, total, items };
}

export async function fetchSeries(id: string): Promise<FetchedList> {
  const items: FetchedItem[] = [];
  let name = "";
  let total = 0;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const data = await request(`/v2/series/${id}?page=${page}&pageSize=100`);
    const detail = asRecord(data.detail);
    if (typeof detail.title === "string") name = detail.title;
    if (typeof data.totalCount === "number") total = data.totalCount;
    const rawItems = Array.isArray(data.items) ? data.items : [];
    for (const item of rawItems) items.push({ video: toVideo(asRecord(item).video), addedAt: null });
    if (rawItems.length === 0 || items.length >= total) break;
  }
  return { name, total, items };
}

export interface UserVideosPage {
  videos: NicoVideo[];
  total: number;
}

export async function fetchUserVideosPage(id: string, page: number): Promise<UserVideosPage> {
  const data = await request(`/v3/users/${id}/videos?sortKey=registeredAt&sortOrder=desc&page=${page}&pageSize=100`);
  const rawItems = Array.isArray(data.items) ? data.items : [];
  return {
    videos: rawItems.map((item) => toVideo(asRecord(item).essential)),
    total: typeof data.totalCount === "number" ? data.totalCount : 0,
  };
}

// ユーザーの名前。削除済み・非公開のユーザーは 404 になる。
export async function fetchUserName(id: string): Promise<string> {
  const user = asRecord((await request(`/v1/users/${id}`)).user);
  if (typeof user.nickname !== "string") throw new NicoError(0, "BAD_RESPONSE");
  return user.nickname;
}
