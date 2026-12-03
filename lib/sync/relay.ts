/** content script から service worker へのリレーの要求。`path` は `/api/` で始まるものだけ受け付ける */
export interface RelayRequest {
  method: string;
  path: string;
  body?: unknown;
}

/** リレーの応答。`status` は同期サーバーの HTTP の状態、`body` は解析済みの JSON。届かなければ `error` */
export interface RelayResponse {
  status?: number;
  body?: unknown;
  error?: string;
}
