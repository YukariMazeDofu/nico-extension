import type { PlacedComment } from './layout';

/** 描画先の大きさと、配置の座標系の当て方（CSS px） */
export interface RenderView {
  /** 描画先の大きさ */
  width: number;
  height: number;
  /** 配置の座標系から描画先の px への倍率 */
  scale: number;
  /** 描画先の左上から見た、配置の座標系の原点の位置 */
  x: number;
  y: number;
}

/** 描画器。座標は配置の座標系で渡す。 */
export interface CommentRenderer {
  /** 倍率が変わったら、表示中のものをすべて捨てる */
  setView(view: RenderView): void;
  /** 表示中のものなら、描いたものを使い回して重なりを最も上にする */
  show(c: PlacedComment): void;
  hide(c: PlacedComment): void;
  /** 動画の時刻で描き直す */
  frame(nowMs: number): void;
  clear(): void;
  /** 描画先の要素と資源を捨てる */
  destroy(): void;
}

/** `keyOf` の昇順に並んだ `items` のうち、`keyOf` が `max` 以下のものの個数 */
export function countUpTo<T>(items: T[], max: number, keyOf: (item: T) => number): number {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (keyOf(items[mid]!) <= max) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const LOOKAHEAD_MS = 500;

/** 動画の時刻に応じて、表示するコメントを描画器に出し入れする。 */
export class CommentTimeline {
  private next = 0;
  private readonly shown = new Set<PlacedComment>();

  /** `comments` は `startMs` の昇順 */
  constructor(
    private readonly comments: PlacedComment[],
    private readonly renderer: CommentRenderer,
  ) {}

  update(nowMs: number) {
    for (let c; (c = this.comments[this.next]) && c.startMs <= nowMs + LOOKAHEAD_MS; this.next++) {
      if (c.endMs > nowMs) this.show(c);
    }
    for (const c of this.shown) {
      if (c.endMs <= nowMs) this.hide(c);
    }
    this.renderer.frame(nowMs);
  }

  /** `nowMs` の時点で表示するものだけにし、`startMs` の順に重ね直す。 */
  seek(nowMs: number) {
    this.next = countUpTo(this.comments, nowMs + LOOKAHEAD_MS, (c) => c.startMs);
    const visible = new Set(this.comments.slice(0, this.next).filter((c) => c.endMs > nowMs));
    for (const c of this.shown.difference(visible)) this.hide(c);
    for (const c of visible) this.show(c);
  }

  clear() {
    this.renderer.clear();
    this.shown.clear();
    this.next = 0;
  }

  private show(c: PlacedComment) {
    this.renderer.show(c);
    this.shown.add(c);
  }

  private hide(c: PlacedComment) {
    this.renderer.hide(c);
    this.shown.delete(c);
  }
}
