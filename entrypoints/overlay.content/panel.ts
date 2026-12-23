import { el, textButton } from './dom';

export interface PanelTab<Id extends string> {
  id: Id;
  label: string;
  element: HTMLElement;
  /** タブの右端に、選んでいる間だけ出す要素 */
  tool?: HTMLElement;
  onSelect?(selected: boolean): void;
}

export interface Panel<Id extends string> {
  readonly element: HTMLElement;
  tabButton(id: Id): HTMLButtonElement;
}

/** 上端に `top`、その下にタブで切り替える中身を置く右パネル。最初のタブを選んだ状態で始める。 */
export function mountPanel<Id extends string>(tabs: PanelTab<Id>[], top?: HTMLElement): Panel<Id> {
  const element = el('aside', 'panel');
  const tabList = el('div', 'tabs');
  tabList.role = 'tablist';
  tabList.ariaLabel = '動画の情報';
  const buttons = new Map<Id, HTMLButtonElement>();
  const select = (id: Id) => {
    for (const t of tabs) {
      const selected = t.id === id;
      buttons.get(t.id)!.setAttribute('aria-selected', String(selected));
      t.element.hidden = !selected;
      if (t.tool) t.tool.hidden = !selected;
      t.onSelect?.(selected);
    }
  };
  for (const t of tabs) {
    const b = textButton('tab', t.label);
    b.role = 'tab';
    b.id = `tab-${t.id}`;
    b.addEventListener('click', () => select(t.id));
    buttons.set(t.id, b);
    tabList.append(b);
    t.element.classList.add('tabpanel');
    t.element.role = 'tabpanel';
    t.element.setAttribute('aria-labelledby', b.id);
  }
  tabList.append(...tabs.flatMap((t) => (t.tool ? [t.tool] : [])));
  if (top) element.append(top);
  element.append(tabList, ...tabs.map((t) => t.element));
  if (tabs[0]) select(tabs[0].id);
  return { element, tabButton: (id) => buttons.get(id)! };
}
