export const FRONTEND_ID = '6';

export const FRONTEND_HEADERS = {
  'X-Frontend-Id': FRONTEND_ID,
  'X-Frontend-Version': '0',
};

export class NicoApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

/** JSON を返す API を呼び、応答の `data` を返す。`res.ok` でなければ `meta.errorCode` を持つ `NicoApiError` を投げる。 */
export async function nicoFetch<T>(what: string, url: string, init: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const json = await res.json().catch(() => undefined);
  if (!res.ok) throw new NicoApiError(`${what} failed`, res.status, json?.meta?.errorCode);
  return json?.data;
}

/** `text` に、API の失敗なら `(errorCode か HTTP の状態)` を付ける */
export const withReason = (text: string, e: unknown) => (e instanceof NicoApiError ? `${text} (${e.code ?? e.status})` : text);

/** ログに出す失敗の内容 */
export const errorLog = (e: unknown) => (e instanceof NicoApiError ? `${e.status} ${e.code}` : String(e));

/** nvapi を `credentials: 'include'` と `FRONTEND_HEADERS` で呼び、応答の `data` を返す。`headers` は `FRONTEND_HEADERS` に足す。 */
export function nvapiFetch<T>(
  what: string,
  url: string,
  { headers, ...init }: Omit<RequestInit, 'headers'> & { headers?: Record<string, string> } = {},
): Promise<T> {
  return nicoFetch<T>(what, url, { credentials: 'include', ...init, headers: { ...FRONTEND_HEADERS, ...headers } });
}

/** JSON のボディを `nvapiFetch` で POST する。 */
export function postNvapi<T>(
  what: string,
  url: string,
  body: unknown,
  { headers = {}, keepalive = false }: { headers?: Record<string, string>; keepalive?: boolean } = {},
): Promise<T> {
  return nvapiFetch<T>(what, url, {
    method: 'POST',
    keepalive,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}
