import { describe, expect, it } from "vitest";
import { ChoreBook } from "../chores.js";
import type { P3, RoleObs } from "../types.js";
import { awayFrom, besideTrail, blocked, BRANCH_GAP, BRANCH_LEN, DIAMOND_Y, face, floors, gallery, IRON_Y, left, MAIN_LEN, nearestPoint, nextTask, openMine, right, stepped, switchLevel, trail, visibleVein, wantedLevel, type Dir, type Mine } from "./branch.js";
import { canMakePick, freshMiner, haulOf, kitNeeds, PICK_USES_LOW, selectMinerChore, tripOver, type MinerView } from "./needs.js";

const EAST: Dir = { dx: 1, dz: 0 };
const ENTRANCE: P3 = { x: 0, y: 70, z: 0 };

/** Dig `n` steps the way the bot would, with nothing in the way. Returns every cell it stood on. */
function dig(m: Mine, n: number): P3[] {
  const stood: P3[] = [];
  for (let i = 0; i < n; i++) {
    const t = nextTask(m);
    if (t.kind === "spent") break;
    const prev = t.kind === "stairs" ? (stood.at(-1) ?? face(m)) : face(m);
    const at = { x: prev.x + t.dir.dx, y: prev.y - (t.kind === "stairs" ? 1 : 0), z: prev.z + t.dir.dz };
    stepped(m, t, at, t.dir);
    stood.push(at);
  }
  return stood;
}
const down = (): Mine => {
  const m = openMine(ENTRANCE, EAST, false);
  dig(m, ENTRANCE.y - IRON_Y);
  return m;
};

describe("branch plan", () => {
  it("goes down to iron level, or to diamonds with an iron pickaxe, but always under some rock", () => {
    expect(wantedLevel(ENTRANCE, false)).toBe(IRON_Y);
    expect(wantedLevel(ENTRANCE, true)).toBe(DIAMOND_Y);
    expect(wantedLevel({ x: 0, y: 20, z: 0 }, false)).toBe(10);
  });
  it("starts away from home", () => {
    expect(awayFrom({ x: 0, y: 0, z: 0 }, { x: 5, y: 0, z: -20 })).toEqual({ dx: 0, dz: -1 });
    expect(awayFrom({ x: 0, y: 0, z: 0 }, { x: -18, y: 0, z: 3 })).toEqual({ dx: -1, dz: 0 });
  });
  it("stairs, then the main tunnel with a branch on each side every third block", () => {
    const m = down();
    expect(gallery(m).leg).toMatchObject({ from: { x: 54, y: IRON_Y, z: 0 }, along: 0 });
    dig(m, BRANCH_GAP);
    expect(nextTask(m)).toEqual({ kind: "branch", dir: left(EAST) });
    dig(m, BRANCH_LEN);
    expect(nextTask(m)).toEqual({ kind: "branch", dir: right(EAST) });
    expect(face(m)).toEqual({ x: 57, y: IRON_Y, z: 0 });
    dig(m, BRANCH_LEN);
    expect(nextTask(m)).toEqual({ kind: "main", dir: EAST });
  });
  it("carries on in the same tunnel after a restart", () => {
    const m = down();
    dig(m, BRANCH_GAP + 10);
    const again = JSON.parse(JSON.stringify(m)) as Mine;
    expect(face(again)).toEqual(face(m));
    expect(nextTask(again)).toEqual(nextTask(m));
  });
  it("the trail leads from the entrance to the face in short straight pieces", () => {
    const m = down();
    dig(m, 400);
    const way = trail(m);
    expect(way[0]).toEqual(ENTRANCE);
    expect(way.at(-1)).toEqual(face(m));
    for (let i = 1; i < way.length; i++) {
      const [a, b] = [way[i - 1]!, way[i]!];
      const flat = Math.abs(a.x - b.x) + Math.abs(a.z - b.z);
      expect(flat).toBeLessThanOrEqual(8);
      if (a.y === b.y) expect(a.x === b.x || a.z === b.z).toBe(true);
      else expect(a.y - b.y).toBe(flat);
    }
  });
  it("a corner in the stairs is a waypoint", () => {
    const m = openMine(ENTRANCE, EAST, false);
    const t = nextTask(m);
    stepped(m, t, { x: 1, y: 69, z: 0 }, EAST);
    stepped(m, t, { x: 2, y: 68, z: 0 }, EAST);
    stepped(m, t, { x: 2, y: 67, z: 1 }, { dx: 0, dz: 1 });
    expect(gallery(m).path).toEqual([ENTRANCE, { x: 2, y: 68, z: 0 }]);
    expect(nextTask(m)).toEqual({ kind: "stairs", dir: { dx: 0, dz: 1 } });
  });
  it("a blocked branch is skipped, a blocked main tunnel turns, and then it is spent", () => {
    const m = down();
    dig(m, BRANCH_GAP + 5);
    blocked(m, nextTask(m), face(m));
    expect(nextTask(m)).toEqual({ kind: "branch", dir: right(EAST) });
    dig(m, BRANCH_LEN);
    blocked(m, nextTask(m), face(m));
    expect(nextTask(m)).toEqual({ kind: "main", dir: left(EAST) });
    blocked(m, nextTask(m), face(m));
    expect(nextTask(m)).toEqual({ kind: "main", dir: right(EAST) });
    blocked(m, nextTask(m), face(m));
    expect(nextTask(m)).toEqual({ kind: "spent" });
  });
  it("stairs blocked near the top: another entrance; blocked deep down: dig along there", () => {
    const high = openMine(ENTRANCE, EAST, false);
    blocked(high, nextTask(high), { x: 5, y: 65, z: 0 });
    expect(nextTask(high).kind).toBe("spent");
    const deep = openMine(ENTRANCE, EAST, false);
    const at = dig(deep, 30).at(-1)!;
    blocked(deep, nextTask(deep), at);
    expect(nextTask(deep)).toEqual({ kind: "main", dir: EAST });
    expect(face(deep)).toEqual(at);
  });
  it("the main tunnel doesn't run on for ever", () => {
    const m = down();
    dig(m, (MAIN_LEN / BRANCH_GAP) * (BRANCH_GAP + 2 * BRANCH_LEN) + 1);
    expect(nextTask(m).kind).not.toBe("spent");
    expect(gallery(m).leg!.dir).not.toEqual(EAST);
  });
  it("goes deeper once it has an iron pickaxe, and back to the old tunnels without one", () => {
    const m = down();
    dig(m, 20);
    const was = face(m);
    switchLevel(m, DIAMOND_Y);
    expect(nextTask(m).kind).toBe("stairs");
    dig(m, 10);
    expect(trail(m)[0]).toEqual(ENTRANCE);
    switchLevel(m, IRON_Y);
    expect(face(m)).toEqual(was);
  });
  it("standing in a branch when the level changes, it finds back to the tunnel instead of leaving the mine", () => {
    const m = down();
    dig(m, BRANCH_GAP + BRANCH_LEN - 2);
    const inBranch = face(m);
    switchLevel(m, DIAMOND_Y);
    const way = trail(m);
    expect(nearestPoint(way, inBranch).dist).toBeGreaterThan(9);
    expect(besideTrail(way, inBranch)).toEqual({ x: 57, y: IRON_Y, z: 0 });
    // but not from the surface, nor from some other cave
    expect(besideTrail(way, { ...ENTRANCE, z: 20 })).toBeNull();
    expect(besideTrail(way, { ...inBranch, y: IRON_Y + 20, z: 40 })).toBeNull();
  });
  it("knows every block its way home rests on, stairs included", () => {
    const m = down();
    const stood = dig(m, 40);
    const f = floors(m, stood.at(-1)!);
    expect(f.has("0,69,0")).toBe(true);
    for (let i = 1; i <= 54; i++) expect(f.has(`${i},${69 - i},0`)).toBe(true);
    for (const p of [face(m), { x: 56, y: IRON_Y, z: 0 }]) expect(f.has(`${p.x},${p.y - 1},${p.z}`)).toBe(true);
    // half way down a flight, between two waypoints
    const s = openMine(ENTRANCE, EAST, false);
    const at = dig(s, 11).at(-1)!;
    expect(floors(s, at).has("10,59,0")).toBe(true);
  });
  it("keeps the trail up to the very last step, also when it fell one further", () => {
    const m = openMine(ENTRANCE, EAST, false);
    const at = dig(m, 11).at(-1)!;
    expect(face(m)).toEqual(at);
    expect(trail(m).at(-1)).toEqual(at);
    const fell = { x: at.x + 1, y: at.y - 2, z: at.z };
    stepped(m, nextTask(m), fell, EAST);
    expect(face(m)).toEqual(fell);
    expect(trail(m).at(-1)).toEqual(fell);
  });
  it("finds the nearest waypoint", () => {
    expect(nearestPoint([{ x: 0, y: 0, z: 0 }, { x: 8, y: 0, z: 0 }], { x: 7, y: 1, z: 0 }).i).toBe(1);
    expect(nearestPoint([], { x: 0, y: 0, z: 0 }).i).toBe(-1);
  });
});

describe("visibleVein", () => {
  const rock = (ore: string[]) => (x: number, y: number, z: number) => (ore.includes(`${x},${y},${z}`) ? "iron_ore" : "stone");
  const feet = { x: 0, y: 16, z: 0 };
  it("takes ore showing in the walls and the vein behind it", () => {
    expect(visibleVein(rock(["1,16,0", "2,16,0", "3,17,0"]), feet, () => true)).toHaveLength(3);
    expect(visibleVein(rock(["0,18,0", "0,15,0"]), feet, () => true)).toHaveLength(2);
    // but never digs itself a pit
    expect(visibleVein(rock(["0,15,0", "0,14,0", "1,14,0"]), feet, () => true)).toHaveLength(1);
  });
  it("leaves ore it couldn't have seen", () => {
    expect(visibleVein(rock(["2,16,0", "0,19,0", "1,18,0"]), feet, () => true)).toEqual([]);
  });
  it("leaves what it can't harvest or reach", () => {
    expect(visibleVein(rock(["1,16,0"]), feet, () => false)).toEqual([]);
    const long = Array.from({ length: 12 }, (_, i) => `${i + 1},16,0`);
    expect(visibleVein(rock(long), feet, () => true)).toHaveLength(6);
  });
});

const KIT = { stone_pickaxe: 2, stone_sword: 1, stone_axe: 1, torch: 32, oak_log: 8, bread: 8 };
const FOOD = new Set(["bread", "cooked_beef"]);
const view = (over: Partial<MinerView> = {}, inv: Record<string, number> = KIT, obs: Partial<RoleObs> = {}): MinerView => ({
  now: 10_000_000,
  obs: { self: { x: 0, y: 64, z: 0 }, health: 20, food: 20, visible: [], online: [], partner: null, inventory: inv, freeSlots: 20, foodHeld: inv["bread"] ?? 0, foodOnGround: null, inBed: [], shelter: null, sleeping: false, creative: false, ...obs },
  state: { ...freshMiner(), home: { x: 0, y: 64, z: 0 } },
  night: false, below: false, pickUses: 262, attacked: false, isFood: (i) => FOOD.has(i), atHome: true, surplus: [], ...over,
});
const next = (v: MinerView): string | null => selectMinerChore(v, new ChoreBook())?.key ?? null;

describe("tripOver", () => {
  it("nothing wrong: carry on", () => expect(tripOver(view())).toBeNull());
  it("isn't out of pickaxes while it is making one, but danger still counts", () => {
    const v = view({ pickUses: 0 }, { bread: 8, stick: 2 });
    expect(tripOver(v)).toMatch(/out of pickaxes/);
    expect(tripOver({ ...v, makingPick: true })).toBeNull();
    expect(tripOver({ ...view({ pickUses: 0 }, { bread: 8 }, { health: 8 }), makingPick: true })).toMatch(/hurt/);
  });
  it("no pickaxes, or one that is nearly worn out, unless it can make another", () => {
    const none = view({ pickUses: 0 }, { bread: 8 });
    expect(tripOver(none)).toMatch(/out of pickaxes/);
    expect(tripOver(view({ pickUses: PICK_USES_LOW - 1 }, { bread: 8, stone_pickaxe: 1 }))).toMatch(/worn out/);
    expect(tripOver(view({ pickUses: PICK_USES_LOW }, { bread: 8 }))).toBeNull();
    expect(tripOver(view({ pickUses: 0 }, { bread: 8, cobblestone: 3, oak_log: 2 }))).toBeNull();
  });
  it("food low", () => {
    const hungry = (food: number, foodHeld: number) => tripOver(view({}, KIT, { food, foodHeld }));
    expect(hungry(14, 0)).toMatch(/food/);
    expect(hungry(15, 0)).toBeNull();
    expect(hungry(8, 0)).toMatch(/starving/);
    expect(hungry(8, 2)).toBeNull();
  });
  it("in danger", () => {
    expect(tripOver(view({}, KIT, { health: 10 }))).toMatch(/hurt/);
    expect(tripOver(view({}, KIT, { health: 11 }))).toBeNull();
    expect(tripOver(view({ attacked: true }, KIT, { health: 11 }))).toMatch(/attack/);
    expect(tripOver(view({ attacked: true }, KIT, { health: 12 }))).toBeNull();
  });
  it("bag full", () => {
    expect(tripOver(view({}, KIT, { freeSlots: 2 }))).toMatch(/full/);
    expect(tripOver(view({}, KIT, { freeSlots: 3 }))).toBeNull();
  });
  it("what a pickaxe takes", () => {
    expect(canMakePick({ cobblestone: 3, stick: 2, crafting_table: 1 })).toBe(true);
    expect(canMakePick({ cobblestone: 3, stick: 2 })).toBe(false);
    expect(canMakePick({ cobblestone: 3, oak_planks: 6 })).toBe(true);
    expect(canMakePick({ cobblestone: 2, oak_log: 8 })).toBe(false);
  });
});

describe("selectMinerChore", () => {
  it("without a home it gears up but never mines", () => {
    const s = { ...freshMiner() };
    expect(next(view({ state: s, atHome: false }, {}))).toBe("picks");
    expect(next(view({ state: s, atHome: false }))).toBeNull();
  });
  it("with a home and its kit it mines, nobody around", () => {
    expect(next(view())).toBe("mine");
    expect(next(view({ below: true, atHome: false }))).toBe("mine");
  });
  it("makes its kit first; pickaxes and food are a must", () => {
    expect(kitNeeds(view({}, {}))[0]).toMatchObject({ key: "picks", must: true });
    const book = new ChoreBook();
    for (const k of ["picks", "sword", "axe", "logs", "torches", "food"]) book.rest(k, 10_000_000, 1000);
    expect(selectMinerChore(view({ pickUses: 0 }, {}), book)).toBeNull();
    expect(selectMinerChore(view({}, { stone_pickaxe: 2, bread: 1 }), book)?.key).toBe("mine");
    // no food to be had around here: well fed it goes all the same, hungry it doesn't
    expect(selectMinerChore(view({}, { stone_pickaxe: 2 }, { food: 20, foodHeld: 0 }), book)?.key).toBe("mine");
    expect(selectMinerChore(view({}, { stone_pickaxe: 2 }, { food: 16, foodHeld: 0 }), book)).toBeNull();
  });
  it("trip over: straight home, then empties its bag, then fit again", () => {
    const over = { ...freshMiner(), home: { x: 0, y: 64, z: 0 }, over: "I'm out of food" };
    expect(next(view({ below: true, atHome: false, state: over }))).toBe("home");
    expect(next(view({ below: true, atHome: false }, KIT, { health: 9 }))).toBe("home");
    expect(next(view({ state: over }, { ...KIT, raw_iron: 1, coal: 20 }))).toBe("store");
    expect(next(view({ state: over }))).toBeNull();
    expect(next(view({}, KIT, { health: 13 }))).toBeNull();
  });
  it("nights: in bed at home, but it keeps digging when it is down there", () => {
    expect(next(view({ night: true }))).toBe("night");
    expect(next(view({ night: true, below: true, atHome: false }))).toBe("mine");
  });
  it("down there it makes another pickaxe before the last one breaks", () => {
    expect(next(view({ below: true, atHome: false, pickUses: 20 }, { ...KIT, cobblestone: 20 }))).toBe("pick-below");
  });
});

describe("haulOf", () => {
  const haul = (inv: Record<string, number>) => Object.fromEntries(haulOf(inv, (i) => FOOD.has(i)).map((d) => [d.item, d.count]));
  it("everything but tools, food and what it needs to go on", () => {
    expect(haul({ ...KIT, coal: 40, cobblestone: 100, diamond: 3, raw_gold: 5, iron_helmet: 1 })).toEqual({ coal: 24, cobblestone: 68, diamond: 3, raw_gold: 5 });
  });
  it("keeps iron for its own pickaxe until it has one", () => {
    expect(haul({ raw_iron: 10 })).toEqual({ raw_iron: 7 });
    expect(haul({ raw_iron: 10, iron_pickaxe: 1 })).toEqual({ raw_iron: 10 });
  });
  it("logs and planks: eight in all", () => {
    expect(haul({ oak_log: 6, birch_log: 6 })).toEqual({ birch_log: 4 });
  });
});
