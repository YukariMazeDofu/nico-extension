import type { VideoInfo } from '@/lib/nico/watch';
import { tagUrl } from '@/lib/nico/urls';
import { el, link, textButton } from './dom';
import { icon } from './icons';

/** 並びの先頭から `available` に収まる個数。`gap` は要素の間隔 */
function countFitting(widths: number[], available: number, gap: number): number {
  let used = 0;
  const over = widths.findIndex((w, i) => (used += w + (i ? gap : 0)) > available);
  return over < 0 ? widths.length : over;
}

/** タグの並び。1 行に収まる分だけを出し、残りの件数のボタンですべてを折り返して出す。幅が変わると数え直す。 */
export function mountTags(tags: VideoInfo['tags'], signal: AbortSignal): HTMLElement {
  const root = el('div', 'tags');
  const items = tags.map((t) => {
    const a = link(tagUrl(t.name), t.name, 'tag');
    if (t.isLocked) {
      a.title = 'ロックされたタグ';
      a.prepend(icon('lock'));
    }
    return a;
  });
  const more = textButton('tag tag-more');
  root.append(...items, more);

  let expanded = false;
  const render = () => {
    root.classList.toggle('expanded', expanded);
    more.setAttribute('aria-expanded', String(expanded));
    more.title = expanded ? '' : 'タグをすべて表示';
    more.ariaLabel = null;
    more.textContent = expanded ? '閉じる' : `+${items.length}`;
    for (const e of [...items, more]) e.hidden = false;
    const width = (e: HTMLElement) => e.getBoundingClientRect().width;
    const gap = parseFloat(getComputedStyle(root).columnGap) || 0;
    const available = width(root);
    const widths = items.map(width);
    const allFit = countFitting(widths, available, gap) === items.length;
    if (!expanded && !allFit) {
      const shown = countFitting(widths, available - width(more) - gap, gap);
      items.forEach((e, i) => (e.hidden = i >= shown));
      more.textContent = `+${items.length - shown}`;
      more.ariaLabel = `${more.title}（${more.textContent}）`;
    }
    more.hidden = allFit;
  };
  more.addEventListener('click', () => {
    expanded = !expanded;
    render();
  });

  let lastWidth = -1;
  const observer = new ResizeObserver(([entry]) => {
    const { width } = entry!.contentRect;
    if (width === lastWidth) return;
    lastWidth = width;
    render();
  });
  observer.observe(root);
  signal.addEventListener('abort', () => observer.disconnect(), { once: true });
  return root;
}
