import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { processLock, processLockState } from "@earendil-works/chord/workers";
import { createHash } from "node:crypto";
import { resolve } from "node:path";

/** How long a lock nobody holds may take to take. */
const LOCK_TIMEOUT_MS = 10_000;

/** Another process of the home holds the lock. */
export class LockHeld extends Error {}

/**
 * Takes the home's one lock for its `core` or `server`, a kernel lock held until this process ends or the returned
 * function runs. Fails with `LockHeld` at once when another process has it: a second server or core of a home must not
 * wait for the first, it must say so.
 */
const lockName = (home: string, role: "core" | "server") =>
  `monchu-${role}-${createHash("sha256").update(resolve(home)).digest("hex").slice(0, 16)}`;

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
  return () => lock.release();
}

/** Whether a Monchu runs for the home: its server, or a core alone. */
export async function runs(home: string): Promise<boolean> {
  const states = await Promise.all(
    (["core", "server"] as const).map((role) =>
      processLockState(lockName(home, role), BACKGROUND_CONTEXT),
    ),
  );
  return states.includes("held");
}
