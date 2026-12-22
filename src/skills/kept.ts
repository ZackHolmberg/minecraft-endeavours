/** Animals that belong to someone (or are too young): named, leashed, in a boat, or a baby. */
import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";

/** Metadata layouts differ per mob and version, so indices come from the registry. */
export function entityMeta(bot: Bot, e: Entity, key: string, fallback: number): unknown {
  const keys = (bot.registry?.entitiesByName?.[e.name ?? ""] as { metadataKeys?: string[] } | undefined)?.metadataKeys ?? [];
  const i = keys.indexOf(key);
  return (e.metadata as unknown as unknown[] | undefined)?.[i >= 0 ? i : fallback];
}

export function customName(bot: Bot, e: Entity): string | null {
  const raw = entityMeta(bot, e, "custom_name", 2);
  if (raw === undefined || raw === null) return null;
  try {
    return (e as Entity & { getCustomName?: () => { toString(): string } | null }).getCustomName?.()?.toString() ?? "(named)";
  } catch {
    return "(named)";
  }
}

export function isKept(bot: Bot, e: Entity): boolean {
  return customName(bot, e) !== null || entityMeta(bot, e, "baby", 16) === true || Boolean((e as Entity & { vehicle?: unknown }).vehicle);
}
