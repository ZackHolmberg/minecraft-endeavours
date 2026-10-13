/**
 * HAProxy PROXY protocol v1 receiver. Used only when PANEL_PROXY_PROTOCOL=1
 * (panel bound to loopback behind the SNI passthrough router, which prefixes
 * every connection with `PROXY TCP4|TCP6 <src> <dst> <sport> <dport>\r\n` or
 * `PROXY UNKNOWN\r\n`). The header is parsed strictly, the real client address
 * is recorded against the raw TCP socket, and the socket is then handed to the
 * https server untouched (TLS bytes that followed the header are un-shifted).
 */
import { isIP, Server as NetServer, type Socket } from "node:net";
import type { Server as HttpsServer } from "node:https";
import type { IncomingMessage } from "node:http";

/** Spec maximum for a v1 header, including the trailing CRLF. */
export const PROXY_V1_MAX = 107;
export const PROXY_TIMEOUT_MS = 5_000;

export type ProxyParse =
  | { kind: "need-more" }
  | { kind: "error"; reason: string }
  | { kind: "ok"; /** null for UNKNOWN */ srcIp: string | null; consumed: number };

function validPort(s: string): boolean {
  return /^\d{1,5}$/.test(s) && Number(s) <= 65535;
}

/** Strict incremental parse of a PROXY v1 line from the start of `buf`. */
export function parseProxyV1(buf: Buffer): ProxyParse {
  const prefix = "PROXY ";
  const head = buf.subarray(0, prefix.length).toString("latin1");
  if (!prefix.startsWith(head) && head !== prefix) return { kind: "error", reason: "bad signature" };
  const limit = Math.min(buf.length, PROXY_V1_MAX);
  let end = -1;
  for (let i = 0; i + 1 < limit; i++) {
    if (buf[i] === 0x0d && buf[i + 1] === 0x0a) {
      end = i;
      break;
    }
  }
  if (end < 0) return buf.length >= PROXY_V1_MAX ? { kind: "error", reason: "header too long" } : { kind: "need-more" };
  const line = buf.subarray(0, end).toString("latin1");
  if (!/^[\x20-\x7e]*$/.test(line)) return { kind: "error", reason: "non-printable" };
  const consumed = end + 2;
  const parts = line.split(" ");
  if (parts[0] !== "PROXY") return { kind: "error", reason: "bad signature" };
  if (parts[1] === "UNKNOWN") return { kind: "ok", srcIp: null, consumed };
  if (parts.length !== 6) return { kind: "error", reason: "bad field count" };
  const [, proto, src, dst, sport, dport] = parts as [string, string, string, string, string, string];
  const want = proto === "TCP4" ? 4 : proto === "TCP6" ? 6 : 0;
  if (!want) return { kind: "error", reason: "unsupported protocol" };
  if (isIP(src) !== want || isIP(dst) !== want) return { kind: "error", reason: "bad address" };
  if (!validPort(sport) || !validPort(dport)) return { kind: "error", reason: "bad port" };
  return { kind: "ok", srcIp: src, consumed };
}

/** Real client address per raw TCP socket (set only for sockets that sent a valid non-UNKNOWN header). */
const realAddr = new WeakMap<Socket, string>();

export function setRealAddress(sock: Socket, ip: string): void {
  realAddr.set(sock, ip);
}

/**
 * Client address for a raw socket or a TLSSocket wrapping one. Node exposes the
 * wrapped raw socket as `_parent` (guarded by a unit test); falls back to the
 * socket's own peer address.
 */
export function socketAddress(sock: Socket): string {
  const parent = (sock as Socket & { _parent?: Socket })._parent;
  return realAddr.get(sock) ?? (parent ? realAddr.get(parent) : undefined) ?? sock.remoteAddress ?? "unknown";
}

export function clientIpOf(req: IncomingMessage): string {
  const a = socketAddress(req.socket);
  return a.startsWith("::ffff:") ? a.slice(7) : a;
}

/**
 * Plain TCP front for `https`: reads and validates the PROXY header, records
 * the address, then emits `connection` on the https server. Returns the net
 * server to `listen()` on (the https server itself never listens).
 */
export function createProxyFront(https: HttpsServer, opts: { timeoutMs?: number; maxConnections?: number } = {}): NetServer {
  const timeoutMs = opts.timeoutMs ?? PROXY_TIMEOUT_MS;
  const front = new NetServer({ pauseOnConnect: true }, (sock) => {
    let buf = Buffer.alloc(0);
    const fail = (): void => {
      cleanup();
      sock.destroy();
    };
    const timer = setTimeout(fail, timeoutMs);
    const onData = (chunk: Buffer): void => {
      buf = Buffer.concat([buf, chunk]);
      const r = parseProxyV1(buf);
      if (r.kind === "need-more") return;
      if (r.kind === "error") return fail();
      cleanup();
      sock.pause();
      if (r.srcIp) realAddr.set(sock, r.srcIp);
      const rest = buf.subarray(r.consumed);
      if (rest.length) sock.unshift(rest);
      https.emit("connection", sock);
    };
    const cleanup = (): void => {
      clearTimeout(timer);
      sock.removeListener("data", onData);
      sock.removeListener("close", cleanup);
    };
    sock.on("error", () => undefined);
    sock.on("close", cleanup);
    sock.on("data", onData);
    sock.resume();
  });
  if (opts.maxConnections) front.maxConnections = opts.maxConnections;
  return front;
}
