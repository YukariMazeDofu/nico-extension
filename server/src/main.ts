// 起動。環境変数を読み、DB を開き、HTTP と定期取得を始める。
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { compress } from "hono/compress";
import { openDb } from "./db.ts";
import { createApi } from "./api.ts";
import { createWebui } from "./webui.ts";
import { Fetcher } from "./fetcher.ts";
import { startScheduler } from "./scheduler.ts";
import { setRequestGapMs } from "./nico.ts";
import { Logger } from "./log.ts";

const config = {
  port: Number(process.env.PORT ?? 21480),
  dbPath: process.env.DB_PATH ?? "/data/nico-list.db",
  schedulerTickSec: Number(process.env.SCHEDULER_TICK_SEC ?? 30),
  minIntervalSec: Number(process.env.MIN_INTERVAL_SEC ?? 3600),
  requestGapMs: Number(process.env.REQUEST_GAP_MS ?? 1000),
};

setRequestGapMs(config.requestGapMs);
mkdirSync(dirname(config.dbPath), { recursive: true });

const db = openDb(config.dbPath);
const log = new Logger(db);
const fetcher = new Fetcher(db, log);
startScheduler(db, fetcher, log, config.schedulerTickSec);

const app = new Hono();
app.get("/healthz", (c) => {
  try {
    db.ping();
    return c.text("ok");
  } catch {
    return c.text("error", 500);
  }
});
// `/api` の応答は 1 KiB を超えたら圧縮して返す。
app.use("/api/*", compress());
app.route("/api", createApi(db, fetcher, log, { minIntervalSec: config.minIntervalSec }));
app.route("/", createWebui(db));

serve({ fetch: app.fetch, port: config.port });
log.info(`起動 ポート ${config.port}・DB ${config.dbPath}`);
