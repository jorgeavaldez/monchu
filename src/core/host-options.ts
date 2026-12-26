/**
 * What every Monchu host is made with, the core's and the server's alike: the same principal keys and revocations on
 * each. Its own module, so the server, which only relays to the core, never loads the core's code.
 */
import type { HostError } from "@earendil-works/chord";
import { nodeCompression } from "@earendil-works/chord/compression";
import { principalKey, revokedBy } from "../api/contract.ts";

/** Calls one client may have running at once: far above what a person does, low enough to bound a runaway page. */
const MAX_CALLS = 64;

export const HOST_OPTIONS = {
  principalKey,
  revokedBy,
  compression: nodeCompression,
  callWindow: MAX_CALLS,
  /**
   * A reload restarts clients' objects: their calls running then (a `/mcp` that connects every server) finish on the old
   * code for up to this long, Chord's most, before they are cut.
   */
  reloadDrainTimeout: 30_000,
};

/** A host's background failure as one line for the log: its kind, what it was about, and why. */
export function hostErrorText(error: HostError): string {
  const parts: string[] = [error.kind];
  for (const [key, value] of Object.entries(error)) {
    if (key === "kind") continue;
    if (value instanceof Error) parts.push(`${key}: ${value.message}`);
    else if (typeof value === "string" || typeof value === "number") parts.push(`${key}: ${value}`);
    else if (typeof value === "object" && value !== null && "error" in value)
      parts.push(
        `${key}: ${value.error instanceof Error ? value.error.message : String(value.error)}`,
      );
  }
  return parts.join(" · ");
}
