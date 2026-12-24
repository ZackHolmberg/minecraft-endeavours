/** Reads single files out of the server's own jar (a zip), so the vanilla loot tables always match the running version. */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";

const END = 0x06054b50;
const ENTRY = 0x02014b50;

export class Jar {
  private readonly buf: Buffer;
  private readonly entries = new Map<string, { method: number; size: number; at: number }>();

  constructor(readonly path: string) {
    const b = (this.buf = readFileSync(path));
    let end = b.length - 22;
    while (end >= 0 && b.readUInt32LE(end) !== END) end--;
    if (end < 0) throw new Error(`${path} is not a jar`);
    let p = b.readUInt32LE(end + 16);
    for (let n = b.readUInt16LE(end + 10); n > 0 && b.readUInt32LE(p) === ENTRY; n--) {
      const name = b.readUInt16LE(p + 28);
      this.entries.set(b.toString("utf8", p + 46, p + 46 + name), { method: b.readUInt16LE(p + 10), size: b.readUInt32LE(p + 20), at: b.readUInt32LE(p + 42) });
      p += 46 + name + b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32);
    }
  }

  json<T>(name: string): T {
    const e = this.entries.get(name);
    if (!e) throw new Error(`${this.path} has no ${name}`);
    const start = e.at + 30 + this.buf.readUInt16LE(e.at + 26) + this.buf.readUInt16LE(e.at + 28);
    const raw = this.buf.subarray(start, start + e.size);
    return JSON.parse((e.method === 0 ? raw : inflateRawSync(raw)).toString("utf8")) as T;
  }
}

/** The jar Paper unpacked on its first start: `data/versions/<version>/paper-<version>.jar`. */
export function findServerJar(dataDir: string, version: string | undefined): string {
  const dir = join(dataDir, "versions");
  const have = existsSync(dir) ? readdirSync(dir).filter((v) => existsSync(join(dir, v, `paper-${v}.jar`))) : [];
  const pick = version && have.includes(version) ? version : have.length === 1 && !version ? have[0] : undefined;
  if (!pick) throw new Error(`no Paper ${version ?? "server"} jar in ${dir} (found: ${have.join(", ") || "none"}). Start the server once, and set MC_VERSION in .env to its version`);
  return join(dir, pick, `paper-${pick}.jar`);
}
