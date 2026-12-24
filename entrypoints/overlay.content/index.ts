import './style.css';
import { directWatchOf, fromSecOf, watchIdFromAnchor } from '@/lib/nico/link';
import { officialWatchUrl, watchPath, watchUrl } from '@/lib/nico/urls';
import { isSyncServerOrigin } from '@/lib/sync/client';
import { mountPlayerUi, type PlayerUi } from './controls';
import { el, iconButton, textButton } from './dom';
import { icon } from './icons';
import { mountSubscribeButton } from './subscribe';
import { mountThemeSwitch } from './theme';

const LEAVE_FALLBACK_MS = 300;

/** 履歴を戻る。戻れなければトップページへ移る。 */
function leave() {
  let leaving = false;
  window.addEventListener('beforeunload', () => (leaving = true), { once: true });
  if (history.length > 1) history.back();
  setTimeout(() => leaving || location.replace('/'), history.length > 1 ? LEAVE_FALLBACK_MS : 0);
}

/** 直接開いたタブを閉じる。同期サーバーの Web UI から開いたタブ（履歴が 1 つ）はタブを閉じ、それ以外は `leave()` */
async function leaveDirect() {
  if (history.length === 1 && (await isSyncServerOrigin(document.referrer))) window.close();
  else leave();
}

/** 修飾キーなしの左クリックが動画のリンクに当たっていれば、その動画 ID と URL */
function clickedWatchLink(e: MouseEvent): { videoId: string; href: string } | undefined {
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return undefined;
  const a = (e.target as Element | null)?.closest('a');
  const videoId = a && watchIdFromAnchor(a);
  return videoId ? { videoId, href: a.href } : undefined;
}

/** URL を一時的に書き換えて訪問済み（`:visited`）にする。履歴の項目は増やさない。 */
function markVisited(urls: string[]) {
  const current = location.href;
  for (const url of new Set(urls)) history.replaceState(history.state, '', url);
  history.replaceState(history.state, '', current);
}

export default defineContentScript({
  matches: ['https://www.nicovideo.jp/*'],
  cssInjectionMode: 'ui',

  main(ctx) {
    const subscribeButton = mountSubscribeButton(ctx);
    let unmount: (() => void) | undefined;
    let playerUi: PlayerUi | undefined;
    // `/watch/{id}` を直接開いたときは、リダイレクト先のページで開いて閉じたらページを離れる
    const direct = directWatchOf(location);

    const close = () => {
      if (direct) {
        leaveDirect();
        return;
      }
      unmount?.();
      subscribeButton.setOverlayOpen(false);
    };

    /** `href` はクリックしたリンクの URL。ページの URL で開くときは省く */
    const open = async (videoId: string, href?: string) => {
      unmount?.();
      if (direct && href) history.replaceState(history.state, '', `${watchPath(videoId)}${new URL(href).search}`);
      subscribeButton.setOverlayOpen(true);
      markVisited([watchUrl(videoId), ...(href ? [href] : [])]);
      const from = fromSecOf(href ?? location.href);
      const ui = await createShadowRootUi<AbortController>(ctx, {
        name: 'nico-ext-overlay',
        position: 'modal',
        isolateEvents: true,
        onMount(container) {
          // WXT はホストに zIndex を付けるが、シャドウルートのリセット `:host{all:initial !important}` で打ち消される
          container.style.zIndex = '2147483647';
          const controller = new AbortController();
          const backdrop = el('div', 'backdrop');
          const button = iconButton('close', 'close');
          button.title = '閉じる (Esc)';
          button.setAttribute('aria-label', '閉じる');
          button.addEventListener('click', close);
          const official = textButton('official');
          official.append(icon('external'), el('span', '', '公式で開く'));
          official.title = '公式で開く';
          official.addEventListener('click', () => {
            if (direct) location.replace(officialWatchUrl(videoId));
            else location.assign(officialWatchUrl(videoId));
          });
          container.append(backdrop);
          // オーバーレイ内の動画リンクは、オーバーレイでその動画に切り替える
          backdrop.addEventListener('click', (e) => {
            const link = clickedWatchLink(e);
            if (!link) return;
            e.preventDefault();
            open(link.videoId, link.href);
          });
          const { signal } = controller;
          const theme = mountThemeSwitch(backdrop, signal);
          playerUi = mountPlayerUi(backdrop, videoId, { actions: [theme, official, button], signal, from });
          if (navigator.userAgent.includes('Android')) fitViewportToDevice(signal);
          return controller;
        },
        onRemove(controller) {
          controller?.abort();
        },
      });
      ui.mount();
      const mounted = playerUi;
      unmount = () => {
        ui.remove();
        unmount = undefined;
        playerUi = undefined;
      };
      if (direct) {
        document.title = 'ニコニコ動画';
        mounted?.context.then(
          (c) => {
            if (playerUi === mounted) document.title = `${c.data.title} - ニコニコ動画`;
          },
          () => {},
        );
      }
    };

    if (direct) {
      history.replaceState(history.state, '', `${watchPath(direct.videoId)}${direct.search}`);
      open(direct.videoId);
    }

    ctx.addEventListener(
      document,
      'click',
      (e) => {
        const link = clickedWatchLink(e);
        if (!link) return;
        e.preventDefault();
        e.stopPropagation();
        open(link.videoId, link.href);
      },
      { capture: true },
    );

    ctx.addEventListener(
      window,
      'keydown',
      (e) => {
        if (!playerUi) return;
        e.stopPropagation();
        // `data-own-keys` の要素（入力欄と設定のスライダー）ではキーをそのまま使い、Esc で抜ける
        const target = e.composedPath()[0];
        if (target instanceof HTMLElement && target.dataset.ownKeys !== undefined) {
          if (e.key === 'Escape') target.blur();
          return;
        }
        if (e.key === 'Escape') {
          if (!playerUi.closeMenu() && !document.fullscreenElement) close();
        } else if (playerUi.handleKey(e)) {
          e.preventDefault();
        }
      },
      { capture: true },
    );
  },
});

/** `signal` の abort まで、ページを端末の幅で描く。もとの viewport の meta は abort で戻す */
function fitViewportToDevice(signal: AbortSignal) {
  const existing = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  const meta = existing ?? document.head.appendChild(Object.assign(document.createElement('meta'), { name: 'viewport' }));
  const original = existing?.content;
  meta.content = 'width=device-width, initial-scale=1';
  signal.addEventListener('abort', () => (original === undefined ? meta.remove() : (meta.content = original)), { once: true });
}
