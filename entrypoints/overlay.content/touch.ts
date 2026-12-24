const MOVE_PX = 10;
const LONG_PRESS_MS = 400;
const TAP_GAP_MS = 200;
const TAP_GAP_PX = 30;
/** タッチのあとに来るマウス互換のイベントと長押しの `contextmenu` を止める時間 */
const COMPAT_MS = 800;

/** 動画の枠の左 1/3 が -1、中央が 0、右 1/3 が 1 */
export type TouchZone = -1 | 0 | 1;

export interface TouchActions {
  tap(): void;
  /** 続けたタップの 2 回目以降に、タップのたびに呼ぶ。`count` は続けたタップの回数（2 から） */
  multiTap(zone: TouchZone, count: number): void;
  longPress(clientX: number, clientY: number): void;
  /** 横に動かした量（動画の枠の幅に対する比）。`done` は指を離したとき */
  scrub(fraction: number, done: boolean): void;
}

type State = 'pending' | 'long' | 'scrub' | 'none';

/**
 * `target` への `pointerType: 'touch'` の操作を、タップ・続けたタップ・長押し・横に動かすシークに分ける。
 * タッチのあとに来るマウス互換の `click`・`dblclick` と、長押しの `contextmenu`（`target` の外に届いたものも）は止める。
 */
export function mountTouch(target: HTMLElement, actions: TouchActions, signal: AbortSignal) {
  let pointerId: number | null = null;
  let state: State = 'none';
  let startX = 0;
  let startY = 0;
  let longTimer: ReturnType<typeof setTimeout> | undefined;
  let lastTouchAt = -Infinity;
  /** 続けたタップ。`count` は確定したタップの回数 */
  let seq: { count: number; x: number; y: number; upAt: number; timer?: ReturnType<typeof setTimeout> } | null = null;
  /** 今のタッチが `seq` に続く候補 */
  let continuing = false;

  const zoneOf = (clientX: number): TouchZone => {
    const r = target.getBoundingClientRect();
    const f = (clientX - r.left) / r.width;
    return f < 1 / 3 ? -1 : f > 2 / 3 ? 1 : 0;
  };
  /** 続けたタップを打ち切る。1 回だけなら、待っていたシングルタップを行う */
  const endSeq = () => {
    if (!seq) return;
    clearTimeout(seq.timer);
    if (seq.count === 1) actions.tap();
    seq = null;
  };
  const reset = () => {
    clearTimeout(longTimer);
    pointerId = null;
    state = 'none';
    lastTouchAt = performance.now();
  };

  target.addEventListener(
    'pointerdown',
    (e) => {
      if (e.pointerType !== 'touch' || !e.isPrimary) return;
      pointerId = e.pointerId;
      state = 'pending';
      startX = e.clientX;
      startY = e.clientY;
      lastTouchAt = performance.now();
      target.setPointerCapture(e.pointerId);
      continuing =
        !!seq && performance.now() - seq.upAt <= TAP_GAP_MS && Math.hypot(e.clientX - seq.x, e.clientY - seq.y) <= TAP_GAP_PX;
      if (continuing) clearTimeout(seq?.timer);
      else endSeq();
      longTimer = setTimeout(() => {
        if (state !== 'pending') return;
        state = 'long';
        endSeq();
        actions.longPress(startX, startY);
      }, LONG_PRESS_MS);
    },
    { signal },
  );

  target.addEventListener(
    'pointermove',
    (e) => {
      if (e.pointerId !== pointerId) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (state === 'pending' && Math.hypot(dx, dy) >= MOVE_PX) {
        clearTimeout(longTimer);
        endSeq();
        state = Math.abs(dx) > Math.abs(dy) ? 'scrub' : 'none';
      }
      if (state === 'scrub') actions.scrub(dx / target.clientWidth, false);
    },
    { signal },
  );

  target.addEventListener(
    'pointerup',
    (e) => {
      if (e.pointerId !== pointerId) return;
      const s = state;
      reset();
      if (s === 'scrub') {
        actions.scrub((e.clientX - startX) / target.clientWidth, true);
        return;
      }
      if (s !== 'pending') return;
      const upAt = performance.now();
      if (continuing && seq) {
        seq.count++;
        Object.assign(seq, { x: e.clientX, y: e.clientY, upAt });
        actions.multiTap(zoneOf(e.clientX), seq.count);
      } else {
        seq = { count: 1, x: e.clientX, y: e.clientY, upAt };
      }
      const current = seq;
      current.timer = setTimeout(() => {
        if (seq === current) endSeq();
      }, TAP_GAP_MS);
    },
    { signal },
  );

  target.addEventListener(
    'pointercancel',
    (e) => {
      if (e.pointerId !== pointerId) return;
      reset();
      endSeq();
    },
    { signal },
  );

  signal.addEventListener('abort', () => {
    clearTimeout(longTimer);
    clearTimeout(seq?.timer);
  });

  const swallow = (e: Event) => {
    if (performance.now() - lastTouchAt >= COMPAT_MS) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  target.addEventListener('click', swallow, { capture: true, signal });
  target.addEventListener('dblclick', swallow, { capture: true, signal });
  window.addEventListener('contextmenu', swallow, { capture: true, signal });
}
