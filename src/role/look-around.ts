/** Bot-bound half of the noticer: what is in plain sight of the bot or the group right now. */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { addPoi, readWorldKnowledge } from "../memory/world-knowledge.js";
import { BuildWatch, cell } from "./building.js";
import { clearLine } from "./guard-fight.js";
import { dist3 } from "./group.js";
import { deepUnder } from "./item-work.js";
import { MATERIAL_BLOCKS, NOTICE_GAP_MS, SIGNATURE_BLOCKS, describeFinding, findingsFrom, isLivedIn, pickFinding, type Known, type SeenBlock, type SeenMob } from "./noticer.js";
import type { P3, SeenPlayer } from "./types.js";

const RANGE = 40;
const MAX_BLOCKS = 128;
const MAX_MATERIALS = 48;
/** Signs of life this close to a chest make it somebody's. */
const LIVED_IN_RADIUS = 10;
const LAVA_NEAR = 2;
const MOB_NAMES = new Set(["villager", "pillager", "witch", "wandering_trader"]);
const POI_PREFIX = "noticed_";
/** Things this close to a remembered base are the players' own. */
const HOME_RADIUS = 24;
const HOME = /^(base|home|house|bed|storage)$/i;
const SIDES = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as const;

const eyeOf = (p: P3): Vec3 => new Vec3(p.x, p.y + 1.6, p.z);

export class LookAround {
  private readonly ids: number[];
  private nextAt = 0;
  private known: Known[] | null = null;
  private homes: P3[] = [];
  private readonly watch = new BuildWatch();
  private lastMembers: readonly SeenPlayer[] = [];

  constructor(private readonly bot: Bot, private readonly username: string) {
    this.ids = [];
    bot.on("blockUpdate", (before: { name: string } | null, after: { name: string; position: Vec3 } | null) => {
      if (after && before?.name !== after.name) this.watch.note(before?.name ?? null, after.name, after.position, this.lastMembers.map((m) => ({ pos: bot.players[m.name]?.entity?.position ?? m.pos })), Date.now());
    });
  }

  private materialIds(): number[] {
    return MATERIAL_BLOCKS.map((n) => this.bot.registry.blocksByName[n]?.id).filter((x): x is number => x !== undefined);
  }

  /** Not put there by the group, and nobody lives around it. */
  private wildChest(p: Vec3): boolean {
    if (this.watch.ownChests.has(cell(p))) return false;
    return this.bot.findBlocks({ point: p, matching: (b: { name: string }) => isLivedIn(b.name), maxDistance: LIVED_IN_RADIUS, count: 1 } as unknown as Parameters<Bot["findBlocks"]>[0]).length === 0;
  }

  private blockIds(): number[] {
    if (this.ids.length === 0) for (const n of SIGNATURE_BLOCKS) this.ids.push(...[this.bot.registry.blocksByName[n]?.id].filter((x): x is number => x !== undefined));
    return this.ids;
  }

  /** The line to tell the model, or null. Marks the find as told, so it comes up once. */
  async look(members: readonly SeenPlayer[], now: number): Promise<string | null> {
    this.lastMembers = members;
    if (now < this.nextAt || members.length === 0) return null;
    const bot = this.bot;
    if (!this.known) {
      const world = await readWorldKnowledge(this.username).catch(() => null);
      this.known = (world?.pois ?? []).filter((p) => p.type.startsWith(POI_PREFIX)).map((p) => ({ kind: p.type.slice(POI_PREFIX.length), pos: p.position, at: p.timestamp }));
      this.homes = (world?.pois ?? []).filter((p) => HOME.test(p.type)).map((p) => p.position);
    }
    if (!bot.entity) return null;
    const at = (p: Vec3) => bot.blockAt(p, false);
    const eyes = [eyeOf(bot.entity.position), ...members.map((m) => eyeOf(m.pos))];
    const open = (p: Vec3): boolean => {
      const b = at(p);
      return b !== null && b.boundingBox !== "block";
    };
    const inSight = (p: Vec3): boolean =>
      open(p)
        ? eyes.some((e) => e.distanceTo(p) <= RANGE && clearLine(at, e, p.offset(0.5, 0.5, 0.5)))
        : SIDES.some(([dx, dy, dz]) => {
            const face = p.offset(dx, dy, dz);
            return open(face) && eyes.some((e) => e.distanceTo(face) <= RANGE && clearLine(at, e, face.offset(0.5, 0.5, 0.5)));
          });
    const building = this.watch.building(now);
    const spots = bot.findBlocks({ matching: this.blockIds(), maxDistance: RANGE, count: MAX_BLOCKS });
    if (building) spots.push(...bot.findBlocks({ matching: this.materialIds(), maxDistance: RANGE / 2, count: MAX_MATERIALS }));
    const blocks: SeenBlock[] = spots
      .filter((p) => !this.homes.some((h) => dist3(h, p) <= HOME_RADIUS) && inSight(p) && (at(p)?.name !== "chest" || this.wildChest(p)))
      .map((p) => ({ name: at(p)?.name ?? "", pos: { x: p.x, y: p.y, z: p.z } }));
    const mobs: SeenMob[] = Object.values(bot.entities)
      .filter((e) => e?.name && MOB_NAMES.has(e.name) && eyes.some((eye) => eye.distanceTo(e.position) <= 64 && clearLine(at, eye, e.position.offset(0, 1.4, 0))))
      .map((e) => ({ name: e.name!, pos: { x: e.position.x, y: e.position.y, z: e.position.z } }));
    const underground = members.some((m) => deepUnder(bot, m.pos));
    const lavaBy = underground ? members.flatMap((m) => this.lavaNear(m)) : []; // on the surface a lava pool is hard to miss
    const f = pickFinding(findingsFrom(blocks, mobs, lavaBy), this.known, members, underground, now, building);
    if (!f) return null;
    this.nextAt = now + NOTICE_GAP_MS;
    const pos = { x: Math.floor(f.pos.x), y: Math.floor(f.pos.y), z: Math.floor(f.pos.z) };
    this.known.push({ kind: f.kind, pos, at: now });
    void addPoi(this.username, { type: `${POI_PREFIX}${f.kind}`, name: f.what, position: pos, source: "auto" }).catch((err) => console.warn(`[${this.username}] noticer: could not store the find:`, err));
    return `${describeFinding(f, members)}${building ? " — the group is building something right now" : ""}`;
  }

  private lavaNear(m: SeenPlayer): Array<{ player: string; pos: P3 }> {
    const c = new Vec3(Math.floor(m.pos.x), Math.floor(m.pos.y), Math.floor(m.pos.z));
    for (let dx = -LAVA_NEAR; dx <= LAVA_NEAR; dx++)
      for (let dy = -2; dy <= 1; dy++)
        for (let dz = -LAVA_NEAR; dz <= LAVA_NEAR; dz++) if (this.bot.blockAt(c.offset(dx, dy, dz), false)?.name === "lava") return [{ player: m.name, pos: c.offset(dx, dy, dz) }];
    return [];
  }
}
