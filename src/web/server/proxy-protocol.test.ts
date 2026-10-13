import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttps, request as httpsRequest, type Server as HttpsServer } from "node:https";
import { connect as netConnect, type AddressInfo, type Server as NetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { Duplex } from "node:stream";
import { join } from "node:path";
import { connect as tlsConnect } from "node:tls";
import { afterEach, beforeAll, afterAll, describe, expect, it } from "vitest";

import { loadConfig } from "./config.js";
import { clientIp, hostAllowed, ipBucket, originAllowed } from "./http-util.js";
import { createProxyFront, parseProxyV1, PROXY_V1_MAX } from "./proxy-protocol.js";
import { selfSigned } from "./tls.js";

const b = (s: string): Buffer => Buffer.from(s, "latin1");

describe("parseProxyV1", () => {
  it("parses TCP4, TCP6 and UNKNOWN", () => {
    expect(parseProxyV1(b("PROXY TCP4 203.0.113.9 10.0.0.1 51000 443\r\n"))).toEqual({ kind: "ok", srcIp: "203.0.113.9", consumed: 43 });
    expect(parseProxyV1(b("PROXY TCP6 2001:db8::1 2001:db8::2 51000 443\r\n"))).toMatchObject({ kind: "ok", srcIp: "2001:db8::1" });
    expect(parseProxyV1(b("PROXY UNKNOWN\r\n"))).toEqual({ kind: "ok", srcIp: null, consumed: 15 });
    expect(parseProxyV1(b("PROXY UNKNOWN ffff::1 ::1 1 2\r\n"))).toMatchObject({ kind: "ok", srcIp: null });
  });
  it("reports consumed so trailing bytes can be unshifted", () => {
    const r = parseProxyV1(b("PROXY TCP4 1.2.3.4 5.6.7.8 1 2\r\n\x16\x03\x01"));
    expect(r).toMatchObject({ kind: "ok", consumed: 32 });
  });
  it("asks for more on partial input", () => {
    expect(parseProxyV1(b(""))).toEqual({ kind: "need-more" });
    expect(parseProxyV1(b("PRO"))).toEqual({ kind: "need-more" });
    expect(parseProxyV1(b("PROXY TCP4 1.2.3.4 5.6"))).toEqual({ kind: "need-more" });
    expect(parseProxyV1(b("PROXY TCP4 1.2.3.4 5.6.7.8 1 2\r"))).toEqual({ kind: "need-more" });
  });
  it.each([
    ["garbage", "GET / HTTP/1.1\r\n"],
    ["tls hello", "\x16\x03\x01\x02\x00"],
    ["lowercase", "proxy TCP4 1.2.3.4 5.6.7.8 1 2\r\n"],
    ["bad protocol", "PROXY UDP4 1.2.3.4 5.6.7.8 1 2\r\n"],
    ["family mismatch", "PROXY TCP4 2001:db8::1 5.6.7.8 1 2\r\n"],
    ["bad ip", "PROXY TCP4 999.1.1.1 5.6.7.8 1 2\r\n"],
    ["port range", "PROXY TCP4 1.2.3.4 5.6.7.8 65536 2\r\n"],
    ["port text", "PROXY TCP4 1.2.3.4 5.6.7.8 -1 2\r\n"],
    ["missing field", "PROXY TCP4 1.2.3.4 5.6.7.8 1\r\n"],
    ["extra field", "PROXY TCP4 1.2.3.4 5.6.7.8 1 2 3\r\n"],
    ["bare LF", "PROXY TCP4 1.2.3.4 5.6.7.8 1 2\n" + "x".repeat(120)],
    ["oversize", "PROXY UNKNOWN " + "a".repeat(PROXY_V1_MAX)],
    ["line over 107 with CRLF late", "PROXY UNKNOWN " + "a".repeat(100) + "\r\n"],
  ])("rejects %s", (_n, input) => {
    expect(parseProxyV1(b(input)).kind).toBe("error");
  });
  it("accepts a header of exactly 107 bytes", () => {
    const line = "PROXY UNKNOWN " + "a".repeat(PROXY_V1_MAX - 14 - 2) + "\r\n";
    expect(line.length).toBe(PROXY_V1_MAX);
    expect(parseProxyV1(b(line)).kind).toBe("ok");
  });
});

describe("proxy front + https (end to end)", () => {
  let dir: string;
  let tlsMat: { key: string; cert: string };
  const cleanups: Array<() => void> = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "proxytest-"));
    tlsMat = await selfSigned(dir, "localhost", ["localhost", "127.0.0.1"]);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  afterEach(() => {
    for (const c of cleanups.splice(0)) c();
  });

  async function start(timeoutMs = 5_000): Promise<{ port: number; seen: string[]; https: HttpsServer; front: NetServer }> {
    const seen: string[] = [];
    const https = createHttps({ ...tlsMat, handshakeTimeout: 2_000 }, (req, res) => {
      seen.push(clientIp(req));
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ip: clientIp(req), host: req.headers.host }));
    });
    https.on("tlsClientError", () => undefined);
    const front = createProxyFront(https, { timeoutMs });
    await new Promise<void>((r) => front.listen(0, "127.0.0.1", r));
    cleanups.push(() => {
      front.close();
      https.closeAllConnections();
    });
    return { port: (front.address() as AddressInfo).port, seen, https, front };
  }

  /** Raw socket: write `prefix` (optionally in pieces), then do TLS over it and GET /. */
  function viaRaw(port: number, pieces: Array<string | Buffer>): Promise<{ ip: string; host: string }> {
    return new Promise((resolve, reject) => {
      const raw: Socket = netConnect(port, "127.0.0.1");
      raw.on("error", reject);
      raw.once("connect", async () => {
        for (const p of pieces) {
          raw.write(p);
          await new Promise((r) => setTimeout(r, 25));
        }
        const tls = tlsConnect({ socket: raw, rejectUnauthorized: false, servername: "localhost" });
        tls.on("error", reject);
        let data = "";
        tls.on("data", (d: Buffer) => (data += d.toString()));
        tls.on("end", () => {
          try {
            resolve(JSON.parse(data.slice(data.indexOf("\r\n\r\n") + 4)) as { ip: string; host: string });
          } catch (e) {
            reject(e);
          }
        });
        tls.write("GET / HTTP/1.1\r\nHost: minecraft-with-friends.duckdns.org\r\nConnection: close\r\n\r\n");
      });
    });
  }

  it("handler sees the address from the PROXY header (TCP4)", async () => {
    const s = await start();
    const r = await viaRaw(s.port, ["PROXY TCP4 203.0.113.7 10.0.0.1 40000 443\r\n"]);
    expect(r.ip).toBe("203.0.113.7");
    expect(s.seen).toEqual(["203.0.113.7"]);
  });

  it("TCP6, and header split across chunks", async () => {
    const s = await start();
    const r = await viaRaw(s.port, ["PRO", "XY TCP6 2001:db8:", "1:2::5 ::1 4000", "0 443\r", "\n"]);
    expect(r.ip).toBe("2001:db8:1:2::5");
    expect(ipBucket(r.ip)).toBe("2001:db8:1:2::/64");
  });

  it("preserves bytes sent in the same chunk as the header", async () => {
    // Complete the TLS handshake ourselves so ClientHello bytes ride with the header.
    const s = await start();
    const ip = await new Promise<string>((resolve, reject) => {
      const raw = netConnect(s.port, "127.0.0.1");
      raw.on("error", reject);
      // Duplex that glues the PROXY header onto the first TLS bytes (ClientHello) in one TCP write.
      let first = true;
      const glued = new Duplex({
        read() {
          raw.resume();
        },
        write(chunk: Buffer, _enc, cb) {
          if (first) {
            first = false;
            chunk = Buffer.concat([b("PROXY TCP4 198.51.100.4 10.0.0.1 1 443\r\n"), chunk]);
          }
          raw.write(chunk, cb);
        },
        final(cb) {
          raw.end(cb);
        },
      });
      raw.on("data", (d) => glued.push(d));
      raw.on("end", () => glued.push(null));
      const tls = tlsConnect({ socket: glued as unknown as Socket, rejectUnauthorized: false, servername: "localhost" });
      tls.on("error", reject);
      let data = "";
      tls.on("data", (d: Buffer) => (data += d.toString()));
      tls.on("end", () => resolve((JSON.parse(data.slice(data.indexOf("\r\n\r\n") + 4)) as { ip: string }).ip));
      tls.write("GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
    });
    expect(ip).toBe("198.51.100.4");
  });

  it("UNKNOWN falls back to the socket's own address", async () => {
    const s = await start();
    const r = await viaRaw(s.port, ["PROXY UNKNOWN\r\n"]);
    expect(r.ip).toBe("127.0.0.1");
  });

  it("works with a real https client lib through net front only when header present (garbage destroyed)", async () => {
    const s = await start();
    await expect(
      new Promise((resolve, reject) => {
        const req = httpsRequest({ host: "127.0.0.1", port: s.port, rejectUnauthorized: false, path: "/" }, resolve);
        req.on("error", reject);
        req.end();
      }),
    ).rejects.toBeTruthy();
    expect(s.seen).toEqual([]);
  });

  it("destroys sockets with invalid headers", async () => {
    const s = await start();
    for (const bad of ["GET / HTTP/1.1\r\n\r\n", "PROXY TCP4 1.2.3.4 5.6.7.8 99999 1\r\n", "PROXY " + "a".repeat(200)]) {
      const closed = await new Promise<boolean>((resolve) => {
        const raw = netConnect(s.port, "127.0.0.1");
        raw.on("error", () => undefined);
        raw.on("close", () => resolve(true));
        raw.write(bad);
      });
      expect(closed).toBe(true);
    }
  });

  it("destroys sockets that send no complete header within the timeout", async () => {
    const s = await start(150);
    const t0 = Date.now();
    await new Promise<void>((resolve) => {
      const raw = netConnect(s.port, "127.0.0.1");
      raw.on("error", () => undefined);
      raw.on("close", () => resolve());
      raw.write("PROXY TCP4 1.2.3");
    });
    expect(Date.now() - t0).toBeLessThan(2_000);
  });
});

describe("TLSSocket exposes the raw socket as _parent (clientIp depends on it)", () => {
  it("req.socket._parent is the socket the front handed over", async () => {
    const dir = mkdtempSync(join(tmpdir(), "proxytest-"));
    try {
      const mat = await selfSigned(dir, "localhost", ["localhost"]);
      const parents: unknown[] = [];
      const raws: unknown[] = [];
      const https = createHttps(mat, (req, res) => {
        parents.push((req.socket as unknown as { _parent?: unknown })._parent);
        res.end("ok");
      });
      https.on("connection", (s) => raws.push(s));
      await new Promise<void>((r) => https.listen(0, "127.0.0.1", r));
      await new Promise<void>((resolve, reject) => {
        const req = httpsRequest({ host: "127.0.0.1", port: (https.address() as AddressInfo).port, rejectUnauthorized: false }, (res) => {
          res.resume();
          res.on("end", resolve);
        });
        req.on("error", reject);
        req.end();
      });
      https.closeAllConnections();
      https.close();
      expect(raws).toHaveLength(1);
      expect(parents[0]).toBe(raws[0]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("config", () => {
  const keys = ["PANEL_PROXY_PROTOCOL", "PANEL_PUBLIC_PORT", "PANEL_PORT", "PANEL_BIND", "PANEL_HOSTNAME", "PANEL_DEV"] as const;
  const saved: Record<string, string | undefined> = {};
  beforeAll(() => keys.forEach((k) => (saved[k] = process.env[k])));
  afterEach(() => keys.forEach((k) => (saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]))));
  const clear = (): void => keys.forEach((k) => delete process.env[k]);

  it("default (unset) is unchanged: listening port is the public port", () => {
    clear();
    process.env.PANEL_PORT = "8443";
    const c = loadConfig([]);
    expect(c.proxyProtocol).toBe(false);
    expect(c.publicPort).toBe(8443);
    expect([...c.allowedHosts].sort()).toEqual(["minecraft-with-friends.duckdns.org", "minecraft-with-friends.duckdns.org:443", "minecraft-with-friends.duckdns.org:8443"]);
    expect([...c.allowedOrigins].sort()).toEqual(["https://minecraft-with-friends.duckdns.org", "https://minecraft-with-friends.duckdns.org:8443"]);
  });

  it("proxy mode: refuses non-loopback bind", () => {
    clear();
    process.env.PANEL_PROXY_PROTOCOL = "1";
    process.env.PANEL_BIND = "0.0.0.0";
    expect(() => loadConfig([])).toThrow(/loopback/);
    delete process.env.PANEL_BIND;
    expect(() => loadConfig([])).toThrow(/loopback/); // default prod bind is 0.0.0.0
  });

  it("proxy mode: public port defaults to 443; Host/Origin without port accepted, 8443 not", () => {
    clear();
    process.env.PANEL_PROXY_PROTOCOL = "1";
    process.env.PANEL_BIND = "127.0.0.1";
    process.env.PANEL_PORT = "8443";
    const c = loadConfig([]);
    expect(c.publicPort).toBe(443);
    const h = "minecraft-with-friends.duckdns.org";
    expect(hostAllowed(c, h)).toBe(true);
    expect(originAllowed(c, `https://${h}`)).toBe(true);
    expect(hostAllowed(c, `${h}:8443`)).toBe(false);
    expect(originAllowed(c, `https://${h}:8443`)).toBe(false);
  });

  it("PANEL_PUBLIC_PORT override is used for Host/Origin", () => {
    clear();
    process.env.PANEL_PROXY_PROTOCOL = "1";
    process.env.PANEL_BIND = "::1";
    process.env.PANEL_PUBLIC_PORT = "9443";
    const c = loadConfig([]);
    expect(hostAllowed(c, "minecraft-with-friends.duckdns.org:9443")).toBe(true);
    expect(originAllowed(c, "https://minecraft-with-friends.duckdns.org:9443")).toBe(true);
  });
});
