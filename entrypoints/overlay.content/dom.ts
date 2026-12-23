import { log } from '@/lib/log';
import { type IconName, icon } from './icons';

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text) e.textContent = text;
  return e;
}

export function textButton(className = '', text = ''): HTMLButtonElement {
  const b = el('button', className, text);
  b.type = 'button';
  return b;
}

export function iconButton(className: string, name: IconName): HTMLButtonElement {
  const b = textButton(className);
  b.append(icon(name));
  return b;
}

export const setIcon = (b: HTMLButtonElement, name: IconName) => b.replaceChildren(icon(name));

export function slider(className: string, { min, max, step }: { min: number; max: number; step: number | 'any' }): HTMLInputElement {
  const input = el('input', className);
  input.type = 'range';
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  return input;
}

/** つまみの左の色を付ける割合（`--level`）を、スライダーの範囲の中の `value` の位置にする */
export function setSliderLevel(input: HTMLInputElement, value: number) {
  const min = Number(input.min);
  input.style.setProperty('--level', `${((value - min) / (Number(input.max) - min)) * 100}%`);
}

/** 新しいタブで開くリンク */
/** 再生を始める。ブラウザが拒んだら記録だけ残す */
export const tryPlay = (video: HTMLVideoElement) => video.play().catch((e) => log.info(`play() rejected: ${e}`));

export function link(href: string, text: string, className = ''): HTMLAnchorElement {
  const a = el('a', className, text);
  a.href = href;
  a.target = '_blank';
  a.rel = 'noopener';
  return a;
}
