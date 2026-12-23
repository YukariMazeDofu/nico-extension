import { bindSetting, type Setting } from '@/lib/settings';
import { el, setSliderLevel, slider, textButton } from './dom';
import { type IconName, icon } from './icons';

export interface Choice<T> {
  value: T;
  label: string;
  /** あればラベルの代わりにアイコンを出し、ラベルは `title` にする */
  icon?: IconName;
}

/** 選択肢のボタンの並び。押した値を保存し、ほかのタブでの変更にも追従する。 */
export function segmented<T>(
  className: string,
  label: string,
  choices: Choice<T>[],
  setting: Setting<T>,
  signal: AbortSignal,
  onApply?: (value: T) => void,
): HTMLElement {
  const group = el('div', className);
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', label);
  const buttons = new Map<T, HTMLButtonElement>();
  for (const c of choices) {
    const b = textButton('', c.icon ? '' : c.label);
    if (c.icon) {
      b.title = c.label;
      b.setAttribute('aria-label', c.label);
      b.append(icon(c.icon));
    }
    b.addEventListener('click', () => {
      apply(c.value);
      setting.setValue(c.value);
    });
    group.append(b);
    buttons.set(c.value, b);
  }
  const apply = (current: T) => {
    for (const [value, b] of buttons) b.setAttribute('aria-pressed', String(value === current));
    onApply?.(current);
  };
  bindSetting(setting, apply, signal);
  return group;
}

/** URL の欄の行。確定（`change`）で `normalize` した値を保存する。`normalize` が `undefined` を返す値は欄の下に `invalidText` を出して保存しない。ほかのタブでの変更にも追従する。 */
export function urlSetting(
  label: string,
  setting: Setting<string>,
  signal: AbortSignal,
  normalize: (value: string) => string | undefined,
  invalidText: string,
): HTMLElement {
  const row = el('label', 'setting-field');
  const input = el('input', 'setting-input');
  input.type = 'url';
  input.dataset.ownKeys = '';
  const error = el('p', 'setting-hint', invalidText);
  error.hidden = true;
  row.append(el('span', '', label), input, error);
  input.addEventListener('change', () => {
    const value = normalize(input.value);
    error.hidden = value !== undefined;
    input.ariaInvalid = String(value === undefined);
    if (value !== undefined) setting.setValue(value);
  });
  bindSetting(setting, (value) => {
    input.value = value;
    error.hidden = true;
    input.ariaInvalid = 'false';
  }, signal);
  return row;
}

/** 数値を選ぶスライダーの行。動かしている間も保存し、ほかのタブでの変更にも追従する。 */
export function rangeSetting(
  label: string,
  range: { min: number; max: number; step: number },
  setting: Setting<number>,
  signal: AbortSignal,
): HTMLElement {
  const row = el('label', 'setting-row');
  const input = slider('setting-range', range);
  input.dataset.ownKeys = '';
  const value = el('output', 'setting-value');
  row.append(el('span', '', label), input, value);
  const apply = (v: number) => {
    input.value = String(v);
    value.textContent = v.toFixed(1);
    setSliderLevel(input, v);
  };
  input.addEventListener('input', () => {
    const v = Number(input.value);
    apply(v);
    setting.setValue(v);
  });
  bindSetting(setting, apply, signal);
  return row;
}
