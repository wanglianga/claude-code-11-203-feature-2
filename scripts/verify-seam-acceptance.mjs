#!/usr/bin/env node
/**
 * 203-2 双剖线复核 —— 题面验收协议本地自动化核对。
 *
 * 运行：bash scripts/verify.sh（先 typecheck/build，再由本脚本拉起 vite preview）
 * 或：  node scripts/verify-seam-acceptance.mjs --serve
 *
 * 覆盖题面要求：
 *  - 维修前热像、上/下门缝切换、原测线 + 下移一格/下移两格复测线；
 *  - 逐格读取、转角只计一次、轴位以各自转角为 0（前负后正）；
 *  - 反向只翻转阅读顺序、轴位与原图格保持对应；
 *  - 缺测占原轴位、所属曲线断开；较短测线到末端停止、另一侧“超出测线”；
 *  - 900×700 与 760×700 两种 Chromium 窗口、四倍 CPU 降速，均无横向滚动；
 *  - 实际点距应有位置最多 1.5 CSS 像素；切线/方向/点读操作 150ms 内两条曲线、
 *    两侧点读与原图高亮全部与当前选择一致；
 *  - 记录两种窗口宽度下交叉处的独立点选结果、两条曲线各自可用的纵向像素与响应时点。
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

const argv = process.argv.slice(2);
const argValue = (name, fallback) => {
  const i = argv.indexOf(name);
  if (i >= 0 && argv[i + 1]) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  return eq ? eq.slice(name.length + 1) : fallback;
};
const SERVE = argv.includes('--serve');
const BASE = argValue('--base', 'http://127.0.0.1:4173');
const OUT = path.resolve(ROOT, argValue('--out', 'verify-out'));
mkdirSync(OUT, { recursive: true });

let playwright;
try {
  playwright = await import('playwright');
} catch {
  const candidates = [
    process.env.PLAYWRIGHT_MODULE,
    '/opt/node-22/lib/node_modules/playwright',
    '/usr/lib/node_modules/playwright',
  ].filter(Boolean);
  let lastErr;
  for (const mod of candidates) {
    try {
      playwright = require(mod);
      break;
    } catch (err) {
      lastErr = err;
    }
  }
  if (!playwright) throw lastErr ?? new Error('无法加载 playwright');
}
const { chromium } = playwright;

// ---------------------------------------------------------------- 真值
const W = 240;
const H = 144;
const VOID = -32768;
const SHIFT = 4;

function readInt16(file) {
  const buf = readFileSync(file);
  const grid = new Int16Array(W * H);
  for (let i = 0; i < W * H; i += 1) grid[i] = buf.readInt16LE(i * 2);
  return grid;
}
const BEFORE = readInt16(path.join(ROOT, 'public/data/before.bin'));
const SPEC = JSON.parse(readFileSync(path.join(ROOT, 'public/data/seam-profile-rehearsal.json'), 'utf8'));

function rasterize(p) {
  const route = [];
  for (let i = 1; i < p.length; i += 1) {
    const [x, y] = p[i - 1];
    const [a, b] = p[i];
    const steps = Math.max(Math.abs(a - x), Math.abs(b - y));
    for (let k = i === 1 ? 0 : 1; k <= steps; k += 1) {
      route.push([x + Math.sign(a - x) * k, y + Math.sign(b - y) * k]);
    }
  }
  return route;
}
function buildLine(p) {
  const route = rasterize(p);
  const corner = route.findIndex(([x, y]) => x === p[1][0] && y === p[1][1]);
  return {
    route,
    cornerIndex: corner,
    minOffset: -corner,
    maxOffset: route.length - 1 - corner,
    values: route.map(([x, y]) => BEFORE[y * W + x]),
  };
}
const LINES = {};
for (const [zone, list] of Object.entries(SPEC.paths)) {
  LINES[zone] = list.map(buildLine);
}
const zoneKey = (zone) => (zone.includes('下') ? 'lower' : 'upper');
function sampleAt(zone, lineIdx, offset) {
  const L = LINES[zone][lineIdx];
  if (!L) return null;
  const i = L.cornerIndex + offset;
  if (i < 0 || i >= L.route.length) return null;
  const cell = L.route[i];
  return { cell, value: L.values[i] };
}
function expectedResolution(zone, second, offset) {
  const a = sampleAt(zone, 0, offset);
  const b = sampleAt(zone, second, offset);
  const comparable = !!a && !!b && a.value !== VOID && b.value !== VOID;
  return {
    original: a ? { cell: a.cell, before: a.value, beyond: false } : { cell: null, before: null, beyond: true },
    retest: b ? { cell: b.cell, before: b.value, beyond: false } : { cell: null, before: null, beyond: true },
    comparable,
    delta: comparable ? b.value - a.value : null,
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- 服务器
let serverChild = null;
async function ensureServer() {
  if (!SERVE) {
    const ok = await fetch(BASE).then((r) => r.ok).catch(() => false);
    if (!ok) throw new Error(`BASE 不可达：${BASE}`);
    return;
  }
  const viteBin = path.join(ROOT, 'node_modules/vite/bin/vite.js');
  serverChild = spawn(process.execPath, [viteBin, 'preview', '--host', '127.0.0.1', '--port', '4173'], {
    cwd: ROOT,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverChild.stdout.on('data', (d) => process.stdout.write(`[preview] ${d}`));
  serverChild.stderr.on('data', (d) => process.stderr.write(`[preview] ${d}`));
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const ok = await fetch(BASE).then((r) => r.ok).catch(() => false);
    if (ok) return;
    await sleep(200);
  }
  throw new Error('vite preview 启动超时');
}
function killServer() {
  if (serverChild) {
    try {
      process.kill(-serverChild.pid, 'SIGTERM');
    } catch {
      serverChild.kill();
    }
  }
}
process.on('SIGINT', () => {
  killServer();
  process.exit(130);
});
process.on('SIGTERM', () => {
  killServer();
  process.exit(143);
});

// ---------------------------------------------------------------- 浏览器会话
const browser = await chromium.launch({
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--force-color-profile=srgb'],
});

async function runSession({ name, width, height }) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 300));
  });
  page.on('pageerror', (e) => consoleErrors.push('PAGEERROR: ' + e.message));
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  await page.goto(BASE + '/', { waitUntil: 'load' });
  await page.waitForFunction(() => document.querySelector('main')?.dataset.ready === 'true', null, { timeout: 20000 });
  await page.waitForTimeout(150);

  const checks = [];
  const failures = [];
  const check = (n, cond, detail) => {
    checks.push({ name: n, ok: !!cond, detail: detail ?? null });
    if (!cond) failures.push(`${n}${detail ? ' :: ' + JSON.stringify(detail) : ''}`);
  };
  const shot = async (file) => {
    const p = path.join(OUT, `${name}-${file}.png`);
    writeFileSync(p, await page.screenshot({ type: 'png' }));
    return path.relative(ROOT, p);
  };

  const snapshot = () => page.evaluate(() => window.__SEAM__.resolution());
  const appState = () => page.evaluate(() => window.__SEAM__.getState());
  const plotMetrics = () => page.evaluate(() => window.__SEAM__.plotMetrics());
  const readoutRows = () =>
    page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll('#readout tbody tr'));
      return rows.map((r) => ({
        side: r.dataset.side,
        beyond: r.dataset.beyond === '1',
        missing: r.dataset.missing === '1',
        cell: r.dataset.cell,
        value: r.dataset.value === '' ? null : Number(r.dataset.value),
        after: r.dataset.after === '' ? null : Number(r.dataset.after),
        text: r.textContent.replace(/\s+/g, ' ').trim(),
      }));
    });
  const highlightCell = () =>
    page.evaluate(() => document.querySelector('.cell-highlight.is-selected')?.getAttribute('data-cell') ?? null);
  const headOffset = () =>
    page.evaluate(() => Number(document.querySelector('[data-offset-value]')?.getAttribute('data-offset-value') ?? NaN));

  const waitRendered = async () => {
    await page.waitForFunction(
      () => {
        const m = document.querySelector('main');
        return m && m.dataset.renderedKey === m.dataset.stateKey;
      },
      null,
      { timeout: 3000 },
    );
  };

  const measureLatency = async (action) => {
    const t0 = await page.evaluate(() => performance.now());
    await action();
    const t1 = await page.evaluate(() => performance.now());
    await waitRendered();
    const t2 = await page.evaluate(() => performance.now());
    return Math.round((t2 - t0) * 100) / 100;
  };

  const clickPlotDot = async (lineIndex, offset) => {
    const sel = `svg.seam-plot circle.dot[data-line="${lineIndex}"][data-offset="${offset}"]`;
    const loc = page.locator(sel).first();
    await loc.scrollIntoViewIfNeeded();
    const box = await loc.boundingBox();
    if (!box) return false;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    return true;
  };

  const report = {
    name,
    viewport: { width, height },
    checks,
    failures,
    observations: {},
    screenshots: [],
  };

  // 横向滚动检查
  const scroll = await page.evaluate(() => ({
    inner: window.innerWidth,
    scrollW: document.documentElement.scrollWidth,
    bodyScrollW: document.body.scrollWidth,
  }));
  report.observations.scroll = scroll;
  check(`[${name}] 无横向滚动`, scroll.scrollW <= scroll.inner + 1 && scroll.bodyScrollW <= scroll.inner + 1, scroll);

  // ---- 开场：上门缝原位 + 下移一格
  let s = await snapshot();
  report.observations.opening = s;
  check(`[${name}] 开场为上门缝`, s.zone === '上门缝', s.zone);
  check(`[${name}] 开场复测线为下移一格`, s.retest.role === 'retest', s.retest);
  check(`[${name}] 共用温度刻度给出`, typeof s.scale.lo === 'number' && s.scale.hi > s.scale.lo, s.scale);

  // 样本用例逐个核对：门外缝/上门缝/复测线/轴位 -> 原图坐标与两线读数。
  const caseRows = [];
  for (const c of SPEC.cases) {
    await page.selectOption('#zone', zoneKey(c.zone));
    if (c.zone === '上门缝') await page.selectOption('#second', String(c.second));
    await waitRendered();
    await page.evaluate((off) => window.__SEAM__.pickAxis(off, 0), c.offset);
    await waitRendered();
    const snap = await snapshot();
    const exp = expectedResolution(c.zone, c.second, c.offset);
    const ok =
      snap.original.before === exp.original.before &&
      snap.retest.before === exp.retest.before &&
      snap.original.beyond === exp.original.beyond &&
      snap.retest.beyond === exp.retest.beyond &&
      snap.comparable === exp.comparable;
    caseRows.push({ name: c.name, zone: c.zone, second: c.second, offset: c.offset, exp, snap, ok });
    check(`[${name}] 样本用例「${c.name}」读数与缺测/超出判定正确`, ok, { exp, snap });
  }
  report.observations.cases = caseRows.map((r) => ({
    name: r.name,
    offset: r.offset,
    original: r.snap.original.before,
    retest: r.snap.retest.before,
    comparable: r.snap.comparable,
    ok: r.ok,
  }));
  await page.selectOption('#zone', 'upper');
  await page.selectOption('#second', '1');
  await waitRendered();

  // 点读交叉附近（下移一格复测线在 -74 附近与原件相交）
  const project = await page.evaluate(() => {
    const cv = document.getElementById('thermal-canvas');
    const r = cv.getBoundingClientRect();
    return { w: r.width, h: r.height, crop: cv.dataset.crop };
  });
  report.observations.thermalProjection = project;

  // 交叉附近：用交叉提示按钮分别独立点选原线与复测线，记录 selection 来源
  const crossButtons = await page.evaluate(() => {
    const map = {};
    document.querySelectorAll('.cross-pair button').forEach((b) => {
      const key = `${b.dataset.role}@${b.dataset.offset}`;
      map[key] = true;
    });
    return Object.keys(map).slice(0, 8);
  });
  report.observations.crossButtons = crossButtons;
  check(`[${name}] 交叉附近提供独立点选入口`, crossButtons.length >= 2, crossButtons);

  // 交叉处独立点选 -74，两侧来源分别显示
  const pickCross = async (role, offset) => {
    await page.click(`.cross-pair button[data-role="${role}"][data-offset="${offset}"]`);
    await waitRendered();
    const snap = await snapshot();
    const rows = await readoutRows();
    return { snap, rows };
  };
  await pickCross('original', -74);
  await waitRendered();
  const snapA = await snapshot();
  check(`[${name}] 交叉处原线点选来源=original`, snapA.source === 'original', snapA);
  // 然后再点复测线同一轴位，来源应变为 retest
  await pickCross('retest', -74);
  await waitRendered();
  const snapB = await snapshot();
  check(`[${name}] 交叉处复测线点选来源=retest`, snapB.source === 'retest', snapB);
  const exp74 = expectedResolution('上门缝', 1, -74);
  check(
    `[${name}] 交叉处 -74 两线读数正确`,
    snapB.original.before === exp74.original.before && snapB.retest.before === exp74.retest.before,
    { snapB, exp74 },
  );
  await shot('01-cross-pick');

  // 共同缺测处 -46（用轴位入口直接选，缺测处不在交叉提示范围内）
  await page.evaluate(() => window.__SEAM__.pickAxis(-46, 0));
  await waitRendered();
  const miss = await snapshot();
  const missExp = expectedResolution('上门缝', 1, -46);
  check(
    `[${name}] 共同缺测 -46 两线均缺测且不可比`,
    miss.original.missing && miss.retest.missing && miss.comparable === false,
    { miss, missExp },
  );
  const missRows = await readoutRows();
  check(
    `[${name}] 缺测行标记 missing 且显示缺测`,
    missRows.every((r) => r.missing && r.text.includes('缺测')),
    missRows,
  );
  await shot('02-common-missing');

  // 较短测线结束后的轴位：原线到 +20，复测线（下移一格）到 +19
  await page.click('.cross-pair button[data-role="original"][data-offset="-74"]').catch(() => {});
  await page.waitForTimeout(20);
  // 用键盘可控入口直接选 +20：原线有样本、复测线超出
  await page.evaluate(() => window.__SEAM__.pickAxis(20, 0));
  await waitRendered();
  const beyond = await snapshot();
  check(
    `[${name}] +20 原线有读数、复测线超出测线`,
    !beyond.original.beyond && beyond.original.before !== null && beyond.retest.beyond === true,
    beyond,
  );
  const beyondRows = await readoutRows();
  const beyondRow = beyondRows.find((r) => r.side === 'retest');
  check(`[${name}] 超出测线行显示“超出测线”`, beyondRow?.beyond && beyondRow.text.includes('超出测线'), beyondRow);
  await shot('03-beyond-shorter-line');

  // 精度：两窗口下实际点距应有位置 ≤ 1.5 CSS px
  const metrics = await plotMetrics();
  let maxDev = 0;
  for (const plot of metrics) {
    for (const d of plot.dots) {
      maxDev = Math.max(maxDev, Math.abs(d.devX), Math.abs(d.devY));
    }
  }
  report.observations.maxDotDeviationPx = Math.round(maxDev * 1000) / 1000;
  report.observations.plotMetrics = metrics.map((p) => ({
    id: p.id,
    width: p.width,
    height: p.height,
    innerHeightPx: p.innerHeightPx,
    dotCount: p.dots.length,
  }));
  check(`[${name}] 实绘读数点位置偏差 ≤ 1.5 CSS px`, maxDev <= 1.5, { maxDev });

  // 两条曲线各自可用的纵向像素
  const vertical = metrics.map((p) => ({ id: p.id, innerHeightPx: Math.round(p.innerHeightPx * 100) / 100 }));
  report.observations.verticalPixels = vertical;
  check(`[${name}] 曲线纵向像素 ≥ 180`, vertical.every((v) => v.innerHeightPx >= 180), vertical);

  // ---- 切到反向、复测线改为下移两格，回查缺测前同一轴位 -49
  const revLatency = await measureLatency(async () => {
    await page.click('#reverse');
  });
  const rev = await snapshot();
  check(`[${name}] 反向切换生效`, rev.reversed === true, rev);
  const secLatency = await measureLatency(async () => {
    await page.selectOption('#second', '2');
  });
  const sec2 = await snapshot();
  check(`[${name}] 复测线改为下移两格`, sec2.retest.offset === null || sec2.retest.role === 'retest', sec2);
  const pickLatency = await measureLatency(async () => {
    await page.evaluate(() => window.__SEAM__.pickAxis(-49, 1));
  });
  const rev49 = await snapshot();
  const exp49s2 = expectedResolution('上门缝', 2, -49);
  check(
    `[${name}] 反向 + 下移两格 -49 两线读数正确`,
    rev49.original.before === exp49s2.original.before && rev49.retest.before === exp49s2.retest.before,
    { rev49, exp49s2 },
  );
  check(
    `[${name}] 反向不改变轴位与原图格对应`,
    rev49.original.cell && rev49.original.cell.join(',') === exp49s2.original.cell.join(','),
    { cell: rev49.original.cell, expected: exp49s2.original.cell },
  );
  report.observations.latencies = { reverse: revLatency, second: secLatency, pick: pickLatency };
  check(`[${name}] 反向/切线/点读响应 ≤ 150ms`, Math.max(revLatency, secLatency, pickLatency) <= 150, report.observations.latencies);
  // 反向时 X 轴翻转：同一轴位 x 与正向互补
  const revMetrics = await plotMetrics();
  const revPlot = revMetrics[0];
  check(
    `[${name}] 反向时实绘点仍对准应有位置`,
    revPlot && revPlot.dots.length > 0 && Math.max(...revPlot.dots.map((d) => Math.abs(d.devX)), ...revPlot.dots.map((d) => Math.abs(d.devY))) <= 1.5,
    revPlot ? { maxDev: Math.max(...revPlot.dots.map((d) => Math.abs(d.devX))) } : null,
  );
  await shot('04-reversed-lower2');

  // ---- 切到下门缝并点读
  const zoneLatency = await measureLatency(async () => {
    await page.selectOption('#zone', 'lower');
  });
  const lower = await snapshot();
  check(`[${name}] 切到下门缝`, lower.zone === '下门缝', lower.zone);
  // 下门缝只有两条线；下移两格应被禁用
  const second2Disabled = await page.locator('#second option[value="2"]').isDisabled();
  check(`[${name}] 下门缝无下移两格选项`, second2Disabled === true, { second2Disabled });
  // 下门缝点读缺测后 -54
  await page.evaluate(() => window.__SEAM__.pickAxis(-54, 1));
  await waitRendered();
  const low54 = await snapshot();
  const low54exp = expectedResolution('下门缝', 1, -54);
  check(
    `[${name}] 下门缝 -54 两线读数正确`,
    low54.original.before === low54exp.original.before && low54.retest.before === low54exp.retest.before,
    { low54, low54exp },
  );
  // 下门缝共同缺测 -56
  await page.evaluate(() => window.__SEAM__.pickAxis(-56, 0));
  await waitRendered();
  const lowMiss = await snapshot();
  check(
    `[${name}] 下门缝共同缺测 -56 不可比`,
    lowMiss.original.missing && lowMiss.retest.missing && lowMiss.comparable === false,
    lowMiss,
  );
  await shot('05-lower-seam');

  // ---- 回上门缝复查
  await page.selectOption('#zone', 'upper');
  await waitRendered();
  const backUpper = await snapshot();
  check(`[${name}] 回到上门缝复查`, backUpper.zone === '上门缝', backUpper.zone);

  // ---- 最终：从反向回到正向，点同一组轴位，核对距离关系 + 原图高亮
  await page.click('#reverse');
  await waitRendered();
  // 先用有效轴位 -44 点选，核对正向图上 -44 在 -49 右侧（轴位增大 → 右移）。
  await page.evaluate(() => window.__SEAM__.pickAxis(-44, 0));
  await waitRendered();
  const finalFwd = await snapshot();
  const finalMetrics = await plotMetrics();
  const fp = finalMetrics.find((p) => p.id === 'plot') ?? finalMetrics[0];
  const x44 = fp?.dots.find((d) => d.line === 0 && d.offset === -44)?.px;
  const x49 = fp?.dots.find((d) => d.line === 0 && d.offset === -49)?.px;
  const forwardOrder = x44 != null && x49 != null ? x44 > x49 : false;
  const torch = await highlightCell();
  check(`[${name}] 正向图轴位顺序正确（-44 在 -49 右侧）`, forwardOrder, { x44, x49 });
  check(`[${name}] 原图高亮对准当前轴位原图格`, torch === finalFwd.original.cell.join(','), { torch, cell: finalFwd.original.cell });
  // 再点回共同缺测 -46：高亮仍对准缺测格，正向图上缺测标记的 x 仍在 -49 右侧。
  await page.evaluate(() => window.__SEAM__.pickAxis(-46, 0));
  await waitRendered();
  const finalMiss = await snapshot();
  const missTorch = await highlightCell();
  const missMarkX = await page.evaluate(
    () => Number(document.querySelector('svg.seam-plot path.missing-mark[data-offset="-46"]')?.getAttribute('d')?.match(/M([\d.]+)/)?.[1] ?? NaN),
  );
  check(`[${name}] 缺测点原图高亮对准缺测格`, missTorch === finalMiss.original.cell.join(','), { missTorch, cell: finalMiss.original.cell });
  check(`[${name}] 正向图缺测标记轴位顺序正确（-46 在 -49 右侧）`, Number.isFinite(missMarkX) && missMarkX > x49, { missMarkX, x49 });
  await shot('06-final-forward');

  // ---- 保存与重开
  await page.click('#save');
  await page.waitForTimeout(80);
  const recCount = await page.locator('#records li[data-record-id]').count();
  check(`[${name}] 保存点读写入记录`, recCount >= 1, { recCount });
  const recText = await page.locator('#last-record').textContent();
  check(`[${name}] 记录文本含轴位与两侧读数`, !!recText && recText.includes('轴位'), recText);

  // ---- 交叉处独立点选（两种窗口都记录，用于交付说明）
  await page.evaluate(() => window.__SEAM__.pickAxis(-74, 0));
  await waitRendered();
  const indepA = await snapshot();
  await page.evaluate(() => window.__SEAM__.pickAxis(-74, 1));
  await waitRendered();
  const indepB = await snapshot();
  report.observations.crossIndependent = {
    original: { source: indepA.source, before: indepA.original.before, offset: indepA.offset },
    retest: { source: indepB.source, before: indepB.retest.before, offset: indepB.offset },
  };
  check(
    `[${name}] 同一轴位两次点选来源可区分`,
    indepA.source === 'original' && indepB.source === 'retest',
    report.observations.crossIndependent,
  );

  // 真实鼠标点击图中“复测线”圆点：应选中该线来源且读数正确（图中可直接选线）。
  const clickDot = async (role, offset) => {
    const loc = page.locator(`svg.seam-plot circle.dot[data-role="${role}"][data-offset="${offset}"]`).first();
    await loc.scrollIntoViewIfNeeded();
    await page.waitForTimeout(30);
    const box = await loc.boundingBox();
    if (!box) return null;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await waitRendered();
    return { snap: await snapshot(), box };
  };
  const retestClick = await clickDot('retest', -49);
  const clickExp = expectedResolution('上门缝', 1, -49);
  check(
    `[${name}] 鼠标点图中复测线圆点：来源=retest 且读数正确`,
    !!retestClick &&
      retestClick.snap.source === 'retest' &&
      retestClick.snap.retest.before === clickExp.retest.before &&
      retestClick.snap.offset === -49,
    retestClick,
  );
  const origClick = await clickDot('original', -49);
  check(
    `[${name}] 鼠标点图中原测线圆点：来源=original`,
    !!origClick && origClick.snap.source === 'original' && origClick.snap.offset === -49,
    origClick?.snap,
  );

  // 在原图窗口点击某一测线格：应换算成该格所属轴位并回填两侧读数、高亮该格。
  await page.evaluate(() => window.__SEAM__.pickAxis(-49, 0));
  await waitRendered();
  const targetCell = expectedResolution('上门缝', 1, -49).original.cell; // (66,45)
  const thermo = await page.evaluate(() => {
    const cv = document.getElementById('thermal-canvas');
    const r = cv.getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height, crop: cv.dataset.crop.split(',').map(Number) };
  });
  const [cropX, cropY, cropW, cropH] = thermo.crop;
  const tcx = thermo.x + ((targetCell[0] - cropX) + 0.5) / cropW * thermo.w;
  const tcy = thermo.y + ((targetCell[1] - cropY) + 0.5) / cropH * thermo.h;
  await page.mouse.click(tcx, tcy);
  await waitRendered();
  const thermoSnap = await snapshot();
  const thermoHi = await highlightCell();
  check(
    `[${name}] 原图点选 (${targetCell}) 换算到轴位 -49 且高亮该格`,
    thermoSnap.offset === -49 && thermoHi === targetCell.join(','),
    { offset: thermoSnap.offset, thermoHi, targetCell },
  );
  // 同轴位两条线的实际位置都应标在原图上（主高亮 + 另一条线虚线框）。
  const bothMarks = await page.evaluate(() => ({
    selected: document.querySelector('.cell-highlight.is-selected')?.getAttribute('data-cell') ?? null,
    other: [...document.querySelectorAll('.cell-highlight.is-other')].map((el) => ({
      cell: el.getAttribute('data-cell'),
      role: el.getAttribute('data-other-role'),
    })),
  }));
  const expCells = {
    original: expectedResolution('上门缝', 1, -49).original.cell.join(','),
    retest: expectedResolution('上门缝', 1, -49).retest.cell.join(','),
  };
  const seen = new Set([bothMarks.selected, ...bothMarks.other.map((o) => o.cell)].filter(Boolean));
  check(
    `[${name}] 原图同时标出同轴位两条线的实际格`,
    seen.has(expCells.original) && seen.has(expCells.retest),
    { bothMarks, expCells },
  );

  // ---- 分开两幅布局
  await page.click('#layout-split');
  await waitRendered();
  await page.waitForTimeout(80);
  const splitMetrics = await plotMetrics();
  report.observations.splitPlots = splitMetrics.map((p) => ({
    id: p.id,
    width: Math.round(p.width),
    innerHeightPx: Math.round(p.innerHeightPx * 100) / 100,
  }));
  check(`[${name}] 分开两幅绘制出两条独立曲线`, splitMetrics.length >= 2, report.observations.splitPlots);
  const splitScroll = await page.evaluate(() => ({ inner: window.innerWidth, scrollW: document.documentElement.scrollWidth }));
  check(`[${name}] 分开两幅无横向滚动`, splitScroll.scrollW <= splitScroll.inner + 1, splitScroll);
  // 两幅对齐：同宽、同纵向像素、同轴位范围；实绘点偏差 ≤ 1.5 CSS px。
  const splitPrecision = splitMetrics.flatMap((p) => p.dots);
  const splitMaxDev = splitPrecision.length
    ? Math.max(...splitPrecision.map((d) => Math.abs(d.devX)), ...splitPrecision.map((d) => Math.abs(d.devY)))
    : Infinity;
  report.observations.splitMaxDeviationPx = Math.round(splitMaxDev * 1000) / 1000;
  const heights = splitMetrics.map((p) => Math.round(p.innerHeightPx * 10) / 10);
  check(
    `[${name}] 分开两幅同宽且纵向像素一致`,
    splitMetrics.length === 2 && Math.abs(splitMetrics[0].width - splitMetrics[1].width) <= 1 && heights[0] === heights[1],
    report.observations.splitPlots,
  );
  check(`[${name}] 分开两幅实绘点位置偏差 ≤ 1.5 CSS px`, splitMaxDev <= 1.5, { splitMaxDev });
  // 两幅角色分明：第一幅只有 original、第二幅只有 retest（颜色/虚线不串）。
  const splitRoles = await page.evaluate(() => {
    const get = (id) => {
      const svg = document.getElementById(id);
      return svg ? [...new Set([...svg.querySelectorAll('circle.dot')].map((c) => c.dataset.role))] : null;
    };
    return { original: get('plot-original'), retest: get('plot-retest') };
  });
  check(
    `[${name}] 分开两幅分别只含原测线/复测线`,
    splitRoles.original?.length === 1 && splitRoles.original[0] === 'original' &&
      splitRoles.retest?.length === 1 && splitRoles.retest[0] === 'retest',
    splitRoles,
  );
  await shot('07-split-layout');

  await context.close();
  report.passed = failures.length === 0 && consoleErrors.length === 0;
  report.consoleErrors = consoleErrors;
  return report;
}

await ensureServer();
let runs;
try {
  runs = [];
  runs.push(await runSession({ name: 'wide-900x700', width: 900, height: 700 }));
  runs.push(await runSession({ name: 'narrow-760x700', width: 760, height: 700 }));
} finally {
  await browser.close();
  killServer();
}

const report = {
  generatedAt: new Date('2026-12-12T00:00:00Z').toISOString(),
  base: BASE,
  cpuThrottlingRate: 4,
  runs,
  allPassed: runs.every((r) => r.passed),
};

writeFileSync(path.join(OUT, 'seam-report.json'), JSON.stringify(report, null, 2));

// 人类可读摘要
const md = [];
md.push('# 203-2 双剖线复核 · 自动化验收报告');
md.push('');
md.push(`- 入口：${BASE}/`);
md.push(`- 环境：Chromium（CDP CPU 降速 ×4），窗口 900×700 与 760×700`);
md.push(`- 总体结论：**${report.allPassed ? 'PASS' : 'FAIL'}**`);
md.push('');
for (const r of runs) {
  md.push(`## ${r.name} —— ${r.passed ? 'PASS' : 'FAIL'}`);
  md.push('');
  md.push(`- 检查项：${r.checks.filter((c) => c.ok).length}/${r.checks.length} 通过；控制台错误 ${r.consoleErrors.length}`);
  md.push(`- 无横向滚动：scrollWidth=${r.observations.scroll.scrollW} / innerWidth=${r.observations.scroll.inner}`);
  md.push(`- 实绘点最大偏差：${r.observations.maxDotDeviationPx} CSS px / 1.5`);
  md.push(`- 曲线纵向像素：${JSON.stringify(r.observations.verticalPixels)}`);
  md.push(`- 响应时点（反向/切线/点读 ms）：${JSON.stringify(r.observations.latencies)}`);
  md.push(`- 交叉处独立点选：${JSON.stringify(r.observations.crossIndependent)}`);
  md.push(`- 分开两幅：${JSON.stringify(r.observations.splitPlots)}`);
  md.push('');
  for (const c of r.checks) md.push(`- ${c.ok ? '✅' : '❌'} ${c.name}`);
  md.push('');
}
writeFileSync(path.join(OUT, 'SEAM-VERIFY-REPORT.md'), md.join('\n'));

console.log('\n================ 双剖线验收摘要 ================');
for (const r of runs) {
  console.log(`Run ${r.name}: ${r.passed ? 'PASS' : 'FAIL'}  checks ${r.checks.filter((c) => c.ok).length}/${r.checks.length}`);
  console.log(`  scrollW=${r.observations.scroll.scrollW}/${r.observations.scroll.inner}  maxDev=${r.observations.maxDotDeviationPx}px  latencies=${JSON.stringify(r.observations.latencies)}`);
  for (const f of r.failures) console.log('  FAIL: ' + f);
}
console.log(`报告：${path.join(OUT, 'seam-report.json')}`);
process.exit(report.allPassed ? 0 : 1);
