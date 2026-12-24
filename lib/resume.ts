import type { Position } from '@/server/src/types';
import { log } from './log';
import { resumeStartSetting, syncServerSetting } from './settings';
import { clearPositions, countPositions, deletePosition, getPosition, putPosition } from './sync/client';

/** 「前回の位置から」で、HLS の URL を得たあとに記録の応答を待つ最大時間 */
const RESUME_WAIT_MS = 1000;

/** 同期サーバーの URL が未設定なら何もせず `undefined`。`send` が失敗したら `log.warn` を出して `undefined` */
async function attempt<T>(what: string, send: () => Promise<T>): Promise<T | undefined> {
  try {
    return (await syncServerSetting.getValue()) ? await send() : undefined;
  } catch (e) {
    log.warn(`resume ${what} failed: ${e}`);
    return undefined;
  }
}

/** 動画の再生位置の記録を読む。記録がないか読めなければ `undefined` */
export const readResume = (videoId: string): Promise<Position | undefined> => attempt('read', () => getPosition(videoId));

/**
 * 開いたときの再生の位置（秒）。`from` が `duration` 未満ならその位置。
 * 「前回の位置から」では `record` を最大 `RESUME_WAIT_MS` 待つ（HLS の URL を得たあとから数える）。それ以外は応答を待たない。先頭なら -1
 */
export async function startPositionOf(
  record: Promise<Position | undefined>,
  from: number | undefined,
  duration = Infinity,
): Promise<number> {
  if (from !== undefined && from < duration) return from;
  if ((await resumeStartSetting.getValue()) !== 'resume') return -1;
  const timedOut = new Promise<undefined>((resolve) => setTimeout(resolve, RESUME_WAIT_MS));
  return (await Promise.race([record, timedOut]))?.sec ?? -1;
}

interface ResumeWriter {
  /** 再生位置を書く（秒、整数に切り捨て） */
  write(sec: number): void;
  /** 記録を消す */
  remove(): void;
  /** ほかの通信を待たずに再生位置を書く。`pagehide` で使う */
  writeNow(sec: number): void;
}

/**
 * `videoId` の記録を書くもの。オーバーレイの動画ごとに 1 つ作る。
 * 書き込みと削除は 1 つずつ順に送り、送信中に重なったものは最後のものだけを送る。同期サーバーの URL が未設定なら送らず、届かなかったものは溜めない。
 */
export function createResumeWriter(videoId: string): ResumeWriter {
  let pending: (() => Promise<void>) | undefined;
  let sending = false;
  const put = (sec: number) => putPosition(videoId, Math.floor(sec));

  const enqueue = async (send: () => Promise<void>) => {
    pending = send;
    if (sending) return;
    sending = true;
    while (pending) {
      const next = pending;
      pending = undefined;
      await attempt('write', next);
    }
    sending = false;
  };

  return {
    write: (sec) => void enqueue(() => put(sec)),
    remove: () => void enqueue(() => deletePosition(videoId)),
    writeNow: (sec) => void put(sec).catch((e) => log.warn(`resume write failed: ${e}`)),
  };
}

/** 記録の件数。読めなければ `undefined` */
export const resumeCount = (): Promise<number | undefined> => attempt('count', countPositions);

/** すべての端末で共有する記録をすべて消す。消せたら `true` */
export const clearResume = async (): Promise<boolean> =>
  (await attempt('clear', async () => {
    await clearPositions();
    return true;
  })) ?? false;
