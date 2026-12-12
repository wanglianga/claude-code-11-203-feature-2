import { useEffect, useRef } from 'react';
import type { Point, ZoneDef } from './model';

export interface ThermalContext {
  zone: ZoneDef;
  /** 当前点选的原图格（维修前图纸坐标），即来源线 */
  selected: Point | null;
  selectedLabel: string | null;
  selectedOffset: number | null;
  /** 同轴位下另一条线（或两条线）在原图上的实际位置；用于同时标出两线实际位置 */
  cells: { role: 'original' | 'retest'; cell: Point }[];
  /** 来源线的角色，用于区分主高亮 */
  sourceRole: 'original' | 'retest' | null;
  hover: Point | null;
}

interface Props {
  grid: Int16Array | null;
  zone: ZoneDef;
  crop: Crop;
  context: ThermalContext;
  onPickCell: (x: number, y: number) => void;
  displayWidth: number;
}

/** 原图窗口：只显示维修前热像，坐标均以原图为准。 */
export type Crop = [number, number, number, number];

/**
 * 由本区所有测线的逐格坐标求窗口（含留白、钳制到原图内），
 * 保证区内任一条线、任一点选格都落在窗口内可见。
 */
export function cropForLines(cells: Point[], pad = 6): Crop {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const [x, y] of cells) {
    if (x < x0) x0 = x;
    if (y < y0) y0 = y;
    if (x > x1) x1 = x;
    if (y > y1) y1 = y;
  }
  if (!Number.isFinite(x0)) return [40, 30, 112, 80];
  const cx0 = Math.max(0, Math.floor(x0) - pad);
  const cy0 = Math.max(0, Math.floor(y0) - pad);
  const cx1 = Math.min(239, Math.ceil(x1) + pad);
  const cy1 = Math.min(143, Math.ceil(y1) + pad);
  return [cx0, cy0, cx1 - cx0 + 1, cy1 - cy0 + 1];
}

function colorOf(value: number, lo: number, hi: number): [number, number, number, number] {
  if (value === -32768) return [0, 0, 0, 0];
  const n = Math.round(255 * Math.max(0, Math.min(1, (value - lo) / (hi - lo))));
  const g = Math.round((255 - Math.abs(2 * n - 255)) * 0.65);
  return [n, g, 255 - n, 255];
}

export default function ThermalWindow({ grid, zone, crop, context, onPickCell, displayWidth }: Props) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [cx, cy, cw, ch] = crop;
  const displayH = Math.round((displayWidth * ch) / cw);

  // 换窗或首次挂载时绘制一次维修前热像（读数阵列与窗口不变则不重复提交）。
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !grid) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    canvas.width = cw;
    canvas.height = ch;
    const image = ctx.createImageData(cw, ch);
    for (let row = 0; row < ch; row += 1) {
      for (let col = 0; col < cw; col += 1) {
        const v = grid[(cy + row) * 240 + (cx + col)];
        image.data.set(colorOf(v, 30, 110), (row * cw + col) * 4);
      }
    }
    ctx.putImageData(image, 0, 0);
  }, [grid, cx, cy, cw, ch, zone.key]);

  const readAt = (x: number, y: number): number => {
    if (!grid) return -32768;
    if (x < 0 || y < 0 || x >= 240 || y >= 144) return -32768;
    return grid[y * 240 + x];
  };

  const selectedValue = context.selected ? readAt(context.selected[0], context.selected[1]) : null;
  const hoverValue = context.hover ? readAt(context.hover[0], context.hover[1]) : null;

  return (
    <figure className="thermal-figure">
      <figcaption className="thermal-caption">
        <span className="thermal-title">维修前热像 · {zone.title}</span>
        <span className="thermal-meta">
          窗口 {cx},{cy} · {cw}×{ch}
        </span>
      </figcaption>
      <div className="thermal-wrap" style={{ width: displayWidth, height: displayH }}>
        <canvas
          id="thermal-canvas"
          ref={canvasRef}
          className="thermal-canvas"
          style={{ width: displayWidth, height: displayH }}
          data-zone={zone.key}
          data-crop={`${cx},${cy},${cw},${ch}`}
          onClick={(event) => {
            const target = event.currentTarget;
            const rect = target.getBoundingClientRect();
            const col = Math.min(cw - 1, Math.max(0, Math.floor(((event.clientX - rect.left) * cw) / rect.width)));
            const row = Math.min(ch - 1, Math.max(0, Math.floor(((event.clientY - rect.top) * ch) / rect.height)));
            onPickCell(cx + col, cy + row);
          }}
        />
        {context.selected ? (
          <div
            className="cell-highlight is-selected"
            style={{
              left: `${((context.selected[0] - cx) / cw) * 100}%`,
              top: `${((context.selected[1] - cy) / ch) * 100}%`,
              width: `${100 / cw}%`,
              height: `${100 / ch}%`,
            }}
            data-cell={`${context.selected[0]},${context.selected[1]}`}
          />
        ) : null}
        {context.cells.map(({ role, cell }, i) =>
          context.selected && cell[0] === context.selected[0] && cell[1] === context.selected[1] ? null : (
            <div
              key={`both-${role}-${i}`}
              className={`cell-highlight is-other is-${role}`}
              style={{
                left: `${((cell[0] - cx) / cw) * 100}%`,
                top: `${((cell[1] - cy) / ch) * 100}%`,
                width: `${100 / cw}%`,
                height: `${100 / ch}%`,
              }}
              data-cell={`${cell[0]},${cell[1]}`}
              data-other-role={role}
            />
          ),
        )}
        {context.hover ? (
          <div
            className="cell-highlight is-hover"
            style={{
              left: `${((context.hover[0] - cx) / cw) * 100}%`,
              top: `${((context.hover[1] - cy) / ch) * 100}%`,
              width: `${100 / cw}%`,
              height: `${100 / ch}%`,
            }}
            data-cell={`${context.hover[0]},${context.hover[1]}`}
          />
        ) : null}
      </div>
      <div className="thermal-foot">
        <span>
          来源：{context.selectedLabel ?? '未点选'}
          {context.selectedOffset != null ? ` · 轴位 ${context.selectedOffset}` : ''}
          {selectedValue != null
            ? ` · 原图 (${context.selected?.[0]},${context.selected?.[1]}) ${
                selectedValue === -32768 ? '缺测' : selectedValue
              }`
            : ''}
        </span>
        <span className="thermal-hover">
          {context.hover && hoverValue != null
            ? `预览 (${context.hover[0]},${context.hover[1]}) ${hoverValue === -32768 ? '缺测' : hoverValue}`
            : '图中点选可回填轴位'}
        </span>
      </div>
    </figure>
  );
}
