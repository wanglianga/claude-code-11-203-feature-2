/**
 * 双剖线复核：几何与读数解析。
 *
 * 全部坐标均以维修前原图（240×144，左上角为 0,0）为准。
 * 每条折线按样本给出的点顺序读取；转角（三条/多条折线的中间点）的轴位为 0，
 * 转角之前为负、之后为正，轴位等于“沿线离各自转角的整数格数”。
 * 方向切换只改变图上阅读顺序，轴位与它对应的原图格始终绑定。
 */

export const W = 240;
export const H = 144;
export const VOID = -32768;

export type Point = [number, number];

export type ZoneKey = 'upper' | 'lower';
export type ZoneSource = '上门缝' | '下门缝';

export interface ZoneDef {
  key: ZoneKey;
  title: string;
  source: ZoneSource;
  /** 复测线标签（首条是原测线，始终显示在其下/之后） */
  retestLabels: [string, string];
  /** 较轻的测线（前两格）即使在同图交叉处也一并保留说明 */
  hint: string;
}

export const ZONES: readonly ZoneDef[] = [
  {
    key: 'upper',
    title: '上门缝',
    source: '上门缝',
    retestLabels: ['下移一格', '下移两格'],
    hint: '原测线在最上；复测线按门封下移的格数命名。',
  },
  {
    key: 'lower',
    title: '下门缝',
    source: '下门缝',
    retestLabels: ['下移一格', '下移两格'],
    hint: '下门缝只有原测线与下移一格两条样本线。',
  },
];

export const zoneByKey = (key: ZoneKey): ZoneDef =>
  ZONES.find((z) => z.key === key) ?? ZONES[0];

/** 样本给出的每条折线（上门缝 3 条，下门缝 2 条）。 */
export type PathTable = Record<ZoneSource, Point[][]>;

export interface ProfileRoute {
  /** 沿线逐格点位（含转角，不重复转角格） */
  route: Point[];
  /** 转角在 route 中的下标 */
  cornerIndex: number;
  /** 最小轴位（转角 → 起点，负数） */
  minOffset: number;
  /** 最大轴位（转角 → 终点，正数） */
  maxOffset: number;
}

export interface ProfileLine {
  /** 本区内的测线序号：0 = 原测线，1 = 下移一格，2 = 下移两格 */
  index: number;
  /** 来源：原线 / 复测线 */
  origin: 'original' | 'retest';
  /** 展示名，如“原测线”“下移一格复测线” */
  label: string;
  ofZone: ZoneSource;
  route: ProfileRoute;
}

export interface Sample {
  /** 轴位（转角 = 0，转角前为负、之后为正） */
  offset: number;
  /** 该轴位对应的原图格（维修前图纸坐标） */
  point: Point;
  /** 原图读数（整数单位，十分之一摄氏度）；缺测为 -32768 */
  value: number;
  /** 缺测占其原轴位：true 表示该轴位存在但本曲线在此断开 */
  missing: boolean;
}

/**
 * 与随题 model.ts 的 line() 逐格一致：从折线起点开始，第一段包含起点，
 * 之后每段从第二格开始，逐步（按水平/竖直最大步数）走到该段终点。
 */
export function rasterize(path: Point[]): Point[] {
  const route: Point[] = [];
  for (let i = 1; i < path.length; i += 1) {
    const [x, y] = path[i - 1];
    const [a, b] = path[i];
    const steps = Math.max(Math.abs(a - x), Math.abs(b - y));
    for (let k = i === 1 ? 0 : 1; k <= steps; k += 1) {
      route.push([
        x + Math.sign(a - x) * k,
        y + Math.sign(b - y) * k,
      ]);
    }
  }
  return route;
}

/**
 * 找到转角：摘要里第二条线的折线形态为 [起点, 转角, 终点]，
 * 取 route 中第一个等于 path[1] 的格。若样本给出多段折线（额外的读线段），
 * 仍以第一个中间顶点为转角，其余段并入正向轴位。
 */
export function buildRoute(path: Point[]): ProfileRoute {
  const route = rasterize(path);
  const pivot = path[1] ?? path[0];
  let cornerIndex = route.findIndex(([x, y]) => x === pivot[0] && y === pivot[1]);
  if (cornerIndex < 0) cornerIndex = 0;
  return {
    route,
    cornerIndex,
    minOffset: -cornerIndex,
    maxOffset: route.length - 1 - cornerIndex,
  };
}

export function buildLines(paths: PathTable, zone: ZoneSource): ProfileLine[] {
  const list = paths[zone] ?? [];
  return list.map((path, index) => ({
    index,
    origin: index === 0 ? 'original' : 'retest',
    label:
      index === 0
        ? '原测线'
        : `${ZONES.find((z) => z.source === zone)?.retestLabels[index - 1] ?? `复测${index}`}复测线`,
    ofZone: zone,
    route: buildRoute(path),
  }));
}

/** 从读数原图取一条测线的全部样本；缺测保留轴位。 */
export function sampleLine(line: ProfileLine, read: (x: number, y: number) => number): Sample[] {
  const { route, cornerIndex } = line.route;
  return route.map(([x, y], i) => {
    const value = read(x, y);
    return {
      offset: i - cornerIndex,
      point: [x, y] as Point,
      value,
      missing: value === VOID,
    };
  });
}

/** 温度刻度：两条线共用，按本区所有有效读数取整到 5。 */
export function sharedScale(lines: ProfileLine[], read: (x: number, y: number) => number) {
  let lo = Infinity;
  let hi = -Infinity;
  for (const line of lines) {
    for (const [x, y] of line.route.route) {
      const v = read(x, y);
      if (v === VOID) continue;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  }
  if (!Number.isFinite(lo)) return { lo: 30, hi: 110, step: 10 };
  const lo5 = Math.floor(lo / 5) * 5 - 5;
  const hi5 = Math.ceil(hi / 5) * 5 + 5;
  const span = hi5 - lo5;
  const step = span <= 60 ? 10 : span <= 120 ? 20 : 25;
  return { lo: lo5, hi: hi5, step };
}

export const formatReading = (v: number): string => (v === VOID ? '缺测' : String(v));

/** 展示用格式化：带符号的轴位 */
export const formatOffset = (o: number): string => (o > 0 ? `+${o}` : String(o));
