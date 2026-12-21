import { describe, expect, it } from "vitest";
import { Vec3 } from "vec3";
import { findEntityByName } from "./combat.js";
import { KEEP_PER_KIND, huntable, isPenned, type PenAt } from "./hunting.js";
import { resolveItem } from "./item-naming.js";
import { isKept } from "./kept.js";

/** Grass at y=63, plus blocks standing at y=64 by "x,z". */
const field = (standing: Record<string, string> = {}, everywhere?: (x: number, z: number) => string | null): PenAt => (p) => {
  const name = p.y < 64 ? "grass_block" : p.y === 64 ? standing[`${p.x},${p.z}`] ?? everywhere?.(p.x, p.z) ?? "air" : "air";
  return { name, boundingBox: name === "air" ? "empty" : "block" };
};
const ring = (r: number, name: string): Record<string, string> => {
  const o: Record<string, string> = {};
  for (let i = -r; i <= r; i++) for (const [x, z] of [[i, r], [i, -r], [r, i], [-r, i]]) o[`${x},${z}`] = name;
  return o;
};
const HERE = new Vec3(0.5, 64, 0.5);

it("raw_beef means beef; raw_iron stays raw_iron", () => {
  const b = { registry: { itemsByName: { beef: { id: 1, name: "beef" }, cooked_beef: { id: 2, name: "cooked_beef" }, raw_iron: { id: 3, name: "raw_iron" } } } } as never;
  expect(resolveItem(b, "raw beef")).toMatchObject({ ok: true, normalized: "beef" });
  expect(resolveItem(b, "raw_iron")).toMatchObject({ ok: true, normalized: "raw_iron" });
});

describe("isPenned", () => {
  it("sees a fence pen, a wall and a walled yard, small or large", () => {
    expect(isPenned(field(ring(2, "oak_fence")), HERE)).toBe(true);
    expect(isPenned(field(ring(12, "oak_fence")), HERE)).toBe(true);
    expect(isPenned(field(ring(1, "oak_fence_gate")), HERE)).toBe(true);
  });
  it("an animal on open ground or by a short bit of fence is free", () => {
    expect(isPenned(field(), HERE)).toBe(false);
    expect(isPenned(field({ "3,0": "oak_fence", "3,1": "oak_fence" }), HERE)).toBe(false);
  });
  it("a natural pit is not a pen, a two-high plank box is", () => {
    const pit = (name: string): PenAt => (p) => {
      const wall = Math.max(Math.abs(p.x), Math.abs(p.z)) === 2 && p.y <= 66;
      const n = p.y < 64 ? "dirt" : wall ? name : "air";
      return { name: n, boundingBox: n === "air" ? "empty" : "block" };
    };
    expect(isPenned(pit("stone"), HERE)).toBe(false);
    expect(isPenned(pit("oak_planks"), HERE)).toBe(true);
  });
});

describe("huntable", () => {
  const cow = (id: number, x: number, over: Record<string, unknown> = {}) => ({ id, name: "cow", isValid: true, position: new Vec3(x, 64, 0.5), metadata: [], ...over });
  const bot = (entities: unknown[]) =>
    ({ entity: { position: HERE }, entities: Object.fromEntries(entities.map((e) => [(e as { id: number }).id, e])), registry: { entitiesByName: { cow: { metadataKeys: ["shared_flags", "air_supply", "custom_name", "x", "baby"] } } }, blockAt: (p: Vec3) => field()(p) }) as never;

  it("leaves two of a kind, nearest first", () => {
    const ids = huntable(bot([cow(1, 30), cow(2, 5), cow(3, 10), cow(4, 20)]), ["cow"], 48).map((e) => e.id);
    expect(ids).toEqual([2, 3]);
    expect(huntable(bot([cow(1, 3), cow(2, 5)]), ["cow"], 48)).toHaveLength(2 - KEEP_PER_KIND);
  });
  it("never a named, young or leashed one, and they don't count as the two that stay", () => {
    const b = bot([]);
    expect(isKept(b, cow(1, 1, { metadata: [0, 0, "Bessie"] }) as never)).toBe(true);
    expect(isKept(b, cow(1, 1, { metadata: [0, 0, undefined, 0, true] }) as never)).toBe(true);
    expect(isKept(b, cow(1, 1, { vehicle: {} }) as never)).toBe(true);
    expect(isKept(b, cow(1, 1) as never)).toBe(false);
    expect(huntable(bot([cow(1, 3), cow(2, 5), cow(3, 6, { metadata: [0, 0, "Bessie"] })]), ["cow"], 48)).toEqual([]);
  });
  it("attack by kind passes over somebody's animal; by its own name it is meant", () => {
    const pet = cow(1, 2, { metadata: [0, 0, "Bessie"], getCustomName: () => "Bessie" });
    const b = { ...(bot([pet, cow(2, 9)]) as object), players: {} } as never;
    expect(findEntityByName(b, "cow", true)?.id).toBe(2);
    expect(findEntityByName(b, "bessie", true)?.id).toBe(1);
    expect(findEntityByName({ ...(bot([pet]) as object), players: {} } as never, "cow", true)).toBeNull();
    expect(findEntityByName({ ...(bot([pet]) as object), players: {} } as never, "cow")?.id).toBe(1);
  });
  it("respects range and the leash", () => {
    const herd = [cow(1, 3), cow(2, 5), cow(3, 6), cow(4, 40)];
    expect(huntable(bot(herd), ["cow"], 4).map((e) => e.id)).toEqual([1]);
    expect(huntable(bot(herd), ["cow"], 48, (x) => x < 10).map((e) => e.id)).toEqual([4]);
  });
});
