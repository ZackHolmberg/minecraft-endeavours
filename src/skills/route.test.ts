import { describe, expect, it } from "vitest";
import { Vec3 } from "vec3";
import type { LookAt } from "./look.js";
import { estimateSurfaceY, formatRoute, GoalOpenSky, summarizeRoute, routeLegs, type RouteResult } from "./route.js";

/** Stone from y=40 to y=80 with a tunnel east at floor y=49 (feet y=50) and a shaft up to the sky at x=29..31. */
function cave(): LookAt {
  const air = new Set<string>();
  for (let x = -5; x <= 31; x++) for (let y = 50; y <= 52; y++) for (let z = -1; z <= 1; z++) air.add(`${x},${y},${z}`);
  for (let x = 29; x <= 31; x++) for (let y = 50; y <= 80; y++) for (let z = -1; z <= 1; z++) air.add(`${x},${y},${z}`);
  return (p) => {
    if (p.y > 319) return null;
    const name = air.has(`${p.x},${p.y},${p.z}`) ? "air" : p.y >= 40 && p.y <= 80 ? "stone" : p.y < 40 ? "deepslate" : "air";
    return { name };
  };
}

const move = (x: number, y: number, z: number, toBreak: Array<{ x: number; y: number; z: number }> = []) => ({ x: x + 0.5, y, z: z + 0.5, toBreak });

describe("GoalOpenSky", () => {
  it("ends only where nothing solid is overhead", () => {
    const at = cave();
    const g = new GoalOpenSky(at, estimateSurfaceY(at, { x: 0, y: 50, z: 0 }));
    const end = (x: number, y: number, z: number) => g.isEnd({ x, y, z } as never);
    expect(end(0, 50, 0)).toBe(false); // in the tunnel
    expect(end(30, 50, 0)).toBe(true); // at the bottom of the open shaft
    expect(end(0, 81, 0)).toBe(true); // on top of the hill
  });

  it("leans the search toward the surface over the start", () => {
    const at = cave();
    expect(estimateSurfaceY(at, { x: 0, y: 50, z: 0 })).toBe(81);
    const g = new GoalOpenSky(at, 81);
    expect(g.heuristic({ x: 0, y: 50, z: 0 } as never)).toBe(31);
    expect(g.heuristic({ x: 0, y: 90, z: 0 } as never)).toBe(0);
  });

  it("puts the surface at the start when nothing is overhead", () => {
    const open: LookAt = (p) => ({ name: p.y < 64 ? "grass_block" : "air" });
    expect(estimateSurfaceY(open, { x: 0, y: 64, z: 0 })).toBe(64);
  });
});

describe("summarizeRoute / formatRoute", () => {
  const at = cave();
  const from = new Vec3(0.5, 50, 0.5);
  // East along the tunnel to the shaft, digging two blocks on the way, then a staircase north up 4.
  const path: RouteResult["path"] = [];
  for (let x = 1; x <= 12; x++) path.push(move(x, 50, 0, x === 6 ? [{ x: 6, y: 51, z: 2 }, { x: 6, y: 52, z: 2 }] : []));
  for (let i = 1; i <= 4; i++) path.push(move(12, 50 + i, -i));

  it("reads the path as legs, climb and digging", () => {
    const s = summarizeRoute(at, from, path);
    expect(s.steps).toBe(16);
    expect(s.end).toEqual({ x: 12, y: 54, z: -4 });
    expect(s.rise).toBe(4);
    expect(s.legs).toEqual([
      { direction: "east", blocks: 12, rise: 0 },
      { direction: "north", blocks: 4, rise: 4 },
    ]);
    expect(s.digs).toEqual([{ name: "stone", count: 2 }]);
    expect(s.waterSteps).toBe(0);
  });

  it("formats a found route, a partial one and none", () => {
    const s = summarizeRoute(at, from, path);
    expect(formatRoute("open sky", { status: "success", path, timeMs: 300 }, s, null)).toBe(
      "route to open sky: about 16 blocks, ends at 12 54 -4 (+4 high); digs through 2 (stone x2). Way: east 12, north 4 (up 4).",
    );
    expect(formatRoute("coords at (40, 50, 0)", { status: "timeout", path, timeMs: 10_000 }, s, { x: 40, y: 50, z: 0 })).toBe(
      "no complete route to coords at (40, 50, 0) found in 10s; the best gets to 12 54 -4, 29 blocks short; digs through 2 (stone x2). Way so far: east 12, north 4 (up 4).",
    );
    expect(formatRoute("open sky", { status: "noPath", path: [], timeMs: 50 }, summarizeRoute(at, from, []), null)).toContain("no route to open sky");
  });

  it("folds a long winding path into at most six legs", () => {
    const zig: RouteResult["path"] = [];
    let x = 0;
    let z = 0;
    for (let leg = 0; leg < 10; leg++) for (let i = 0; i < 4; i++) { if (leg % 2) z -= 1; else x += 1; zig.push(move(x, 50, z)); }
    const text = formatRoute("open sky", { status: "success", path: zig, timeMs: 1 }, summarizeRoute(at, from, zig), null);
    expect(text).toContain("then ~");
    expect(text.split("Way: ")[1]!.split(", ")).toHaveLength(6);
  });
});

describe("routeLegs (walk a long route as short searches)", () => {
  const path = Array.from({ length: 45 }, (_, i) => ({ x: i + 0.5, y: 60, z: -3.5 }));
  it("ends a leg every N steps on a route node, block coordinates, the last leg flagged", () => {
    const legs = routeLegs(path, 20);
    expect(legs.map((l) => [l.x, l.steps, l.last])).toEqual([[19, 20, false], [39, 20, false], [44, 5, true]]);
    expect(legs[0]).toMatchObject({ y: 60, z: -4 });
  });
  it("one leg for a short route, none for an empty one", () => {
    expect(routeLegs(path.slice(0, 20), 20)).toEqual([{ x: 19, y: 60, z: -4, steps: 20, last: true }]);
    expect(routeLegs(path.slice(0, 3), 20)).toEqual([{ x: 2, y: 60, z: -4, steps: 3, last: true }]);
    expect(routeLegs([], 20)).toEqual([]);
  });
});
