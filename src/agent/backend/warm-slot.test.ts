import { afterEach, describe, expect, it, vi } from "vitest";
import { WarmSlot } from "./warm-slot.js";

const handle = () => ({ close: vi.fn() });

afterEach(() => { vi.useRealTimers(); });

describe("WarmSlot", () => {
  it("is empty until prepared, and hands each session out once", async () => {
    const h = handle();
    const start = vi.fn(async () => h);
    const slot = new WarmSlot(start);
    expect(await slot.take()).toBeNull();
    slot.prepare();
    slot.prepare();
    expect(start).toHaveBeenCalledTimes(1);
    expect(await slot.take()).toBe(h);
    expect(await slot.take()).toBeNull();
    expect(h.close).not.toHaveBeenCalled();
  });

  it("falls back to null when warming fails (async or sync), and can warm again", async () => {
    const h = handle();
    const onError = vi.fn();
    const start = vi.fn<() => Promise<typeof h>>()
      .mockRejectedValueOnce(new Error("spawn"))
      .mockImplementationOnce(() => { throw new Error("sync"); })
      .mockResolvedValue(h);
    const slot = new WarmSlot(start, { onError });
    slot.prepare();
    expect(await slot.take()).toBeNull();
    slot.prepare();
    expect(await slot.take()).toBeNull();
    expect(onError).toHaveBeenCalledTimes(2);
    slot.prepare();
    expect(await slot.take()).toBe(h);
  });

  it("doesn't wait forever for a slow warm-up, and closes it when it finally arrives", async () => {
    vi.useFakeTimers();
    const h = handle();
    let ready!: (v: typeof h) => void;
    const slot = new WarmSlot(() => new Promise<typeof h>((r) => { ready = r; }), { takeWaitMs: 1_000 });
    slot.prepare();
    const taken = slot.take();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await taken).toBeNull();
    ready(h);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.close).toHaveBeenCalledTimes(1);
  });

  it("replaces an idle session after maxAgeMs", async () => {
    vi.useFakeTimers();
    const [a, b] = [handle(), handle()];
    const start = vi.fn<() => Promise<typeof a>>().mockResolvedValueOnce(a).mockResolvedValueOnce(b);
    const slot = new WarmSlot(start, { maxAgeMs: 5_000 });
    slot.prepare();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(a.close).toHaveBeenCalledTimes(1);
    expect(await slot.take()).toBe(b);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(b.close).not.toHaveBeenCalled(); // taken: no longer ours to expire
  });

  it("closes the idle session on shutdown and stays closed", async () => {
    const h = handle();
    const start = vi.fn(async () => h);
    const slot = new WarmSlot(start);
    slot.prepare();
    slot.close();
    await new Promise((r) => setTimeout(r, 0));
    expect(h.close).toHaveBeenCalledTimes(1);
    slot.prepare();
    expect(start).toHaveBeenCalledTimes(1);
  });
});
