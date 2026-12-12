import { useRef } from 'react';
import type { Sample } from './model';
import { formatOffset, formatReading, type ProfileLine } from './model';
import {
  offsetTicks,
  validRuns,
  valueTicks,
  type PlotGeom,
} from './geometry';

export interface PlotProps {
  id: string;
  title: string;
  lines: ProfileLine[];
  samples: Sample[][];
  geom: PlotGeom;
  scaleStep: number;
  selectedOffset: number | null;
  selectedRole: 'original' | 'retest' | null;
  onPick: (px: number, py: number, geom: PlotGeom) => void;
  compact?: boolean;
}

const COLORS = ['#0f6b7a', '#c2410c'];

function pathFor(geom: PlotGeom, run: Sample[]): string {
  return run
    .map((s, i) => `${i === 0 ? 'M' : 'L'}${geom.xOf(s.offset).toFixed(2)},${geom.yOf(s.value).toFixed(2)}`)
    .join(' ');
}

export default function PlotView({
  id,
  title,
  lines,
  samples,
  geom,
  scaleStep,
  selectedOffset,
  selectedRole,
  onPick,
  compact = false,
}: PlotProps) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const xTicks = offsetTicks(geom.offMin, geom.offMax);
  const yTicks = valueTicks(geom.lo, geom.hi, scaleStep);
  const zeroX = geom.xOf(0);
  const selX =
    selectedOffset != null &&
    selectedOffset >= geom.offMin &&
    selectedOffset <= geom.offMax
      ? geom.xOf(selectedOffset)
      : null;

  const handlePointer = (event: React.PointerEvent<SVGSVGElement>) => {
    const svg = svgRef.current;
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const px = ((event.clientX - rect.left) * geom.width) / rect.width;
    const py = ((event.clientY - rect.top) * geom.height) / rect.height;
    onPick(px, py, geom);
  };

  return (
    <figure className={`plot-figure${compact ? ' plot-compact' : ''}`}>
      <figcaption className="plot-caption">
        <span className="plot-title">{title}</span>
        <span className="plot-axis-note">
          横轴 = 轴位（转角 0，前负后正{geom.reversed ? '，当前反向阅读：正 → 负' : '，当前正向阅读：负 → 正'}）；
          纵轴 = 共用温度刻度（整数单位，0.1℃）
        </span>
      </figcaption>
      <svg
        id={id}
        ref={svgRef}
        className={`seam-plot${compact ? ' is-compact' : ''}`}
        width={geom.width}
        height={geom.height}
        viewBox={`0 0 ${geom.width} ${geom.height}`}
        role="img"
        aria-label={`${title}：两条测线共尺折线，可点选任一条线的轴位`}
        data-plot={id}
        data-left={geom.left}
        data-right={geom.right}
        data-top={geom.top}
        data-bottom={geom.bottom}
        data-off-min={geom.offMin}
        data-off-max={geom.offMax}
        data-lo={geom.lo}
        data-hi={geom.hi}
        data-reversed={geom.reversed ? '1' : '0'}
        onPointerDown={handlePointer}
      >
        <rect
          x={geom.left}
          y={geom.top}
          width={geom.innerW}
          height={geom.innerH}
          className="plot-bg"
        />
        {yTicks.map((v) => (
          <g key={`y${v}`} className="grid-y">
            <line x1={geom.left} x2={geom.right} y1={geom.yOf(v)} y2={geom.yOf(v)} />
            <text x={geom.left - 6} y={geom.yOf(v) + 3} textAnchor="end">
              {v}
            </text>
          </g>
        ))}
        {xTicks.map((o) => (
          <g key={`x${o}`} className={`grid-x${o === 0 ? ' is-zero' : ''}`}>
            <line x1={geom.xOf(o)} x2={geom.xOf(o)} y1={geom.top} y2={geom.bottom} />
            <text
              x={geom.xOf(o)}
              y={geom.bottom + 13}
              textAnchor="middle"
              className={o === 0 ? 'tick-zero' : undefined}
            >
              {o === 0 ? '转角 0' : formatOffset(o)}
            </text>
          </g>
        ))}
        <line
          className="corner-line"
          x1={zeroX}
          x2={zeroX}
          y1={geom.top}
          y2={geom.bottom}
          data-corner-x={zeroX.toFixed(2)}
        />
        {selX != null ? (
          <line
            className="selection-line"
            x1={selX}
            x2={selX}
            y1={geom.top}
            y2={geom.bottom}
            data-selection-x={selX.toFixed(2)}
          />
        ) : null}

        {lines.map((line, k) => {
          // 角色由线本身决定（分图时每幅只有一条线，不能依赖序号）。
          const isRetest = line.origin === 'retest';
          const color = isRetest ? COLORS[1] : COLORS[0];
          const runs = validRuns(samples[k]);
          const selectedSample =
            selectedOffset != null
              ? samples[k].find((s) => s.offset === selectedOffset) ?? null
              : null;
          return (
            <g key={`line-${line.index}`} data-line={line.index} data-role={isRetest ? 'retest' : 'original'}>
              {runs.map((run, i) => (
                <path
                  key={i}
                  d={pathFor(geom, run)}
                  fill="none"
                  stroke={color}
                  strokeWidth={isRetest ? 1.7 : 1.9}
                  strokeDasharray={isRetest ? '5 3' : undefined}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  data-run={i}
                  data-run-from={run[0].offset}
                  data-run-to={run[run.length - 1].offset}
                />
              ))}
              {samples[k].map((s) => {
                const cx = geom.xOf(s.offset);
                if (s.missing) {
                  const cy = geom.bottom - 8;
                  return (
                    <path
                      key={`m${s.offset}`}
                      className="missing-mark"
                      d={`M${cx - 3},${cy - 3} l6,6 M${cx + 3},${cy - 3} l-6,6`}
                      stroke={color}
                      data-line={line.index}
                      data-role={isRetest ? 'retest' : 'original'}
                      data-offset={s.offset}
                      data-cell={`${s.point[0]},${s.point[1]}`}
                      data-missing="1"
                    />
                  );
                }
                const cy = geom.yOf(s.value);
                const isSel =
                  selectedOffset === s.offset && selectedRole === (isRetest ? 'retest' : 'original');
                return (
                  <circle
                    key={`d${s.offset}`}
                    className={`dot${isSel ? ' is-selected' : ''}`}
                    cx={cx}
                    cy={cy}
                    r={isSel ? 3.4 : 2.1}
                    fill={isSel ? '#ffffff' : color}
                    stroke={color}
                    strokeWidth={isSel ? 2.2 : 0.9}
                    data-line={line.index}
                    data-role={isRetest ? 'retest' : 'original'}
                    data-offset={s.offset}
                    data-cell={`${s.point[0]},${s.point[1]}`}
                    data-value={s.value}
                    data-missing="0"
                  >
                    <title>{`${line.label} · 轴位 ${formatOffset(s.offset)} · 原图 (${s.point[0]},${s.point[1]}) · ${formatReading(s.value)}`}</title>
                  </circle>
                );
              })}
              {selectedSample && !selectedSample.missing ? (
                <circle
                  className="sel-ring"
                  cx={geom.xOf(selectedSample.offset)}
                  cy={geom.yOf(selectedSample.value)}
                  r={6}
                  fill="none"
                  stroke={color}
                  strokeWidth={1.4}
                />
              ) : null}
            </g>
          );
        })}
      </svg>
    </figure>
  );
}
