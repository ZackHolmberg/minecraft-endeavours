import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { droppedItemOf } from "./dropped-item.js";

const require = createRequire(import.meta.url);

describe("droppedItemOf", () => {
  it("a real item entity whose metadata has not arrived yet is unknown, not a crash", () => {
    const registry = require("prismarine-registry")("1.21.9");
    const Entity = require("prismarine-entity")(registry);
    const e = new Entity(1);
    e.name = "item";
    expect(() => e.getDroppedItem()).toThrow();
    expect(droppedItemOf(e)).toBeNull();
  });

  it("passes a known item through", () => {
    expect(droppedItemOf({ getDroppedItem: () => ({ name: "cobblestone", count: 5 }) })).toEqual({ name: "cobblestone", count: 5 });
    expect(droppedItemOf(undefined)).toBeNull();
  });
});
