// 通信で受け取る値の検査と、ファイルの形・共有する値の定義。
import type { ExportData, ListKey, View, ViewSource } from "./types.ts";

export const LIST_TYPES: readonly string[] = ["mylist", "series", "user"];
export const INTERVALS: readonly number[] = [3600, 10800, 21600, 43200, 86400, 604800];
export const STALE_DAYS: readonly number[] = [30, 90, 180, 365];
export const VIEWS_MAX_COUNTS: readonly number[] = [100, 500, 1000, 5000, 10000];
export const VIEWS_MAX_DAYS: readonly number[] = [1, 3, 7, 30, 90, 365];
export const LIST_ID = /^\d{1,32}$/;
export const VIDEO_ID = /^[A-Za-z0-9_]+$/;

export type ParseResult = { ok: true; data: ExportData } | { ok: false; error: string };

// ファイル名は nico-list-{YYYYMMDD-HHmmss}.json（サーバーの時刻）。
export function exportFilename(at: number): string {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `nico-list-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.json`;
}

// `intervalSec` は null か既定の 6 つの値。`MIN_INTERVAL_SEC` が既定より小さいときは、その値以上の整数も受け付ける。
export function intervalOk(value: unknown, minIntervalSec: number): boolean {
  if (value === null) return true;
  if (typeof value !== "number" || !Number.isInteger(value)) return false;
  return INTERVALS.includes(value) || (minIntervalSec < 3600 && value >= minIntervalSec);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

// 一覧の種類と ID。
export function isListKey(value: unknown): value is ListKey {
  return (
    isRecord(value) &&
    typeof value.type === "string" &&
    LIST_TYPES.includes(value.type) &&
    typeof value.id === "string" &&
    LIST_ID.test(value.id)
  );
}

// 通信で受け取る履歴 1 件。`thumbnailUrl` は省ける。
interface ViewInput {
  videoId: string;
  title: string;
  thumbnailUrl?: string | null;
  at: number;
  source: ViewSource;
}

// 履歴 1 件の形。`thumbnailUrl` は省ける。
export function isView(value: unknown): value is ViewInput {
  return (
    isRecord(value) &&
    typeof value.videoId === "string" &&
    VIDEO_ID.test(value.videoId) &&
    typeof value.title === "string" &&
    (value.thumbnailUrl === undefined || value.thumbnailUrl === null || typeof value.thumbnailUrl === "string") &&
    isInteger(value.at) &&
    (value.source === "extension" || value.source === "webui")
  );
}

// 受け取った履歴 1 件を `View` にする。サムネイルの URL の欠けは null。
export function toView(value: ViewInput): View {
  return {
    videoId: value.videoId,
    title: value.title,
    thumbnailUrl: value.thumbnailUrl ?? null,
    at: value.at,
    source: value.source,
  };
}

// 設定の取得の間隔の既定。
export function isDefaultInterval(value: unknown): value is number {
  return typeof value === "number" && INTERVALS.includes(value);
}

// 設定の新着のない登録の期間。
export function isStaleDays(value: unknown): value is number {
  return typeof value === "number" && STALE_DAYS.includes(value);
}

// 設定の履歴に残す件数。`null` は無制限。
export function isViewsMaxCount(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && VIEWS_MAX_COUNTS.includes(value));
}

// 設定の履歴に残す期間（日）。`null` は無制限。
export function isViewsMaxDays(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && VIEWS_MAX_DAYS.includes(value));
}

// `format`・`version`・項目の形を確かめる。取り込みの間隔の受け付けは API と同じ規則。
export function parseExportData(raw: unknown, minIntervalSec: number): ParseResult {
  const fail = (error: string): ParseResult => ({ ok: false, error });
  if (!isRecord(raw)) return fail("ファイルが object でない");
  if (raw.format !== "nico-list") return fail("format が違う");
  if (raw.version !== 1) return fail("version が違う");
  if (!isInteger(raw.exportedAt)) return fail("exportedAt の形が違う");

  const settings = raw.settings;
  if (!isRecord(settings) || !isDefaultInterval(settings.defaultIntervalSec) || !isStaleDays(settings.staleDays)) {
    return fail("settings の形が違う");
  }
  if ("viewsMaxCount" in settings && !isViewsMaxCount(settings.viewsMaxCount)) return fail("settings の viewsMaxCount の形が違う");
  if ("viewsMaxDays" in settings && !isViewsMaxDays(settings.viewsMaxDays)) return fail("settings の viewsMaxDays の形が違う");

  if (!Array.isArray(raw.subscriptions)) return fail("subscriptions が配列でない");
  for (const item of raw.subscriptions) {
    if (!isRecord(item)) return fail("subscriptions の項目の形が違う");
    if (!isListKey(item)) return fail("subscriptions の type・id が違う");
    if (typeof item.includeExisting !== "boolean" || typeof item.enabled !== "boolean") {
      return fail("subscriptions の includeExisting・enabled の形が違う");
    }
    if (!intervalOk(item.intervalSec, minIntervalSec)) return fail("subscriptions の intervalSec の形が違う");
    if (!isInteger(item.createdAt)) return fail("subscriptions の createdAt の形が違う");
  }

  if (!Array.isArray(raw.watched)) return fail("watched が配列でない");
  for (const item of raw.watched) {
    if (!isRecord(item) || typeof item.videoId !== "string" || !VIDEO_ID.test(item.videoId) || !isInteger(item.at)) {
      return fail("watched の項目の形が違う");
    }
  }

  if (!Array.isArray(raw.views)) return fail("views が配列でない");
  const views: View[] = [];
  for (const item of raw.views) {
    if (!isView(item)) return fail("views の項目の形が違う");
    views.push(toView(item));
  }

  return { ok: true, data: { ...(raw as unknown as ExportData), views } };
}
