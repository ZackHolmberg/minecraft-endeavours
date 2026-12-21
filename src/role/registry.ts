/** Per-bot RoleController registry (same pattern as the job runner's); dependency-free so tools and the agent can look it up. */
import type { RoleController } from "./controller.js";

const roles = new Map<string, RoleController>();

export function getRole(username: string): RoleController | null {
  return roles.get(username) ?? null;
}

export function registerRole(username: string, role: RoleController): void {
  roles.get(username)?.dispose();
  roles.set(username, role);
}

export function unregisterRole(username: string): void {
  roles.get(username)?.dispose();
  roles.delete(username);
}
