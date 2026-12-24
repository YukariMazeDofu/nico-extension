import { log } from '@/lib/log';
import { bindSetting, syncServerSetting } from '@/lib/settings';
import { getSubscription, subscribeTo, unsubscribeFrom } from '@/lib/sync/client';
import { sendViews } from '@/lib/sync/views';
import { syncTargetOf, type SyncTarget } from '@/lib/sync/target';
import type { Subscription } from '@/server/src/types';
import type { ContentScriptContext } from 'wxt/utils/content-script-context';
import { textButton } from './dom';
import { formatCount } from './format';
import { type IconName, icon } from './icons';

/** `busy` は問い合わせ中・送信中 */
type State = 'busy' | 'unregistered' | 'registered' | 'failed';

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
  let state: State = 'busy';
  let subscription: Subscription | undefined;
  let failure = '';
  /** 問い合わせ・送信の直近の実行番号。古い結果は無視する */
  let seq = 0;
  /** 適用は順に行う（createShadowRootUi は非同期） */
  let pending = Promise.resolve();

  const render = () => {
    if (!button) return;
    const views: Record<State, { label: string; icon?: IconName }> = {
      busy: { label: '未視聴リスト…' },
      unregistered: { label: '未視聴リストに登録', icon: 'add' },
      registered: { label: `未視聴リストから外す（未視聴 ${formatCount(subscription?.unwatchedCount ?? 0)}）`, icon: 'check' },
      failed: { label: '同期サーバーに接続できません', icon: 'warn' },
    };
    const view = views[state];
    button.disabled = state === 'busy';
    button.title = state === 'failed' ? failure : '';
    button.classList.toggle('accent', state === 'unregistered');
    button.classList.toggle('error', state === 'failed');
    button.replaceChildren(...(view.icon ? [icon(view.icon)] : []), view.label);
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
    state = 'busy';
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
    if (!target || state === 'busy') return;
    const current = target;
    if (state === 'failed') {
      query(current);
      return;
    }
    const registering = state === 'unregistered';
    const token = ++seq;
    state = 'busy';
    render();
    const sent: Promise<Subscription | void> = registering ? subscribeTo(current) : unsubscribeFrom(current);
    sent.then(
      (sub) => {
        if (token !== seq) return;
        subscription = sub ?? undefined;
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
        const b = textButton();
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
