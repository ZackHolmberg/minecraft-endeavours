/**
 * What a dropped-item entity holds, or null while that is not known yet. The entity spawns a moment before the packet that
 * says which item it is, and in between `getDroppedItem()` throws (live: a hand-over that worked was reported as failed).
 */
export function droppedItemOf(entity: unknown): { name: string; count: number } | null {
  try {
    return (entity as { getDroppedItem?: () => { name: string; count: number } | null } | null | undefined)?.getDroppedItem?.() ?? null;
  } catch {
    return null;
  }
}
