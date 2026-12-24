// API とファイルの型。import は持たない。

export type ListType = "mylist" | "series" | "user";
export type ViewSource = "extension" | "webui";
export type LogLevel = "debug" | "info" | "warn" | "error";

// 一覧の種類と ID。
export interface ListKey {
  type: ListType;
  id: string;
}

export interface SubscriptionError {
  status: number;
  code: string;
  at: number;
}

// 一覧の投稿者。
export interface ListOwner {
  id: string;
  name: string;
  iconUrl: string | null;
}

export interface Subscription {
  type: ListType;
  id: string;
  name: string;
  includeExisting: boolean;
  enabled: boolean;
  intervalSec: number | null;
  createdAt: number;
  fetchedAt: number | null;
  nextFetchAt: number | null;
  latestItemAt: number | null;
  error: SubscriptionError | null;
  unwatchedCount: number;
  videoCount: number;
  thumbnailUrl: string | null;
  owner: ListOwner | null;
}

export interface Video {
  id: string;
  title: string;
  duration: number;
  registeredAt: number;
  addedAt: number | null;
  thumbnailUrl: string;
  watched: boolean;
  existing: boolean;
}

export interface UnwatchedGroup {
  subscription: Subscription;
  videos: Video[];
}

export interface View {
  videoId: string;
  title: string;
  thumbnailUrl: string | null;
  at: number;
  source: ViewSource;
}

export interface Position {
  videoId: string;
  sec: number;
  at: number;
}

export interface Settings {
  defaultIntervalSec: number;
  staleDays: number;
  viewsMaxCount: number | null;
  viewsMaxDays: number | null;
}

// ファイルの `settings`。`viewsMaxCount`・`viewsMaxDays` を持たないファイルもあり、その 2 つは今の値のままにする。
export interface FileSettings {
  defaultIntervalSec: number;
  staleDays: number;
  viewsMaxCount?: number | null;
  viewsMaxDays?: number | null;
}

// ログ 1 件。`id` は記録の順の番号。
export interface LogEntry {
  id: number;
  at: number;
  level: LogLevel;
  message: string;
}

export interface LogSettings {
  level: LogLevel;
  maxCount: number | null;
  maxDays: number | null;
}

export interface ExportSubscription {
  type: ListType;
  id: string;
  includeExisting: boolean;
  enabled: boolean;
  intervalSec: number | null;
  createdAt: number;
}

export interface ExportWatched {
  videoId: string;
  at: number;
}

export interface ExportData {
  format: "nico-list";
  version: 1;
  exportedAt: number;
  settings: FileSettings;
  subscriptions: ExportSubscription[];
  watched: ExportWatched[];
  views: View[];
  positions: Position[];
}
