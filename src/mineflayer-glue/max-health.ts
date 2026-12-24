/** The bot's maximum health: 20, or more with a role perk (or anything else that changes the attribute). */
import type { Bot } from "mineflayer";

interface Attribute {
  value: number;
  modifiers?: Array<{ amount: number; operation: number | string }>;
}

export function maxHealth(bot: Bot): number {
  const all = (bot.entity as unknown as { attributes?: Record<string, Attribute> } | undefined)?.attributes;
  const a = all && Object.entries(all).find(([k]) => /(^|[:.])max_?health$/i.test(k))?.[1];
  if (!a || typeof a.value !== "number") return 20;
  const sum = (op: number, name: string): number => (a.modifiers ?? []).filter((m) => m.operation === op || m.operation === name).reduce((n, m) => n + m.amount, 0);
  const base = a.value + sum(0, "add_value");
  const total = base * (1 + sum(1, "add_multiplied_base"));
  return Math.max(1, Math.round((a.modifiers ?? []).filter((m) => m.operation === 2 || m.operation === "add_multiplied_total").reduce((n, m) => n * (1 + m.amount), total) * 10) / 10);
}
