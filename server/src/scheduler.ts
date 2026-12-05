// `SCHEDULER_TICK_SEC` ごとに、取得の時機が来た一覧を待ち行列に入れ、設定の件数と期間を超えた古い履歴とログを消す。
import { ACCOUNT_ID } from "./account.ts";
import type { Db } from "./db.ts";
import type { Fetcher } from "./fetcher.ts";
import { errorText, type Logger } from "./log.ts";

export function startScheduler(db: Db, fetcher: Fetcher, log: Logger, tickSec: number): void {
  const tick = (): void => {
    try {
      for (const list of db.listsDue(Date.now())) {
        if (fetcher.enqueueScheduled(list.type, list.id)) log.debug(`定期の取得 ${list.type}/${list.id}`);
      }
      const views = db.pruneViews(ACCOUNT_ID);
      const logs = db.pruneLogs();
      if (views > 0 || logs > 0) log.debug(`古いものを消した 履歴 ${views} 件・ログ ${logs} 件`);
    } catch (e) {
      log.error(`定期の処理の例外 ${errorText(e)}`);
    }
  };
  setInterval(tick, tickSec * 1000);
}
