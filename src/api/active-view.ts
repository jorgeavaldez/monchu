/**
 * A conversation's view as Monchu's clients show it: its active context (the newest head marker, then the entries from
 * its head) with its documents. Durable's view is a window over the whole transcript, with each head marker where it
 * was written; the core watches one wide enough to hold the active context whole (`activeWindow` in `src/core/`).
 * Browser-safe.
 */
import type { ConversationView, EntryRecord } from "@earendil-works/pi-durable";

const shown = new WeakMap<readonly EntryRecord[], readonly EntryRecord[]>();

/** The active context of a window's entries: the newest head marker first, then the non-head entries from its head. */
function activeEntries(entries: readonly EntryRecord[]): readonly EntryRecord[] {
  const cached = shown.get(entries);
  if (cached !== undefined) return cached;
  const marker = entries.findLast((entry) => entry.head !== undefined);
  const head = marker?.head;
  const active =
    marker === undefined || head === undefined
      ? entries
      : [marker, ...entries.filter((entry) => entry.head === undefined && entry.id >= head)];
  shown.set(entries, active);
  return active;
}

const views = new WeakMap<ConversationView, ConversationView>();

/** A window's view as the active context; the same window gives the same object, so unchanged views stay identical. */
export function activeView(view: ConversationView): ConversationView {
  const cached = views.get(view);
  if (cached !== undefined) return cached;
  const active = {
    conversation: view.conversation,
    entries: activeEntries(view.entries),
    docs: view.docs,
  };
  views.set(view, active);
  return active;
}
