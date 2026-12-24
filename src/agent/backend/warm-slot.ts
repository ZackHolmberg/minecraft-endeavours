/**
 * One pre-warmed SDK session, kept ready for the next task.
 *
 * Every per-task session is a new CLI process: about 1 s of startup before the model sees the player's message, plus a
 * synchronous spawn that has been seen to freeze the bot for ~1 s on Windows. The SDK's `startup()` does that part
 * ahead of time, so the bot spends it while idle instead of while a player waits.
 *
 * A warm session is only ever an optimisation: `take()` answers null whenever there isn't a usable one, and the
 * caller starts a normal (cold) session. Generic over the handle so it unit-tests without the SDK.
 */

export interface WarmHandle {
  close(): void;
}

export interface WarmSlotOptions {
  /** Replace a session that has been idle this long (stale connections / credentials). */
  maxAgeMs?: number;
  /** How long `take()` waits for a warm-up already under way before giving up on it. */
  takeWaitMs?: number;
  onError?: (err: unknown) => void;
}

const DEFAULT_MAX_AGE_MS = 30 * 60_000;
const DEFAULT_TAKE_WAIT_MS = 3_000;

export class WarmSlot<T extends WarmHandle> {
  private current: Promise<T | null> | null = null;
  private expiry: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(
    private readonly start: () => Promise<T>,
    private readonly opts: WarmSlotOptions = {},
  ) {}

  /** Start warming a session unless one is ready or on its way. Never throws. */
  prepare(): void {
    if (this.closed || this.current) return;
    const mine: Promise<T | null> = (async () => this.start())().catch((err: unknown) => {
      if (this.current === mine) this.drop();
      this.opts.onError?.(err);
      return null;
    });
    this.current = mine;
    this.expiry = setTimeout(() => {
      this.discard();
      this.prepare();
    }, this.opts.maxAgeMs ?? DEFAULT_MAX_AGE_MS);
    this.expiry.unref?.();
  }

  /** The warm session (the caller owns it from here), or null: start a cold one. */
  async take(): Promise<T | null> {
    const mine = this.current;
    if (!mine) return null;
    this.drop();
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<"late">((resolve) => {
      timer = setTimeout(() => resolve("late"), this.opts.takeWaitMs ?? DEFAULT_TAKE_WAIT_MS);
    });
    const got = await Promise.race([mine, late]);
    clearTimeout(timer);
    if (got !== "late") return got;
    closeWhenReady(mine);
    return null;
  }

  /** Bot is shutting down: close the idle session and never warm another. */
  close(): void {
    this.closed = true;
    this.discard();
  }

  private discard(): void {
    const mine = this.current;
    this.drop();
    if (mine) closeWhenReady(mine);
  }

  private drop(): void {
    this.current = null;
    clearTimeout(this.expiry);
  }
}

function closeWhenReady(p: Promise<WarmHandle | null>): void {
  void p.then((h) => h?.close()).catch(() => { /* already gone */ });
}
