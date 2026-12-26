import {
  CodemodeSandbox,
  type CodemodeRun,
  type CodemodeRunOptions,
} from "@earendil-works/pi-codemode";
import type { Extension } from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";

/** How long a script without its own `timeout_ms` may run, so a hung one can't hold a worker and its messages. */
const SCRIPT_MS = 10 * 60_000;

class BoundedSandbox extends CodemodeSandbox {
  override start(code: string, options: CodemodeRunOptions): CodemodeRun {
    return super.start(code, { timeoutMs: SCRIPT_MS, ...options });
  }
}

/**
 * Durable's code mode: scripts survive a restart, and each call they make is a tool call of its own, with the same
 * hooks, cancellation and replay rules as the model's. Without `models.*`, which spends on classifiers and images.
 *
 * Its grammar variant stays off: a conversation that knew `codemode` as a JSON tool keeps calling it as one when it is
 * declared again with a grammar, and pi-ai then refuses every later request over the call it can't replay. So the
 * description, written for the grammar, must not ask for bare source.
 */
const durable = createCodemodeExtension({ sandbox: new BoundedSandbox(), models: false });
export const Codemode: Extension = {
  ...durable,
  tools: (durable.tools ?? []).map(({ constrainedSampling: _grammar, ...tool }) => ({
    ...tool,
    description: tool.description.replace(
      "the input is the raw body of an async function (not JSON, no code fence)",
      "`code` is the body of an async function",
    ),
  })),
};
