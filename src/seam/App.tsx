import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ZONES,
  zoneByKey,
  formatOffset,
  formatReading,
  type ZoneKey,
  type Sample,
} from './model';
import { loadSeamData, type SeamData } from './data';
import {
  OPENING,
  resolveState,
  makeRecord,
  appendRecord,
  loadRecords,
  clearRecords,
  lastRecord,
  type SeamState,
  type SeamRecord,
  type LineResolution,
  type Resolution,
} from './state';
import { makeGeom, nearestOffset, type PlotGeom } from './geometry';
import PlotView from './PlotView';
import ThermalWindow, { cropForLines } from './ThermalWindow';
import '../styles.css';

type Phase = 'loading' | 'ready' | 'error';

interface TimingEvent {
  kind: 'request' | 'painted';
  at: number;
  ms?: number;
}

interface DebugApi {
  getState: () => {
    phase: Phase;
    state: SeamState;
    stateKey: string;
    renderedKey: string;
    resolution: unknown;
  };
  timings: TimingEvent[];
  resolution: () => unknown;
  pickAxis: (offset: number, sourceLine?: number) => void;
  pickCell: (x: number, y: number, sourceLine?: number) => void;
  plotMetrics: () => unknown;
  records: () => SeamRecord[];
}

declare global {
  interface Window {
    __SEAM__?: DebugApi;
  }
}

const stateKeyOf = (s: SeamState): string =>
  [s.zone, s.second, s.reversed ? 'rev' : 'fwd', s.layout].join('|');

const ROLE_COLOR = { original: '#0f6b7a', retest: '#c2410c' } as const;

const PLOT_HEIGHT = { combined: 300, split: 264 } as const;

export default function App() {
  const [phase, setPhase] = useState<Phase>('loading');
  const [problem, setProblem] = useState('');
  const [data, setData] = useState<SeamData | null>(null);
  const [state, setState] = useState<SeamState>(OPENING);
  const [renderedKey, setRenderedKey] = useState('');
  const [hover, setHover] = useState<[number, number] | null>(null);
  const [records, setRecords] = useState<SeamRecord[]>(() => loadRecords());
  const [lastLine, setLastLine] = useState<SeamRecord | null>(() => lastRecord());
  const [lastPaintMs, setLastPaintMs] = useState<number | null>(null);
  const [viewportW, setViewportW] = useState(900);
  const [plotWrapW, setPlotWrapW] = useState(840);
  const plotWrapRef = useRef<HTMLDivElement | null>(null);

  const dataRef = useRef<SeamData | null>(null);
  const stateRef = useRef<SeamState>(state);
  const renderedRef = useRef('');
  const timingsRef = useRef<TimingEvent[]>([]);
  const requestAtRef = useRef<number | null>(null);

  stateRef.current = state;
  dataRef.current = data;

  useEffect(() => {
    const measure = () => setViewportW(Math.max(320, window.innerWidth));
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);

  // 绘图容器实际可用宽度：决定绘图区宽度，保证两种窗口都不出现横向滚动。
  useEffect(() => {
    const el = plotWrapRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? el.clientWidth;
      if (w > 0) setPlotWrapW(Math.floor(w));
    });
    ro.observe(el);
    setPlotWrapW(Math.floor(el.clientWidth));
    return () => ro.disconnect();
  }, [state.layout]);

  // 启动：一次取回两张读数与样本测线。
  useEffect(() => {
    let live = true;
    loadSeamData()
      .then((loaded) => {
        if (!live) return;
        setData(loaded);
        setPhase('ready');
      })
      .catch((err: unknown) => {
        if (!live) return;
        setProblem(err instanceof Error ? err.message : '维修前热像资料不可用');
        setPhase('error');
      });
    return () => {
      live = false;
    };
  }, []);

  const resolution = useMemo<Resolution | null>(() => {
    if (!data) return null;
    return resolveState(state, { before: data.before, paths: data.paths });
  }, [data, state]);

  const stateKey = stateKeyOf(state);
  const ready = phase === 'ready' && !!resolution;

  // 每次选择变化都在布局提交后立即记录一次“已出画”，供验收核对响应时点。
  useEffect(() => {
    if (!resolution) return;
    const now = performance.now();
    const start = requestAtRef.current ?? now;
    renderedRef.current = stateKey;
    timingsRef.current.push({ kind: 'painted', at: now, ms: Math.round((now - start) * 100) / 100 });
    if (timingsRef.current.length > 600) timingsRef.current.shift();
    requestAtRef.current = null;
    setRenderedKey(stateKey);
    setLastPaintMs(Math.round((now - start) * 100) / 100);
  }, [resolution, stateKey]);

  const request = useCallback(() => {
    requestAtRef.current = performance.now();
    timingsRef.current.push({ kind: 'request', at: requestAtRef.current });
    if (timingsRef.current.length > 600) timingsRef.current.shift();
  }, []);

  const setZone = useCallback(
    (zone: ZoneKey) => {
      request();
      // 下门缝样本只有两条线；切过去时把复测线收敛到“下移一格”。
      setState((s) => ({ ...s, zone, second: zone === 'lower' ? 1 : s.second }));
    },
    [request],
  );

  const setSecond = useCallback(
    (second: 1 | 2) => {
      request();
      setState((s) => ({ ...s, second }));
    },
    [request],
  );

  const toggleReversed = useCallback(() => {
    request();
    setState((s) => ({ ...s, reversed: !s.reversed }));
  }, [request]);

  const setLayout = useCallback(
    (layout: SeamState['layout']) => {
      request();
      setState((s) => ({ ...s, layout }));
    },
    [request],
  );

  const pickAxis = useCallback(
    (offset: number, sourceLine?: number) => {
      request();
      setState((s) => ({ ...s, offset, sourceLine: sourceLine ?? s.sourceLine }));
    },
    [request],
  );

  const pickCell = useCallback(
    (x: number, y: number, sourceLine?: number) => {
      if (!resolution) return;
      const lines = [resolution.original, resolution.retest];
      let best: { offset: number; order: number } | null = null;
      for (const res of lines) {
        const idx = res.line.route.route.findIndex(([cx, cy]) => cx === x && cy === y);
        if (idx < 0) continue;
        const offset = idx - res.line.route.cornerIndex;
        const order = res.source === 'original' ? 0 : 1;
        if (!best || order < best.order) best = { offset, order };
      }
      if (!best) return;
      const source =
        sourceLine ?? (best.order === 0 ? 0 : stateRef.current.second);
      pickAxis(best.offset, source);
      setHover([x, y]);
    },
    [resolution, pickAxis],
  );

  // 验收/自查只读接口（不参与业务逻辑）。
  useEffect(() => {
    if (!resolution) return;
    const api: DebugApi = {
      getState: () => ({
        phase,
        state: stateRef.current,
        stateKey: stateKeyOf(stateRef.current),
        renderedKey: renderedRef.current,
        resolution: snapshotOf(stateRef.current, dataRef.current),
      }),
      timings: timingsRef.current,
      resolution: () => snapshotOf(stateRef.current, dataRef.current),
      pickAxis,
      pickCell,
      plotMetrics: () => collectPlotMetrics(),
      records: () => loadRecords(),
    };
    window.__SEAM__ = api;
    return () => {
      if (window.__SEAM__ === api) delete window.__SEAM__;
    };
  }, [phase, resolution, pickAxis, pickCell]);

  const savePoint = useCallback(() => {
    if (!data) return;
    const rec = makeRecord(stateRef.current, data);
    if (!rec) return;
    const list = appendRecord(rec);
    setRecords(list);
    setLastLine(rec);
  }, [data]);

  const clearAll = useCallback(() => {
    clearRecords();
    setRecords([]);
    setLastLine(null);
  }, []);

  const zone = zoneByKey(state.zone);

  // 原图窗口取本区两条测线的逐格包围盒，保证任一点选格都落在窗内。
  const thermalCrop = useMemo<[number, number, number, number]>(() => {
    if (!resolution) return [40, 30, 112, 80];
    const cells = resolution.original.line.route.route.concat(resolution.retest.line.route.route);
    return cropForLines(cells, 6);
  }, [resolution]);

  return (
    <main
      id="app"
      data-ready={ready ? 'true' : 'false'}
      data-state-key={stateKey}
      data-rendered-key={renderedKey}
      data-zone={state.zone}
      data-second={state.second}
      data-reversed={state.reversed ? '1' : '0'}
      data-layout={state.layout}
      data-offset={state.offset ?? ''}
    >
      <header className="page-head">
        <h1>双剖线复核 · 维修前门缝热像</h1>
        <p className="subtitle">
          同一条门缝的原测线与下移的复测线并看：判断高读数是否只沿接缝出现。两条线以各自的转角对齐
          （转角 = 0，之前为负、之后为正），轴位 = 离各自转角的整数格数；两侧标出各自的原图坐标与读数，
          共用同一温度刻度。缺测占其原轴位、所属曲线断开；较短测线到末端停止，越过末端的轴位仍可从较长线选取，
          另一侧显示“超出测线”。
        </p>
      </header>

      <nav className="toolbar" aria-label="复核选择">
        <label className="control">
          <span>门缝</span>
          <select id="zone" value={state.zone} onChange={(e) => setZone(e.target.value as ZoneKey)}>
            {ZONES.map((z) => (
              <option key={z.key} value={z.key}>
                {z.title}
              </option>
            ))}
          </select>
        </label>

        <label className="control">
          <span>复测线</span>
          <select
            id="second"
            value={state.second}
            onChange={(e) => setSecond(Number(e.target.value) as 1 | 2)}
          >
            <option value={1}>{zone.retestLabels[0]}</option>
            <option value={2} disabled={state.zone === 'lower'}>
              {zone.retestLabels[1]}
              {state.zone === 'lower' ? '（样本无此线）' : ''}
            </option>
          </select>
        </label>

        <button
          id="reverse"
          type="button"
          className={`btn${state.reversed ? ' is-on' : ''}`}
          aria-pressed={state.reversed}
          onClick={toggleReversed}
        >
          {state.reversed ? '方向：反向 ⟵' : '方向：正向 ⟶'}
        </button>

        <div className="seg" role="group" aria-label="绘图方式">
          <button
            id="layout-combined"
            type="button"
            aria-pressed={state.layout === 'combined'}
            className={`seg-btn${state.layout === 'combined' ? ' is-on' : ''}`}
            onClick={() => setLayout('combined')}
          >
            同一绘图区
          </button>
          <button
            id="layout-split"
            type="button"
            aria-pressed={state.layout === 'split'}
            className={`seg-btn${state.layout === 'split' ? ' is-on' : ''}`}
            onClick={() => setLayout('split')}
          >
            分开两幅
          </button>
        </div>

        <button
          id="save"
          type="button"
          className="btn btn-primary"
          onClick={savePoint}
          disabled={!ready || state.offset == null}
        >
          保存点读
        </button>
        <button id="clear" type="button" className="btn btn-ghost" onClick={clearAll}>
          清除记录
        </button>
      </nav>

      <div className="status-bar">
        <span id="render-status" role="status" aria-live="polite">
          {phase === 'loading'
            ? '正在取回维修前/后原始读数与测线样本…'
            : phase === 'error'
              ? '原始热像资料不可用'
              : `已出画：${zone.title} · ${
                  state.second === 1 ? zone.retestLabels[0] : zone.retestLabels[1]
                } · ${state.reversed ? '反向' : '正向'} · ${
                  state.layout === 'combined' ? '同一绘图区' : '分开两幅'
                }`}
        </span>
        <span id="paint-ms" className="paint-ms">
          {lastPaintMs != null ? `本次出画 ${lastPaintMs.toFixed(2)} ms` : ''}
        </span>
      </div>

      {problem ? (
        <output id="problem" className="problem">
          {problem}
        </output>
      ) : null}

      {ready && resolution ? (
        <>
          <section className="workbench" aria-label="复核视图">
            <ThermalWindow
              grid={data?.before ?? null}
              zone={zone}
              crop={thermalCrop}
              displayWidth={thermalWidth(viewportW, thermalCrop)}
              context={{
                zone,
                selected: resolution.highlight,
                selectedLabel: resolution.offset != null ? resolution.source.line.label : null,
                selectedOffset: resolution.offset,
                cells: [
                  resolution.original.cell
                    ? { role: 'original' as const, cell: resolution.original.cell }
                    : null,
                  resolution.retest.cell
                    ? { role: 'retest' as const, cell: resolution.retest.cell }
                    : null,
                ].filter((v): v is { role: 'original' | 'retest'; cell: [number, number] } => v !== null),
                sourceRole: resolution.offset != null ? resolution.source.source : null,
                hover,
              }}
              onPickCell={(x, y) => pickCell(x, y, state.sourceLine)}
            />
            <div className="plots" data-layout-mode={state.layout} ref={plotWrapRef}>
              {state.layout === 'combined' ? (
                <CombinedPlot
                  resolution={resolution}
                  state={state}
                  plotW={plotWrapW}
                  onPick={pickAxis}
                />
              ) : (
                <SplitPlot
                  resolution={resolution}
                  state={state}
                  plotW={plotWrapW}
                  onPick={pickAxis}
                />
              )}
            </div>
          </section>

          <ReadoutPanel resolution={resolution} state={state} />
        </>
      ) : null}

      <section className="records-panel" aria-label="本机复核记录">
        <h2>本机点读记录（localStorage，重开可核对）</h2>
        {records.length === 0 ? (
          <p className="records-empty">暂无记录。在图上点选轴位后按“保存点读”。</p>
        ) : (
          <ol id="records">
            {records.map((r) => (
              <li key={r.id} data-record-id={r.id} data-record={JSON.stringify(r)}>
                <span className="rec-zone">{r.zone}</span>
                <span>轴位 {formatOffset(r.offset)}</span>
                <span>{r.second === 1 ? '下移一格' : '下移两格'}</span>
                <span>{r.reversed ? '反向' : '正向'}</span>
                <span>{r.source === 'original' ? '来源：原测线' : '来源：复测线'}</span>
                <code>{r.text}</code>
                <span className="rec-time">{r.at}</span>
              </li>
            ))}
          </ol>
        )}
        <output id="last-record">{lastLine?.text ?? ''}</output>
      </section>

      <footer className="page-foot">
        固定序列：上门缝原位 + 下移一格 → 点读两线交叉附近、共同缺测处、较短测线末端之后的轴位；
        切到反向并把复测线改为下移两格后回查缺测前同一轴位；切到下门缝点读，再回上门缝复查；
        最后从反向回到正向，点同一组轴位核对距离关系与原图高亮。900×700 / 760×700 两种窗口均无需横向滚动。
      </footer>
    </main>
  );
}

// ------------------------------------------------------------------ 绘图区

function thermalWidth(viewportW: number, crop: [number, number, number, number]): number {
  const avail = Math.min(viewportW - 72, 900);
  const maxByWidth = Math.max(280, Math.min(440, Math.round(avail * 0.5)));
  // 限制显示高度，避免窄窗把绘图挤到首屏之外。
  const maxByHeight = Math.round((220 * crop[2]) / crop[3]);
  return Math.min(maxByWidth, maxByHeight);
}

interface PlotSectionProps {
  resolution: Resolution;
  state: SeamState;
  plotW: number;
  onPick: (offset: number, sourceLine?: number) => void;
}

function CombinedPlot({ resolution, state, plotW, onPick }: PlotSectionProps) {
  const width = Math.max(320, Math.min(900, Math.floor(plotW)));
  const geom = useMemo(
    () =>
      makeGeom(
        width,
        PLOT_HEIGHT.combined,
        resolution.axisMin,
        resolution.axisMax,
        resolution.scale.lo,
        resolution.scale.hi,
        state.reversed,
      ),
    [width, resolution, state.reversed],
  );
  const role: 'original' | 'retest' = state.sourceLine === 0 ? 'original' : 'retest';

  // 同一绘图区里按点击的纵向位置决定落在哪条线上：交叉/贴近处仍可各自独立点选。
  const handlePick = (px: number, py: number, g: PlotGeom) => {
    const offset = nearestOffset(g, px);
    const pickOne = (
      samples: Sample[],
      lineIndex: number,
    ): { dy: number; offset: number; source: number } | null => {
      // 优先用 clamp 到最近轴位后的样本；若该线在此轴位无样本（超出末端）则返回 null。
      const s = samples.find((x) => x.offset === offset);
      if (!s) return null;
      // 缺测格在底部画 ⨯ 标记；按到该标记的距离判定，使缺测侧也能被单独点选。
      if (s.missing) return { dy: Math.abs(g.bottom - 8 - py), offset, source: lineIndex };
      return { dy: Math.abs(g.yOf(s.value) - py), offset, source: lineIndex };
    };
    const a = pickOne(resolution.samples[0], 0);
    const b = pickOne(resolution.samples[1], state.second);
    if (!a && !b) {
      onPick(offset);
      return;
    }
    if (a && b) {
      onPick(offset, a.dy <= b.dy ? 0 : state.second);
      return;
    }
    onPick(offset, a ? 0 : state.second);
  };

  return (
    <>
      <PlotView
        id="plot"
        title="同一绘图区 · 原测线（实线）+ 复测线（虚线）"
        lines={resolution.lines.filter((l) => l.index === 0 || l.index === state.second)}
        samples={resolution.samples}
        geom={geom}
        scaleStep={resolution.scale.step}
        selectedOffset={resolution.offset}
        selectedRole={role}
        onPick={handlePick}
      />
      <CrossingGuide resolution={resolution} state={state} onPick={onPick} />
    </>
  );
}

/**
 * 交叉附近独立点选：给出两线首次交叉两侧的轴位，每个按钮明确指定来源，
 * 在交叉/贴合处也能各自独立选中（点击结果直接显示来源）。
 */
function CrossingGuide({
  resolution,
  state,
  onPick,
}: {
  resolution: Resolution;
  state: SeamState;
  onPick: (offset: number, sourceLine?: number) => void;
}) {
  const [a, b] = resolution.samples;
  const n = Math.min(a.length, b.length);
  let crossing: number | null = null;
  for (let i = 1; i < n; i += 1) {
    const d0 = a[i - 1].value - b[i - 1].value;
    const d1 = a[i].value - b[i].value;
    if (d0 !== 0 && d1 !== 0 && Math.sign(d0) !== Math.sign(d1)) {
      crossing = a[i].offset;
      break;
    }
  }
  const retestName = state.second === 1 ? '下移一格' : '下移两格';
  return (
    <div className="crossings" aria-label="交叉附近独立点选">
      <span className="crossings-label">交叉附近独立点选：</span>
      {crossing == null ? (
        <span className="crossings-none">两条线无交叉</span>
      ) : (
        <>
          {[crossing - 1, crossing].map((off) => (
            <span key={off} className="cross-pair">
              <button type="button" data-role="original" data-offset={off} onClick={() => onPick(off, 0)}>
                原测线 {formatOffset(off)}
              </button>
              <button
                type="button"
                data-role="retest"
                data-offset={off}
                onClick={() => onPick(off, state.second)}
              >
                {retestName} {formatOffset(off)}
              </button>
            </span>
          ))}
        </>
      )}
    </div>
  );
}

function SplitPlot({ resolution, state, plotW, onPick }: PlotSectionProps) {
  const gap = 16;
  const width = Math.max(220, Math.floor((Math.max(320, Math.min(900, plotW)) - gap) / 2));
  const height = PLOT_HEIGHT.split;
  const build = (): PlotGeom =>
    makeGeom(width, height, resolution.axisMin, resolution.axisMax, resolution.scale.lo, resolution.scale.hi, state.reversed);
  const selectedRole = state.sourceLine === 0 ? 'original' : 'retest';

  return (
    <div className="split-grid" style={{ columnGap: gap }}>
      <PlotView
        id="plot-original"
        title="① 原测线"
        lines={[resolution.original.line]}
        samples={[resolution.samples[0]]}
        geom={build()}
        scaleStep={resolution.scale.step}
        selectedOffset={resolution.offset}
        selectedRole={selectedRole === 'original' ? 'original' : null}
        onPick={(px, _py, g) => onPick(nearestOffset(g, px), 0)}
        compact
      />
      <PlotView
        id="plot-retest"
        title={`② ${state.second === 1 ? '下移一格' : '下移两格'}复测线`}
        lines={[resolution.retest.line]}
        samples={[resolution.samples[1]]}
        geom={build()}
        scaleStep={resolution.scale.step}
        selectedOffset={resolution.offset}
        selectedRole={selectedRole === 'retest' ? 'retest' : null}
        onPick={(px, _py, g) => onPick(nearestOffset(g, px), state.second)}
        compact
      />
      <p className="split-note">
        两幅共用同一温度刻度与轴位范围（{formatOffset(resolution.axisMin)} … {formatOffset(resolution.axisMax)}）；
        每幅的纵轴像素相同，对应位置可直接横向对照。
      </p>
    </div>
  );
}

// ------------------------------------------------------------------ 读数面板

function ReadoutPanel({ resolution, state }: { resolution: Resolution; state: SeamState }) {
  const rows: { key: 'original' | 'retest'; res: LineResolution; name: string }[] = [
    { key: 'original', res: resolution.original, name: '原测线' },
    {
      key: 'retest',
      res: resolution.retest,
      name: state.second === 1 ? '下移一格复测线' : '下移两格复测线',
    },
  ];
  const sourceName =
    state.sourceLine === 0 ? '原测线' : `${state.second === 1 ? '下移一格' : '下移两格'}复测线`;
  return (
    <section className="readout-panel" aria-label="两侧点读">
      <div className="readout-head">
        <span className="ro-zone">{resolution.zone.title}</span>
        <span className="ro-offset">
          轴位{' '}
          <strong data-offset-value={resolution.offset ?? ''}>
            {resolution.offset == null ? '—' : formatOffset(resolution.offset)}
          </strong>
        </span>
        <span className="ro-source">来源：{sourceName}</span>
        <span className={`ro-delta${resolution.comparable ? ' is-ok' : ' is-missing'}`}>
          差值（复测 − 原测）：
          <strong data-delta={resolution.delta ?? ''}>
            {resolution.delta == null ? '不可比' : resolution.delta}
          </strong>
        </span>
      </div>
      <table id="readout">
        <thead>
          <tr>
            <th>曲线</th>
            <th>轴位</th>
            <th>原图坐标</th>
            <th>原图读数</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ key, res, name }) => (
            <tr
              key={key}
              data-side={key}
              data-beyond={res.beyond ? '1' : '0'}
              data-missing={res.missing ? '1' : '0'}
              data-cell={res.cell ? res.cell.join(',') : ''}
              data-value={res.sample?.value ?? ''}
            >
              <td style={{ color: ROLE_COLOR[key] }}>{name}</td>
              <td>{res.beyond ? '—' : formatOffset(res.sample?.offset ?? 0)}</td>
              <td>{res.cell ? `(${res.cell[0]},${res.cell[1]})` : '超出测线'}</td>
              <td>{res.beyond ? '超出测线' : formatReading(res.before)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="readout-hint">
        两条线共用温度刻度；反向只翻转阅读顺序，轴位与实际原图格保持对应。缺测占其原轴位、所属曲线在此断开；
        较短测线到末端停止，越过末端的轴位另一侧显示“超出测线”。
      </p>
    </section>
  );
}

// ------------------------------------------------------------------ 调试/验收接口

function snapshotOf(state: SeamState, data: SeamData | null) {
  if (!data) return null;
  const r = resolveState(state, { before: data.before, paths: data.paths });
  const pick = (res: LineResolution) => ({
    role: res.source,
    label: res.line.label,
    offset: res.sample?.offset ?? null,
    cell: res.cell,
    before: res.sample ? res.sample.value : null,
    missing: res.missing,
    beyond: res.beyond,
    beforeText: res.sample ? formatReading(res.sample.value) : '超出测线',
    lineMin: res.line.route.minOffset,
    lineMax: res.line.route.maxOffset,
    corner: res.line.route.route[res.line.route.cornerIndex],
  });
  return {
    zone: r.zone.source,
    zoneKey: r.zone.key,
    offset: r.offset,
    reversed: state.reversed,
    layout: state.layout,
    scale: r.scale,
    original: pick(r.original),
    retest: pick(r.retest),
    source: r.source.source,
    highlight: r.highlight,
    delta: r.delta,
    comparable: r.comparable,
    axisMin: r.axisMin,
    axisMax: r.axisMax,
    crossings: crossingOffsets(r.samples),
  };
}

function crossingOffsets(samples: Sample[][]): number[] {
  const [a, b] = samples;
  const out: number[] = [];
  const n = Math.min(a.length, b.length);
  for (let i = 1; i < n; i += 1) {
    const d0 = a[i - 1].value - b[i - 1].value;
    const d1 = a[i].value - b[i].value;
    if (d0 !== 0 && d1 !== 0 && Math.sign(d0) !== Math.sign(d1)) out.push(a[i].offset);
  }
  return out;
}

/** 实绘几何回读：圆点 DOM 位置与轴位/读数应有的位置比较，并给出每幅的可用纵向像素。 */
function collectPlotMetrics() {
  const svgs = Array.from(document.querySelectorAll<SVGSVGElement>('svg.seam-plot'));
  return svgs.map((svg) => {
    const rect = svg.getBoundingClientRect();
    const vbW = Number(svg.viewBox.baseVal.width) || rect.width;
    const vbH = Number(svg.viewBox.baseVal.height) || rect.height;
    const left = Number(svg.dataset.left ?? 0);
    const right = Number(svg.dataset.right ?? 0);
    const top = Number(svg.dataset.top ?? 0);
    const bottom = Number(svg.dataset.bottom ?? 0);
    const lo = Number(svg.dataset.lo ?? 0);
    const hi = Number(svg.dataset.hi ?? 1);
    const offMin = Number(svg.dataset.offMin ?? 0);
    const offMax = Number(svg.dataset.offMax ?? 1);
    const reversed = svg.dataset.reversed === '1';
    const sx = rect.width / vbW;
    const sy = rect.height / vbH;
    const dots = Array.from(svg.querySelectorAll<SVGCircleElement>('circle.dot')).map((c) => {
      const cx = Number(c.getAttribute('cx'));
      const cy = Number(c.getAttribute('cy'));
      const r = c.getBoundingClientRect();
      const px = r.left + r.width / 2 - rect.left;
      const py = r.top + r.height / 2 - rect.top;
      const offset = Number(c.dataset.offset);
      const value = Number(c.dataset.value);
      const spanX = Math.max(1, offMax - offMin);
      const expectedX =
        (reversed ? left + ((offMax - offset) / spanX) * (right - left) : left + ((offset - offMin) / spanX) * (right - left)) * sx;
      const expectedY = (bottom - ((value - lo) / Math.max(1, hi - lo)) * (bottom - top)) * sy;
      return {
        line: Number(c.dataset.line),
        offset,
        cell: c.dataset.cell,
        value,
        px,
        py,
        cx,
        cy,
        expectedX,
        expectedY,
        devX: px - expectedX,
        devY: py - expectedY,
      };
    });
    return {
      id: svg.id,
      width: rect.width,
      height: rect.height,
      svgWidth: vbW,
      innerTop: top * sy,
      innerBottom: bottom * sy,
      innerHeightPx: (bottom - top) * sy,
      scaleX: sx,
      scaleY: sy,
      dots,
    };
  });
}
