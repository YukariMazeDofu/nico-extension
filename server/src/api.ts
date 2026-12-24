// `/api` の通信。ボディと応答は JSON。CORS のヘッダーは返さない。
// 空でないボディを持つ通信は `Content-Type: application/json` だけを受け付け、ほかは 415。
import { Hono } from "hono";
import type { Context } from "hono";
import type { Db, SubscriptionPatch } from "./db.ts";
import type { Fetcher, FetchOutcome } from "./fetcher.ts";
import { accountId } from "./account.ts";
import { errorText, type Logger } from "./log.ts";
import {
  exportFilename,
  intervalOk,
  isDefaultInterval,
  isListKey,
  isLogLevel,
  isLogsMaxCount,
  isLogsMaxDays,
  isPositionSec,
  isRecord,
  isStaleDays,
  isView,
  isViewsMaxCount,
  isViewsMaxDays,
  parseExportData,
  toView,
  VIDEO_ID,
} from "./transfer.ts";
import type { ListKey, ListType } from "./types.ts";

export interface ApiOptions {
  minIntervalSec: number;
}

class HttpError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function listKey(c: Context): ListKey {
  const key: unknown = { type: c.req.param("type"), id: c.req.param("id") };
  if (!isListKey(key)) throw new HttpError(400, "種類と ID は mylist・series・user と数字");
  return key;
}

function videoIdParam(c: Context): string {
  const videoId = c.req.param("videoId") ?? "";
  if (!VIDEO_ID.test(videoId)) throw new HttpError(400, "動画 ID が違う");
  return videoId;
}

async function readBody(c: Context): Promise<unknown> {
  const raw = await c.req.text();
  if (raw === "") return {};
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new HttpError(400, "body が JSON でない");
  }
}

function parseSubscriptionBody(body: unknown, minIntervalSec: number): SubscriptionPatch {
  if (!isRecord(body)) throw new HttpError(400, "body が object でない");
  const out: SubscriptionPatch = {};
  if ("includeExisting" in body) {
    if (typeof body.includeExisting !== "boolean") throw new HttpError(400, "includeExisting が真偽値でない");
    out.includeExisting = body.includeExisting;
  }
  if ("enabled" in body) {
    if (typeof body.enabled !== "boolean") throw new HttpError(400, "enabled が真偽値でない");
    out.enabled = body.enabled;
  }
  if ("intervalSec" in body) {
    if (!intervalOk(body.intervalSec, minIntervalSec)) throw new HttpError(400, "intervalSec が許された値でない");
    out.intervalSec = body.intervalSec as number | null;
  }
  return out;
}

// クエリの整数。なければ `fallback`、整数でなければ 400。
function intQuery(c: Context, name: string, fallback: number | null): number | null {
  const text = c.req.query(name);
  if (text === undefined) return fallback;
  const value = Number(text);
  if (!Number.isInteger(value)) throw new HttpError(400, `${name} が違う`);
  return value;
}

// クエリの `limit`（1〜1000）。
function limitQuery(c: Context, fallback: number): number {
  const limit = intQuery(c, "limit", fallback) as number;
  if (limit < 1 || limit > 1000) throw new HttpError(400, "limit が違う");
  return limit;
}

// `{videoIds: string[]}` のボディ。
function parseVideoIds(body: unknown): string[] {
  if (!isRecord(body) || !Array.isArray(body.videoIds)) throw new HttpError(400, "videoIds の形が違う");
  const videoIds: string[] = [];
  for (const videoId of body.videoIds) {
    if (typeof videoId !== "string" || !VIDEO_ID.test(videoId)) throw new HttpError(400, "videoIds の形が違う");
    videoIds.push(videoId);
  }
  return videoIds;
}

export function createApi(db: Db, fetcher: Fetcher, log: Logger, options: ApiOptions): Hono {
  const api = new Hono();
  const account = accountId();

  const route = (handler: (c: Context) => Response | Promise<Response>): ((c: Context) => Promise<Response>) => {
    return async (c) => {
      try {
        return await handler(c);
      } catch (e) {
        if (e instanceof HttpError) return c.json({ error: e.message }, e.status as 400);
        log.error(`${c.req.method} ${c.req.path} 500 ${errorText(e)}`);
        return c.json({ error: "internal error" }, 500);
      }
    };
  };

  const needSubscription = (type: ListType, id: string) => {
    if (!db.hasSubscription(account, type, id)) throw new HttpError(404, "登録されていない");
  };

  const afterFetch = (c: Context, outcome: FetchOutcome, type: ListType, id: string) => {
    if (!outcome.ok) return c.json({ status: outcome.status, code: outcome.code }, 502);
    return c.json(db.subscription(account, type, id));
  };

  api.use("*", async (c, next) => {
    const started = performance.now();
    await next();
    log.debug(`${c.req.method} ${c.req.path} ${c.res.status} ${Math.round(performance.now() - started)}ms`);
  });

  // ボディをここで読み、空でなければ JSON の内容型だけを通過させる。以降の通信は同じボディを読み直せる。
  api.use("*", async (c, next) => {
    if ((await c.req.text()) !== "" && !(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) {
      return c.json({ error: "Content-Type は application/json" }, 415);
    }
    await next();
  });

  api.get(
    "/subscriptions",
    route((c) => c.json(db.subscriptions(account))),
  );

  api.get(
    "/subscriptions/:type/:id",
    route((c) => {
      const { type, id } = listKey(c);
      const sub = db.subscription(account, type, id);
      if (sub === null) throw new HttpError(404, "登録されていない");
      return c.json(sub);
    }),
  );

  // 登録する。同じアカウントで同じ一覧の登録は 1 つで、登録済みのものを登録しても何も変えない。
  // 新しい登録はその場で取得し、取得に失敗したら 502 を返し、失敗の内容を一覧に残す。
  api.put(
    "/subscriptions/:type/:id",
    route(async (c) => {
      const { type, id } = listKey(c);
      const body = parseSubscriptionBody(await readBody(c), options.minIntervalSec);
      const created = db.createSubscription(account, {
        type,
        id,
        includeExisting: body.includeExisting ?? type !== "user",
        enabled: body.enabled ?? true,
        intervalSec: body.intervalSec ?? null,
        createdAt: Date.now(),
      });
      if (!created) return c.json(db.subscription(account, type, id));
      log.info(`登録 ${type}/${id}`);
      return afterFetch(c, await fetcher.enqueue(type, id, true), type, id);
    }),
  );

  api.patch(
    "/subscriptions/:type/:id",
    route(async (c) => {
      const { type, id } = listKey(c);
      needSubscription(type, id);
      const patch = parseSubscriptionBody(await readBody(c), options.minIntervalSec);
      db.updateSubscription(account, type, id, patch);
      db.recomputeNextFetch(type, id);
      log.info(`登録の変更 ${type}/${id} ${JSON.stringify(patch)}`);
      return c.json(db.subscription(account, type, id));
    }),
  );

  api.delete(
    "/subscriptions/:type/:id",
    route((c) => {
      const { type, id } = listKey(c);
      db.deleteSubscription(account, type, id);
      log.info(`登録解除 ${type}/${id}`);
      return c.body(null, 204);
    }),
  );

  api.post(
    "/subscriptions/batch",
    route(async (c) => {
      const body = await readBody(c);
      if (!isRecord(body)) throw new HttpError(400, "body が object でない");
      const action = body.action;
      if (action !== "delete" && action !== "enable" && action !== "disable") {
        throw new HttpError(400, "action は delete・enable・disable");
      }
      if (!Array.isArray(body.targets)) throw new HttpError(400, "targets が配列でない");
      const targets: ListKey[] = [];
      for (const target of body.targets) {
        if (!isListKey(target)) throw new HttpError(400, "targets の形が違う");
        targets.push(target);
      }
      db.batchSubscriptions(account, action, targets);
      log.info(`まとめての操作 ${action} ${targets.map((t) => `${t.type}/${t.id}`).join(" ")}`);
      return c.body(null, 204);
    }),
  );

  api.post(
    "/subscriptions/:type/:id/refresh",
    route(async (c) => {
      const { type, id } = listKey(c);
      needSubscription(type, id);
      return afterFetch(c, await fetcher.enqueue(type, id, true), type, id);
    }),
  );

  api.post(
    "/refresh",
    route((c) => {
      fetcher.enqueueAllEnabledNow();
      return c.body(null, 202);
    }),
  );

  api.get(
    "/subscriptions/:type/:id/videos",
    route((c) => {
      const { type, id } = listKey(c);
      const state = c.req.query("state") ?? "all";
      if (state !== "all" && state !== "unwatched" && state !== "watched") throw new HttpError(400, "state が違う");
      needSubscription(type, id);
      return c.json(db.listVideosForSubscription(account, type, id, state));
    }),
  );

  api.get(
    "/unwatched",
    route((c) => {
      const order = c.req.query("order") ?? "new";
      if (order !== "new" && order !== "old") throw new HttpError(400, "order が違う");
      return c.json(db.unwatchedGroups(account, order));
    }),
  );

  api.put(
    "/watched/:videoId",
    route((c) => {
      const videoId = videoIdParam(c);
      db.setWatched(account, videoId, Date.now());
      return c.body(null, 204);
    }),
  );

  api.delete(
    "/watched/:videoId",
    route((c) => {
      const videoId = videoIdParam(c);
      db.removeWatched(account, videoId);
      return c.body(null, 204);
    }),
  );

  api.post(
    "/watched",
    route(async (c) => {
      db.setWatchedMany(account, parseVideoIds(await readBody(c)), Date.now());
      return c.body(null, 204);
    }),
  );

  api.delete(
    "/watched",
    route(async (c) => {
      db.removeWatchedMany(account, parseVideoIds(await readBody(c)));
      return c.body(null, 204);
    }),
  );

  // 履歴を足し、その動画を視聴済みにする。同じ videoId と at の組を重ねて足さない。
  api.post(
    "/views",
    route(async (c) => {
      const body = await readBody(c);
      if (!Array.isArray(body)) throw new HttpError(400, "body が View[] でない");
      if (!body.every(isView)) throw new HttpError(400, "View の形が違う");
      db.addViews(account, body.map(toView));
      log.debug(`履歴 ${body.map((view) => `${view.videoId} ${view.source}`).join("・")}`);
      return c.body(null, 204);
    }),
  );

  api.get(
    "/views",
    route((c) => c.json(db.listViews(account, intQuery(c, "before", null), limitQuery(c, 100)))),
  );

  // 再生位置の記録。`at` はサーバーが受けた日時で、受けたボディの `at` は使わない。視聴済み・履歴と影響しない。
  api.get(
    "/positions",
    route((c) => c.json({ count: db.countPositions(account) })),
  );

  api.delete(
    "/positions",
    route((c) => {
      db.clearPositions(account);
      return c.body(null, 204);
    }),
  );

  api.get(
    "/positions/:videoId",
    route((c) => {
      const videoId = videoIdParam(c);
      const position = db.position(account, videoId);
      if (position === null) throw new HttpError(404, "記録がない");
      return c.json(position);
    }),
  );

  api.put(
    "/positions/:videoId",
    route(async (c) => {
      const videoId = videoIdParam(c);
      const body = await readBody(c);
      if (!isRecord(body) || !isPositionSec(body.sec)) throw new HttpError(400, "sec の形が違う");
      db.setPosition(account, videoId, body.sec, Date.now());
      return c.body(null, 204);
    }),
  );

  api.delete(
    "/positions/:videoId",
    route((c) => {
      const videoId = videoIdParam(c);
      db.removePosition(account, videoId);
      return c.body(null, 204);
    }),
  );

  api.get(
    "/settings",
    route((c) => c.json(db.getSettings(account))),
  );

  api.patch(
    "/settings",
    route(async (c) => {
      const body = await readBody(c);
      if (!isRecord(body)) throw new HttpError(400, "body が object でない");
      const settings = db.getSettings(account);
      if ("defaultIntervalSec" in body) {
        if (!isDefaultInterval(body.defaultIntervalSec)) throw new HttpError(400, "defaultIntervalSec が違う");
        settings.defaultIntervalSec = body.defaultIntervalSec;
      }
      if ("staleDays" in body) {
        if (!isStaleDays(body.staleDays)) throw new HttpError(400, "staleDays が違う");
        settings.staleDays = body.staleDays;
      }
      if ("viewsMaxCount" in body) {
        if (!isViewsMaxCount(body.viewsMaxCount)) throw new HttpError(400, "viewsMaxCount が違う");
        settings.viewsMaxCount = body.viewsMaxCount;
      }
      if ("viewsMaxDays" in body) {
        if (!isViewsMaxDays(body.viewsMaxDays)) throw new HttpError(400, "viewsMaxDays が違う");
        settings.viewsMaxDays = body.viewsMaxDays;
      }
      db.setSettings(account, settings);
      db.recomputeAllNextFetch();
      db.pruneViews(account);
      log.info(`設定の変更 ${JSON.stringify(body)}`);
      return c.json(settings);
    }),
  );

  api.get(
    "/logs",
    route((c) => {
      const level = c.req.query("level") ?? "debug";
      if (!isLogLevel(level)) throw new HttpError(400, "level が違う");
      return c.json(db.listLogs(level, intQuery(c, "before", null), intQuery(c, "after", null), limitQuery(c, 200)));
    }),
  );

  api.get(
    "/log-settings",
    route((c) => c.json(db.getLogSettings())),
  );

  api.patch(
    "/log-settings",
    route(async (c) => {
      const body = await readBody(c);
      if (!isRecord(body)) throw new HttpError(400, "body が object でない");
      const settings = db.getLogSettings();
      if ("level" in body) {
        if (!isLogLevel(body.level)) throw new HttpError(400, "level が違う");
        settings.level = body.level;
      }
      if ("maxCount" in body) {
        if (!isLogsMaxCount(body.maxCount)) throw new HttpError(400, "maxCount が違う");
        settings.maxCount = body.maxCount;
      }
      if ("maxDays" in body) {
        if (!isLogsMaxDays(body.maxDays)) throw new HttpError(400, "maxDays が違う");
        settings.maxDays = body.maxDays;
      }
      db.setLogSettings(settings);
      log.setLevel(settings.level);
      db.pruneLogs();
      log.info(`ログの設定の変更 ${JSON.stringify(body)}`);
      return c.json(settings);
    }),
  );

  api.get(
    "/export",
    route((c) => {
      const data = db.exportData(account);
      c.header("Content-Disposition", `attachment; filename="${exportFilename(data.exportedAt)}"`);
      return c.json(data);
    }),
  );

  api.post(
    "/import",
    route(async (c) => {
      const parsed = parseExportData(await readBody(c), options.minIntervalSec);
      if (!parsed.ok) throw new HttpError(400, parsed.error);
      const result = db.applyImport(account, parsed.data);
      for (const list of result.added) void fetcher.enqueue(list.type, list.id, true);
      log.info(`取り込み 登録 ${result.subscriptions}・視聴済み ${result.watched}・履歴 ${result.views}・再生位置 ${result.positions}`);
      return c.json({
        subscriptions: result.subscriptions,
        watched: result.watched,
        views: result.views,
        positions: result.positions,
      });
    }),
  );

  api.delete(
    "/data",
    route((c) => {
      fetcher.reset();
      db.wipe(account);
      log.info("すべて消す");
      return c.body(null, 204);
    }),
  );

  return api;
}
