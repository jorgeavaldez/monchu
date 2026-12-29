import type { EntryDraft, EntryRecord } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it } from "vitest";
import { Monchu } from "../src/core/backend.ts";
import { ShortIds } from "../src/ui/ids.ts";
import { contextUsage } from "../src/ui/state.ts";
import { Transcript, type Loaded } from "../src/ui/transcript.ts";
import { cleanup, context, front, setup, textOf, waitFor } from "./support.ts";

afterEach(cleanup);

/** What a transcript shows: each message's text, `⟲` for a context mark, and `…` for what isn't loaded. */
const lines = (loaded: Loaded) =>
  loaded.rows.map((row) =>
    row.kind !== "entry" ? "…" : row.entry.head === undefined ? textOf(row.entry.model?.[0]) : "⟲",
  );
const notes = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, index) => `note ${from + index}`);
const note = (text: string): EntryDraft => ({
  kind: "pi.user",
  model: [{ role: "user", content: text, timestamp: 1700000000000 }],
});

/** A root's front with a way to write entries into its transcript without a model. */
async function open(directory: string, provider: Parameters<typeof Monchu.open>[1]) {
  const backend = await Monchu.open(directory, provider);
  const root = await front(backend);
  const conversation = await root.conversation();
  const append = (drafts: readonly EntryDraft[]) =>
    conversation.commit(async (tx) => {
      const done: EntryRecord[] = [];
      for (const draft of drafts) done.push(await tx.appendEntry(conversation.id, draft));
      return done;
    }, context);
  /** The view a client gets as it attaches now. */
  const attach = async () => {
    const view = await root.viewState();
    const { value } = view;
    view.dispose();
    return value;
  };
  return { backend, root, append, attach };
}

describe("what a client loads of a conversation", () => {
  it("starts with the newest entries and pages back to the start, whatever the length", async () => {
    const value = await setup();
    const { backend, root, append, attach } = await open(value.directory, value.faux.provider);
    try {
      await append(notes(0, 400).map(note));
      const view = await attach();
      expect(view.entries.length).toBe(50);
      let changes = 0;
      const transcript = new Transcript(root, undefined, view, () => changes++);
      expect(lines(transcript.loaded)).toEqual(["…", ...notes(350, 400)]);
      const [earlier] = transcript.loaded.rows;
      if (earlier === undefined || earlier.kind === "entry") throw new Error("No earlier row");
      // Two asks for the same page share it.
      await Promise.all([transcript.load(earlier), transcript.load(earlier)]);
      expect(lines(transcript.loaded)).toEqual(["…", ...notes(250, 400)]);
      await transcript.loadBackTo(0);
      expect(lines(transcript.loaded).filter((line) => line !== "")).toEqual(notes(0, 400));
      expect(changes).toBeGreaterThan(2);
    } finally {
      await backend.close();
    }
  });

  it("shows what a dropped link missed as a gap where it belongs, and fills it in order", async () => {
    const value = await setup();
    const { backend, root, append, attach } = await open(value.directory, value.faux.provider);
    try {
      const first = await append(notes(0, 60).map(note));
      const transcript = new Transcript(root, undefined, await attach(), () => {});
      await append(notes(60, 400).map(note));
      transcript.merge(await attach());
      expect(lines(transcript.loaded)).toEqual(["…", ...notes(10, 60), "…", ...notes(350, 400)]);
      const gap = transcript.loaded.rows.findLast((row) => row.kind === "gap");
      if (gap?.kind !== "gap") throw new Error("No gap");
      await transcript.load(gap);
      expect(lines(transcript.loaded)).toEqual(["…", ...notes(10, 160), "…", ...notes(350, 400)]);
      // Back to an entry the client already has: only what is missing after it loads.
      await transcript.loadBackTo(first[20]?.id ?? 0);
      expect(lines(transcript.loaded)).toEqual(["…", ...notes(10, 400)]);
    } finally {
      await backend.close();
    }
  });

  it("looks for the newest context in what a dropped link missed before anything older", async () => {
    const value = await setup();
    const { backend, root, append, attach } = await open(value.directory, value.faux.provider);
    try {
      await append(notes(0, 300).map(note));
      const transcript = new Transcript(root, undefined, await attach(), () => {});
      await root.reset(undefined);
      await waitFor(async () =>
        (await attach()).entries.some((entry) => entry.kind === "pi.reset"),
      );
      await append(notes(300, 370).map(note));
      transcript.merge(await attach());
      await transcript.loadContext();
      // The page left at note 250 on; nothing older came for it.
      expect(lines(transcript.loaded).filter((line) => line !== "")).toEqual([
        "…",
        ...notes(250, 300),
        "⟲",
        ...notes(300, 370),
      ]);
    } finally {
      await backend.close();
    }
  });

  it("starts over when its name comes to mean another conversation, whatever was still loading", async () => {
    const value = await setup();
    const { backend, root, append, attach } = await open(value.directory, value.faux.provider);
    try {
      await append(notes(0, 200).map(note));
      const transcript = new Transcript(root, undefined, await attach(), () => {});
      const [earlier] = transcript.loaded.rows;
      if (earlier === undefined || earlier.kind === "entry") throw new Error("No earlier row");
      const other = backend.root(await backend.createRoot("other"));
      await (
        await other.conversation()
      ).commit(async (tx) => {
        await tx.appendEntry((await other.conversation()).id, note("from another"));
      }, context);
      const view = await other.viewState();
      const loading = transcript.load(earlier);
      transcript.merge(view.value);
      await loading;
      view.dispose();
      expect(lines(transcript.loaded)).toEqual(["from another"]);
    } finally {
      await backend.close();
    }
  });

  it("names a loaded message by the prefix clients highlight, though older messages share it", async () => {
    const value = await setup();
    const { backend, root, append, attach } = await open(value.directory, value.faux.provider);
    try {
      await append(notes(0, 280).map(note));
      const transcript = new Transcript(root, undefined, await attach(), () => {});
      const ids = new ShortIds();
      for (const entry of transcript.loaded.entries) ids.add(entry.id);
      for (const entry of transcript.loaded.entries) {
        const { code, unique } = ids.split(entry.id);
        expect(transcript.codeOf(unique)).toBe(code);
      }
      expect(transcript.codeOf("")).toBe("");
      const [entry] = transcript.loaded.entries;
      const { pin } = await root.pinMessage(transcript.codeOf(ids.split(entry?.id ?? 0).unique));
      expect(pin.text).toBe("note 230");
    } finally {
      await backend.close();
    }
  });

  it("puts a context mark where its context starts, loads back to it, and stops once closed", async () => {
    const value = await setup();
    const { backend, root, append, attach } = await open(value.directory, value.faux.provider);
    try {
      const said = await append(notes(0, 300).map(note));
      const kept = said[200];
      if (kept === undefined) throw new Error("No entry");
      await append([
        {
          kind: "pi.compaction",
          data: { reason: "manual" },
          model: [{ role: "user", content: "summary", timestamp: 1700000000000 }],
          head: kept.id,
        },
      ]);
      const transcript = new Transcript(root, undefined, await attach(), () => {});
      // The context starts further back than what is loaded, all of which the model sees.
      expect(lines(transcript.loaded).slice(0, 3)).toEqual(["…", "⟲", "note 251"]);
      expect(contextUsage(transcript.loaded)).toMatchObject({
        context: undefined,
        compacted: true,
      });
      await transcript.loadContext();
      const shown = lines(transcript.loaded);
      expect(shown.slice(shown.indexOf("⟲") - 1, shown.indexOf("⟲") + 2)).toEqual([
        "note 199",
        "⟲",
        "note 200",
      ]);
      expect(shown[0]).toBe("…");
      transcript.close();
      await transcript.loadBackTo(0);
      expect(lines(transcript.loaded)).toEqual(shown);
    } finally {
      await backend.close();
    }
  });
});
