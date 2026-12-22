import type { Bot } from "mineflayer";
import { describe, expect, it } from "vitest";
import { Shield } from "./shield.js";

const fake = (items: string[], offHand?: string) => {
  const calls: string[] = [];
  const slots: Array<{ name: string } | null> = Array(46).fill(null);
  if (offHand) slots[45] = { name: offHand };
  const bot = {
    inventory: { slots, items: () => items.map((name) => ({ name })) },
    equip: async (it: { name: string }, dest: string) => { calls.push(`equip ${it.name} ${dest}`); slots[45] = it; },
    activateItem: (off: boolean) => calls.push(`up ${off}`),
    deactivateItem: () => calls.push("down"),
  } as unknown as Bot;
  return { shield: new Shield(bot), calls };
};

describe("Shield", () => {
  it("goes in a free off hand only", async () => {
    const a = fake(["bread", "shield"]);
    await a.shield.arm();
    expect(a.calls).toEqual(["equip shield off-hand"]);
    const b = fake(["shield"], "torch");
    await b.shield.arm();
    expect(b.calls).toEqual([]);
  });

  it("is raised and lowered once each, and does nothing without one", () => {
    const a = fake([], "shield");
    a.shield.lower();
    a.shield.raise();
    a.shield.raise();
    a.shield.lower();
    a.shield.lower();
    expect(a.calls).toEqual(["up true", "down"]);
    const b = fake([]);
    b.shield.raise();
    expect(b.calls).toEqual([]);
  });
});
