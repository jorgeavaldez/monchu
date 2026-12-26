import type { SetTimer } from "@earendil-works/pi-durable";

/**
 * The longest one step of a timer waits. Timers run on a monotonic clock, which stops while a device sleeps (a phone
 * suspends for hours), so one armed hours ahead fires that much late: a long wait goes in steps, each rechecking the wall
 * clock, at most one step late after the device wakes.
 */
const STEP_MS = 60_000;

/**
 * Durable's host timer (`HarnessOptions.setTimer`), in steps of the wall clock, so sleeping tasks (a job's next slot)
 * wake on time after the device slept. A background timer, which only frees memory, never keeps the process alive.
 */
export const steppedTimer: SetTimer = (callback, delayMs, { background }) => {
  const at = Date.now() + delayMs;
  let timer: ReturnType<typeof setTimeout>;
  const arm = (ms: number) => {
    timer = setTimeout(step, Math.min(ms, STEP_MS));
    if (background) timer.unref();
  };
  const step = () => {
    const left = at - Date.now();
    if (left <= 0) callback();
    else arm(left);
  };
  arm(Math.max(0, delayMs));
  return () => clearTimeout(timer);
};
