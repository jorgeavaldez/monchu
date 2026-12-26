/**
 * The core as a child process of the server: one per home (the core takes the home's lock before it opens the store),
 * started when a client needs it, closed gracefully (it runs Durable's `close`), and killed only if it hangs past the
 * grace period. They talk over the IPC channel, which carries Chord's link besides the core's `ready`, the processes it
 * spawns (`Spawned`) and the server's `close`.
 *
 * It is also the core's supervisor, so nothing in the home can keep Monchu down. A core that fails to start (it exits or
 * hangs past the ready timeout) is started again at once in safe mode, without home plugins: those are the only code the
 * home adds. A core that crashes once it ran is started again; a second crash within `REPEAT_MS` starts it in safe mode.
 * Safe mode lasts until a person's `/restart`. Each core told why it was started again says so to the front
 * (`RECOVERY_ENV`); durable work it accepted resumes there.
 */
import { fork, spawn } from "node:child_process";
import { join } from "node:path";
import { ipcLink, type Link } from "@earendil-works/chord";
import type { ServerStatus } from "../api/contract.ts";
import type { CoreProcess } from "./host.ts";

/** What the core says once it serves, and what the server says to have it close. */
export const READY = "monchu:ready";
export const CLOSE = "monchu:close";
/**
 * A process the core spawned, or one that ended. A shell command leads a process group of its own, so nothing ties it to
 * a core that died: the server ends the ones still running.
 */
export type Spawned = { readonly spawned: number } | { readonly ended: number };
/** What a core says before it exits because another process holds the home: nothing a safe start would change. */
export const LOCKED = "monchu:locked";

/** What a core started again is told: a `Recovery` as JSON (see `readRecovery`). */
const RECOVERY_ENV = "MONCHU_RECOVERY";

/** Why a core was started again, and whether it runs in safe mode (no home plugins). */
export type Recovery = { readonly safe: boolean; readonly reason: string; readonly at: number };

/** The recovery a core was started with, or `undefined` for an ordinary start. Never throws. */
export function readRecovery(
  env: Readonly<Record<string, string | undefined>>,
): Recovery | undefined {
  const raw = env[RECOVERY_ENV];
  if (raw === undefined || raw === "") return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (
      typeof value === "object" &&
      value !== null &&
      "safe" in value &&
      typeof value.safe === "boolean" &&
      "reason" in value &&
      typeof value.reason === "string" &&
      "at" in value &&
      typeof value.at === "number"
    )
      return { safe: value.safe, reason: value.reason, at: value.at };
  } catch {
    // Unreadable: safe mode all the same, since only a supervisor sets it.
  }
  return { safe: true, reason: "the server asked for safe mode", at: Date.now() };
}

/** A second crash this soon after the last one starts the core in safe mode. */
const REPEAT_MS = 10 * 60_000;
/** Crashes in a row, each soon after its start, before the server stops starting the core on its own. */
const MAX_RESTARTS = 5;
/** The longest wait before one of those starts; whoever asks for the core meanwhile waits too. */
const LONGEST_WAIT_MS = 1000 * 2 ** (MAX_RESTARTS - 2);
/** After them a client's ask fails until this has passed. */
const GIVEN_UP_MS = 60_000;
/** A core that ran this long without crashing resets the count. */
const STABLE_MS = 60_000;
/** The end of a failed core's standard error kept for its reason. */
const TAIL_LINES = 12;
const TAIL_CHARS = 1500;

/** Past this a core that hasn't said it is ready counts as failed, and the next starts in safe mode. */
const READY_MS = 60_000;
/** Durable's close ends running work cleanly; a store with much to flush gets time for it. */
const GRACE_MS = 15_000;

type Exit = { readonly code: number | null; readonly signal: string | null };

/** A core that ended before it was ready. */
class StartFailed extends Error {
  readonly locked: boolean;
  constructor(message: string, locked: boolean) {
    super(message);
    this.locked = locked;
  }
}

type Child = {
  readonly pid: number | null;
  readonly link: Link;
  /** Resolves once the core serves; rejects with `StartFailed` when it ends or hangs first. */
  readonly ready: Promise<void>;
  readonly exited: Promise<Exit>;
  /** When it said it was ready. */
  since: number | null;
  /** This server asked it to close: its exit is no crash. */
  asked: boolean;
  /** It stopped answering, so this server ended it: that is one. */
  lost: boolean;
  close(): void;
  /** Kills the core and everything it spawned. */
  kill(): void;
};

/** Windows's `taskkill`, by its path, and what has it end processes with everything below them. */
export const taskkill = (pids: readonly number[]) =>
  [
    join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
    ["/F", "/T", ...pids.flatMap((pid) => ["/PID", String(pid)])],
  ] as const;

/** Kills a process and everything below it: its group, or its tree on Windows, after which `done` runs there. */
function killTree(pid: number, done = () => {}): void {
  try {
    if (process.platform === "win32") {
      const [file, args] = taskkill([pid]);
      spawn(file, args, { stdio: "ignore", windowsHide: true })
        .once("error", done)
        .once("exit", done);
    } else process.kill(-pid, "SIGKILL");
  } catch {
    // Nothing left to kill.
  }
}

/** The process a message of the core's tells of, if it is one. */
function spawnedBy(message: unknown, key: "spawned" | "ended"): number | undefined {
  if (typeof message !== "object" || message === null) return undefined;
  const pid: unknown = Reflect.get(message, key);
  return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 1 ? pid : undefined;
}

/** Fork a core. Its output is mirrored to this process's, and told to `onStderr`. */
function spawnCore(
  entry: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
  onStderr: (chunk: Buffer) => void,
): Child {
  // A group of its own, so its whole tree can be killed. Windows has none, and a detached child there gets a console
  // window: the core runs attached and hidden instead, and closes itself when this process goes (see `child.ts`).
  const windows = process.platform === "win32";
  const child = fork(entry, [...args], {
    env: { ...process.env, ...env },
    detached: !windows,
    windowsHide: true,
    // Chord's frames are bytes.
    serialization: "advanced",
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  child.stdout?.pipe(process.stdout, { end: false });
  child.stderr?.on("data", (chunk: Buffer) => {
    onStderr(chunk);
    process.stderr.write(chunk);
  });
  const { pid } = child;
  /** What it spawned and has not said ended. */
  const running = new Set<number>();
  const kill = () => {
    // It never ran.
    if (pid === undefined) return;
    // On Windows its tree goes while it still holds it: ended first, it would take its shells along and leave what they
    // started. Itself again after, should that fail.
    killTree(pid, () => child.kill());
  };
  const exited = new Promise<Exit>((resolve) => {
    child.once("exit", (code, signal) => {
      // However it ended, nothing it spawned outlives it.
      if (!windows) kill();
      for (const left of running) killTree(left);
      resolve({ code, signal });
    });
    child.once("error", (error) => {
      // A child that never ran has no exit.
      if (pid !== undefined) return;
      onStderr(Buffer.from(`${error.message}\n`));
      resolve({ code: null, signal: null });
    });
  });
  const ready = Promise.withResolvers<void>();
  const timer = setTimeout(() => {
    ready.reject(new StartFailed(`not ready in ${READY_MS / 1000}s`, false));
  }, READY_MS);
  let locked = false;
  child.on("message", (message: unknown) => {
    if (message === READY) ready.resolve();
    if (message === LOCKED) locked = true;
    const spawned = spawnedBy(message, "spawned");
    if (spawned !== undefined) running.add(spawned);
    const ended = spawnedBy(message, "ended");
    if (ended !== undefined) running.delete(ended);
  });
  void exited.then((exit) => {
    clearTimeout(timer);
    ready.reject(new StartFailed(exitText(exit), locked));
  });
  ready.promise.then(
    () => clearTimeout(timer),
    () => {},
  );
  return {
    pid: pid ?? null,
    link: ipcLink(child),
    ready: ready.promise,
    exited,
    since: null,
    asked: false,
    lost: false,
    // A child that exited before the channel reported it fails the write: its exit is what counts.
    close: () => {
      if (child.connected) child.send(CLOSE, () => {});
    },
    kill,
  };
}

/** A moment for a dead child's last output to arrive. */
const settled = () => new Promise<void>((done) => setTimeout(done, 100));

/** The last lines of a failed core's standard error, after its reason, or nothing. */
function tailText(lines: readonly string[]): string {
  const text = lines.join("\n").slice(-TAIL_CHARS);
  return text === "" ? "" : `:\n${text}`;
}

function exitText(exit: Exit): string {
  return exit.signal === null ? `exit code ${exit.code ?? "?"}` : `signal ${exit.signal}`;
}

/**
 * The core process: `entry` with `args` runs a core child, supervised (see the top of this file). `env` is
 * read at every start, so the server can hand the next core what it needs to say (an update's outcome).
 */
export function forkedCore(options: {
  entry: string;
  args: readonly string[];
  env: Record<string, string>;
  onExit(exit: Exit): void;
  /**
   * A core that ran went down on its own. The server starts the next one in `restartIn` ms; `undefined` once it crashed
   * too often in a row, when only a client that needs it starts it.
   */
  onCrash(crash: { reason: string; safe: boolean; restartIn: number | undefined }): void;
}): CoreProcess {
  /** The running or last core's standard error, line by line, to say why it failed. */
  let tail: string[] = [];
  let partial = "";
  const onStderr = (chunk: Buffer) => {
    const lines = (partial + chunk.toString("utf8")).split(/\r?\n/);
    partial = lines.pop() ?? "";
    tail.push(...lines.filter((line) => line.trim() !== ""));
    if (tail.length > TAIL_LINES) tail = tail.slice(-TAIL_LINES);
  };
  /** Safe mode for every core this server starts, until a person's `/restart`. */
  let safe = false;
  /** What the next core is told about why it starts; cleared once one runs outside safe mode. */
  let recovery: Recovery | undefined;
  let state: ServerStatus["core"]["state"] = "stopped";
  let current: Child | undefined;
  /** Stops asked so far: a start that fails because one came meanwhile is no failure of the core. */
  let stops = 0;
  let crashes = 0;
  let lastCrash: number | undefined;
  /** No core starts before this, whoever asks: each crash in a row makes the next start wait longer. */
  let notBefore = 0;
  const listeners = new Set<() => void>();
  const become = (next: typeof state) => {
    state = next;
    for (const listener of listeners) listener();
  };
  // Starts and stops run one at a time.
  let queue: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(step: () => Promise<T>): Promise<T> => {
    const next = queue.then(step);
    queue = next.catch(() => {});
    return next;
  };

  const crashed = (child: Child, exit: Exit) => {
    const now = Date.now();
    if (child.since !== null && now - child.since >= STABLE_MS) crashes = 0;
    crashes++;
    if (lastCrash !== undefined && now - lastCrash < REPEAT_MS) safe = true;
    lastCrash = now;
    const restartIn =
      crashes > MAX_RESTARTS ? undefined : crashes === 1 ? 0 : 1000 * 2 ** (crashes - 2);
    notBefore = now + (restartIn ?? GIVEN_UP_MS);
    const what = child.lost ? "it stopped answering" : `it crashed (${exitText(exit)})`;
    recovery = { safe, reason: what, at: now };
    // The stack it printed as it died can arrive after its exit.
    void settled().then(() => {
      const reason = `${what}${tailText(tail)}`;
      if (recovery?.at === now) recovery = { safe, reason, at: now };
      options.onCrash({ reason, safe, restartIn });
    });
  };

  /** Start one core and wait until it serves. */
  const startOne = async (): Promise<Child> => {
    tail = [];
    partial = "";
    const told =
      recovery ?? (safe ? { safe, reason: "an earlier core failed", at: Date.now() } : undefined);
    const child = spawnCore(
      options.entry,
      options.args,
      {
        ...options.env,
        ...(told === undefined ? {} : { [RECOVERY_ENV]: JSON.stringify({ ...told, safe }) }),
      },
      onStderr,
    );
    current = child;
    become("starting");
    void child.exited.then((exit) => {
      if (current === child) current = undefined;
      become("stopped");
      options.onExit(exit);
      // A start that failed is `start`'s to handle.
      if (child.since !== null && !child.asked) crashed(child, exit);
    });
    try {
      await child.ready;
    } catch (error) {
      child.kill();
      await child.exited;
      throw error;
    }
    child.since = Date.now();
    // Told once; in safe mode every core hears it, and the front's notice is the same request each time.
    if (!safe) recovery = undefined;
    become("running");
    return child;
  };

  const start = async (): Promise<Link> => {
    if (current !== undefined && state === "running") return current.link;
    const asked = stops;
    try {
      return (await startOne()).link;
    } catch (error) {
      // Safe mode failed too, another core holds the home, or a stop ended this start: nothing to recover.
      const locked = error instanceof StartFailed && error.locked;
      if (locked) throw new Error("another Monchu core runs for this home", { cause: error });
      await settled();
      const failed = `it failed to start (${error instanceof Error ? error.message : String(error)})${tailText(tail)}`;
      if (safe || stops !== asked) throw new Error(failed, { cause: error });
      safe = true;
      recovery = { safe, reason: failed, at: Date.now() };
      return (await startOne()).link;
    }
  };

  /** Have the core close, and kill it once the grace is over. */
  const end = async (child: Child): Promise<void> => {
    become("stopping");
    child.close();
    const timer = setTimeout(() => child.kill(), GRACE_MS);
    await child.exited;
    clearTimeout(timer);
  };
  const stop = async (): Promise<void> => {
    if (current === undefined) return;
    current.asked = true;
    await end(current);
  };
  const stopping = () => {
    stops++;
    if (current !== undefined) current.asked = true;
  };

  return {
    start: async () => {
      const asked = stops;
      // Outside the turns, so a stop never waits for it.
      for (let wait = notBefore - Date.now(); wait > 0; wait = notBefore - Date.now()) {
        if (wait > LONGEST_WAIT_MS)
          throw new Error(`the core keeps crashing · next try in ${Math.ceil(wait / 1000)}s`);
        await new Promise((resolve) => setTimeout(resolve, wait));
        if (stops !== asked) break;
      }
      return inTurn(() => {
        // A stop asked for since then came for this start too.
        if (stops !== asked) throw new Error("Monchu's core was stopped");
        return start();
      });
    },
    replace: () => {
      stopping();
      return inTurn(async () => {
        await stop();
        // A person's restart tries the home's plugins again.
        safe = false;
        recovery = undefined;
        crashes = 0;
        lastCrash = undefined;
        notBefore = 0;
        await start();
      });
    },
    lost: () =>
      inTurn(async () => {
        if (current === undefined) return;
        current.lost = true;
        await end(current);
      }),
    stop: () => {
      stopping();
      return inTurn(stop);
    },
    get status(): ServerStatus["core"] {
      return { state, pid: current?.pid ?? null, since: current?.since ?? null };
    },
    onStatus: (listener) => void listeners.add(listener),
  };
}
