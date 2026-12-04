import { log } from '@/lib/log';
import { syncServerSetting } from '@/lib/settings';
import type { View } from '@/server/src/types';
import { postViews } from './client';

const PENDING_VIEWS_LIMIT = 1_000;

/** 送れなかった履歴。全体の配列を 1 つの値に持つ。`thumbnailUrl` のない古い要素もそのまま送る */
export const pendingViews = storage.defineItem<View[]>('local:pendingViews', { fallback: [] });

let queue = Promise.resolve();

/** `PENDING_VIEWS_LIMIT` を超えたら古いものから消す */
const keepLatest = (views: View[]) =>
  views.length <= PENDING_VIEWS_LIMIT ? views : [...views].sort((a, b) => b.at - a.at).slice(0, PENDING_VIEWS_LIMIT);

/** 履歴を `videoId` と `at` の組で表すキー */
const viewKey = (view: View) => `${view.videoId} ${view.at}`;

/** 溜めた履歴と `newViews` をまとめて同期サーバーに送る。送れたら送った分を溜めたものから消す（溜めたものが最初から空なら読み直しと書き込みを飛ばす）。送れなければ `newViews` を足す。同期サーバーの URL が未設定なら何もしない */
export function sendViews(newViews: View[]): Promise<void> {
  queue = queue
    .then(async () => {
      if (!(await syncServerSetting.getValue())) return;
      const stored = await pendingViews.getValue();
      const sending = [...stored, ...newViews];
      if (!sending.length) return;
      try {
        await postViews(sending);
      } catch (e) {
        log.warn(`views send failed: ${e}`);
        if (newViews.length) {
          const pending = await pendingViews.getValue();
          await pendingViews.setValue(keepLatest([...pending, ...newViews]));
        }
        return;
      }
      if (stored.length) {
        const sent = new Set(sending.map(viewKey));
        const rest = (await pendingViews.getValue()).filter((view) => !sent.has(viewKey(view)));
        await pendingViews.setValue(rest);
      }
      log.debug(`views: sent ${sending.length}`);
    })
    .catch((e) => log.warn(`views write failed: ${e}`));
  return queue;
}

/** オーバーレイで開いた動画の履歴を送る（開いた日時を `at` にする） */
export const reportView = (videoId: string, title: string, thumbnailUrl: string | null) =>
  sendViews([{ videoId, title, thumbnailUrl, at: Date.now(), source: 'extension' }]);
