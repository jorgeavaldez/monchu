/**
 * The core as the server's child process: it takes the home's lock, opens the store and its Chord host below the
 * server, and says it is ready. It closes the way Monchu always closes (Durable's `close`) when the server asks it to,
 * and also when the server is gone without asking (killed, crashed), so it never runs on as an orphan.
 */
import { ipcLink, type IpcPort, type Link } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ChildProcess, spawnSync } from "node:child_process";
import { subscribe } from "node:diagnostics_channel";
import { Server } from "../api/contract.ts";
import type { Monchu } from "../core/backend.ts";
import { LockHeld } from "../core/lock.ts";
import { containPluginFault } from "../core/plugins.ts";
import { openCoreHost, type CoreHost } from "./host.ts";
import { CLOSE, LOCKED, READY, taskkill, type Spawned } from "./process.ts";

const context = BACKGROUND_CONTEXT;

/** The IPC channel to the server: a forked child always has one. */
function channel(): IpcPort {
  const send = process.send?.bind(process);
  if (send === undefined) throw new Error("The core runs only as the server's child");
  return {
    get connected() {
      return process.connected;
    },
    send: (message, callback) => send(message, undefined, undefined, callback),
    on: (event: "message" | "disconnect", listener: (message: unknown) => void) =>
      process.on(event, listener),
    removeListener: (event: "message" | "disconnect", listener: (message: unknown) => void) =>
      process.removeListener(event, listener),
    disconnect: () => process.disconnect?.(),
  };
}

/**
 * Tells the server of each process the core spawns, and of its end, so none outlives a core that dies (`Spawned`). A core
 * that ends itself ends them first: one spawned in its last turn the server never heard of, and on Windows its shells
 * would go with it and leave what they started.
 */
function tellSpawned(): void {
  const tell = (message: Spawned) => {
    if (process.connected) process.send?.(message, undefined, undefined, () => {});
  };
  const running = new Set<ChildProcess>();
  subscribe("child_process", (message) => {
    if (typeof message !== "object" || message === null) return;
    const child: unknown = Reflect.get(message, "process");
    if (!(child instanceof ChildProcess)) return;
    running.add(child);
    // Published before the process starts: it has its pid once `spawn()` returned.
    queueMicrotask(() => {
      const { pid } = child;
      if (pid === undefined) {
        running.delete(child);
        return;
      }
      tell({ spawned: pid });
      child.once("exit", () => {
        running.delete(child);
        tell({ ended: pid });
      });
    });
  });
  process.on("exit", () => {
    const pids = [...running].flatMap(({ pid }) => (pid === undefined ? [] : [pid]));
    if (pids.length > 0) killNow(pids);
  });
}

/** Kills processes and everything below them before it returns, for a process about to end. */
function killNow(pids: readonly number[]): void {
  if (process.platform === "win32") {
    const [file, args] = taskkill(pids);
    spawnSync(file, args, { stdio: "ignore", windowsHide: true, timeout: 5000 });
    return;
  }
  for (const pid of pids)
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // It ended, or shares the core's group, which the server ends.
    }
}

/** Run the core until it is told to close or its parent goes; resolves once it closed. */
export async function runCore(open: () => Promise<Monchu>): Promise<void> {
  // A plugin's own uncaught failure is told and the core runs on; any other still stops it, as Node would.
  const fatal = (error: unknown) => {
    if (containPluginFault(error)) return;
    console.error(error);
    process.exit(1);
  };
  process.on("uncaughtException", fatal);
  process.on("unhandledRejection", fatal);
  tellSpawned();
  const backend = await open().catch((error: unknown) => {
    if (!(error instanceof LockHeld)) throw error;
    console.error(error.message);
    process.send?.(LOCKED, undefined, undefined, () => process.exit(1));
    // Nothing runs until then.
    return new Promise<never>(() => {});
  });
  const core = await serveUpstream(backend, ipcLink(channel()));
  const closed = Promise.withResolvers<void>();
  const close = () => core.close().finally(() => closed.resolve());
  process.on("message", (message: unknown) => {
    if (message === CLOSE) void close();
  });
  process.once("disconnect", () => void close());
  // A service manager signals every process of the service at once, and a console's Ctrl-C reaches a Windows child:
  // the core closes as cleanly then as when its server asks.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.once(signal, () => void close());
  process.send?.(READY);
  await closed.promise;
}

/**
 * Serve a backend to the server over `link`: the core's host, and `/restart` and `/update` from any client handed to
 * the server, which replaces this core while every client keeps its socket. `close` closes the backend, which closes
 * the host first.
 */
export async function serveUpstream(
  backend: Monchu,
  link: Link,
): Promise<{ host: CoreHost; close: () => Promise<void> }> {
  const host = await openCoreHost(backend, link);
  // A person approved a restart: closing clears the model's restart request, as `/restart` always did.
  let restarting = false;
  const stop = backend.onRestartRequest(() => {
    restarting = true;
    void (async () => {
      const server = await host.get(Server, {}, context);
      try {
        // Granted to the core alone.
        const { replace, update } = server;
        if (replace === undefined || update === undefined) return;
        // After `/update` the server installs first, and runs the new release.
        const plan = backend.plannedUpdate;
        await (plan === undefined ? replace(context) : update({ plan }, context));
      } finally {
        server.release();
      }
    })().catch((error: unknown) =>
      backend.log.write("warn", "server.child", "restart failed", {
        reason: error instanceof Error ? error.message : String(error),
      }),
    );
  });
  let closing: Promise<void> | undefined;
  return {
    host,
    close: () => {
      closing ??= (async () => {
        stop();
        // The backend closes the host first, then its store.
        await (restarting ? backend.restart() : backend.close());
      })();
      return closing;
    },
  };
}
