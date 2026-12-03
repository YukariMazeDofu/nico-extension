import { syncServerSetting } from '@/lib/settings';

/** 1 つの通信の打ち切りの時間 */
const TIMEOUT_MS = 10_000;

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

/** content script からの中継の要求 */
interface RelayRequest {
  method: string;
  path: string;
  body?: unknown;
}

/** 中継の要求の形。`path` は `/api/` で始まるものだけ受け付ける */
function requestOf(message: unknown): RelayRequest | undefined {
  const m = message as Partial<RelayRequest> | null | undefined;
  if (!m || typeof m.method !== 'string' || typeof m.path !== 'string') return undefined;
  return { method: m.method, path: m.path, body: m.body };
}

/** `local:syncServer` の URL に `path` を付けて送り、`{status, body}` を返す。届かなければ `{error}` */
async function relay(request: RelayRequest): Promise<{ status: number; body?: unknown } | { error: string }> {
  try {
    if (!request.path.startsWith('/api/')) throw new Error(`not an /api/ path: ${request.path}`);
    if (!METHODS.includes(request.method)) throw new Error(`unsupported method: ${request.method}`);
    const base = await syncServerSetting.getValue();
    if (!base) throw new Error('同期サーバーの URL が未設定');
    const json = request.body === undefined ? undefined : JSON.stringify(request.body);
    const res = await fetch(base + request.path, {
      method: request.method,
      ...(json === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: json }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await res.text();
    return { status: res.status, body: text === '' ? undefined : JSON.parse(text) };
  } catch (e) {
    return { error: String(e) };
  }
}

function main() {
  browser.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
    const request = requestOf(message);
    if (!request) return undefined;
    relay(request).then(sendResponse);
    return true;
  });
}

export default defineBackground(() => {
  main();
});
