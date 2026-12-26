/**
 * A reference that outlasts the core it reaches. Chord holds references again when a client's link reconnects, and the
 * server's route holds them again on a new core when the core behind it is replaced (`/restart`), so the reference
 * itself lasts; this follows whether it answers now (`live`), is being reached again (`lost`), or was waited for in vain
 * (`gone`), and keeps each state member's last value through it. Browser-safe.
 */
import type {
  Contract,
  HoldOptions,
  Host,
  ParamsOf,
  Reference,
  Watchable,
} from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { NativeWatchable } from "@earendil-works/chord/watch";
import type { RefState } from "@earendil-works/chord";
import { afterAwake } from "./awake.ts";
import type { Watched } from "./client.ts";
import type { Principal } from "./contract.ts";

/** Whether the object answers now (`live`), is being reached again (`lost`), or was asked for in vain (`gone`). */
export type Reach = "live" | "lost" | "gone";

/** How long a lost object is waited for before it counts as gone: long enough for a restart. */
const REGAIN_FOR_MS = 30_000;
/**
 * How long an object may be away before it counts as lost: a reload restarts the core's objects, and a reference shows
 * that as a moment of `loading`, which is no lost connection.
 */
const LOST_AFTER_MS = 1000;
/** How long a first `open` waits for its object: a core's cold start included. */
const OPEN_FOR_MS = 60_000;
/** The same while the core said it is updating: npm's install comes first. */
const UPDATE_REGAIN_FOR_MS = 120_000;

const context = BACKGROUND_CONTEXT;

/** Whether a reference's failure says the core runs other contracts: asking again can't help. */
function outdated(state: RefState): boolean {
  return state.kind === "failed" && state.cause.error.code === "contract_mismatch";
}

export class Lasting<C extends Contract> {
  readonly ref: Reference<C>;
  private readonly reaches = new Set<(reach: Reach) => void>();
  private current: Reach = "live";
  private stopWatch: () => void = () => {};
  private cancelGone: () => void = () => {};
  private closed = false;
  /** How long to wait once lost; the session says longer while an update installs. */
  patience: () => number = () => REGAIN_FOR_MS;
  /** The core runs a newer contract than this client's: asking again can't help, the client's code must change. */
  onOutdated: () => void = () => {};
  /** Whether the client's link is down: then away is lost at once, as the connection is. */
  linkDown: () => boolean = () => false;

  private constructor(ref: Reference<C>) {
    this.ref = ref;
  }

  /**
   * Get the object once; later losses are recovered by themselves. Rejects with the cause when the object can't be had
   * now (the core can't start, or refuses it), rather than waiting out a retry that won't come by itself.
   */
  static async open<C extends Contract>(
    host: Host<Principal>,
    type: C,
    params: ParamsOf<C>,
    options: HoldOptions<C> = {},
  ): Promise<Lasting<C>> {
    const ref = host.hold(type, params, context, options);
    try {
      await reached(ref.state);
    } catch (error) {
      ref.release();
      throw error;
    }
    const lasting = new Lasting(ref);
    await lasting.follow();
    return lasting;
  }

  get reach(): Reach {
    return this.current;
  }

  /** Whether the object answers this moment: false at once when its link drops, before it counts as lost. */
  get answering(): boolean {
    return this.ref.state.value.kind === "live";
  }

  /** Hears each change between live, lost and gone; returns an unsubscribe function. */
  onReach(listener: (reach: Reach) => void): () => void {
    this.reaches.add(listener);
    return () => this.reaches.delete(listener);
  }

  /** Resolves once the object answers again. */
  live(): Promise<void> {
    if (this.reach === "live") return Promise.resolve();
    return new Promise((resolve) => {
      const stop = this.onReach((reach) => {
        if (reach !== "live") return;
        stop();
        resolve();
      });
    });
  }

  private tell(reach: Reach): void {
    if (reach === this.current) return;
    this.current = reach;
    for (const listener of this.reaches) listener(reach);
  }

  /** Follows the reference's state: live, or lost after a moment away and, once patience runs out, gone. */
  private async follow(): Promise<void> {
    const watch = await this.ref.state.watch(context);
    let away = () => {};
    let pending = false;
    this.stopWatch = () => {
      away();
      void watch.stop();
    };
    const seen = (state: RefState) => {
      if (this.closed) return;
      if (state.kind === "live") {
        away();
        away = () => {};
        this.cancelGone();
        this.tell("live");
        return;
      }
      if (outdated(state)) this.onOutdated();
      // Lost once: from the first state that isn't live, however often it changes meanwhile.
      if (this.current !== "live" || pending) return;
      const lost = () => {
        pending = false;
        if (this.closed || this.ref.state.value.kind === "live") return;
        this.tell("lost");
        this.cancelGone();
        this.cancelGone = afterAwake(this.patience(), () => {
          if (!this.closed && this.current === "lost") this.tell("gone");
        });
      };
      if (this.linkDown()) return lost();
      pending = true;
      const timer = setTimeout(lost, LOST_AFTER_MS);
      away = () => {
        pending = false;
        clearTimeout(timer);
      };
    };
    seen(watch.value);
    watch.start(async (call) => {
      if (call.kind === "value") seen(call.value);
    });
  }

  /**
   * One state member, its last value readable while lost and whenever the reference rebinds. `dispose` releases the
   * whole lasting reference when `owned`.
   */
  state<T>(pick: (ref: Reference<C>) => Watchable<T>, owned = false): Watched<T> {
    const member = pick(this.ref);
    let last = member.value;
    const listeners = new Set<(value: T) => void>();
    let stop = () => {};
    member.watch(context).then(
      (watch) => {
        stop = () => void watch.stop();
        if (disposed) return stop();
        watch.start(async (call) => {
          if (call.kind !== "value") return;
          last = call.value;
          for (const listener of listeners) listener(last);
        });
      },
      // Released before its first value: nobody follows it any more.
      () => {},
    );
    let disposed = false;
    return {
      get value() {
        return last;
      },
      subscribe(listener) {
        listeners.add(listener);
        queueMicrotask(() => {
          if (listeners.has(listener)) listener(last);
        });
        return () => listeners.delete(listener);
      },
      dispose: () => {
        disposed = true;
        listeners.clear();
        stop();
        if (owned) this.release();
      },
    };
  }

  release(): void {
    if (this.closed) return;
    this.closed = true;
    this.cancelGone();
    this.stopWatch();
    this.reaches.clear();
    this.ref.release();
  }
}

export { UPDATE_REGAIN_FOR_MS };

/**
 * Resolves once a reference is live; rejects with its cause once it failed for a reason that no backoff of its own
 * retries (`waiting`, `broken`, `denied`), once it ended, or after `OPEN_FOR_MS`.
 */
async function reached(state: NativeWatchable<RefState>): Promise<void> {
  const watch = await state.watch(context);
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Monchu did not answer in time")),
        OPEN_FOR_MS,
      );
      const seen = (value: RefState) => {
        if (value.kind === "live") resolve();
        else if (value.kind === "ended") reject(value.error);
        else if (value.kind === "failed" && value.cause.kind !== "transient")
          reject(value.cause.error);
        else return;
        clearTimeout(timer);
      };
      seen(watch.value);
      watch.start(async (call) => {
        if (call.kind === "value") seen(call.value);
      });
    });
  } finally {
    void watch.stop();
  }
}
