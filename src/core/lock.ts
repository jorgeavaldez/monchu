import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { processLock, processLockState } from "@earendil-works/chord/workers";
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** How long a lock nobody holds may take to take. */
const LOCK_TIMEOUT_MS = 10_000;

/** SQLite's `SQLITE_BUSY`. */
const BUSY = 5;

/**
 * Upgrade code: whether a Monchu from before these locks runs for the home. It holds `owner.sqlite` instead, and must
 * not share the store with this one: an install may replace the files it runs from. The file is no use otherwise, so
 * one that is damaged or can't be read holds nothing up.
 */
function olderRuns(home: string): boolean {
  const path = join(home, "owner.sqlite");
  if (!existsSync(path)) return false;
  let owner: DatabaseSync | undefined;
  try {
    // An older Monchu holds it for good; this probe in another process, for a moment.
    owner = new DatabaseSync(path, { timeout: 1000 });
    owner.exec("BEGIN EXCLUSIVE");
    owner.exec("ROLLBACK");
    return false;
  } catch (error) {
    const code: unknown = error instanceof Error ? Reflect.get(error, "errcode") : undefined;
    return typeof code === "number" && code % 256 === BUSY;
  } finally {
    owner?.close();
  }
}

/**
 * The home's real path, so every link to a home names the same lock and the same pipe, also before a new home's folder
 * is there: then it is the folder it will be made in that counts.
 */
export function realHome(home: string): string {
  const path = resolve(home);
  try {
    return realpathSync.native(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(realHome(parent), basename(path));
  }
}

/** Another process of the home holds the lock. */
export class LockHeld extends Error {}

const lockName = (home: string, role: "core" | "server") =>
  `monchu-${role}-${createHash("sha256").update(realHome(home)).digest("hex").slice(0, 16)}`;

/**
 * Takes the home's one lock for its `core` or `server`, a kernel lock held until this process ends or the returned
 * function runs. Fails with `LockHeld` at once when another process has it: a second server or core of a home must not
 * wait for the first, it must say so.
 */
export async function takeLock(
  home: string,
  role: "core" | "server",
): Promise<() => Promise<void>> {
  const name = lockName(home, role);
  const context = withAbortSignal(AbortSignal.timeout(LOCK_TIMEOUT_MS), BACKGROUND_CONTEXT);
  const held = new LockHeld(`another Monchu ${role} runs for ${home}`);
  if ((await processLockState(name, context)) === "held") throw held;
  const lock = await processLock(name, context).catch((error: unknown) => {
    // Taken by another process between the check and the take: it waited until the timeout.
    throw context.abortSignal?.aborted === true ? held : error;
  });
  if (olderRuns(home)) {
    await lock.release();
    throw new LockHeld(
      `an older Monchu still runs for ${home}: quit it (end its process if it no longer answers) first`,
    );
  }
  return () => lock.release();
}

/** Whether a Monchu runs for the home: its server, or a core alone. */
export async function runs(home: string): Promise<boolean> {
  const states = await Promise.all(
    (["core", "server"] as const).map((role) =>
      processLockState(lockName(home, role), BACKGROUND_CONTEXT),
    ),
  );
  return states.includes("held") || olderRuns(home);
}
