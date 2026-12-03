// `/api` の通信。ボディと応答は JSON。CORS のヘッダーは返さない。
// ボディを持つ通信は `Content-Type: application/json` だけを受け付け、ほかは 415。
import { Hono } from "hono";
import type { Context } from "hono";
import type { Db } from "./db.ts";
import type { Fetcher, FetchOutcome } from "./fetcher.ts";
import { accountId } from "./account.ts";
import { exportFilename, parseExportData, INTERVALS, intervalOk, LIST_ID, LIST_TYPES, STALE_DAYS, VIDEO_ID } from "./transfer.ts";
import type { ListType, View } from "./types.ts";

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function route(handler: (c: Context) => Response | Promise<Response>): (c: Context) => Promise<Response> {
  return async (c) => {
    try {
      return await handler(c);
    } catch (e) {
      if (e instanceof HttpError) return c.json({ error: e.message }, e.status as 400);
      console.error(e);
      return c.json({ error: "internal error" }, 500);
    }
  };
}

function listKey(c: Context): { type: ListType; id: string } {
  const type = c.req.param("type");
  const id = c.req.param("id");
  if (typeof type !== "string" || typeof id !== "string" || !LIST_TYPES.includes(type) || !LIST_ID.test(id)) {
    throw new HttpError(400, "種類と ID は mylist・series・user と数字");
  }
  return { type: type as ListType, id };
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

interface SubscriptionBody {
  includeExisting?: boolean;
  enabled?: boolean;
  intervalSec?: number | null;
}

function parseSubscriptionBody(body: unknown, minIntervalSec: number): SubscriptionBody {
  if (!isRecord(body)) throw new HttpError(400, "body が object でない");
  const out: SubscriptionBody = {};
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

export function createApi(db: Db, fetcher: Fetcher, options: ApiOptions): Hono {
  const api = new Hono();
  const account = accountId();

  const needSubscription = (type: ListType, id: string) => {
    if (!db.hasSubscription(account, type, id)) throw new HttpError(404, "登録されていない");
  };

  const afterFetch = (c: Context, outcome: FetchOutcome, type: ListType, id: string) => {
    if (!outcome.ok) return c.json({ status: outcome.status, code: outcome.code }, 502);
    return c.json(db.subscription(account, type, id));
  };

  api.use("*", async (c, next) => {
    const method = c.req.method;
    if (method === "POST" || method === "PUT" || method === "PATCH") {
      const length = c.req.raw.headers.get("content-length");
      const encoding = c.req.raw.headers.get("transfer-encoding");
      if ((length !== null && length !== "0") || encoding !== null) {
        const type = c.req.raw.headers.get("content-type") ?? "";
        if (!type.toLowerCase().startsWith("application/json")) {
          return c.json({ error: "Content-Type は application/json" }, 415);
        }
      }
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
      return afterFetch(c, await fetcher.enqueue(type, id, true), type, id);
    }),
  );

  api.patch(
    "/subscriptions/:type/:id",
    route(async (c) => {
      const { type, id } = listKey(c);
      needSubscription(type, id);
      db.updateSubscription(account, type, id, parseSubscriptionBody(await readBody(c), options.minIntervalSec));
      db.recomputeNextFetch(type, id);
      return c.json(db.subscription(account, type, id));
    }),
  );

  api.delete(
    "/subscriptions/:type/:id",
    route((c) => {
      const { type, id } = listKey(c);
      db.deleteSubscription(account, type, id);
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
      const targets: { type: ListType; id: string }[] = [];
      for (const target of body.targets) {
        if (
          !isRecord(target) ||
          typeof target.type !== "string" ||
          !LIST_TYPES.includes(target.type) ||
          typeof target.id !== "string" ||
          !LIST_ID.test(target.id)
        ) {
          throw new HttpError(400, "targets の形が違う");
        }
        targets.push({ type: target.type as ListType, id: target.id });
      }
      db.batchSubscriptions(account, action, targets);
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
      const videoId = c.req.param("videoId") ?? "";
      if (!VIDEO_ID.test(videoId)) throw new HttpError(400, "動画 ID が違う");
      db.setWatched(account, videoId, Date.now());
      return c.body(null, 204);
    }),
  );

  api.delete(
    "/watched/:videoId",
    route((c) => {
      const videoId = c.req.param("videoId") ?? "";
      if (!VIDEO_ID.test(videoId)) throw new HttpError(400, "動画 ID が違う");
      db.removeWatched(account, videoId);
      return c.body(null, 204);
    }),
  );

  api.post(
    "/watched",
    route(async (c) => {
      const body = await readBody(c);
      if (!isRecord(body) || !Array.isArray(body.videoIds) || !body.videoIds.every((v) => typeof v === "string" && VIDEO_ID.test(v))) {
        throw new HttpError(400, "videoIds の形が違う");
      }
      const now = Date.now();
      for (const videoId of body.videoIds as string[]) db.setWatched(account, videoId, now);
      return c.body(null, 204);
    }),
  );

  // 履歴を足し、その動画を視聴済みにする。同じ videoId と at の組を重ねて足さない。
  api.post(
    "/views",
    route(async (c) => {
      const body = await readBody(c);
      if (!Array.isArray(body)) throw new HttpError(400, "body が View[] でない");
      for (const item of body) {
        if (
          !isRecord(item) ||
          typeof item.videoId !== "string" ||
          !VIDEO_ID.test(item.videoId) ||
          typeof item.title !== "string" ||
          typeof item.at !== "number" ||
          !Number.isInteger(item.at) ||
          (item.source !== "extension" && item.source !== "webui")
        ) {
          throw new HttpError(400, "View の形が違う");
        }
      }
      for (const item of body as unknown as View[]) {
        db.addView(account, item);
        db.setWatched(account, item.videoId, item.at);
      }
      return c.body(null, 204);
    }),
  );

  api.get(
    "/views",
    route((c) => {
      const limit = Number(c.req.query("limit") ?? "100");
      if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new HttpError(400, "limit が違う");
      let before: number | null = null;
      const beforeText = c.req.query("before");
      if (beforeText !== undefined) {
        before = Number(beforeText);
        if (!Number.isInteger(before)) throw new HttpError(400, "before が違う");
      }
      return c.json(db.listViews(account, before, limit));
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
        const value = body.defaultIntervalSec;
        if (typeof value !== "number" || !INTERVALS.includes(value)) throw new HttpError(400, "defaultIntervalSec が違う");
        settings.defaultIntervalSec = value;
      }
      if ("staleDays" in body) {
        const value = body.staleDays;
        if (typeof value !== "number" || !STALE_DAYS.includes(value)) throw new HttpError(400, "staleDays が違う");
        settings.staleDays = value;
      }
      db.setSettings(account, settings);
      db.recomputeAllNextFetch();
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
      return c.json({ subscriptions: result.subscriptions, watched: result.watched, views: result.views });
    }),
  );

  api.delete(
    "/data",
    route((c) => {
      fetcher.reset();
      db.wipe(account);
      return c.body(null, 204);
    }),
  );

  return api;
}
