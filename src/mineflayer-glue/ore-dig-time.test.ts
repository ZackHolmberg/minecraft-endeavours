import { createRequire } from "node:module";
import { beforeAll, describe, expect, it } from "vitest";
import { fixOreDigTime, fixPickaxeMaterials } from "./ore-dig-time.js";

interface TestBlock {
  material: string;
  digTime(tool: number | null, creative: boolean, inWater: boolean, notOnGround: boolean, enchantments: unknown[], effects: unknown): number;
  canHarvest(tool: number | null): boolean;
}
interface Registry {
  blocksArray: Array<{ id: number; name: string; hardness: number; material?: string }>;
  blocksByName: Record<string, { id: number }>;
  itemsByName: Record<string, { id: number }>;
  materials: Record<string, Record<string, number>>;
}

const require = createRequire(import.meta.url);
const registry = require("prismarine-registry")("1.21.9") as Registry;
const Block = require("prismarine-block")(registry) as new (type: number, biome: number, metadata: number) => TestBlock;

/** The game's own numbers: pickaxe speeds, and the tiers that get a drop from a block tagged needs_<tier>_tool. */
const SPEED = { wooden: 2, stone: 4, copper: 5, iron: 6, diamond: 8, netherite: 9, golden: 12 };
type Tier = keyof typeof SPEED;
const TIERS = Object.keys(SPEED) as Tier[];
const DROPS = {
  stone: ["stone", "copper", "iron", "diamond", "netherite"],
  iron: ["iron", "diamond", "netherite"],
  diamond: ["diamond", "netherite"],
} satisfies Record<string, Tier[]>;
type Needs = keyof typeof DROPS;

const both = (ore: string, needs: Needs): Array<[string, number, Needs]> => [[ore, 3, needs], [`deepslate_${ore}`, 4.5, needs]];
/** name, hardness, needs_<tier>_tool */
const BLOCKS: Array<[string, number, Needs]> = [
  ...both("copper_ore", "stone"), ...both("iron_ore", "stone"), ...both("lapis_ore", "stone"),
  ...both("gold_ore", "iron"), ...both("redstone_ore", "iron"), ...both("diamond_ore", "iron"), ...both("emerald_ore", "iron"),
  ["raw_iron_block", 5, "stone"], ["obsidian", 50, "diamond"], ["ancient_debris", 30, "diamond"],
];

const block = (name: string): TestBlock => new Block(registry.blocksByName[name]!.id, 0, 0);
const pick = (tier: Tier): number => registry.itemsByName[`${tier}_pickaxe`]!.id;
const ms = (name: string, tool: number | null): number => block(name).digTime(tool, false, false, false, [], {});
/** Vanilla: each tick adds speed / hardness / (30 if the tool gets the drop, else 100); whole ticks of 50 ms. */
const vanilla = (hardness: number, speed: number, drops: boolean): number => Math.ceil(1 / (speed / hardness / (drops ? 30 : 100))) * 50;

describe("ore dig time", () => {
  let before = 0;
  let harvestBefore: string[] = [];
  let wrong: string[] = [];
  const harvest = (): string[] => registry.blocksArray.flatMap((b) => TIERS.filter((t) => block(b.name).canHarvest(pick(t))).map((t) => `${b.name} ${t}`));

  beforeAll(() => {
    before = ms("iron_ore", pick("iron"));
    harvestBefore = harvest();
    wrong = registry.blocksArray.filter((b) => b.material?.startsWith("incorrect_for_")).map((b) => b.name);
    fixPickaxeMaterials(registry);
  });

  it("the library alone digs iron ore with an iron pickaxe at hand speed (if this fails, the module can go)", () => {
    expect(before).toBe(4550);
  });

  it("matches the game for every ore and every pickaxe", () => {
    for (const [name, hardness, needs] of BLOCKS) {
      expect(wrong, name).toContain(name);
      const got = Object.fromEntries(TIERS.map((t) => [t, ms(name, pick(t))]));
      const want = Object.fromEntries(TIERS.map((t) => [t, vanilla(hardness, SPEED[t], (DROPS[needs] as Tier[]).includes(t))]));
      expect(got, name).toEqual(want);
    }
  });

  it("known times from the game", () => {
    expect(ms("iron_ore", pick("iron"))).toBe(750);
    expect(ms("iron_ore", pick("iron"))).toBe(ms("coal_ore", pick("iron")));
    expect(ms("iron_ore", pick("stone"))).toBe(1150);
    expect(ms("iron_ore", pick("wooden"))).toBe(7500);
    expect(ms("iron_ore", null)).toBe(15_000);
    expect(ms("obsidian", pick("diamond"))).toBe(9400);
  });

  it("leaves no block with a wrong material, and gives other tools no speed on them", () => {
    expect(registry.blocksArray.filter((b) => b.material?.startsWith("incorrect_for_"))).toEqual([]);
    expect(wrong.length).toBeGreaterThan(100);
    for (const name of wrong) expect(ms(name, registry.itemsByName.wooden_axe!.id), name).toBe(ms(name, null));
  });

  it("harvest rules stay: a wooden or golden pickaxe gets no iron, a stone one no diamond", () => {
    expect(harvest()).toEqual(harvestBefore);
    for (const [name, , needs] of BLOCKS) {
      expect(TIERS.filter((t) => block(name).canHarvest(pick(t))).sort(), name).toEqual([...DROPS[needs]].sort());
      expect(block(name).canHarvest(null), name).toBeFalsy();
    }
  });

  it("the fastest pickaxe is always one that gets the drop, whatever else is carried", () => {
    // pathfinder's bestHarvestTool compares dig times only; gold is the fast one that gets nothing here
    for (const [name, , needs] of BLOCKS) {
      const useless = TIERS.filter((t) => !(DROPS[needs] as Tier[]).includes(t)).map((t) => ms(name, pick(t)));
      for (const t of DROPS[needs]) expect(ms(name, pick(t)), `${name} ${t}`).toBeLessThan(Math.min(...useless));
    }
  });

  it("sets it on the bot's registry, also when that comes later", () => {
    let ready = (): void => {};
    const bot: { registry?: unknown; once: (e: string, f: () => void) => void } = { once: (_e, f) => void (ready = f) };
    fixOreDigTime(bot as never);
    const data = { blocksArray: [{ material: "incorrect_for_wooden_tool" }, { material: "mineable/axe" }, {}], materials: { "mineable/pickaxe": {} } };
    bot.registry = data;
    ready();
    expect(data.blocksArray.map((b) => b.material)).toEqual(["mineable/pickaxe", "mineable/axe", undefined]);
  });
});
