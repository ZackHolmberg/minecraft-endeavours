import { describe, expect, it } from "vitest";
import { describeForcedMove, TELEPORT_MIN_BLOCKS } from "./teleport.js";

describe("describeForcedMove", () => {
  it("records a teleport with both positions", () => {
    expect(describeForcedMove({ x: -4462.3, y: 79, z: 931.7 }, { x: -4686.5, y: 40, z: 931.2 }, false)).toBe(
      "was teleported 228 blocks, from -4463 79 931 to -4687 40 931: anything said earlier about your surroundings is out of date",
    );
  });
  it("ignores small server corrections and the first position after joining", () => {
    expect(describeForcedMove({ x: 0, y: 64, z: 0 }, { x: TELEPORT_MIN_BLOCKS - 1, y: 64, z: 0 }, false)).toBeNull();
    expect(describeForcedMove(null, { x: 10, y: 64, z: 10 }, false)).toBeNull();
  });
  it("records a respawn however far it is", () => {
    expect(describeForcedMove({ x: 5, y: 64, z: 5 }, { x: 6, y: 64, z: 5 }, true)).toBe(
      "respawned at 6 64 5 (was at 5 64 5): anything said earlier about your surroundings is out of date",
    );
  });
});
