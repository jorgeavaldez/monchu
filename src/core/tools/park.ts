import type { ToolExecutionResult, ToolPark } from "@earendil-works/pi-durable";

/** Whether a tool's `execute()` parked (to sleep, or to wait on tasks) instead of returning its result. */
export function isPark(returned: ToolExecutionResult | ToolPark): returned is ToolPark {
  return "kind" in returned && returned.kind !== undefined;
}
