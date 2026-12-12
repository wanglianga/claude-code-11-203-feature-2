import { W, H, type PathTable } from './model';

export interface RehearsalCase {
  name: string;
  zone: string;
  second: number;
  offset: number;
}

export interface SeamData {
  /** 维修前原始读数（240×144 小端 int16，−32768 缺测） */
  before: Int16Array;
  /** 样本给出的测线坐标 */
  paths: PathTable;
  /** 样本点读用例（供页面提示与验收脚本核对） */
  cases: RehearsalCase[];
  /** 维修前原始文件字节数（复核记录身份） */
  bytes: number;
}

interface RehearsalFile {
  image: { name: string; width: number; height: number; missing: number };
  paths: Record<string, [number, number][][]>;
  cases: RehearsalCase[];
}

const base = import.meta.env.BASE_URL;
const dir = base.endsWith('/') ? `${base}data/` : `${base}/data/`;

async function getBuffer(file: string): Promise<ArrayBuffer> {
  const response = await fetch(dir + file, { cache: 'no-store' });
  if (!response.ok) throw new Error(`资料不可用：${file}（HTTP ${response.status}）`);
  return response.arrayBuffer();
}

/** 一次性取回维修前读数与样本测线；之后所有切换都只复用内存中的数据。 */
export async function loadSeamData(): Promise<SeamData> {
  const [beforeBuffer, rehearsalBuffer] = await Promise.all([
    getBuffer('before.bin'),
    getBuffer('seam-profile-rehearsal.json'),
  ]);
  const before = new Int16Array(beforeBuffer);
  if (before.length !== W * H) {
    throw new Error(`维修前热像应为 ${W}×${H}，实际 ${before.length} 格`);
  }
  const rehearsal = JSON.parse(new TextDecoder().decode(rehearsalBuffer)) as RehearsalFile;
  const zoneOf = (name: string): '上门缝' | '下门缝' =>
    name.includes('下') ? '下门缝' : '上门缝';
  const paths: PathTable = { 上门缝: [], 下门缝: [] };
  for (const [name, list] of Object.entries(rehearsal.paths)) {
    paths[zoneOf(name)] = list.map((path) => path.map(([x, y]) => [x, y] as [number, number]));
  }
  return {
    before,
    paths,
    cases: rehearsal.cases ?? [],
    bytes: beforeBuffer.byteLength,
  };
}
