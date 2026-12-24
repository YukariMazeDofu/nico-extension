// SQLite のスキーマの作成と読み書き。prepared statement は起動時に 1 回だけ作る。
import { DatabaseSync, type StatementResultingChanges, type StatementSync } from "node:sqlite";
import { ACCOUNT_ID } from "./account.ts";
import type { NicoVideo } from "./nico.ts";
import { LOG_LEVELS } from "./transfer.ts";
import type {
  ExportData,
  ExportSubscription,
  ListKey,
  ListOwner,
  ListType,
  LogEntry,
  LogLevel,
  LogSettings,
  Position,
  Settings,
  Subscription,
  UnwatchedGroup,
  Video,
  View,
} from "./types.ts";

export const DEFAULT_SETTINGS: Settings = { defaultIntervalSec: 3600, staleDays: 180, viewsMaxCount: 1000, viewsMaxDays: 7 };
export const DEFAULT_LOG_SETTINGS: LogSettings = { level: "info", maxCount: 10000, maxDays: 30 };
// 再生位置の記録の件数の上限。
const POSITIONS_MAX_COUNT = 1000;

const DDL = `
CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);
CREATE TABLE settings (
  account_id TEXT PRIMARY KEY,
  default_interval_sec INTEGER NOT NULL,
  stale_days INTEGER NOT NULL
);
CREATE TABLE subscriptions (
  account_id TEXT NOT NULL,
  type TEXT NOT NULL,
  list_id TEXT NOT NULL,
  include_existing INTEGER NOT NULL,
  enabled INTEGER NOT NULL,
  interval_sec INTEGER,
  created_at INTEGER NOT NULL,
  baseline_at INTEGER,
  PRIMARY KEY (account_id, type, list_id)
);
CREATE TABLE watched (
  account_id TEXT NOT NULL,
  video_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (account_id, video_id)
);
CREATE TABLE views (
  account_id TEXT NOT NULL,
  video_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  title TEXT NOT NULL,
  source TEXT NOT NULL,
  PRIMARY KEY (account_id, video_id, at)
);
CREATE TABLE lists (
  type TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  fetched_at INTEGER,
  next_fetch_at INTEGER,
  latest_item_at INTEGER,
  error_status INTEGER,
  error_code TEXT,
  error_at INTEGER,
  PRIMARY KEY (type, id)
);
CREATE TABLE list_items (
  type TEXT NOT NULL,
  list_id TEXT NOT NULL,
  video_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  added_at INTEGER,
  first_seen_at INTEGER NOT NULL,
  PRIMARY KEY (type, list_id, video_id),
  FOREIGN KEY (type, list_id) REFERENCES lists (type, id) ON DELETE CASCADE
);
CREATE TABLE videos (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  duration INTEGER NOT NULL,
  registered_at INTEGER NOT NULL,
  thumbnail_url TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_subscriptions_list ON subscriptions (type, list_id);
CREATE INDEX idx_list_items_video ON list_items (video_id);
CREATE INDEX idx_lists_next_fetch ON lists (next_fetch_at);
CREATE INDEX idx_views_account_at ON views (account_id, at);
`;

// 版 2: 一覧のサムネイルと投稿者、履歴のサムネイル。
const MIGRATION_2 = `
ALTER TABLE lists ADD COLUMN thumbnail_url TEXT;
ALTER TABLE lists ADD COLUMN owner_id TEXT;
ALTER TABLE lists ADD COLUMN owner_name TEXT;
ALTER TABLE lists ADD COLUMN owner_icon_url TEXT;
ALTER TABLE views ADD COLUMN thumbnail_url TEXT;
`;

// 版 3: `settings` の履歴に残す件数と期間。`NULL` は無制限。
const MIGRATION_3 = `
ALTER TABLE settings ADD COLUMN views_max_count INTEGER DEFAULT 1000;
ALTER TABLE settings ADD COLUMN views_max_days INTEGER DEFAULT 7;
`;

// 版 4: ログとログの設定（サーバーに 1 つ）。`level`・`log_level` は `LOG_LEVELS` の添字。
const MIGRATION_4 = `
CREATE TABLE logs (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  level INTEGER NOT NULL,
  message TEXT NOT NULL
);
CREATE INDEX idx_logs_at ON logs (at);
CREATE TABLE server_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  log_level INTEGER NOT NULL,
  logs_max_count INTEGER,
  logs_max_days INTEGER
);
`;

// 版 5: 再生位置の記録。
const MIGRATION_5 = `
CREATE TABLE positions (
  account_id TEXT NOT NULL,
  video_id TEXT NOT NULL,
  sec INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (account_id, video_id)
);
CREATE INDEX idx_positions_account_at ON positions (account_id, at);
`;

// 版ごとのスキーマの変更。添字 + 1 が版。
const MIGRATIONS = [DDL, MIGRATION_2, MIGRATION_3, MIGRATION_4, MIGRATION_5];

type Row = Record<string, unknown>;

function intOrNull(v: unknown): number | null {
  return v === null || v === undefined ? null : Number(v);
}

function strOrNull(v: unknown): string | null {
  return v === null || v === undefined ? null : String(v);
}

// 未視聴の条件。「一覧に基準の取得日時があり、includeExisting の規則で対象で、まだ視聴していない」。
// baseline・includeExisting・account の書き方（バインド番号でも列参照でも）を受け取る。
const unwatchedCondition = (baseline: string, includeExisting: string, account: string): string =>
  `${baseline} IS NOT NULL AND (${includeExisting} = 1 OR li.first_seen_at > ${baseline})
   AND NOT EXISTS (SELECT 1 FROM watched w WHERE w.account_id = ${account} AND w.video_id = li.video_id)`;

export interface FullFetchResult {
  type: ListType;
  id: string;
  name: string;
  thumbnailUrl: string | null;
  owner: ListOwner | null;
  now: number;
  latestItemAt: number | null;
  videos: NicoVideo[];
  items: { videoId: string; position: number; addedAt: number | null }[];
}

export interface UserFetchResult {
  id: string;
  owner: ListOwner;
  now: number;
  videos: NicoVideo[];
  newVideoIds: string[];
}

export interface SubscriptionPatch {
  includeExisting?: boolean;
  enabled?: boolean;
  intervalSec?: number | null;
}

export interface ImportResult {
  subscriptions: number;
  watched: number;
  views: number;
  positions: number;
  added: ListKey[];
}

interface SubInternal {
  subscription: Subscription;
  baselineAt: number | null;
}

const SUB_SELECT = `
SELECT s.type AS type, s.list_id AS list_id, s.include_existing AS include_existing, s.enabled AS enabled,
       s.interval_sec AS interval_sec, s.created_at AS created_at, s.baseline_at AS baseline_at,
       l.name AS name, l.thumbnail_url AS thumbnail_url, l.owner_id AS owner_id, l.owner_name AS owner_name,
       l.owner_icon_url AS owner_icon_url, l.fetched_at AS fetched_at, l.next_fetch_at AS next_fetch_at, l.latest_item_at AS latest_item_at,
       l.error_status AS error_status, l.error_code AS error_code, l.error_at AS error_at,
       (SELECT COUNT(*) FROM list_items li WHERE li.type = s.type AND li.list_id = s.list_id) AS video_count,
       (SELECT COUNT(*) FROM list_items li
          WHERE li.type = s.type AND li.list_id = s.list_id
            AND ${unwatchedCondition("s.baseline_at", "s.include_existing", "s.account_id")}
       ) AS unwatched_count
FROM subscriptions s LEFT JOIN lists l ON l.type = s.type AND l.id = s.list_id`;

const VIDEO_SELECT = `
SELECT li.video_id AS video_id, li.added_at AS added_at, li.first_seen_at AS first_seen_at,
       v.title AS title, v.duration AS duration, v.registered_at AS registered_at, v.thumbnail_url AS thumbnail_url,
       (SELECT COUNT(*) FROM watched w WHERE w.account_id = ?1 AND w.video_id = li.video_id) AS watched_count
FROM list_items li JOIN videos v ON v.id = li.video_id
WHERE li.type = ?2 AND li.list_id = ?3`;

// 履歴のサムネイルは、履歴にないときは動画の情報のもの。
const VIEW_SELECT = `
SELECT vw.video_id AS video_id, vw.title AS title, vw.at AS at, vw.source AS source,
       COALESCE(vw.thumbnail_url, NULLIF(v.thumbnail_url, '')) AS thumbnail_url
FROM views vw LEFT JOIN videos v ON v.id = vw.video_id`;

// 1 トランザクションでまとめ、失敗したら戻して投げ直す。
function transact<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

// `maxDays` 日より前のものと、新しい順に `maxCount` 件を超えたものを消し、消した件数を返す（`null` の条件は無制限）。
function prune(
  maxDays: number | null,
  maxCount: number | null,
  deleteOlderThan: (before: number) => StatementResultingChanges,
  deleteBeyond: (count: number) => StatementResultingChanges,
): number {
  let deleted = 0;
  if (maxDays !== null) deleted += Number(deleteOlderThan(Date.now() - maxDays * 86_400_000).changes);
  if (maxCount !== null) deleted += Number(deleteBeyond(maxCount).changes);
  return deleted;
}

export class Db {
  private db: DatabaseSync;

  private readonly pingSelect: StatementSync;
  private readonly accountsIns: StatementSync;
  private readonly settingsIns: StatementSync;
  private readonly settingsGet: StatementSync;
  private readonly settingsSet: StatementSync;

  private readonly subIns: StatementSync;
  private readonly subExists: StatementSync;
  private readonly subGet: StatementSync;
  private readonly subAll: StatementSync;
  private readonly unwatchedTotalSelect: StatementSync;
  private readonly subSetInclude: StatementSync;
  private readonly subSetEnabled: StatementSync;
  private readonly subSetInterval: StatementSync;
  private readonly subDel: StatementSync;
  private readonly subDelAccount: StatementSync;
  private readonly subEnabledLists: StatementSync;
  private readonly subExport: StatementSync;
  private readonly baselineSet: StatementSync;

  private readonly watchedIns: StatementSync;
  private readonly watchedExists: StatementSync;
  private readonly watchedDel: StatementSync;
  private readonly watchedDelAccount: StatementSync;
  private readonly watchedExport: StatementSync;

  private readonly viewIns: StatementSync;
  private readonly viewsList: StatementSync;
  private readonly viewsDelAccount: StatementSync;
  private readonly viewsExport: StatementSync;
  private readonly viewsDelOlderThan: StatementSync;
  private readonly viewsDelBeyond: StatementSync;

  private readonly positionGet: StatementSync;
  private readonly positionUpsert: StatementSync;
  private readonly positionsCount: StatementSync;
  private readonly positionDel: StatementSync;
  private readonly positionsDelAccount: StatementSync;
  private readonly positionsExport: StatementSync;
  private readonly positionsDelBeyond: StatementSync;

  private readonly listRow: StatementSync;
  private readonly listDue: StatementSync;
  private readonly listAll: StatementSync;
  private readonly listUpsertFetch: StatementSync;
  private readonly listErrorSet: StatementSync;
  private readonly listDelOrphan: StatementSync;
  private readonly listsDelOrphans: StatementSync;
  private readonly nextMin: StatementSync;
  private readonly nextSet: StatementSync;

  private readonly itemFirstSeen: StatementSync;
  private readonly itemDelAll: StatementSync;
  private readonly itemIns: StatementSync;
  private readonly itemSetPos: StatementSync;
  private readonly itemIds: StatementSync;
  private readonly itemPositionSource: StatementSync;

  private readonly videoUpsert: StatementSync;

  private readonly videosAll: StatementSync;
  private readonly videosUnwatched: StatementSync;
  private readonly videosWatched: StatementSync;
  private readonly unwatchedNew: StatementSync;
  private readonly unwatchedOld: StatementSync;

  private readonly subForList: StatementSync;

  private readonly logIns: StatementSync;
  private readonly logsList: StatementSync;
  private readonly logsDelOlderThan: StatementSync;
  private readonly logsDelBeyond: StatementSync;
  private readonly serverSettingsIns: StatementSync;
  private readonly serverSettingsGet: StatementSync;
  private readonly serverSettingsSet: StatementSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    const p = (sql: string) => db.prepare(sql);
    this.pingSelect = p("SELECT 1 AS ok");
    this.accountsIns = p("INSERT INTO accounts (id, created_at) VALUES (?, ?) ON CONFLICT (id) DO NOTHING");
    this.settingsIns = p(
      "INSERT INTO settings (account_id, default_interval_sec, stale_days, views_max_count, views_max_days) VALUES (?, ?, ?, ?, ?) ON CONFLICT (account_id) DO NOTHING",
    );
    this.settingsGet = p(
      "SELECT default_interval_sec, stale_days, views_max_count, views_max_days FROM settings WHERE account_id = ?",
    );
    this.settingsSet = p(
      "INSERT INTO settings (account_id, default_interval_sec, stale_days, views_max_count, views_max_days) VALUES (?, ?, ?, ?, ?) ON CONFLICT (account_id) DO UPDATE SET default_interval_sec = excluded.default_interval_sec, stale_days = excluded.stale_days, views_max_count = excluded.views_max_count, views_max_days = excluded.views_max_days",
    );

    this.subIns = p(
      "INSERT INTO subscriptions (account_id, type, list_id, include_existing, enabled, interval_sec, created_at, baseline_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL) ON CONFLICT (account_id, type, list_id) DO NOTHING",
    );
    this.subExists = p("SELECT 1 AS ok FROM subscriptions WHERE account_id = ? AND type = ? AND list_id = ?");
    this.subForList = p("SELECT 1 AS ok FROM subscriptions WHERE type = ? AND list_id = ? LIMIT 1");
    this.subGet = p(`${SUB_SELECT} WHERE s.account_id = ? AND s.type = ? AND s.list_id = ?`);
    this.subAll = p(`${SUB_SELECT} WHERE s.account_id = ? ORDER BY s.created_at`);
    this.unwatchedTotalSelect = p(
      `SELECT COALESCE(SUM((SELECT COUNT(*) FROM list_items li
         WHERE li.type = s.type AND li.list_id = s.list_id
           AND ${unwatchedCondition("s.baseline_at", "s.include_existing", "s.account_id")})), 0) AS total
       FROM subscriptions s WHERE s.account_id = ?`,
    );
    this.subSetInclude = p("UPDATE subscriptions SET include_existing = ? WHERE account_id = ? AND type = ? AND list_id = ?");
    this.subSetEnabled = p("UPDATE subscriptions SET enabled = ? WHERE account_id = ? AND type = ? AND list_id = ?");
    this.subSetInterval = p("UPDATE subscriptions SET interval_sec = ? WHERE account_id = ? AND type = ? AND list_id = ?");
    this.subDel = p("DELETE FROM subscriptions WHERE account_id = ? AND type = ? AND list_id = ?");
    this.subDelAccount = p("DELETE FROM subscriptions WHERE account_id = ?");
    this.subEnabledLists = p("SELECT DISTINCT type, list_id FROM subscriptions WHERE enabled = 1");
    this.subExport = p(
      "SELECT type, list_id, include_existing, enabled, interval_sec, created_at FROM subscriptions WHERE account_id = ? ORDER BY created_at",
    );
    this.baselineSet = p("UPDATE subscriptions SET baseline_at = ? WHERE type = ? AND list_id = ? AND baseline_at IS NULL");

    this.watchedIns = p(
      "INSERT INTO watched (account_id, video_id, at) VALUES (?, ?, ?) ON CONFLICT (account_id, video_id) DO UPDATE SET at = excluded.at",
    );
    this.watchedExists = p("SELECT 1 AS ok FROM watched WHERE account_id = ? AND video_id = ?");
    this.watchedDel = p("DELETE FROM watched WHERE account_id = ? AND video_id = ?");
    this.watchedDelAccount = p("DELETE FROM watched WHERE account_id = ?");
    this.watchedExport = p("SELECT video_id, at FROM watched WHERE account_id = ?");

    this.viewIns = p(
      "INSERT OR IGNORE INTO views (account_id, video_id, at, title, thumbnail_url, source) VALUES (?, ?, ?, ?, ?, ?)",
    );
    this.viewsList = p(
      `${VIEW_SELECT} WHERE vw.account_id = ?1 AND (?2 IS NULL OR vw.at < ?2) ORDER BY vw.at DESC LIMIT ?3`,
    );
    this.viewsDelAccount = p("DELETE FROM views WHERE account_id = ?");
    this.viewsExport = p(`${VIEW_SELECT} WHERE vw.account_id = ?`);
    this.viewsDelOlderThan = p("DELETE FROM views WHERE account_id = ?1 AND at < ?2");
    this.viewsDelBeyond = p(
      "DELETE FROM views WHERE rowid IN (SELECT rowid FROM views WHERE account_id = ?1 ORDER BY at DESC LIMIT -1 OFFSET ?2)",
    );

    this.positionGet = p("SELECT video_id, sec, at FROM positions WHERE account_id = ? AND video_id = ?");
    this.positionUpsert = p(
      "INSERT INTO positions (account_id, video_id, sec, at) VALUES (?, ?, ?, ?) ON CONFLICT (account_id, video_id) DO UPDATE SET sec = excluded.sec, at = excluded.at",
    );
    this.positionsCount = p("SELECT COUNT(*) AS count FROM positions WHERE account_id = ?");
    this.positionDel = p("DELETE FROM positions WHERE account_id = ? AND video_id = ?");
    this.positionsDelAccount = p("DELETE FROM positions WHERE account_id = ?");
    this.positionsExport = p("SELECT video_id, sec, at FROM positions WHERE account_id = ?");
    this.positionsDelBeyond = p(
      "DELETE FROM positions WHERE rowid IN (SELECT rowid FROM positions WHERE account_id = ?1 ORDER BY at DESC LIMIT -1 OFFSET ?2)",
    );

    this.listRow = p("SELECT fetched_at, latest_item_at, error_at FROM lists WHERE type = ? AND id = ?");
    this.listDue = p(
      "SELECT type, id FROM lists WHERE next_fetch_at IS NOT NULL AND next_fetch_at <= ? ORDER BY next_fetch_at",
    );
    this.listAll = p("SELECT type, id FROM lists");
    this.listUpsertFetch = p(
      `INSERT INTO lists (type, id, name, thumbnail_url, owner_id, owner_name, owner_icon_url, fetched_at, next_fetch_at, latest_item_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
       ON CONFLICT (type, id) DO UPDATE SET name = excluded.name, thumbnail_url = excluded.thumbnail_url,
         owner_id = excluded.owner_id, owner_name = excluded.owner_name, owner_icon_url = excluded.owner_icon_url,
         fetched_at = excluded.fetched_at, latest_item_at = excluded.latest_item_at,
         error_status = NULL, error_code = NULL, error_at = NULL`,
    );
    this.listErrorSet = p(
      `INSERT INTO lists (type, id, name, error_status, error_code, error_at) VALUES (?, ?, '', ?, ?, ?)
       ON CONFLICT (type, id) DO UPDATE SET error_status = excluded.error_status, error_code = excluded.error_code, error_at = excluded.error_at`,
    );
    this.listDelOrphan = p(
      "DELETE FROM lists WHERE type = ? AND id = ? AND NOT EXISTS (SELECT 1 FROM subscriptions s WHERE s.type = lists.type AND s.list_id = lists.id)",
    );
    this.listsDelOrphans = p(
      "DELETE FROM lists WHERE NOT EXISTS (SELECT 1 FROM subscriptions s WHERE s.type = lists.type AND s.list_id = lists.id)",
    );
    this.nextMin = p(
      "SELECT MIN(COALESCE(s.interval_sec, st.default_interval_sec)) AS iv FROM subscriptions s JOIN settings st ON st.account_id = s.account_id WHERE s.type = ? AND s.list_id = ? AND s.enabled = 1",
    );
    this.nextSet = p("UPDATE lists SET next_fetch_at = ? WHERE type = ? AND id = ?");

    this.itemFirstSeen = p("SELECT video_id, first_seen_at FROM list_items WHERE type = ? AND list_id = ?");
    this.itemDelAll = p("DELETE FROM list_items WHERE type = ? AND list_id = ?");
    this.itemIns = p(
      "INSERT INTO list_items (type, list_id, video_id, position, added_at, first_seen_at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    this.itemSetPos = p("UPDATE list_items SET position = ? WHERE type = ? AND list_id = ? AND video_id = ?");
    this.itemIds = p("SELECT video_id FROM list_items WHERE type = ? AND list_id = ?");
    this.itemPositionSource = p(
      "SELECT li.video_id AS video_id, v.registered_at AS registered_at FROM list_items li JOIN videos v ON v.id = li.video_id WHERE li.type = ? AND li.list_id = ?",
    );

    this.videoUpsert = p(
      `INSERT INTO videos (id, title, duration, registered_at, thumbnail_url, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET title = excluded.title, duration = excluded.duration,
         registered_at = excluded.registered_at, thumbnail_url = excluded.thumbnail_url, updated_at = excluded.updated_at
       WHERE videos.title IS NOT excluded.title OR videos.duration IS NOT excluded.duration
         OR videos.registered_at IS NOT excluded.registered_at OR videos.thumbnail_url IS NOT excluded.thumbnail_url`,
    );

    this.videosAll = p(`${VIDEO_SELECT} ORDER BY li.position`);
    this.videosUnwatched = p(
      `${VIDEO_SELECT} AND ${unwatchedCondition("?4", "?5", "?1")} ORDER BY li.position`,
    );
    this.videosWatched = p(
      `${VIDEO_SELECT} AND EXISTS (SELECT 1 FROM watched w2 WHERE w2.account_id = ?1 AND w2.video_id = li.video_id)
       ORDER BY li.position`,
    );
    this.unwatchedNew = p(
      `${VIDEO_SELECT} AND ${unwatchedCondition("?4", "?5", "?1")} ORDER BY v.registered_at DESC, li.video_id`,
    );
    this.unwatchedOld = p(
      `${VIDEO_SELECT} AND ${unwatchedCondition("?4", "?5", "?1")} ORDER BY v.registered_at ASC, li.video_id`,
    );

    this.logIns = p("INSERT INTO logs (at, level, message) VALUES (?, ?, ?)");
    this.logsList = p(
      "SELECT id, at, level, message FROM logs WHERE level >= ?1 AND (?2 IS NULL OR id < ?2) AND (?3 IS NULL OR id > ?3) ORDER BY id DESC LIMIT ?4",
    );
    this.logsDelOlderThan = p("DELETE FROM logs WHERE at < ?");
    this.logsDelBeyond = p("DELETE FROM logs WHERE id <= (SELECT id FROM logs ORDER BY id DESC LIMIT 1 OFFSET ?)");
    this.serverSettingsIns = p(
      "INSERT INTO server_settings (id, log_level, logs_max_count, logs_max_days) VALUES (1, ?, ?, ?) ON CONFLICT (id) DO NOTHING",
    );
    this.serverSettingsGet = p("SELECT log_level, logs_max_count, logs_max_days FROM server_settings WHERE id = 1");
    this.serverSettingsSet = p("UPDATE server_settings SET log_level = ?, logs_max_count = ?, logs_max_days = ? WHERE id = 1");
  }

  private tx<T>(fn: () => T): T {
    return transact(this.db, fn);
  }

  ensureDefaultRows(): void {
    this.accountsIns.run(ACCOUNT_ID, Date.now());
    this.settingsIns.run(
      ACCOUNT_ID,
      DEFAULT_SETTINGS.defaultIntervalSec,
      DEFAULT_SETTINGS.staleDays,
      DEFAULT_SETTINGS.viewsMaxCount,
      DEFAULT_SETTINGS.viewsMaxDays,
    );
    const { level, maxCount, maxDays } = DEFAULT_LOG_SETTINGS;
    this.serverSettingsIns.run(LOG_LEVELS.indexOf(level), maxCount, maxDays);
  }

  ping(): void {
    this.pingSelect.get();
  }

  getSettings(account: string): Settings {
    const row = this.settingsGet.get(account) as Row;
    return {
      defaultIntervalSec: Number(row.default_interval_sec),
      staleDays: Number(row.stale_days),
      viewsMaxCount: intOrNull(row.views_max_count),
      viewsMaxDays: intOrNull(row.views_max_days),
    };
  }

  setSettings(account: string, settings: Settings): void {
    this.settingsSet.run(
      account,
      settings.defaultIntervalSec,
      settings.staleDays,
      settings.viewsMaxCount,
      settings.viewsMaxDays,
    );
  }

  private subFrom(row: Row): SubInternal {
    const enabled = Number(row.enabled) !== 0;
    const errorStatus = intOrNull(row.error_status);
    return {
      subscription: {
        type: String(row.type) as ListType,
        id: String(row.list_id),
        name: row.name === null || row.name === undefined ? "" : String(row.name),
        includeExisting: Number(row.include_existing) !== 0,
        enabled,
        intervalSec: intOrNull(row.interval_sec),
        createdAt: Number(row.created_at),
        fetchedAt: intOrNull(row.fetched_at),
        nextFetchAt: enabled ? intOrNull(row.next_fetch_at) : null,
        latestItemAt: intOrNull(row.latest_item_at),
        error:
          errorStatus === null
            ? null
            : { status: errorStatus, code: String(row.error_code), at: Number(row.error_at) },
        unwatchedCount: Number(row.unwatched_count),
        videoCount: Number(row.video_count),
        thumbnailUrl: strOrNull(row.thumbnail_url),
        owner:
          strOrNull(row.owner_id) === null
            ? null
            : { id: String(row.owner_id), name: String(row.owner_name), iconUrl: strOrNull(row.owner_icon_url) },
      },
      baselineAt: intOrNull(row.baseline_at),
    };
  }

  subscription(account: string, type: ListType, id: string): Subscription | null {
    const row = this.subGet.get(account, type, id);
    return row === undefined ? null : this.subFrom(row as Row).subscription;
  }

  subscriptions(account: string): Subscription[] {
    return (this.subAll.all(account) as Row[]).map((row) => this.subFrom(row).subscription);
  }

  // 登録ごとの未視聴の件数の合計。
  unwatchedTotal(account: string): number {
    return Number((this.unwatchedTotalSelect.get(account) as Row).total);
  }

  hasSubscription(account: string, type: ListType, id: string): boolean {
    return this.subExists.get(account, type, id) !== undefined;
  }

  createSubscription(account: string, sub: ExportSubscription): boolean {
    const result = this.subIns.run(
      account,
      sub.type,
      sub.id,
      sub.includeExisting ? 1 : 0,
      sub.enabled ? 1 : 0,
      sub.intervalSec,
      sub.createdAt,
    );
    return Number(result.changes) > 0;
  }

  updateSubscription(account: string, type: ListType, id: string, patch: SubscriptionPatch): void {
    if (patch.includeExisting !== undefined) this.subSetInclude.run(patch.includeExisting ? 1 : 0, account, type, id);
    if (patch.enabled !== undefined) this.subSetEnabled.run(patch.enabled ? 1 : 0, account, type, id);
    if (patch.intervalSec !== undefined) this.subSetInterval.run(patch.intervalSec, account, type, id);
  }

  // 登録とその一覧（どの登録からも参照されなくなったら）を消す。トランザクションは呼び出し側で張る。
  private removeSubscriptionRow(account: string, type: ListType, id: string): void {
    this.subDel.run(account, type, id);
    this.listDelOrphan.run(type, id);
  }

  deleteSubscription(account: string, type: ListType, id: string): void {
    this.tx(() => this.removeSubscriptionRow(account, type, id));
    // 一覧が残っていれば次の取得の時機を組み直す。
    this.recomputeNextFetch(type, id);
  }

  batchSubscriptions(account: string, action: "delete" | "enable" | "disable", targets: ListKey[]): void {
    this.tx(() => {
      for (const t of targets) {
        if (action === "delete") this.removeSubscriptionRow(account, t.type, t.id);
        else this.subSetEnabled.run(action === "enable" ? 1 : 0, account, t.type, t.id);
      }
    });
    for (const t of targets) this.recomputeNextFetch(t.type, t.id);
  }

  enabledLists(): ListKey[] {
    return (this.subEnabledLists.all() as Row[]).map((row) => ({ type: String(row.type) as ListType, id: String(row.list_id) }));
  }

  hasFetched(type: ListType, id: string): boolean {
    const row = this.listRow.get(type, id) as Row | undefined;
    return row !== undefined && row.fetched_at !== null;
  }

  videoIdsInList(type: ListType, id: string): Set<string> {
    return new Set((this.itemIds.all(type, id) as Row[]).map((row) => String(row.video_id)));
  }

  listsDue(now: number): ListKey[] {
    return (this.listDue.all(now) as Row[]).map((row) => ({ type: String(row.type) as ListType, id: String(row.id) }));
  }

  recomputeNextFetch(type: ListType, id: string, now = Date.now()): void {
    const min = this.nextMin.get(type, id) as Row | undefined;
    const interval = min === undefined ? null : intOrNull(min.iv);
    if (interval === null) {
      this.nextSet.run(null, type, id);
      return;
    }
    // 基準は最後に取得した日時と失敗の日時の遅いほう。どちらもなければ今。
    const row = this.listRow.get(type, id) as Row | undefined;
    const fetchedAt = row === undefined ? null : intOrNull(row.fetched_at);
    const errorAt = row === undefined ? null : intOrNull(row.error_at);
    const base = Math.max(fetchedAt ?? 0, errorAt ?? 0);
    this.nextSet.run((base === 0 ? now : base) + interval * 1000, type, id);
  }

  recomputeAllNextFetch(): void {
    for (const row of this.listAll.all() as Row[]) this.recomputeNextFetch(String(row.type) as ListType, String(row.id));
  }

  private upsertList(list: {
    type: ListType;
    id: string;
    name: string;
    thumbnailUrl: string | null;
    owner: ListOwner | null;
    now: number;
    latestItemAt: number | null;
  }): void {
    const { type, id, name, thumbnailUrl, owner, now, latestItemAt } = list;
    this.listUpsertFetch.run(type, id, name, thumbnailUrl, owner?.id ?? null, owner?.name ?? null, owner?.iconUrl ?? null, now, latestItemAt);
  }

  // 一覧に新しく入った動画の本数を返す。
  applyFullFetch(result: FullFetchResult): number {
    const { type, id, now, videos, items } = result;
    return this.tx(() => {
      // どのアカウントの登録もない一覧には何も書かない。
      if (this.subForList.get(type, id) === undefined) return 0;
      this.upsertList(result);
      const firstSeen = new Map<string, number>();
      for (const row of this.itemFirstSeen.all(type, id) as Row[]) firstSeen.set(String(row.video_id), Number(row.first_seen_at));
      for (const v of videos) this.videoUpsert.run(v.id, v.title, v.duration, v.registeredAt, v.thumbnailUrl, now);
      this.itemDelAll.run(type, id);
      for (const item of items) this.itemIns.run(type, id, item.videoId, item.position, item.addedAt, firstSeen.get(item.videoId) ?? now);
      this.baselineSet.run(now, type, id);
      this.recomputeNextFetch(type, id, now);
      return items.filter((item) => !firstSeen.has(item.videoId)).length;
    });
  }

  applyUserFetch(result: UserFetchResult): void {
    const { id, owner, now, videos, newVideoIds } = result;
    this.tx(() => {
      // どのアカウントの登録もない一覧には何も書かない。
      if (this.subForList.get("user", id) === undefined) return;
      for (const v of videos) this.videoUpsert.run(v.id, v.title, v.duration, v.registeredAt, v.thumbnailUrl, now);
      // 新しい動画がなければ並べ直しも新着の日時の更新もいらない。今の値をそのまま書く。
      let rows: { videoId: string; registeredAt: number }[] | null = null;
      let latestItemAt: number | null;
      if (newVideoIds.length === 0) {
        const current = this.listRow.get("user", id) as Row | undefined;
        latestItemAt = current === undefined ? null : intOrNull(current.latest_item_at);
      } else {
        // 並べ直しの候補は一覧の今の項目と新しい動画。挿入前の計算でも結果は挿入後と同じ。
        rows = (this.itemPositionSource.all("user", id) as Row[]).map((row) => ({
          videoId: String(row.video_id),
          registeredAt: Number(row.registered_at),
        }));
        const fresh = new Set(newVideoIds);
        for (const v of videos) {
          if (fresh.delete(v.id)) rows.push({ videoId: v.id, registeredAt: v.registeredAt });
        }
        rows.sort((a, b) => b.registeredAt - a.registeredAt || (a.videoId < b.videoId ? 1 : -1));
        // 並べ直しの先頭が新着の日時。
        latestItemAt = rows.length === 0 ? null : rows[0].registeredAt;
      }
      // 一覧の行は list_items（外部キー）より先に作る。
      this.upsertList({ type: "user", id, name: owner.name, thumbnailUrl: null, owner, now, latestItemAt });
      for (const videoId of newVideoIds) this.itemIns.run("user", id, videoId, 0, null, now);
      if (rows !== null) rows.forEach((row, i) => this.itemSetPos.run(i, "user", id, row.videoId));
      this.baselineSet.run(now, "user", id);
      this.recomputeNextFetch("user", id, now);
    });
  }

  recordFetchError(type: ListType, id: string, status: number, code: string, at: number): void {
    this.tx(() => {
      // どのアカウントの登録もない一覧には何も書かない。
      if (this.subForList.get(type, id) === undefined) return;
      this.listErrorSet.run(type, id, status, code, at);
      this.recomputeNextFetch(type, id, at);
    });
  }

  private videoFrom(row: Row, baselineAt: number | null): Video {
    return {
      id: String(row.video_id),
      title: String(row.title),
      duration: Number(row.duration),
      registeredAt: Number(row.registered_at),
      addedAt: intOrNull(row.added_at),
      thumbnailUrl: String(row.thumbnail_url),
      watched: Number(row.watched_count) > 0,
      existing: baselineAt !== null && Number(row.first_seen_at) <= baselineAt,
    };
  }

  private viewFrom(row: Row): View {
    return {
      videoId: String(row.video_id),
      title: String(row.title),
      thumbnailUrl: strOrNull(row.thumbnail_url),
      at: Number(row.at),
      source: String(row.source) as View["source"],
    };
  }

  private positionFrom(row: Row): Position {
    return { videoId: String(row.video_id), sec: Number(row.sec), at: Number(row.at) };
  }

  listVideosForSubscription(
    account: string,
    type: ListType,
    id: string,
    state: "all" | "unwatched" | "watched",
  ): Video[] {
    const row = this.subGet.get(account, type, id) as Row | undefined;
    if (row === undefined) return [];
    const baselineAt = intOrNull(row.baseline_at);
    const includeExisting = Number(row.include_existing) !== 0;
    let rows: Row[];
    if (state === "watched") rows = this.videosWatched.all(account, type, id) as Row[];
    else if (state === "unwatched") rows = this.videosUnwatched.all(account, type, id, baselineAt, includeExisting ? 1 : 0) as Row[];
    else rows = this.videosAll.all(account, type, id) as Row[];
    return rows.map((r) => this.videoFrom(r, baselineAt));
  }

  unwatchedGroups(account: string, order: "new" | "old"): UnwatchedGroup[] {
    const groups: UnwatchedGroup[] = [];
    for (const row of this.subAll.all(account) as Row[]) {
      const internal = this.subFrom(row);
      const { subscription, baselineAt } = internal;
      if (baselineAt === null) continue;
      const statement = order === "new" ? this.unwatchedNew : this.unwatchedOld;
      const videos = (statement.all(
        account,
        subscription.type,
        subscription.id,
        baselineAt,
        subscription.includeExisting ? 1 : 0,
      ) as Row[]).map((r) => this.videoFrom(r, baselineAt));
      if (videos.length === 0) continue;
      groups.push({ subscription, videos });
    }
    groups.sort((a, b) => (b.subscription.latestItemAt ?? 0) - (a.subscription.latestItemAt ?? 0));
    return groups;
  }

  setWatched(account: string, videoId: string, at: number): void {
    this.watchedIns.run(account, videoId, at);
  }

  setWatchedMany(account: string, videoIds: string[], at: number): void {
    this.tx(() => {
      for (const videoId of videoIds) this.watchedIns.run(account, videoId, at);
    });
  }

  removeWatched(account: string, videoId: string): void {
    this.watchedDel.run(account, videoId);
  }

  removeWatchedMany(account: string, videoIds: string[]): void {
    this.tx(() => {
      for (const videoId of videoIds) this.watchedDel.run(account, videoId);
    });
  }

  // 履歴を足し、その動画を視聴済みにする。同じ videoId と at の組は重ねない。
  // 足したあとに設定の件数と期間で古いものを消す（視聴済みは消さない）。
  addViews(account: string, views: View[]): void {
    this.tx(() => {
      for (const view of views) {
        this.viewIns.run(account, view.videoId, view.at, view.title, view.thumbnailUrl, view.source);
        this.watchedIns.run(account, view.videoId, view.at);
      }
      this.pruneViewsTx(account);
    });
  }

  // 設定の件数と期間を超えた古い履歴を消し、消した件数を返す（`at` の新しい順。`NULL` の条件は無制限）。
  // 視聴済みは別表のまま残る。トランザクションは呼び出し側で張る。
  private pruneViewsTx(account: string): number {
    const { viewsMaxCount, viewsMaxDays } = this.getSettings(account);
    return prune(
      viewsMaxDays,
      viewsMaxCount,
      (before) => this.viewsDelOlderThan.run(account, before),
      (count) => this.viewsDelBeyond.run(account, count),
    );
  }

  pruneViews(account: string): number {
    return this.tx(() => this.pruneViewsTx(account));
  }

  addLog(at: number, level: LogLevel, message: string): void {
    this.logIns.run(at, LOG_LEVELS.indexOf(level), message);
  }

  // `level` 以上のログの新しい順。`before`・`after` はその `id` より前・後だけ。
  listLogs(level: LogLevel, before: number | null, after: number | null, limit: number): LogEntry[] {
    return (this.logsList.all(LOG_LEVELS.indexOf(level), before, after, limit) as Row[]).map((row) => ({
      id: Number(row.id),
      at: Number(row.at),
      level: LOG_LEVELS[Number(row.level)],
      message: String(row.message),
    }));
  }

  getLogSettings(): LogSettings {
    const row = this.serverSettingsGet.get() as Row;
    return {
      level: LOG_LEVELS[Number(row.log_level)],
      maxCount: intOrNull(row.logs_max_count),
      maxDays: intOrNull(row.logs_max_days),
    };
  }

  setLogSettings(settings: LogSettings): void {
    this.serverSettingsSet.run(LOG_LEVELS.indexOf(settings.level), settings.maxCount, settings.maxDays);
  }

  // ログの設定の件数と期間を超えた古いログを消し、消した件数を返す（`NULL` の条件は無制限）。
  pruneLogs(): number {
    const { maxCount, maxDays } = this.getLogSettings();
    return this.tx(() =>
      prune(
        maxDays,
        maxCount,
        (before) => this.logsDelOlderThan.run(before),
        (count) => this.logsDelBeyond.run(count),
      ),
    );
  }

  listViews(account: string, before: number | null, limit: number): View[] {
    return (this.viewsList.all(account, before, limit) as Row[]).map((row) => this.viewFrom(row));
  }

  position(account: string, videoId: string): Position | null {
    const row = this.positionGet.get(account, videoId) as Row | undefined;
    return row === undefined ? null : this.positionFrom(row);
  }

  countPositions(account: string): number {
    return Number((this.positionsCount.get(account) as Row).count);
  }

  // 位置を書き、`POSITIONS_MAX_COUNT` 件を超えたら `at` の古いものから消す。
  setPosition(account: string, videoId: string, sec: number, at: number): void {
    this.tx(() => {
      this.positionUpsert.run(account, videoId, sec, at);
      this.prunePositionsTx(account);
    });
  }

  removePosition(account: string, videoId: string): void {
    this.positionDel.run(account, videoId);
  }

  // 再生位置の記録をすべて消す。
  clearPositions(account: string): void {
    this.positionsDelAccount.run(account);
  }

  // `POSITIONS_MAX_COUNT` 件を超えた再生位置の記録を `at` の古い順に消す。トランザクションは呼び出し側で張る。
  private prunePositionsTx(account: string): void {
    this.positionsDelBeyond.run(account, POSITIONS_MAX_COUNT);
  }

  exportData(account: string): ExportData {
    return {
      format: "nico-list",
      version: 1,
      exportedAt: Date.now(),
      settings: this.getSettings(account),
      subscriptions: (this.subExport.all(account) as Row[]).map((row) => ({
        type: String(row.type) as ListType,
        id: String(row.list_id),
        includeExisting: Number(row.include_existing) !== 0,
        enabled: Number(row.enabled) !== 0,
        intervalSec: intOrNull(row.interval_sec),
        createdAt: Number(row.created_at),
      })),
      watched: (this.watchedExport.all(account) as Row[]).map((row) => ({
        videoId: String(row.video_id),
        at: Number(row.at),
      })),
      views: (this.viewsExport.all(account) as Row[]).map((row) => this.viewFrom(row)),
      positions: (this.positionsExport.all(account) as Row[]).map((row) => this.positionFrom(row)),
    };
  }

  applyImport(account: string, data: ExportData): ImportResult {
    const result: ImportResult = { subscriptions: 0, watched: 0, views: 0, positions: 0, added: [] };
    this.tx(() => {
      // `viewsMaxCount`・`viewsMaxDays` を持たないファイルはその 2 つを今の値のままにする。
      const current = this.getSettings(account);
      this.settingsSet.run(
        account,
        data.settings.defaultIntervalSec,
        data.settings.staleDays,
        data.settings.viewsMaxCount === undefined ? current.viewsMaxCount : data.settings.viewsMaxCount,
        data.settings.viewsMaxDays === undefined ? current.viewsMaxDays : data.settings.viewsMaxDays,
      );
      for (const sub of data.subscriptions) {
        if (this.subExists.get(account, sub.type, sub.id) === undefined) {
          this.subIns.run(account, sub.type, sub.id, sub.includeExisting ? 1 : 0, sub.enabled ? 1 : 0, sub.intervalSec, sub.createdAt);
          result.subscriptions += 1;
          result.added.push({ type: sub.type, id: sub.id });
        } else {
          this.updateSubscription(account, sub.type, sub.id, {
            includeExisting: sub.includeExisting,
            enabled: sub.enabled,
            intervalSec: sub.intervalSec,
          });
        }
      }
      for (const w of data.watched) {
        if (this.watchedExists.get(account, w.videoId) === undefined) result.watched += 1;
        this.watchedIns.run(account, w.videoId, w.at);
      }
      for (const v of data.views) {
        const run = this.viewIns.run(account, v.videoId, v.at, v.title, v.thumbnailUrl, v.source);
        if (Number(run.changes) > 0) result.views += 1;
      }
      // 再生位置は、ない動画は足し、ある動画は `at` の新しいほうを残す。
      for (const pos of data.positions) {
        const current = this.positionGet.get(account, pos.videoId) as Row | undefined;
        if (current !== undefined && Number(current.at) >= pos.at) continue;
        this.positionUpsert.run(account, pos.videoId, pos.sec, pos.at);
        if (current === undefined) result.positions += 1;
      }
      this.pruneViewsTx(account);
      this.prunePositionsTx(account);
      this.recomputeAllNextFetch();
    });
    return result;
  }

  wipe(account: string): void {
    this.tx(() => {
      this.subDelAccount.run(account);
      this.watchedDelAccount.run(account);
      this.viewsDelAccount.run(account);
      this.positionsDelAccount.run(account);
      this.setSettings(account, DEFAULT_SETTINGS);
      this.listsDelOrphans.run();
    });
  }
}

// DB を開き、pragma を適用し、`PRAGMA user_version` のスキーマの版を起動時に順に当て、`default` の行と `server_settings` の行を作る。
export function openDb(path: string): Db {
  const db = new DatabaseSync(path);
  db.exec(
    "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;",
  );
  const version = Number((db.prepare("PRAGMA user_version").get() as Row).user_version);
  for (let next = version + 1; next <= MIGRATIONS.length; next++) {
    transact(db, () => {
      db.exec(MIGRATIONS[next - 1]);
      db.exec(`PRAGMA user_version = ${next}`);
    });
  }
  const store = new Db(db);
  store.ensureDefaultRows();
  return store;
}
