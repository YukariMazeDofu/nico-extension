import { log } from '@/lib/log';
import { bindSetting, syncServerSetting } from '@/lib/settings';
import { getSubscription, subscribeTo, unsubscribeFrom } from '@/lib/sync/client';
import { sendViews } from '@/lib/sync/views';
import { syncTargetOf, type SyncTarget } from '@/lib/sync/target';
import type { Subscription } from '@/server/src/types';
import type { ContentScriptContext } from 'wxt/utils/content-script-context';
import { el } from './dom';
import { formatCount } from './format';

/** 24×24 の線のアイコン（オーバーレイと同じ形） */
const ICONS = {
  add: '<path d="M4 6h11M4 12h11M4 18h7M18 15v6M15 18h6"/>',
  check: '<path d="M4 6h11M4 12h11M4 18h6M14 17.5l2.5 2.5L21 15"/>',
  warn: '<path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17v.01"/>',
} as const;

function svg(paths: string): SVGSVGElement {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('aria-hidden', 'true');
  s.innerHTML = paths;
  return s;
}

type State = 'loading' | 'sending' | 'unregistered' | 'registered' | 'failed';

export interface SubscribeButton {
  /** オーバーレイを開いている間 true で隠す */
  setOverlayOpen(open: boolean): void;
}

/** 一覧のページの右下に置く、未視聴リストへの登録・登録解除のボタン。同期サーバーの URL が未設定なら出さない */
export function mountSubscribeButton(ctx: ContentScriptContext): SubscribeButton {
  let serverUrl = '';
  let overlayOpen = false;
  let target: SyncTarget | undefined;
  let ui: { remove(): void } | undefined;
  let container: HTMLElement | undefined;
  let button: HTMLButtonElement | undefined;
  let state: State = 'loading';
  let subscription: Subscription | undefined;
  let failure = '';
  /** 問い合わせ・送信の直近の実行番号。古い結果は無視する */
  let seq = 0;
  /** 適用は順に行う（createShadowRootUi は非同期） */
  let pending = Promise.resolve();

  const render = () => {
    if (!button) return;
    const busy = state === 'loading' || state === 'sending';
    button.disabled = busy;
    button.title = state === 'failed' ? failure : '';
    button.classList.toggle('accent', state === 'unregistered');
    button.classList.toggle('error', state === 'failed');
    const label = busy
      ? '未視聴リスト…'
      : state === 'failed'
        ? '同期サーバーに接続できません'
        : state === 'registered'
          ? `未視聴リストから外す（未視聴 ${formatCount(subscription?.unwatchedCount ?? 0)}）`
          : '未視聴リストに登録';
    const icon = state === 'failed' ? 'warn' : state === 'registered' ? 'check' : state === 'unregistered' ? 'add' : undefined;
    button.replaceChildren(...(icon ? [svg(ICONS[icon])] : []), label);
  };

  const fail = (token: number, e: unknown) => {
    if (token !== seq) return;
    state = 'failed';
    failure = e instanceof Error ? e.message : String(e);
    render();
    log.warn(`subscribe: failed (${failure})`);
  };

  const query = (current: SyncTarget) => {
    const token = ++seq;
    state = 'loading';
    render();
    getSubscription(current).then(
      (sub) => {
        if (token !== seq) return;
        subscription = sub;
        state = sub ? 'registered' : 'unregistered';
        render();
        void sendViews([]);
      },
      (e: unknown) => fail(token, e),
    );
  };

  const onClick = () => {
    if (!target || state === 'loading' || state === 'sending') return;
    const current = target;
    if (state === 'failed') {
      query(current);
      return;
    }
    const registering = state === 'unregistered';
    const token = ++seq;
    state = 'sending';
    render();
    const run = async (): Promise<Subscription | undefined> => {
      if (registering) return subscribeTo(current);
      await unsubscribeFrom(current);
      return undefined;
    };
    run().then(
      (sub) => {
        if (token !== seq) return;
        subscription = sub;
        state = registering ? 'registered' : 'unregistered';
        render();
        log.info(`subscribe: ${registering ? 'registered' : 'unsubscribed'} ${current.type}/${current.id}`);
      },
      (e: unknown) => fail(token, e),
    );
  };

  const createUi = async () => {
    const mounted = await createShadowRootUi(ctx, {
      name: 'nico-ext-subscribe',
      position: 'inline',
      onMount(box) {
        box.classList.add('subscribe');
        box.hidden = overlayOpen;
        const b = el('button');
        b.type = 'button';
        b.addEventListener('click', onClick);
        box.append(b);
        container = box;
        button = b;
        render();
      },
      onRemove() {
        container = undefined;
        button = undefined;
      },
    });
    mounted.mount();
    ui = mounted;
  };

  const applyNow = async (pathname: string) => {
    const next = serverUrl ? syncTargetOf(pathname) : undefined;
    if (ui && next && target && target.type === next.type && target.id === next.id) return;
    ui?.remove();
    ui = undefined;
    target = next;
    if (!next) return;
    await createUi();
    query(next);
  };

  const apply = (pathname = location.pathname) => {
    pending = pending.then(() => applyNow(pathname)).catch((e) => log.warn(`subscribe: ${e}`));
  };

  bindSetting(syncServerSetting, (url) => {
    serverUrl = url;
    apply();
  }, ctx.signal);
  ctx.addEventListener(window, 'wxt:locationchange', ({ newUrl }) => apply(newUrl.pathname));

  return {
    setOverlayOpen(open) {
      overlayOpen = open;
      if (container) container.hidden = open;
    },
  };
}
