/*
Ported from @earendil-works/chord 1.3.0 (src/node/manager.ts):
https://github.com/earendil-works/pi/tree/main/packages/chord
Copyright (c) 2026 Earendil Inc.
MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
/**
 * A host manager (Node only): runs a child host process and keeps at most one instance of it alive, as Chord's own did
 * before Chord left process management to apps, on Chord's current links and process locks.
 *
 * Control messages share the IPC channel with Chord's frames as `{ chord2control: message }`; the channel is forked
 * with advanced serialization, which keeps a frame one `Uint8Array`.
 */
import { ChordError, ipcLink, type Link } from "@earendil-works/chord";
import { withAbortSignal, BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { processLock, processLockState } from "@earendil-works/chord/workers";
import { fork, type ChildProcess } from "node:child_process";

/** What the parent and its child tell each other besides Chord's frames. */
export type ControlMessage =
  | { readonly type: "ready" }
  | { readonly type: "fatal"; readonly message: string; readonly reason?: string }
  | { readonly type: "shutdown" };

export type Exit = { readonly code: number | null; readonly signal: string | null };

/** A running child: its link (for the route) and its exit. */
export type Instance = {
  readonly pid: number;
  readonly link: Link;
  readonly exited: Promise<Exit>;
  send(message: ControlMessage): void;
  /** Kills the child and everything it spawned. */
  killTree(): void;
  onControl(listener: (message: ControlMessage) => void): void;
};

export type Driver = { spawn(): Instance };

/** The variable a child reads its lock's name from (`childControl().lock()`). */
export const LOCK_ENV = "MONCHU_CORE_LOCK";

/** A control message to a peer process that is gone: dropped (its exit or `disconnect` is reported separately). */
const ignoreSendError = () => {};

function isControl(value: unknown): value is ControlMessage {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    (value.type === "ready" || value.type === "fatal" || value.type === "shutdown")
  );
}

/** The control message a child's or parent's IPC message carries, if any. */
function controlOf(message: unknown): ControlMessage | undefined {
  if (typeof message !== "object" || message === null || !("chord2control" in message))
    return undefined;
  const control = message.chord2control;
  return isControl(control) ? control : undefined;
}

/** A forked child with its link, control channel and exit; `killTree` is the driver's. */
export function forkedInstance(child: ChildProcess, killTree: () => void): Instance {
  const pid = child.pid ?? -1;
  const exited = new Promise<Exit>((resolve) =>
    child.once("exit", (code, signal) => resolve({ code, signal })),
  );
  const listeners = new Set<(message: ControlMessage) => void>();
  child.on("message", (message: unknown) => {
    const control = controlOf(message);
    if (control !== undefined) for (const listener of listeners) listener(control);
  });
  return {
    pid,
    link: ipcLink(child),
    exited,
    send: (message) => {
      // A child that exited before the channel reported it fails the write (EPIPE): its exit is what counts.
      if (child.connected) child.send({ chord2control: message }, ignoreSendError);
    },
    killTree,
    onControl: (listener) => void listeners.add(listener),
  };
}

export type ForkDriverOptions = {
  /** The child's entry module. */
  readonly entry: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  /**
   * A lock name: one live process per name. The child takes it as a kernel lock (`childControl().lock()`, before
   * opening its storage); a second child fails to start with `unavailable/locked`.
   */
  readonly lock?: string;
  /** Optional stdout/stderr tap. Streams are still mirrored to the parent's standard output. */
  readonly onOutput?: (stream: "stdout" | "stderr", chunk: Uint8Array) => void;
};

/** Forks the child detached, leading a process group, so the whole tree can be killed. */
export function forkDriver(options: ForkDriverOptions): Driver {
  return {
    spawn() {
      // A lock this process inherited (e.g. as a child host itself) is not the child's: it gets only its own.
      const env = { ...process.env };
      delete env[LOCK_ENV];
      Object.assign(env, options.env);
      if (options.lock !== undefined) env[LOCK_ENV] = options.lock;
      const onOutput = options.onOutput;
      const child = fork(options.entry, [...(options.args ?? [])], {
        env,
        detached: true,
        serialization: "advanced",
        stdio: ["ignore", onOutput ? "pipe" : "inherit", onOutput ? "pipe" : "inherit", "ipc"],
      });
      if (onOutput !== undefined)
        for (const stream of ["stdout", "stderr"] as const)
          child[stream]?.on("data", (chunk: Buffer) => {
            onOutput(stream, chunk);
            process[stream].write(chunk);
          });
      const pid = child.pid ?? -1;
      const killGroup = () => {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // No group left.
        }
      };
      // However the leader ended (graceful, crash, kill), nothing it spawned outlives it.
      child.once("exit", killGroup);
      return forkedInstance(child, () => {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      });
    },
  };
}

export type HostManagerOptions = {
  readonly driver: Driver;
  /** Milliseconds a child may take to shut down before its process tree is killed (default 5000). */
  readonly grace?: number;
  /** Milliseconds to wait for `ready` (default 30000). */
  readonly readyTimeout?: number;
  /** The child exited on its own (crash, fatal) or after a stop. */
  readonly onExit?: (exit: Exit) => void;
};

export type HostManager = {
  readonly status: "stopped" | "starting" | "running" | "stopping";
  readonly instance: Instance | undefined;
  /** Starts the child (or returns the running one) once it reported ready. Serialized with stop. */
  start(): Promise<Instance>;
  /** Asks the child to shut down, then kills its process tree after the grace period. */
  stop(): Promise<void>;
};

export function createHostManager(options: HostManagerOptions): HostManager {
  let status: HostManager["status"] = "stopped";
  let instance: Instance | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  const serialized = <T>(step: () => Promise<T>): Promise<T> => {
    const next = queue.then(step, step);
    queue = next.catch(() => {});
    return next;
  };
  const doStop = async () => {
    const current = instance;
    if (current === undefined) {
      status = "stopped";
      return;
    }
    status = "stopping";
    current.send({ type: "shutdown" });
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const graceful = await Promise.race([
      current.exited.then(() => true),
      new Promise<boolean>((resolve) => {
        graceTimer = setTimeout(() => resolve(false), options.grace ?? 5000);
      }),
    ]);
    clearTimeout(graceTimer);
    if (!graceful) current.killTree();
    await current.exited;
    if (instance === current) instance = undefined;
    status = "stopped";
  };
  const doStart = async (): Promise<Instance> => {
    if (instance !== undefined && status === "running") return instance;
    status = "starting";
    let current: Instance;
    try {
      current = options.driver.spawn();
    } catch (error) {
      status = "stopped";
      throw error;
    }
    instance = current;
    void current.exited.then((exit) => {
      if (instance === current) {
        instance = undefined;
        status = "stopped";
      }
      options.onExit?.(exit);
    });
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new ChordError({ code: "unavailable", message: "child not ready in time" })),
        options.readyTimeout ?? 30_000,
      );
      const settle = (fn: () => void) => {
        clearTimeout(timeout);
        fn();
      };
      void current.exited.then((exit) =>
        settle(() =>
          reject(
            new ChordError({
              code: "unavailable",
              message: `child exited before ready (${exit.code ?? exit.signal})`,
            }),
          ),
        ),
      );
      current.onControl((message) => {
        if (message.type === "ready") settle(resolve);
        else if (message.type === "fatal")
          settle(() =>
            reject(
              new ChordError({
                code: "unavailable",
                message: `child failed: ${message.message}`,
                ...(message.reason === "locked" ? { reason: "locked" as const } : {}),
              }),
            ),
          );
      });
    }).catch(async (error: unknown) => {
      current.killTree();
      await current.exited;
      throw error;
    });
    status = "running";
    return current;
  };
  return {
    get status() {
      return status;
    },
    get instance() {
      return instance;
    },
    start: () => serialized(doStart),
    stop: () => serialized(doStop),
  };
}

/** How long a lock nobody holds may take to take. */
const LOCK_TIMEOUT_MS = 10_000;

/**
 * Takes the lock `name` for this process's lifetime, or fails `unavailable/locked` at once when another process holds
 * it: a second server or core of a home must not wait for the first, it must say so.
 */
export async function takeLock(name: string): Promise<() => Promise<void>> {
  const context = withAbortSignal(AbortSignal.timeout(LOCK_TIMEOUT_MS), BACKGROUND_CONTEXT);
  const locked = () =>
    new ChordError({
      code: "unavailable",
      reason: "locked",
      message: `lock ${name} is held by another process`,
    });
  if ((await processLockState(name, context)) === "held") throw locked();
  const lock = await processLock(name, context).catch((error: unknown) => {
    // Taken by another process between the check and the take: it waited until the timeout.
    if (context.abortSignal?.aborted === true) throw locked();
    throw error;
  });
  return () => lock.release();
}

/** The child side of the control channel (call in the child's entry). */
export function childControl(channel: NodeJS.Process = process) {
  const send = (message: ControlMessage) => {
    // A parent that is gone fails the write (EPIPE); the `disconnect` that follows is how a child notices.
    if (channel.connected)
      channel.send?.({ chord2control: message }, undefined, undefined, ignoreSendError);
  };
  const shutdown = new Set<() => void | Promise<void>>();
  channel.on("message", (message: unknown) => {
    if (controlOf(message)?.type === "shutdown") for (const handler of shutdown) void handler();
  });
  const fatal = (error: unknown) =>
    send({
      type: "fatal",
      message: error instanceof Error ? error.message : String(error),
      ...(error instanceof ChordError && error.reason !== undefined
        ? { reason: error.reason }
        : {}),
    });
  return {
    /**
     * Takes the manager's lock (if one was configured) as a kernel lock held for this process's lifetime. Call it
     * before opening storage. Fails with `unavailable/locked`, also reported to the manager as a fatal start error.
     */
    lock: async () => {
      const name = process.env[LOCK_ENV];
      if (name === undefined) return;
      try {
        await takeLock(name);
      } catch (error) {
        fatal(error);
        throw error;
      }
    },
    ready: () => send({ type: "ready" }),
    fatal,
    onShutdown: (handler: () => void | Promise<void>) => void shutdown.add(handler),
  };
}
