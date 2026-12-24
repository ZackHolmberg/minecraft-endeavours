import { describe, expect, it } from "vitest";
import { perkFunctions } from "./functions.js";
import { dropChance, extraHealth, triggerValue } from "./numbers.js";
import { PERK_TABLES, perkTable, plainTable, type LootTable, type PerkTable } from "./tables.js";

const silk = { condition: "minecraft:match_tool", predicate: { predicates: { "minecraft:enchantments": [{ enchantments: "minecraft:silk_touch", levels: { min: 1 } }] } } };
const redstone: LootTable = {
  type: "minecraft:block",
  random_sequence: "minecraft:blocks/redstone_ore",
  pools: [{ rolls: 1, entries: [{ type: "minecraft:alternatives", children: [
    { type: "minecraft:item", conditions: [silk], name: "minecraft:redstone_ore" },
    { type: "minecraft:item", name: "minecraft:redstone", functions: [
      { function: "minecraft:set_count", count: { min: 4, max: 5 } },
      { function: "minecraft:apply_bonus", formula: "minecraft:uniform_bonus_count", parameters: { bonusMultiplier: 1 } },
      { function: "minecraft:explosion_decay" }] }] }] }],
};
const ripe = { condition: "minecraft:block_state_property", block: "minecraft:carrots", properties: { age: "7" } };
const carrots: LootTable = {
  type: "minecraft:block",
  pools: [
    { rolls: 1, entries: [{ type: "minecraft:item", name: "minecraft:carrot" }] },
    { rolls: 1, conditions: [ripe], entries: [{ type: "minecraft:item", name: "minecraft:carrot", functions: [{ function: "minecraft:apply_bonus", formula: "minecraft:binomial_with_bonus_count", parameters: { extra: 3, probability: 0.57 } }] }] },
  ],
};
const zombie: LootTable = {
  type: "minecraft:entity",
  pools: [
    { rolls: 1, entries: [{ type: "minecraft:item", name: "minecraft:rotten_flesh", functions: [{ function: "minecraft:set_count", count: { min: 0, max: 2 } }, { function: "minecraft:enchanted_count_increase", count: 1 }] }] },
    { rolls: 1, conditions: [{ condition: "minecraft:killed_by_player" }], entries: [{ type: "minecraft:item", name: "minecraft:iron_ingot" }] },
  ],
};
const oak: LootTable = {
  type: "minecraft:block",
  pools: [
    { rolls: 1, entries: [{ type: "minecraft:item", name: "minecraft:oak_sapling" }] },
    { rolls: 1, entries: [{ type: "minecraft:item", name: "minecraft:apple", conditions: [{ condition: "minecraft:survives_explosion" }, { condition: "minecraft:table_bonus", chances: [0.005] }] }] },
  ],
};
const of = (path: string): PerkTable => PERK_TABLES.find((t) => t.path === path)!;
const bonusOf = (t: LootTable) => t.pools.at(-1)!;
const cond = (t: LootTable, name: string) => bonusOf(t).conditions!.find((c) => c.condition === `minecraft:${name}`);

describe("perk tables", () => {
  it("keeps the vanilla table and adds one pool that depends on the breaker's score", () => {
    const t = perkTable(redstone, of("blocks/redstone_ore"));
    expect(t.pools.slice(0, -1)).toEqual(redstone.pools);
    expect(cond(t, "random_chance")!.chance).toEqual({ type: "minecraft:score", target: { type: "minecraft:context", target: "this" }, score: "perk_miner", scale: 0.05 });
  });
  it("rolls the ore again without Fortune, and never with silk touch", () => {
    const t = perkTable(redstone, of("blocks/redstone_ore"));
    const text = JSON.stringify(bonusOf(t).entries);
    expect(text).toContain('"minecraft:redstone"');
    expect(text).toContain("set_count");
    expect(text).not.toMatch(/redstone_ore|apply_bonus|random_sequence/);
    expect(cond(t, "inverted")!.term).toEqual(silk);
  });
  it("gives a crop its bonus only when ripe, with the normal extra carrots", () => {
    const t = perkTable(carrots, of("blocks/carrots"));
    expect(cond(t, "block_state_property")).toEqual(ripe);
    expect(JSON.stringify(bonusOf(t).entries)).toContain('{"type":"minecraft:binomial","n":3,"p":0.57},"add":true');
  });
  it("credits mob drops to the killer, without Looting or rare drops", () => {
    const t = perkTable(zombie, of("entities/zombie"));
    expect(cond(t, "random_chance")!.chance).toMatchObject({ target: { target: "attacker" }, score: "perk_survivalist" });
    expect(cond(t, "inverted")).toBeUndefined();
    expect(JSON.stringify(bonusOf(t).entries)).not.toMatch(/iron_ingot|enchanted_count/);
  });
  it("adds apples at their own small chance, not on top of the vanilla one in 200", () => {
    const t = perkTable(oak, of("blocks/oak_leaves"));
    expect(cond(t, "random_chance")!.chance).toMatchObject({ scale: 0.005 });
    expect(JSON.stringify(bonusOf(t).entries)).not.toMatch(/table_bonus|sapling/);
  });
  it("refuses a table that no longer has the item", () => {
    expect(() => perkTable(zombie, of("entities/cow"))).toThrow(/no beef, leather/);
  });
  it("leaves the vanilla table object alone", () => {
    const before = JSON.stringify(carrots);
    plainTable(carrots, ["carrot"]);
    perkTable(carrots, of("blocks/carrots"));
    expect(JSON.stringify(carrots)).toBe(before);
  });
  it("covers no block that drops itself", () => {
    // wheat the block drops wheat the item, but only when ripe, and the item can't be put back down
    for (const t of PERK_TABLES) if (t.path.startsWith("blocks/") && t.ripeAge === undefined) expect(t.items).not.toContain(t.path.split("/")[1]);
  });
});

describe("perk numbers", () => {
  it("adds half a heart every 2 levels gained, from level 3", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(extraHealth)).toEqual([0, 0, 1, 1, 2, 2, 3, 3, 4, 4]);
    expect(extraHealth(99)).toBe(4);
  });
  it("goes from 5% to 50%", () => {
    expect([dropChance(1), dropChance(10), dropChance(50)]).toEqual([0.05, 0.5, 0.5]);
  });
  it("encodes role and level for the trigger", () => {
    expect([triggerValue("miner", 1), triggerValue("farmer", 7), triggerValue("survivalist", 10), triggerValue("miner", 40), triggerValue(null, 5)]).toEqual([101, 207, 310, 110, 1]);
  });
});

describe("perk functions", () => {
  it("only lets the bots use the trigger", () => {
    const { tick } = perkFunctions(["Steve_AI", "Anna"]);
    expect(tick.match(/enable/g)).toHaveLength(2);
    expect(tick).not.toMatch(/@a run|@a /);
  });
  it("refuses a name that could smuggle in a command", () => {
    expect(() => perkFunctions(["a] run op x"])).toThrow();
  });
});
