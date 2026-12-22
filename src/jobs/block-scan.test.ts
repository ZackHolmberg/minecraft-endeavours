import { createRequire } from "node:module";
import type { Bot } from "mineflayer";
import { describe, expect, it } from "vitest";
import { Vec3 } from "vec3";
import { scanNearestBlocks } from "./block-scan.js";

const require = createRequire(import.meta.url);
const registry = require("prismarine-registry")("1.21.9");
const Chunk = require("prismarine-chunk")(registry);

/** A 5x5-chunk world of real chunk columns, filled by `at` for y in [0, 48). */
function world(at: (x: number, y: number, z: number) => string | null) {
  const cols = new Map<string, unknown>();
  for (let cx = -2; cx <= 2; cx++) {
    for (let cz = -2; cz <= 2; cz++) {
      const col = new Chunk({ minY: -64, worldHeight: 384 });
      for (let y = 0; y < 48; y++) {
        for (let x = 0; x < 16; x++) {
          for (let z = 0; z < 16; z++) {
            const name = at(cx * 16 + x, y, cz * 16 + z);
            if (name) col.setBlockStateId(new Vec3(x, y, z), registry.blocksByName[name].defaultState);
          }
        }
      }
      cols.set(`${cx},${cz}`, col);
    }
  }
  return { registry, game: { minY: -64, height: 384 }, world: { getColumn: (x: number, z: number) => cols.get(`${x},${z}`) ?? null } } as unknown as Bot;
}
const hash = (x: number, y: number, z: number): number => (((x * 73856093) ^ (y * 19349663) ^ (z * 83492791)) >>> 0) % 1000;
const terrain = (x: number, y: number, z: number): string | null => {
  if (y > 20) return null;
  const h = hash(x, y, z);
  return h < 3 ? "iron_ore" : h < 8 ? "coal_ore" : h === 9 ? "diamond_ore" : "stone";
};
const point = new Vec3(3.5, 21, -4.5);

function bruteForce(name: string, r: number, n: number): number[] {
  const d: number[] = [];
  for (let x = -32; x < 48; x++) for (let y = 0; y < 48; y++) for (let z = -32; z < 48; z++) if (terrain(x, y, z) === name) d.push(new Vec3(x, y, z).distanceTo(point));
  return d.filter((v) => v <= r).sort((a, b) => a - b).slice(0, n);
}

describe("scanNearestBlocks", () => {
  const bot = world(terrain);
  it("finds exactly the nearest N of every type, across section borders", async () => {
    const want = new Map([["stone", 8], ["iron_ore", 8], ["coal_ore", 20], ["diamond_ore", 3]]);
    const got = await scanNearestBlocks(bot, { point, maxDistance: 28, want });
    for (const [name, n] of want) {
      const dist = got.get(name)!.map((p) => p.distanceTo(point));
      const want = bruteForce(name, 28, n);
      expect(dist).toHaveLength(want.length);
      dist.forEach((d, i) => expect(d).toBeCloseTo(want[i]!, 6));
      for (const p of got.get(name)!) expect(terrain(p.x, p.y, p.z)).toBe(name);
    }
  });
  it("leaves out what is absent or out of range", async () => {
    const got = await scanNearestBlocks(bot, { point: new Vec3(0, 45, 0), maxDistance: 10, want: new Map([["stone", 8], ["gold_ore", 8]]) });
    expect(got.size).toBe(0);
  });
  it("skips vetoed blocks and still fills the list with farther ones", async () => {
    const got = await scanNearestBlocks(bot, { point, maxDistance: 28, want: new Map([["stone", 8]]), accept: (_n, _x, y) => y < 15 });
    expect(got.get("stone")).toHaveLength(8);
    expect(got.get("stone")!.every((p) => p.y === 14)).toBe(true);
  });
  it("stops when the caller has lost interest", async () => {
    expect((await scanNearestBlocks(bot, { point, maxDistance: 28, want: new Map([["stone", 8]]), stop: () => true })).size).toBe(0);
  });
  it("sees a block placed into a section that was a single value before", async () => {
    const b = world((_x, y) => (y < 16 ? "stone" : null));
    const col = (b.world as unknown as { getColumn(x: number, z: number): { setBlockStateId(p: Vec3, id: number): void } }).getColumn(0, 0);
    col.setBlockStateId(new Vec3(5, 5, 5), registry.blocksByName.furnace.defaultState);
    const got = await scanNearestBlocks(b, { point: new Vec3(5, 20, 5), maxDistance: 32, want: new Map([["furnace", 1]]) });
    expect(got.get("furnace")![0]!.equals(new Vec3(5, 5, 5))).toBe(true);
  });
});
