/**
 * What a client holds of one conversation: Durable's transcript, which keeps every entry a view brought or a page
 * loaded, with a marker for what is older and a gap for what a dropped link missed. Shared by every client, so each
 * pages the same way and shows its rows in the same order.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  ConversationTranscript,
  type ConversationView,
  type EntryRecord,
  type TranscriptItem,
} from "@earendil-works/pi-durable";
import type { RootClient } from "../api/client.ts";
import { shortId } from "../api/ids.ts";
import { addressable } from "../api/messages.ts";

/** Entries the client lacks: older ones (`earlier`, always the first row), or some a dropped link missed (`gap`). */
export type Missing = Exclude<TranscriptItem, { kind: "entry" }>;

/** A conversation's view with everything loaded of it: its rows as a transcript shows them, and their entries alone. */
export type Loaded = ConversationView & { readonly rows: readonly TranscriptItem[] };

/** The newest context marker (a compaction's summary, `/new`) among entries. */
export function contextMarker(entries: readonly EntryRecord[]): EntryRecord | undefined {
  let newest: EntryRecord | undefined;
  for (const entry of entries)
    if (entry.head !== undefined && entry.id > (newest?.id ?? 0)) newest = entry;
  return newest;
}

/**
 * Where a row goes: by its id, but a context marker just above the first entry its context kept, so it divides what
 * the model still sees from what it no longer does.
 */
function place(row: TranscriptItem): number {
  if (row.kind === "earlier") return -Infinity;
  if (row.kind === "gap") return row.after + 0.25;
  return row.entry.head === undefined ? row.entry.id : row.entry.head - 0.5;
}

export class Transcript {
  readonly #start: () => ConversationTranscript;
  #held: ConversationTranscript;
  readonly #changed: () => void;
  #open = true;
  #view: ConversationView;
  #items: readonly TranscriptItem[] = [];
  #loaded: Loaded;

  /** A conversation of `root`, its front or `worker`, from its first view; `changed` hears each page that loads. */
  constructor(
    root: Pick<RootClient, "history">,
    worker: string | undefined,
    view: ConversationView,
    changed: () => void,
  ) {
    this.#start = () =>
      new ConversationTranscript(async (query) => {
        const { entries, more } = await root.history(query, worker);
        // Durable's transcript only asks whether there is a next page: it continues by id, never by the cursor.
        return { items: entries, ...(more ? { next: {} } : {}) };
      });
    this.#held = this.#start();
    this.#changed = changed;
    this.#view = view;
    this.#loaded = { ...view, rows: [] };
    this.merge(view);
  }

  get loaded(): Loaded {
    return this.#loaded;
  }

  /**
   * Takes a new value of the conversation's view. A worker's name can come to mean another conversation, such as a new
   * worker's after the old one moved to another root while the link was down: then nothing held belongs any more.
   */
  merge(view: ConversationView): Loaded {
    if (view.conversation.id !== this.#view.conversation.id) this.#held = this.#start();
    this.#view = view;
    const { items, conversation, docs } = this.#held.merge(view);
    let { rows, entries } = this.#loaded;
    if (items !== this.#items) {
      this.#items = items;
      rows = items.toSorted((x, y) => place(x) - place(y));
      entries = rows.flatMap((row) => (row.kind === "entry" ? [row.entry] : []));
    } else if (docs === this.#loaded.docs && conversation === this.#loaded.conversation)
      return this.#loaded;
    this.#loaded = { conversation, docs, rows, entries };
    return this.#loaded;
  }

  /** Loads one page of what `row` stands for; a second ask while it is on its way shares it. */
  async load(row: Missing): Promise<void> {
    if (await this.#take(row)) this.#changed();
  }

  /** Loads a page without telling; false when what was held went meanwhile. */
  async #take(row: Missing): Promise<boolean> {
    const held = this.#held;
    await (row.kind === "earlier"
      ? held.loadEarlier(BACKGROUND_CONTEXT)
      : held.fillGap(row, BACKGROUND_CONTEXT));
    if (!this.#open || held !== this.#held) return false;
    // The newest view again: one may have come since the page did.
    this.merge(this.#view);
    return true;
  }

  /**
   * The whole short id of the one loaded message a prefix names, as clients highlight prefixes among what is loaded;
   * the prefix itself otherwise, for the core to look further.
   */
  codeOf(prefix: string): string {
    const typed = prefix.trim().replace(/^#/, "").toLowerCase();
    const codes = this.#loaded.entries.filter(addressable).map((entry) => shortId(entry.id));
    const [code, another] = codes.filter((each) => each.startsWith(typed));
    return code === undefined || another !== undefined ? prefix : code;
  }

  /** Loads everything from entry `id` on: what is missing after it, then older pages back to it. */
  async loadBackTo(id: number): Promise<void> {
    for (;;) {
      const next = this.#before(id);
      if (next === undefined || !(await this.#take(next))) return;
      this.#changed();
    }
  }

  /** Loads back to where the context the model sees starts, and shows it all at once. */
  async loadContext(): Promise<void> {
    let loaded = false;
    try {
      for (;;) {
        const mark = contextMarker(this.#loaded.entries);
        const gap = this.#items.findLast((row) => row.kind === "gap");
        // A newer mark may sit in what is missing, so that comes before anything older.
        const next =
          mark?.head !== undefined && (gap === undefined || gap.upTo <= mark.id)
            ? this.#before(mark.head)
            : (gap ?? this.#before(0));
        if (next === undefined || !(await this.#take(next))) return;
        loaded = true;
      }
    } finally {
      if (loaded && this.#open) this.#changed();
    }
  }

  /** What to load next to have everything from entry `id` on. */
  #before(id: number): Missing | undefined {
    const gap = this.#items.find((row) => row.kind === "gap" && row.upTo > id);
    if (gap !== undefined && gap.kind !== "entry") return gap;
    const [first, oldest] = this.#items;
    if (first?.kind !== "earlier") return undefined;
    return oldest?.kind === "entry" && oldest.entry.id <= id ? undefined : first;
  }

  /** Nothing loads any more. */
  close(): void {
    this.#open = false;
  }
}
