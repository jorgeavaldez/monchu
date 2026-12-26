/**
 * The window that holds a conversation's active context, for the views clients show (`activeView` in `src/api/`), and
 * a Durable watch through it.
 */
import type { Context } from "@earendil-works/chord/context";
import type { WatchEnd } from "@earendil-works/chord/watch";
import type {
  Conversation,
  ConversationView,
  ConversationWatch,
  ConversationWindow,
  EntryRecord,
} from "@earendil-works/pi-durable";
import { activeView } from "../api/active-view.ts";

/** The fewest entries a window keeps when it drops its oldest. */
const WINDOW = 5000;

/**
 * The window that holds a conversation's active context: from its oldest entry, and wide enough to keep it whole while
 * it grows. A window takes appends until it holds `max` entries (twice `min`), then keeps its newest `min`; so `min` is
 * at least twice the active context now, and the context may grow to four times its size before a drop could reach it.
 */
export async function activeWindow(
  conversation: Conversation,
  context: Context,
): Promise<ConversationWindow> {
  const active = await conversation.context(context);
  let from: EntryRecord["id"] | undefined;
  for (const entry of active.entries) if (from === undefined || entry.id < from) from = entry.id;
  const min = Math.max(WINDOW, 2 * active.entries.length);
  return from === undefined ? { min } : { from, min };
}

/** A conversation's view, now and as it changes: the active context of a Durable watch's window. */
export type ActiveWatch = {
  readonly value: ConversationView;
  /** Hears each new value, never the current one; one listener per watch. */
  start(listener: (value: ConversationView) => void): void;
  stop(): Promise<WatchEnd>;
};

/** A conversation's watch, its values the active context's. */
export function activeWatch(watch: ConversationWatch): ActiveWatch {
  return {
    get value() {
      return activeView(watch.value);
    },
    start(listener) {
      watch.start(async (call) => {
        if (call.kind === "value") listener(activeView(call.value));
      });
    },
    stop: () => watch.stop(),
  };
}
