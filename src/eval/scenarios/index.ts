import type { Scenario, Suite } from "../types.js";
import { role } from "./role.js";
import { groups } from "./groups.js";
import { perks } from "./perks.js";
import { polishC } from "./polish-c.js";
import { polishD } from "./polish-d.js";
import { polishB } from "./polish-b.js";
import { polishA } from "./polish-a.js";
import { tier1 } from "./tier1.js";
import { tier2 } from "./tier2.js";
import { tier3 } from "./tier3.js";
import { tier4 } from "./tier4.js";
import { farmer, miner } from "./unleashed.js";

/** All scenarios, in run order. Add new groups here. */
export const scenarios: Scenario[] = [...tier1, ...tier2, ...tier3, ...groups, ...polishA, ...polishB, ...polishC, ...polishD, ...tier4, ...role, ...farmer, ...miner, ...perks];

const globToRe = (g: string) => new RegExp("^" + g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$");

/** Comma-separated globs over scenario ids ("t1.*,t2.door_house"), filtered by suite (default core; "all" = every suite). */
export function selectScenarios(only?: string, suite: Suite | "all" = "core"): Scenario[] {
  const inSuite = scenarios.filter((s) => suite === "all" || (s.suite ?? "core") === suite);
  if (!only) return inSuite;
  const res = only.split(",").map((s) => globToRe(s.trim()));
  return inSuite.filter((s) => res.some((r) => r.test(s.id)));
}
