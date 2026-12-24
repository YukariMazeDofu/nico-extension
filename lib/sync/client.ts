import { syncServerSetting } from '@/lib/settings';
import type { Position, Subscription, View } from '@/server/src/types';
import type { RelayResponse } from './relay';
import type { SyncTarget } from './target';

/**
 * `method path` を service worker への `sendMessage` で送り、応答の HTTP の状態と body を返す。
 * 同期サーバーに届かないとき（URL 未設定、ネットワークの失敗、打ち切り）、service worker が応答しないとき、状態が `expected` にないときは、
 * HTTP の状態か失敗の内容を `message` に持つ `Error` を投げる。
 */
async function syncRequest(method: string, path: string, expected: number[], body?: unknown): Promise<{ status: number; body: unknown }> {
  const result: RelayResponse | undefined = await browser.runtime
    .sendMessage({ method, path, body })
    .catch((e: unknown) => ({ error: String(e) }));
  if (result?.error !== undefined) throw new Error(result.error);
  if (typeof result?.status !== 'number') throw new Error('no response from the background');
  if (!expected.includes(result.status)) throw new Error(`HTTP ${result.status}`);
  return { status: result.status, body: result.body };
}

const subPath = (target: SyncTarget) => `/api/subscriptions/${target.type}/${target.id}`;

/** 同期サーバーの URL を保存の形に直す。末尾の `/` を除く。空は未設定の `''`。
 * `https://{名前}.ts.net` と `http://localhost`・`http://127.0.0.1`（ポートを含んでよい）だけ受け付け、それ以外は `undefined` */
export function normalizeSyncUrl(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) return '';
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return undefined;
  }
  const local = url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
  const tailnet = url.protocol === 'https:' && url.hostname.endsWith('.ts.net');
  if (!local && !tailnet) return undefined;
  return trimmed.endsWith('/') ? trimmed.slice(0, -1) : trimmed;
}

/** `url` のオリジンが同期サーバーの URL のオリジンと同じか。同期サーバーが未設定か `url` が空なら `false` */
export async function isSyncServerOrigin(url: string): Promise<boolean> {
  const server = await syncServerSetting.getValue();
  return !!server && !!url && new URL(server).origin === new URL(url).origin;
}

/** 登録の有無問い合わせ。未登録（404）は `undefined` */
export async function getSubscription(target: SyncTarget): Promise<Subscription | undefined> {
  const res = await syncRequest('GET', subPath(target), [200, 404]);
  return res.status === 404 ? undefined : (res.body as Subscription);
}

/** 登録する。最初の取得のあとの `Subscription` を返す */
export async function subscribeTo(target: SyncTarget): Promise<Subscription> {
  return (await syncRequest('PUT', subPath(target), [200], {})).body as Subscription;
}

/** 登録解除する */
export async function unsubscribeFrom(target: SyncTarget): Promise<void> {
  await syncRequest('DELETE', subPath(target), [204]);
}

/** 「接続を確かめる」。登録の件数を返す */
export async function checkConnection(): Promise<number> {
  return ((await syncRequest('GET', '/api/subscriptions', [200])).body as Subscription[]).length;
}

/** 履歴を足す */
export async function postViews(views: View[]): Promise<void> {
  await syncRequest('POST', '/api/views', [204], views);
}

const posPath = (videoId: string) => `/api/positions/${videoId}`;

/** 再生位置の記録 1 つ。ない（404）は `undefined` */
export async function getPosition(videoId: string): Promise<Position | undefined> {
  const res = await syncRequest('GET', posPath(videoId), [200, 404]);
  return res.status === 404 ? undefined : (res.body as Position);
}

/** 再生位置を書く（秒） */
export async function putPosition(videoId: string, sec: number): Promise<void> {
  await syncRequest('PUT', posPath(videoId), [204], { sec });
}

/** 再生位置の記録を 1 つ消す */
export async function deletePosition(videoId: string): Promise<void> {
  await syncRequest('DELETE', posPath(videoId), [204]);
}

/** 再生位置の記録の件数 */
export async function countPositions(): Promise<number> {
  return ((await syncRequest('GET', '/api/positions', [200])).body as { count: number }).count;
}

/** 再生位置の記録をすべて消す */
export async function clearPositions(): Promise<void> {
  await syncRequest('DELETE', '/api/positions', [204]);
}
