import { log } from '@/lib/log';
import { registerRequestRules } from '@/lib/nico/request-rules';
import { syncServerSetting } from '@/lib/settings';
import type { RelayRequest, RelayResponse } from '@/lib/sync/relay';

/** 1 つの通信の打ち切りの時間 */
const TIMEOUT_MS = 10_000;

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

/** 中継の要求の形。`path` は `/api/` で始まるものだけ受け付ける */
function requestOf(message: unknown): RelayRequest | undefined {
  const m = message as Partial<RelayRequest> | null | undefined;
  if (!m || typeof m.method !== 'string' || typeof m.path !== 'string') return undefined;
  return { method: m.method, path: m.path, body: m.body };
}

/** `local:syncServer` の URL に `path` を付けて送り、`{status, body}` を返す。届かなければ `{error}` */
async function relay(request: RelayRequest): Promise<RelayResponse> {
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

export default defineBackground(() => {
  const registerRules = () => registerRequestRules().catch((e) => log.error(`request rules failed: ${e}`));
  browser.runtime.onInstalled.addListener(() => {
    registerRules();
    // `local:resume` を消す
    browser.storage.local.remove('resume');
  });
  browser.runtime.onStartup.addListener(registerRules);
  browser.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
    const request = requestOf(message);
    if (!request) return undefined;
    relay(request).then(sendResponse);
    return true;
  });
});
