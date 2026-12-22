/**
 * The nearest blocks of many types in ONE pass over the loaded chunk sections.
 *
 * `bot.findBlocks` looks for one thing: 45 types meant 45 passes, each building a Block object for every cell of every
 * section without a palette (plain air included). That took 2-14 s per job plan and blocked the event loop for most of
 * it. This reads raw state ids, skips a section by its palette, and visits sections nearest first so that a type
 * found everywhere (stone) stops costing anything once its nearest N are known.
 */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

/** The part of a prismarine chunk section this reads. `data` is live; the section's own `palette` can be stale. */
interface Section {
  get(pos: { x: number; y: number; z: number }): number;
  data?: { palette?: readonly number[]; value?: number };
}
interface Column {
  sections: ReadonlyArray<Section | null | undefined>;
}

/** Hand the event loop back this often (keepalives, pathfinder, reflexes). */
const YIELD_AFTER_MS = 12;

export interface ScanOptions {
  point: Vec3;
  maxDistance: number;
  /** Block name → how many of the nearest to return. */
  want: ReadonlyMap<string, number>;
  /** Veto a block (exhausted area, ore next to lava). Asked only for blocks that would make the list. */
  accept?: (name: string, x: number, y: number, z: number) => boolean;
  /** The caller lost interest: return what there is. */
  stop?: () => boolean;
}

interface Hit {
  d2: number;
  x: number;
  y: number;
  z: number;
}

interface Bucket {
  name: string;
  max: number;
  /** Nearest first. */
  hits: Hit[];
}

/** Nearest blocks per wanted name, nearest first. Names with nothing in range are absent. */
export async function scanNearestBlocks(bot: Bot, opts: ScanOptions): Promise<Map<string, Vec3[]>> {
  const { point, maxDistance, want, accept, stop } = opts;
  const byState = new Map<number, Bucket>();
  const buckets: Bucket[] = [];
  for (const [name, max] of want) {
    const b = bot.registry.blocksByName[name];
    if (!b || max <= 0) continue;
    const bucket: Bucket = { name, max, hits: [] };
    buckets.push(bucket);
    for (let s = b.minStateId!; s <= b.maxStateId!; s++) byState.set(s, bucket);
  }

  const game = bot.game as unknown as { minY?: number; height?: number };
  const minY = game.minY ?? 0;
  const maxY = minY + (game.height ?? 256) - 1;
  const max2 = maxDistance * maxDistance;
  const lo = (v: number): number => Math.floor((v - maxDistance) / 16);
  const hi = (v: number): number => Math.floor((v + maxDistance) / 16);
  const world = bot.world as unknown as { getColumn(x: number, z: number): Column | null | undefined };

  const sections: Array<{ sec: Section; x: number; y: number; z: number; d2: number }> = [];
  for (let cx = lo(point.x); cx <= hi(point.x); cx++) {
    for (let cz = lo(point.z); cz <= hi(point.z); cz++) {
      const col = world.getColumn(cx, cz);
      if (!col) continue;
      for (let cy = Math.max(minY >> 4, lo(point.y)); cy <= Math.min(maxY >> 4, hi(point.y)); cy++) {
        const sec = col.sections[cy - (minY >> 4)];
        if (!sec) continue;
        const x = cx * 16;
        const y = cy * 16;
        const z = cz * 16;
        const d2 = gap(point.x, x) ** 2 + gap(point.y, y) ** 2 + gap(point.z, z) ** 2;
        if (d2 <= max2) sections.push({ sec, x, y, z, d2 });
      }
    }
  }
  sections.sort((a, b) => a.d2 - b.d2);

  /** Could a block this far away still make the bucket's list? */
  const open = (b: Bucket, d2: number): boolean => b.hits.length < b.max || d2 < b.hits[b.hits.length - 1]!.d2;

  let since = Date.now();
  const cell = { x: 0, y: 0, z: 0 };
  for (const { sec, x, y, z, d2: nearest } of sections) {
    if (stop?.()) break;
    if (Date.now() - since > YIELD_AFTER_MS) {
      await new Promise<void>((res) => setImmediate(res));
      since = Date.now();
    }
    const ids = sec.data?.palette ?? (sec.data?.value !== undefined ? [sec.data.value] : null);
    // no palette (more block states than one can hold): any wanted block may be in there
    const useful = ids ? ids.some((id) => openState(byState.get(id), nearest)) : buckets.some((b) => open(b, nearest));
    if (!useful) continue;
    for (cell.y = 0; cell.y < 16; cell.y++) {
      for (cell.z = 0; cell.z < 16; cell.z++) {
        for (cell.x = 0; cell.x < 16; cell.x++) {
          const b = byState.get(sec.get(cell));
          if (!b) continue;
          const wx = x + cell.x;
          const wy = y + cell.y;
          const wz = z + cell.z;
          const d2 = (wx - point.x) ** 2 + (wy - point.y) ** 2 + (wz - point.z) ** 2;
          if (d2 > max2 || !open(b, d2)) continue;
          if (accept && !accept(b.name, wx, wy, wz)) continue;
          insert(b, { d2, x: wx, y: wy, z: wz });
        }
      }
    }
  }

  function openState(b: Bucket | undefined, d2: number): boolean {
    return b !== undefined && open(b, d2);
  }

  const out = new Map<string, Vec3[]>();
  for (const b of buckets) if (b.hits.length > 0) out.set(b.name, b.hits.map((h) => new Vec3(h.x, h.y, h.z)));
  return out;
}

/** Distance along one axis from `p` to the block positions of a section starting at `start`. */
function gap(p: number, start: number): number {
  return p < start ? start - p : p > start + 15 ? p - start - 15 : 0;
}

function insert(b: Bucket, hit: Hit): void {
  let i = b.hits.length;
  while (i > 0 && b.hits[i - 1]!.d2 > hit.d2) i--;
  b.hits.splice(i, 0, hit);
  if (b.hits.length > b.max) b.hits.pop();
}
