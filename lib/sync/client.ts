import type { Subscription, View } from '@/server/src/types';
import type { SyncTarget } from './target';

/** service worker の中継の応答 */
interface RelayResult {
  status?: number;
  body?: unknown;
  error?: string;
}

/** 同期サーバーの応答。`status` は HTTP の状態 */
export interface SyncResponse {
  status: number;
  body: unknown;
}

/** 同期サーバーに届かなかった（URL 未設定、ネットワークの失敗、打ち切り、期待した HTTP の状態でない）。`message` は HTTP の状態か失敗の内容 */
export class SyncError extends Error {}

/** `method path` を service worker への `sendMessage` で送り、応答を返す。service worker が応答しないときは `SyncError` */
export async function syncRequest(method: string, path: string, body?: unknown): Promise<SyncResponse> {
  const result: RelayResult = await browser.runtime
    .sendMessage({ method, path, body })
    .catch((e: unknown) => ({ error: String(e) }));
  if (result?.error !== undefined) throw new SyncError(result.error);
  if (typeof result?.status !== 'number') throw new SyncError('no response from the background');
  return { status: result.status, body: result.body };
}

/** `expected` の HTTP の状態だけを成功として応答の body を返す */
async function expect(method: string, path: string, expected: number, body?: unknown): Promise<unknown> {
  const res = await syncRequest(method, path, body);
  if (res.status !== expected) throw new SyncError(`HTTP ${res.status}`);
  return res.body;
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

/** 登録の有無問い合わせ。未登録は `undefined` */
export async function getSubscription(target: SyncTarget): Promise<Subscription | undefined> {
  const res = await syncRequest('GET', subPath(target));
  if (res.status === 404) return undefined;
  if (res.status !== 200) throw new SyncError(`HTTP ${res.status}`);
  return res.body as Subscription;
}

/** 登録する。最初の取得のあとの `Subscription` を返す */
export async function subscribeTo(target: SyncTarget): Promise<Subscription> {
  return (await expect('PUT', subPath(target), 200, {})) as Subscription;
}

/** 登録解除する */
export async function unsubscribeFrom(target: SyncTarget): Promise<void> {
  await expect('DELETE', subPath(target), 204);
}

/** 「接続を確かめる」。登録の件数を返す */
export async function checkConnection(): Promise<number> {
  return ((await expect('GET', '/api/subscriptions', 200)) as Subscription[]).length;
}

/** 履歴を足す（同期サーバーはその動画を視聴済みにする） */
export async function postViews(views: View[]): Promise<void> {
  await expect('POST', '/api/views', 204, views);
}
