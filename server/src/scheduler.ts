// `SCHEDULER_TICK_SEC` ごとに、取得の時機が来た一覧を待ち行列に入れ、設定の件数と期間を超えた古い履歴を消す。
import { ACCOUNT_ID } from "./account.ts";
import type { Db } from "./db.ts";
import type { Fetcher } from "./fetcher.ts";

export function startScheduler(db: Db, fetcher: Fetcher, tickSec: number): void {
  const tick = (): void => {
    for (const list of db.listsDue(Date.now())) fetcher.enqueueScheduled(list.type, list.id);
    db.pruneViews(ACCOUNT_ID);
  };
  setInterval(tick, tickSec * 1000);
}
