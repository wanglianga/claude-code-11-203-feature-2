/**
 * 双剖线复核：状态、解算与持久化（纯函数，便于验收脚本直接引用真值）。
 *
 * 约定（与样本一致）：
 * - 坐标一律按维修前原图 (x,y)，左上角 (0,0)；
 * - 轴位 offset 以转角为 0，转角前为负、之后为正，= 沿线离各自转角的整数格数；
 * - 方向切换只改变图上的阅读顺序，轴位与原图格的对应不变；
 * - 缺测占其原轴位，所属曲线在此断开；
 * - 越过较短测线末端的轴位仍可从较长线上选取，另一侧显示“超出测线”。
 */
import {
  W,
  H,
  VOID,
  type Point,
  type ZoneDef,
  type ProfileLine,
  type Sample,
  type ZoneSource,
  buildLines,
  sampleLine,
  sharedScale,
  formatReading,
  zoneByKey,
} from './model';

export type Frame = 'before' | 'after';
export type LayoutMode = 'combined' | 'split';

export interface SeamDataLike {
  before: Int16Array;
  paths: Record<ZoneSource, Point[][]>;
}

export interface SeamState {
  zone: ZoneDef['key'];
  second: 1 | 2;
  reversed: boolean;
  layout: LayoutMode;
  /** 当前选中轴位；null 表示尚未点选 */
  offset: number | null;
  /** 点击来源：哪条线（0 原测线 / >=1 复测线） */
  sourceLine: number;
}

export const OPENING: SeamState = {
  zone: 'upper',
  second: 1,
  reversed: false,
  layout: 'combined',
  offset: -75,
  sourceLine: 1,
};

export interface LineResolution {
  line: ProfileLine;
  sample: Sample | null;
  /** 原图格（维修前图纸坐标） */
  cell: Point | null;
  /** 该格在维修前原图中的读数（−32768 缺测） */
  before: number;
  missing: boolean;
  beyond: boolean;
  source: 'original' | 'retest';
}

export interface Resolution {
  offset: number | null;
  zone: ZoneDef;
  lines: ProfileLine[];
  samples: Sample[][];
  /** 两侧（原测线 + 当前复测线）在该轴位的读数 */
  original: LineResolution;
  retest: LineResolution;
  delta: number | null;
  comparable: boolean;
  /** 两侧中至少一侧有效，可高亮原图 */
  highlight: Point | null;
  /** 当前点击来源线的样本（决定来源与高亮） */
  source: LineResolution;
  axisMin: number;
  axisMax: number;
  scale: { lo: number; hi: number; step: number };
}

function resolveLine(
  line: ProfileLine,
  samples: Sample[],
  offset: number | null,
): LineResolution {
  const sample = offset == null ? null : samples.find((s) => s.offset === offset) ?? null;
  return {
    line,
    sample,
    cell: sample ? sample.point : null,
    before: sample ? sample.value : VOID,
    missing: !!sample && sample.missing,
    beyond: offset != null && sample == null,
    source: line.origin,
  };
}

export function resolveState(state: SeamState, data: SeamDataLike): Resolution {
  const zone = zoneByKeyLocal(state.zone);
  const lines = buildLines(data.paths, zone.source);
  // 防御：样本可能只有两条线（下门缝），把选中的复测线收敛到实际存在的最大序号。
  const maxIndex = Math.max(1, lines.length - 1);
  const second: 1 | 2 = (state.second > maxIndex ? maxIndex : state.second) as 1 | 2;
  const focus = lines.filter((l) => l.index === 0 || l.index === second);
  const focusSecond = focus.length > 1 ? focus[1] : focus[0];
  const focusList: ProfileLine[] = [focus[0], focusSecond];
  const samples = focusList.map((l) => sampleLine(l, (x, y) => data.before[y * W + x]));
  // 共用温度刻度按本门缝全部测线求值，作为该门缝的稳定刻度，切换复测线不跳动。
  const scale = sharedScale(lines, (x, y) => data.before[y * W + x]);
  const original = resolveLine(focusList[0], samples[0], state.offset);
  const retest = resolveLine(focusList[1], samples[1], state.offset);

  const bothKnown = !original.beyond && !retest.beyond;
  const comparable =
    bothKnown && !original.missing && !retest.missing;
  const delta = comparable ? retest.before - original.before : null;

  const sourceLine = state.sourceLine === 0 ? focusList[0] : focusList[1];
  const source = resolveLine(sourceLine, samples[state.sourceLine === 0 ? 0 : 1], state.offset);

  let highlight: Point | null = source.cell;
  if (!highlight) {
    highlight = original.cell ?? retest.cell ?? null;
  }

  const axisMin = Math.min(original.line.route.minOffset, retest.line.route.minOffset);
  const axisMax = Math.max(original.line.route.maxOffset, retest.line.route.maxOffset);

  return {
    offset: state.offset,
    zone,
    lines,
    samples,
    original,
    retest,
    delta,
    comparable,
    highlight,
    source,
    axisMin,
    axisMax,
    scale,
  };
}

function zoneByKeyLocal(key: SeamState['zone']) {
  return zoneByKey(key);
}

/** 轴上某个轴位、两条线各自的样本（供导出与人读核对）。 */
export function axisSnapshot(state: SeamState, data: SeamDataLike) {
  const resolution = resolveState(state, data);
  const pick = (r: LineResolution) => ({
    role: r.source,
    label: r.line.label,
    offset: r.sample?.offset ?? null,
    cell: r.cell,
    before: r.sample ? r.sample.value : null,
    missing: r.missing,
    beyond: r.beyond,
    beforeText: r.sample ? formatReading(r.sample.value) : '超出测线',
  });
  return {
    zone: resolution.zone.source,
    offset: resolution.offset,
    reversed: state.reversed,
    scale: resolution.scale,
    original: pick(resolution.original),
    retest: pick(resolution.retest),
    source: resolution.source.source,
    highlight: resolution.highlight,
    delta: resolution.delta,
    comparable: resolution.comparable,
  };
}

// ---------------------------------------------------------------- 持久化
const RECORD_KEY = 'seam-profile-review-records-v1';
const LAST_KEY = 'seam-profile-review-last-v1';

export interface SeamRecord {
  id: string;
  at: string;
  app: 'cold-store-thermal-review-203-seam';
  zone: ZoneSource;
  zoneKey: ZoneDef['key'];
  second: 1 | 2;
  reversed: boolean;
  layout: LayoutMode;
  offset: number;
  source: 'original' | 'retest';
  readings: {
    original: { cell: Point | null; before: number; missing: boolean; beyond: boolean };
    retest: { cell: Point | null; before: number; missing: boolean; beyond: boolean };
    delta: number | null;
  };
  text: string;
}

export function loadRecords(): SeamRecord[] {
  try {
    const raw = localStorage.getItem(RECORD_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as SeamRecord[]) : [];
  } catch {
    return [];
  }
}

export function appendRecord(record: SeamRecord): SeamRecord[] {
  const list = [record, ...loadRecords()].slice(0, 50);
  localStorage.setItem(RECORD_KEY, JSON.stringify(list));
  localStorage.setItem(LAST_KEY, JSON.stringify(record));
  return list;
}

export function clearRecords(): void {
  localStorage.removeItem(RECORD_KEY);
  localStorage.removeItem(LAST_KEY);
}

export function lastRecord(): SeamRecord | null {
  try {
    const raw = localStorage.getItem(LAST_KEY);
    return raw ? (JSON.parse(raw) as SeamRecord) : null;
  } catch {
    return null;
  }
}

export function makeRecord(state: SeamState, data: SeamDataLike): SeamRecord | null {
  if (state.offset == null) return null;
  const r = resolveState(state, data);
  const id = `seam-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const fmt = (res: LineResolution): string =>
    res.beyond
      ? '超出测线'
      : `${res.cell?.[0]},${res.cell?.[1]} ${res.before === VOID ? '缺测' : res.before}`;
  const text = `${r.zone.source} 轴位 ${state.offset} · 原测线 ${fmt(r.original)} · ${r.retest.line.label} ${fmt(r.retest)} · 差值 ${
    r.delta == null ? '不可比' : r.delta
  }`;
  return {
    id,
    at: new Date().toISOString(),
    app: 'cold-store-thermal-review-203-seam',
    zone: r.zone.source,
    zoneKey: r.zone.key,
    second: state.second,
    reversed: state.reversed,
    layout: state.layout,
    offset: state.offset,
    source: r.source.source,
    readings: {
      original: {
        cell: r.original.cell,
        before: r.original.before,
        missing: r.original.missing,
        beyond: r.original.beyond,
      },
      retest: {
        cell: r.retest.cell,
        before: r.retest.before,
        missing: r.retest.missing,
        beyond: r.retest.beyond,
      },
      delta: r.delta,
    },
    text,
  };
}

function fmt(v: number): string {
  return v === VOID ? '缺测' : String(v);
}
