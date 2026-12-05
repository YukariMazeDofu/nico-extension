import { isSyncServerOrigin } from '@/lib/sync/client';

/** ページのオリジンが同期サーバーの URL のオリジンと同じなら、`<html>` に `data-nico-ext-views` を付ける */
export default defineContentScript({
  matches: ['https://*.ts.net/*', 'http://localhost/*', 'http://127.0.0.1/*'],
  runAt: 'document_start',

  async main() {
    if (await isSyncServerOrigin(location.href)) document.documentElement.setAttribute('data-nico-ext-views', '');
  },
});
