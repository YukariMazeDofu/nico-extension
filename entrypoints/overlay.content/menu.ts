import { el } from './dom';

export type MenuEntry =
  | { kind: 'toggle'; label: string; checked: () => boolean; run: () => void }
  | { kind: 'action'; label: string; run: () => void }
  | { kind: 'range'; label: string; value: () => number; input: (value: number) => void }
  | {
      kind: 'choice';
      label: string;
      options: () => { label: string; value: string }[];
      value: () => string;
      select: (value: string) => void;
    };

export interface Menu {
  readonly element: HTMLElement;
  readonly isOpen: boolean;
  /** `(clientX, clientY)` を左上にして開き、`bounds` からはみ出さない位置に寄せる */
  openAt(clientX: number, clientY: number): void;
  /** `anchor` の右端に揃えて、その上に開く */
  openAbove(anchor: HTMLElement): void;
  /** 開いていれば閉じて true */
  close(): boolean;
}

/**
 * `bounds` の中に置くメニュー。開くたびに各項目の状態を読み直す。
 * 項目を選ぶ・外を押すと閉じる。範囲の項目は動かしても閉じない。
 */
export function mountMenu(
  bounds: HTMLElement,
  entries: MenuEntry[],
  { onClose, signal }: { onClose: () => void; signal: AbortSignal },
): Menu {
  const element = el('div', 'menu');
  element.role = 'menu';
  element.hidden = true;
  bounds.append(element);
  let opener: HTMLElement | null = null;
  /** 開いてからメニューの中で押した。長押しで開いたあと指を離したときの `click` を項目の選択にしない */
  let pressed = false;
  element.addEventListener('pointerdown', () => (pressed = true), { signal });

  const render = () =>
    element.replaceChildren(
      ...entries.map((entry) => {
        switch (entry.kind) {
          case 'toggle':
          case 'action': {
            const b = el('button', 'menu-item', entry.label);
            b.type = 'button';
            if (entry.kind === 'toggle') {
              b.role = 'menuitemcheckbox';
              b.ariaChecked = String(entry.checked());
            } else {
              b.role = 'menuitem';
            }
            b.addEventListener('click', (e) => {
              if (e.pointerType === 'touch' && !pressed) return;
              close();
              entry.run();
            });
            return b;
          }
          case 'range': {
            const row = el('label', 'menu-item');
            const input = el('input', 'menu-range');
            input.type = 'range';
            input.min = '0';
            input.max = '1';
            input.step = 'any';
            input.value = String(entry.value());
            input.style.setProperty('--level', `${entry.value() * 100}%`);
            input.addEventListener('input', () => {
              entry.input(Number(input.value));
              input.style.setProperty('--level', `${entry.value() * 100}%`);
            });
            row.append(el('span', '', entry.label), input);
            return row;
          }
          case 'choice': {
            const row = el('label', 'menu-item');
            const select = el('select', 'menu-select');
            select.append(...entry.options().map((o) => new Option(o.label, o.value)));
            select.value = entry.value();
            select.addEventListener('change', () => {
              close();
              entry.select(select.value);
            });
            row.append(el('span', '', entry.label), select);
            return row;
          }
        }
      }),
    );

  const place = (left: number, top: number) => {
    const b = bounds.getBoundingClientRect();
    const maxLeft = Math.max(b.width - element.offsetWidth, 0);
    const maxTop = Math.max(b.height - element.offsetHeight, 0);
    element.style.left = `${Math.min(Math.max(left - b.left, 0), maxLeft)}px`;
    element.style.top = `${Math.min(Math.max(top - b.top, 0), maxTop)}px`;
  };
  const show = () => {
    pressed = false;
    render();
    element.hidden = false;
  };
  const close = () => {
    if (element.hidden) return false;
    element.hidden = true;
    opener = null;
    onClose();
    return true;
  };

  // 開いたボタン自身の押下は、そのボタンの click で閉じる
  window.addEventListener(
    'pointerdown',
    (e) => {
      const path = e.composedPath();
      if (!element.hidden && !path.includes(element) && !(opener && path.includes(opener))) close();
    },
    { capture: true, signal },
  );

  return {
    element,
    get isOpen() {
      return !element.hidden;
    },
    openAt(clientX, clientY) {
      show();
      place(clientX, clientY);
    },
    openAbove(anchor) {
      if (opener === anchor && close()) return;
      show();
      opener = anchor;
      const r = anchor.getBoundingClientRect();
      place(r.right - element.offsetWidth, r.top - element.offsetHeight - 4);
    },
    close,
  };
}
