import type { HeatmapSource } from '@/lib/comment/heatmap';
import { el, textButton, tryPlay } from './dom';
import { formatTime } from './format';
import { mountSeekHeatmap } from './heatmap';
import { svgOf } from './icons';

export interface SeekBar {
  readonly element: HTMLElement;
  /** `再生位置 / 長さ` の表示 */
  readonly timeLabel: HTMLElement;
  setHeatmap(source: HeatmapSource | null): void;
  /** 前回の再生位置（秒）の印を出す。null で消す */
  setResume(sec: number | null): void;
}

/** ドラッグ中、シークが終わってから次のシークまで空ける時間。移った先の映像を画面に出す */
const DRAG_SEEK_GAP_MS = 400;

/** 前回の再生位置の印。白い縦棒と、その下に接する ▲ */
function resumeMarker(): HTMLButtonElement {
  const button = textButton('seek-resume');
  button.tabIndex = -1;
  button.append(svgOf('0 0 10 25', '<path d="M1 24h8l-4-6z"/><path d="M4 0h2v18H4z"/>'));
  return button;
}

/**
 * シークバー。細い帯（`.seek-track`）、キャッシュ済みの範囲だけを見せる太い帯（`.seek-buffered`）、
 * 透明な `input[type=range]`、前回の再生位置の印を重ねる。再生済みの位置は `--played`、印の位置は `--resume`（0〜1）で渡す。
 */
export function mountSeekBar(video: HTMLVideoElement, signal: AbortSignal): SeekBar {
  const element = el('div', 'seek');
  const track = el('div', 'seek-track');
  const buffered = el('div', 'seek-buffered');
  const input = el('input', 'seek-input');
  input.type = 'range';
  input.ariaLabel = '再生位置';
  input.min = '0';
  input.step = 'any';
  input.value = '0';
  const resume = resumeMarker();
  resume.hidden = true;
  element.append(track, buffered, input, resume);
  const timeLabel = el('span', 'time');
  /** つまみをドラッグしている間だけある。`sought` は最後にシークした位置、`gap` は次のシークまで空けている間のタイマー */
  let drag: { playing: boolean; sought?: number; gap?: number } | undefined;
  let resumeSec: number | null = null;

  const pct = (t: number) => `${((t / (video.duration || 1)) * 100).toFixed(3)}%`;
  const renderTime = () => {
    const position = drag ? Number(input.value) : video.currentTime;
    timeLabel.textContent = `${formatTime(position)} / ${formatTime(video.duration)}`;
    input.ariaValueText = timeLabel.textContent;
    if (!drag) input.value = String(video.currentTime);
    element.style.setProperty('--played', pct(position));
  };
  const renderBuffered = () => {
    const b = video.buffered;
    const ranges = [...Array(b.length).keys()].map(
      (i) => `transparent ${pct(b.start(i))}, #000 ${pct(b.start(i))} ${pct(b.end(i))}, transparent ${pct(b.end(i))}`,
    );
    buffered.style.maskImage = `linear-gradient(to right, transparent 0%, ${[...ranges, 'transparent 100%'].join(', ')})`;
  };
  const renderResume = () => {
    resume.hidden = resumeSec === null || !video.duration;
    if (resumeSec === null) return;
    element.style.setProperty('--resume', String(Math.min(resumeSec / (video.duration || 1), 1)));
    resume.title = `前回 ${formatTime(resumeSec)}`;
  };

  /** 前のシークが終わって `DRAG_SEEK_GAP_MS` たっていて、つまみが動いていれば、つまみの位置へシークする */
  const followThumb = () => {
    const to = Number(input.value);
    if (!drag || video.seeking || drag.gap || to === drag.sought) return;
    drag.sought = to;
    const ended = video.ended;
    video.currentTime = to;
    // 終わりまで動かすと動画は一時停止になる
    if (ended && drag.playing) tryPlay(video);
  };

  const startGap = () => {
    if (!drag) return;
    const d = drag;
    clearTimeout(d.gap);
    d.gap = window.setTimeout(() => {
      d.gap = undefined;
      followThumb();
    }, DRAG_SEEK_GAP_MS);
  };
  const release = () => {
    if (!drag) return;
    drag = undefined;
    const to = Number(input.value);
    if (video.currentTime !== to) video.currentTime = to;
  };

  video.addEventListener('seeked', startGap, { signal });
  video.addEventListener('timeupdate', renderTime, { signal });
  video.addEventListener('progress', renderBuffered, { signal });
  video.addEventListener(
    'durationchange',
    () => {
      input.max = String(video.duration || 0);
      renderTime();
      renderBuffered();
      renderResume();
    },
    { signal },
  );
  input.addEventListener('input', () => {
    drag ??= { playing: !video.paused };
    renderTime();
    followThumb();
  });
  // ドラッグを始めた位置に戻して離すと `change` は出ない
  input.addEventListener('change', release);
  window.addEventListener('pointerup', release, { signal });
  window.addEventListener('pointercancel', release, { signal });
  resume.addEventListener('mousedown', (e) => e.preventDefault());
  resume.addEventListener('click', () => {
    if (resumeSec !== null) video.currentTime = resumeSec;
  });
  renderTime();
  renderBuffered();

  return {
    element,
    timeLabel,
    setHeatmap: mountSeekHeatmap(element, video, signal),
    setResume(sec) {
      resumeSec = sec;
      renderResume();
    },
  };
}
