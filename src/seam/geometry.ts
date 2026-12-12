import type { Sample } from './model';

export interface PlotGeom {
  width: number;
  height: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
  innerW: number;
  innerH: number;
  offMin: number;
  offMax: number;
  lo: number;
  hi: number;
  reversed: boolean;
  /** 轴位 → SVG x（CSS 像素，与 viewBox 同单位） */
  xOf: (offset: number) => number;
  /** 读数 → SVG y */
  yOf: (value: number) => number;
}

export const PLOT_PAD = { left: 46, right: 16, top: 16, bottom: 28 };

export function makeGeom(
  width: number,
  height: number,
  offMin: number,
  offMax: number,
  lo: number,
  hi: number,
  reversed: boolean,
): PlotGeom {
  const left = PLOT_PAD.left;
  const right = Math.max(left + 60, width - PLOT_PAD.right);
  const top = PLOT_PAD.top;
  const bottom = Math.max(top + 40, height - PLOT_PAD.bottom);
  const innerW = right - left;
  const innerH = bottom - top;
  const span = Math.max(1, offMax - offMin);
  const xOf = (offset: number): number =>
    reversed
      ? left + ((offMax - offset) / span) * innerW
      : left + ((offset - offMin) / span) * innerW;
  const yOf = (value: number): number =>
    bottom - ((value - lo) / Math.max(1, hi - lo)) * innerH;
  return {
    width,
    height,
    left,
    right,
    top,
    bottom,
    innerW,
    innerH,
    offMin,
    offMax,
    lo,
    hi,
    reversed,
    xOf,
    yOf,
  };
}

/** 把轴位换算成 DOM 事件坐标下的最近轴位（钳制在并集范围内）。 */
export function nearestOffset(geom: PlotGeom, px: number): number {
  const ratio = (px - geom.left) / Math.max(1, geom.innerW);
  const raw = geom.reversed
    ? geom.offMax - ratio * (geom.offMax - geom.offMin)
    : geom.offMin + ratio * (geom.offMax - geom.offMin);
  return Math.max(geom.offMin, Math.min(geom.offMax, Math.round(raw)));
}

/**
 * 每条连续有效段（缺测处断开）。按轴位升序返回，绘图时 x 映射负责方向。
 */
export function validRuns(samples: Sample[]): Sample[][] {
  const runs: Sample[][] = [];
  let current: Sample[] = [];
  for (const s of samples) {
    if (s.missing) {
      if (current.length) runs.push(current);
      current = [];
    } else {
      current.push(s);
    }
  }
  if (current.length) runs.push(current);
  return runs;
}

/** 生成轴位刻度：包含两端与转角 0；数量按跨度收敛。 */
export function offsetTicks(offMin: number, offMax: number): number[] {
  const span = offMax - offMin;
  const step = span <= 60 ? 10 : span <= 110 ? 15 : 20;
  const set = new Set<number>([offMin, offMax, 0]);
  for (let o = Math.ceil(offMin / step) * step; o <= offMax; o += step) {
    set.add(o);
  }
  return [...set].sort((a, b) => a - b);
}

export function valueTicks(lo: number, hi: number, step: number): number[] {
  const out: number[] = [];
  for (let v = lo; v <= hi + 1e-9; v += step) out.push(Math.round(v));
  return out;
}
