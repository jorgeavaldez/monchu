import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  cleanupSessionResources,
  getSupportedThinkingLevels,
  type ImageContent,
  type Models,
} from "@earendil-works/pi-ai";
import {
  configure,
  ConversationBusy,
  defineDoc,
  InboxDoc,
  LiveDoc,
  ProviderDoc,
  type Conversation,
  type ConversationId,
  type ConversationView,
  type EntryId,
  type EntryRecord,
  type Harness,
  type WithdrawnInput,
  type Observation,
  type Observer,
  type Tx,
} from "@earendil-works/pi-durable";
import { randomUUID } from "node:crypto";
import { imageLimits } from "@earendil-works/pi-durable/tools";
import type { Attachment, ImagePlace } from "../api/attachments.ts";
import type {
  HistoryPage,
  HistoryQuery,
  ModelChoice,
  ModelPick,
  QueueChange,
  RootClient,
  Watched,
} from "../api/client.ts";
import { shortId } from "../api/ids.ts";
import type { InputEvent, PluginCommandContext } from "../plugin.ts";
import {
  noticeText,
  parseWorkerNotice,
  replyText,
  type OnAbort,
  type WhenBusy,
} from "../api/notices.ts";
import { attachedInput, storeAttachment, writeUpload, type ImageInput } from "./attachments.ts";
import { GoalsDoc, GOALS_COMPACTION_FOCUS, type Goal } from "./agents/goals.ts";
import { rootRecord, RootsDoc, type RootRecord } from "./agents/root-records.ts";
import { pinMessage, type PinnedMessage } from "./pins.ts";
import { noteInput, sendHandOff } from "./agents/roots.ts";
import {
  closeNamed,
  DELETED_FROM_QUEUE,
  hasPendingDelivery,
  listWorkersWithActivity,
  messageWorker,
  startWorker,
  stopWorker,
  workerConversationId,
  WorkersDoc,
} from "./agents/workers.ts";
import { thinkingLevels, type ModelRole } from "./config.ts";
import { FRONT_INSTRUCTIONS } from "./identity.ts";
import { findItem, InboxItemsDoc, type InboxItem } from "./inbox.ts";
import { ClientNoticesDoc, setStatus } from "./plugin-shapes.ts";
import type { Extensions } from "./reload.ts";
import { placeImages, storedImage } from "./image-places.ts";
import { IMAGE_BUDGET_BYTES, imageBytes, images } from "./tools/images.ts";
import { preloadTools } from "./tools/tool-search.ts";
import { resolveDirectory } from "./workdir.ts";

const context = BACKGROUND_CONTEXT;

/** How much of a conversation's history one `history` call returns: whichever bound comes first, and always one entry. */
const HISTORY_ENTRIES = 100;
const HISTORY_BYTES = 1024 * 1024;

/** A client's entry id: Durable's ids are positive integers, branded only in types. */
function isEntryId(value: number): value is EntryId {
  return Number.isSafeInteger(value) && value > 0;
}

/**
 * Which of a root's model fields were picked for this conversation only. Startup and reload apply `config.front`
 * to the other fields; saving a field as the default clears its pick.
 */
const FrontPicks = defineDoc<{ model: boolean; thinkingLevel: boolean }>({
  kind: "monchu.front-picks",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ model: false, thinkingLevel: false }),
  checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 31,
});

/**
 * When the user last opened each goal, as that goal's `updatedAt`, by goal ID. Goals that existed when it was first
 * read count as seen, so only later changes are news.
 */
const GoalsSeen = defineDoc<{ seeded: boolean; seen: Record<string, number> }>({
  kind: "monchu.goals-seen",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ seeded: false, seen: {} }),
  checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 31,
});

/** A root's front agent: the root extensions and front instructions, then the front role. Inside any commit. */
export async function prepareFront(
  tx: Tx,
  id: ConversationId,
  extensions: Extensions,
): Promise<void> {
  await configure(tx, id, {
    // Goals, memory and roots are not in the host default. Workers get them too: a new worker copies this agent.
    extensions: { add: extensions.root },
    instructions: FRONT_INSTRUCTIONS,
  });
  await applyFrontRole(tx, id, extensions.config.front, extensions.preload);
}

/** Whether this store's queues went through `keepQueuedNotices`. */
export const NoticesKept = defineDoc<{ done: boolean }>({
  kind: "monchu.notices-kept",
  version: 1,
  scope: "session",
  initial: () => ({ done: false }),
  checkpointWhen: () => true,
});

/**
 * Upgrade code, run once per store: an input queued by a release before `onAbort: "keep"` stays through a stop when it
 * isn't the user's own. Its request id tells, never its text, which the user may have pasted: the user's clients send a
 * bare UUID, everyone else names what sent it (`worker-report:12`). Delete it once every device is updated.
 */
export async function keepQueuedNotices(tx: Tx, roots: readonly ConversationId[]): Promise<void> {
  const kept = await tx.doc(NoticesKept);
  if (kept.done) return;
  kept.done = true;
  for (const id of roots)
    for (const item of (await tx.doc(InboxDoc, id)).items)
      if (
        item.mode !== "write" &&
        (await tx.submission(item.id))?.requestId?.includes(":") === true
      )
        item.onAbort = "keep";
}

/**
 * Keep the user's own queued messages in the order they were sent, ahead of the follow-ups others queued (reports,
 * updates, job results), so the next turn is theirs however much waits.
 */
async function userFirst(tx: Tx, conversation: ConversationId): Promise<void> {
  const { items } = await tx.doc(InboxDoc, conversation);
  const own = (item: (typeof items)[number]) => item.mode !== "write" && item.onAbort !== "keep";
  for (const [from, item] of items.entries()) {
    if (!own(item)) continue;
    const to = items.findIndex((each) =>
      own(each) ? each.id > item.id : each.mode === "followUp",
    );
    if (to !== -1 && to < from) items.splice(to, 0, ...items.splice(from, 1));
  }
}

/** Apply the configured front role from the next request, keeping the fields picked for this root only. */
export async function applyFrontRole(
  tx: Tx,
  id: ConversationId,
  role: ModelRole,
  preload: readonly string[],
): Promise<void> {
  const picks = await tx.doc(FrontPicks, id);
  await configure(tx, id, {
    ...(picks.model ? {} : { model: { provider: role.provider, modelId: role.modelId } }),
    ...(picks.thinkingLevel ? {} : { thinkingLevel: role.thinkingLevel }),
  });
  await preloadTools(tx, id, preload);
}

/**
 * Bring a root and every worker under it up to the current build's preloaded tools on the Claude Code bridge, so one
 * added reaches existing conversations once, at a reload or start, instead of mid-run.
 */
export async function preloadAll(
  harness: Harness,
  rootId: ConversationId,
  preload: readonly string[],
): Promise<void> {
  const ids: ConversationId[] = [];
  for (const pending = [rootId]; pending.length;) {
    const id = pending.pop();
    if (id === undefined) break;
    ids.push(id);
    for (const worker of (await harness.snapshot(WorkersDoc, id, context))?.workers ?? [])
      pending.push(worker.conversationId);
  }
  await harness.commit(async (tx) => {
    for (const id of ids) await preloadTools(tx, id, preload);
  }, context);
}

/** What a root's front needs from the core that owns it. */
export type FrontHost = {
  readonly home: string;
  readonly harness: Harness;
  readonly models: Models;
  readonly extensions: Extensions;
  /** Refuses a pick naming an unknown model or level, or once the core is closing. */
  checkPick(pick: ModelPick): void;
  saveDefault(role: "front" | "worker", pick: ModelPick): Promise<void>;
  /** Counts a client view of a root while it stays attached; the returned function releases it. */
  show(id: ConversationId): () => void;
  /** A non-fatal failure, shown in every client and logged. */
  report(message: string): void;
  /** Another root's record, by any unique prefix of its id. */
  findRoot(prefix: string): Promise<RootRecord>;
};

/**
 * A withdrawn input's text: what the editor gets back. A message with attachments comes back as its text and their
 * note: sent again, it still names them.
 */
function inputText({ content }: WithdrawnInput): string {
  return typeof content === "string"
    ? content
    : content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n\n");
}

/** One root's front and crew, in process: the core's `RootClient`. */
export class Front implements RootClient {
  readonly id: string;
  private readonly host: FrontHost;
  private loaded: Promise<Conversation> | undefined;

  constructor(host: FrontHost, id: string) {
    this.host = host;
    this.id = id;
  }

  /** The root's conversation; rejects for an id that names no root. */
  conversation(): Promise<Conversation> {
    this.loaded ??= (async () => {
      const roots = await this.host.harness.snapshot(RootsDoc, context);
      const record = roots?.roots.find((root) => shortId(root.id) === this.id);
      if (record === undefined) throw new Error(`No root ${this.id}`);
      const conversation = await this.host.harness.conversation(record.id, context);
      if (conversation === undefined) throw new Error(`Root ${this.id}'s conversation is missing`);
      return conversation;
    })();
    // A failed lookup is not remembered: the root may be created after.
    this.loaded.catch(() => {
      this.loaded = undefined;
    });
    return this.loaded;
  }

  private async target(workerName: string | undefined): Promise<Conversation> {
    const front = await this.conversation();
    if (workerName === undefined) return front;
    const conversation = await this.host.harness.conversation(
      await workerConversationId(this.host.harness, front.id, workerName, context),
      context,
    );
    if (conversation === undefined) throw new Error("Worker conversation is missing");
    return conversation;
  }

  /** Read-only committed conversation state; showing it marks this root seen while it stays attached. */
  async viewState(workerName?: string): Promise<Watched<ConversationView>> {
    const conversation = await this.target(workerName);
    const watch = await conversation.watch(context);
    // Showing it marks this root seen until it is disposed.
    const release = this.host.show((await this.conversation()).id);
    const listeners = new Set<(value: ConversationView) => void>();
    let disposed = false;
    watch.start(async (call) => {
      if (call.kind === "value") for (const listener of listeners) listener(call.value);
    });
    return {
      get value() {
        return watch.value;
      },
      subscribe(listener) {
        listeners.add(listener);
        queueMicrotask(() => {
          if (listeners.has(listener)) listener(watch.value);
        });
        return () => listeners.delete(listener);
      },
      dispose() {
        listeners.clear();
        if (!disposed) release();
        disposed = true;
        void watch.stop();
      },
    };
  }

  async history(
    query: HistoryQuery,
    workerName?: string,
    placedImages = false,
  ): Promise<HistoryPage> {
    const conversation = await this.target(workerName);
    const { minEntryId: from, maxEntryId: to, order = "descending" } = query;
    if (to !== undefined && !isEntryId(to)) return { entries: [], more: false };
    const scan = {
      order,
      ...(from !== undefined && isEntryId(from) ? { minEntryId: from } : {}),
      ...(to === undefined ? {} : { maxEntryId: to }),
    };
    const entries: EntryRecord[] = [];
    let bytes = 0;
    let cursor: Parameters<Conversation["entries"]>[2];
    for (;;) {
      const page = await conversation.entries(scan, HISTORY_ENTRIES, cursor, context);
      for (const [index, stored] of page.items.entries()) {
        // The system prompt each context starts with shows nowhere, and is most of a long history's bytes.
        if (stored.kind === "pi.system") continue;
        const entry = placedImages ? placeImages(stored) : stored;
        const size = JSON.stringify(entry).length;
        if (entries.length > 0 && bytes + size > HISTORY_BYTES) return { entries, more: true };
        entries.push(entry);
        bytes += size;
        if (entries.length >= HISTORY_ENTRIES)
          return {
            entries,
            more: index < page.items.length - 1 || page.next !== undefined,
          };
      }
      if (page.next === undefined) return { entries, more: false };
      cursor = page.next;
    }
  }

  async image(place: ImagePlace, thumbnail: boolean, workerName?: string): Promise<ImageContent> {
    const { entry: id, index } = place;
    if (!isEntryId(id)) throw new Error("No such image");
    const conversation = await this.target(workerName);
    const found = await conversation.entries(
      { minEntryId: id, maxEntryId: id },
      1,
      undefined,
      context,
    );
    return storedImage(this.host.home, found.items[0], index, thumbnail);
  }

  /**
   * Attaches `observer` to the view of the front, or of one of its workers, for remote clients: Durable's window with
   * the operations of each commit. Showing it marks this root seen until it is detached.
   */
  async observeView(
    workerName: string | undefined,
    observer: Observer<ConversationView>,
    context: Context,
  ): Promise<Observation<ConversationView>> {
    const conversation = await this.target(workerName);
    const observation = await this.host.harness.observeConversation(
      conversation.id,
      observer,
      context,
    );
    const release = this.host.show((await this.conversation()).id);
    let detached = false;
    return {
      value: observation.value,
      detach: () => {
        if (!detached) release();
        detached = true;
        observation.detach();
      },
    };
  }

  /**
   * Resolves on durable admission, never on the model answer. Retry with the same request ID. `whenBusy` decides
   * whether a message reaching a busy front steers its run or waits for it to finish, `onAbort` whether `abort` takes it
   * back. What `abort` takes back is the user's own: it goes ahead of the follow-ups others queued.
   */
  async submit(
    message: string,
    requestId: string,
    whenBusy: WhenBusy,
    attachments: readonly Attachment[] = [],
    onAbort: OnAbort = "withdraw",
  ): Promise<void> {
    if ((!message.trim() && attachments.length === 0) || !requestId.trim())
      throw new Error("Message and request ID are required");
    const front = await this.conversation();
    await front.commit(
      (tx) => noteInput(tx, front.id, message || attachments.map(({ name }) => name).join(", ")),
      context,
    );
    // Plugins see the text first, with the front's context as it was before it; one may change or take it.
    let messages: ReturnType<InputEvent["messages"]> | undefined;
    const seen = await this.host.extensions.plugin.front.input(
      {
        text: message,
        source: "interactive",
        streamingBehavior: whenBusy,
        messages: () => (messages ??= front.context(context).then((view) => view.messages)),
      },
      front.id,
    );
    if (seen.text === undefined) return;
    const input = await attachedInput(
      this.host.home,
      seen.text,
      attachments,
      attachments.length ? await this.imageInput(front) : undefined,
    );
    const submission = await front.commit(async (tx) => {
      const id = await front.admit(tx, {
        type: "input",
        content: input.content,
        requestId,
        whenBusy,
        onAbort,
      });
      await userFirst(tx, front.id);
      return id;
    }, context);
    // Each in its own commit: one plugin's failure, which it reports, never undoes another's.
    for (const run of seen.admitted)
      await front.commit((tx) => run(tx, submission), context).catch(() => {});
  }

  /** How the front's model takes images: its limits, and the image bytes its context holds now. */
  private async imageInput(front: Conversation): Promise<ImageInput> {
    const ref = (await front.agent(context)).model;
    const model =
      ref === undefined ? undefined : this.host.models.getModel(ref.provider, ref.modelId);
    return {
      processor: images,
      limits: imageLimits(model),
      budget: IMAGE_BUDGET_BYTES,
      held: async () => imageBytes((await front.context(context)).messages),
    };
  }

  attach(name: string, data: Uint8Array): Promise<Attachment> {
    return storeAttachment(this.host.home, name, data);
  }

  /** One chunk of a remote client's upload. */
  upload(chunk: Parameters<typeof writeUpload>[1]): Promise<Attachment | null> {
    return writeUpload(this.host.home, chunk);
  }

  /** Lines plugins show this root's clients once each, newest last. Returns a stop function. */
  async watchNotices(
    listener: (items: readonly { id: number; text: string }[]) => void,
  ): Promise<() => void> {
    const front = await this.conversation();
    // Observation needs a stored document; reading it in a commit creates it on a fresh home.
    await front.commit(async (tx) => {
      await tx.doc(ClientNoticesDoc, front.id);
    }, context);
    const state = await this.host.harness.watchDoc(ClientNoticesDoc, front.id, context);
    if (state === undefined) throw new Error("Client notices document is missing");
    // A watch hears only changes: the items as they are come first.
    listener(state.value.items);
    state.start(async (call) => {
      if (call.kind === "value") listener(call.value.items);
    });
    return () => void state.stop();
  }

  /** The root's inbox: its front's messages with their labels, newest last, now and as they change. */
  async watchInbox(listener: (items: readonly InboxItem[]) => void): Promise<() => void> {
    const front = await this.conversation();
    await front.commit(async (tx) => {
      await tx.doc(InboxItemsDoc, front.id);
    }, context);
    const state = await this.host.harness.watchDoc(InboxItemsDoc, front.id, context);
    if (state === undefined) throw new Error("Inbox document is missing");
    // A watch hears only changes: the items as they are come first.
    listener(state.value.items);
    state.start(async (call) => {
      if (call.kind === "value") listener(call.value.items);
    });
    return () => void state.stop();
  }

  /**
   * `/reply`: the user's reply to one of the front's messages, named by a unique prefix of its id, goes to the front
   * as a message that quotes it, so it stands on its own whatever came between. Any message takes a reply; an ask is
   * marked answered, and a second reply says it corrects the first. Attachments and `onAbort` go along as `submit`
   * takes them.
   */
  async reply(
    id: string,
    text: string,
    requestId: string,
    whenBusy: WhenBusy,
    attachments: readonly Attachment[] = [],
    onAbort: OnAbort = "withdraw",
  ): Promise<void> {
    if (!text.trim()) throw new Error("Usage: /reply <id> <text>");
    const front = await this.conversation();
    const item = findItem(
      (await this.host.harness.snapshot(InboxItemsDoc, front.id, context))?.items ?? [],
      id,
    );
    const code = shortId(item.entry);
    await this.submit(
      replyText({
        id: code,
        about: [item.kind ?? "message", ...(item.goal ? [`goal ${item.goal}`] : [])].join(", "),
        headline: item.headline,
        again: item.answer !== undefined,
        text: text.trim(),
      }),
      requestId,
      whenBusy,
      attachments,
      onAbort,
    );
    await front.commit(async (tx) => {
      const stored = (await tx.doc(InboxItemsDoc, front.id)).items.find(
        (each) => each.entry === item.entry,
      );
      if (stored === undefined) return;
      stored.answer = text.trim().slice(0, 200);
      if (stored.kind === "ask") stored.state = "answered";
    }, context);
  }

  /** `/pin`: a copy of a message of the conversation shown, by a unique prefix of its id, in the pinned messages. */
  async pinMessage(
    id: string,
    workerName?: string,
  ): Promise<{ pin: PinnedMessage; existed: boolean }> {
    const front = await this.conversation();
    const shown = await this.target(workerName);
    return shown.commit(
      async (tx) =>
        pinMessage(
          tx,
          {
            conversation: shown.id,
            root: front.id,
            rootLabel: rootRecord(await tx.doc(RootsDoc), front.id)?.label ?? "",
            ...(workerName === undefined ? {} : { worker: workerName }),
          },
          id,
        ),
      context,
    );
  }

  /** Plugins' status lines on this root, for a client opening it. */
  async statusLines(): Promise<string[]> {
    const state = await this.host.harness.snapshot(
      ClientNoticesDoc,
      (await this.conversation()).id,
      context,
    );
    return Object.values(state?.status ?? {});
  }

  /**
   * Runs a plugin's slash command for the shown conversation; what it sends to `ctx.ui.notify` is the answer. `caller`
   * is who asked: a remote service token is `service`.
   */
  async command(
    name: string,
    text: string,
    workerName?: string,
    caller: "person" | "service" = "person",
  ): Promise<string> {
    const command = this.host.extensions.commands.find((entry) => entry.name === name);
    if (command === undefined) throw new Error("Unknown command. /help lists commands.");
    const front = await this.conversation();
    const shown = await this.target(workerName);
    const lines: string[] = [];
    const ctx: PluginCommandContext = {
      root: front.id,
      conversationId: shown.id,
      caller,
      ui: {
        notify: (message) => lines.push(String(message)),
        setStatus: (key, value) =>
          void this.host.harness
            .commit(
              (tx) =>
                setStatus(
                  tx,
                  front.id,
                  String(key),
                  value === undefined ? undefined : String(value),
                ),
              context,
            )
            .catch((error: unknown) =>
              lines.push(
                `/${name}: status not saved: ${error instanceof Error ? error.message : String(error)}`,
              ),
            ),
      },
      commit: (work) => this.host.harness.commit(work, context),
    };
    try {
      await command.handler(text, ctx);
    } catch (error) {
      throw new Error(
        `/${name} (plugin ${command.plugin}) failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    return lines.join("\n") || `/${name} · done`;
  }

  /**
   * `/new`: a fresh model context, optionally carrying a handoff note. Storage keeps every entry, and the crew, goals,
   * jobs and picks stay. A label taken from the first message goes, so the next message names the root again.
   */
  async reset(handoff: string | undefined): Promise<void> {
    const front = await this.conversation();
    await front.commit(async (tx) => {
      const root = rootRecord(await tx.doc(RootsDoc), front.id);
      if (root !== undefined && !root.named) root.label = "";
    }, context);
    await front.reset(handoff?.trim() || undefined, context);
    const provider = await this.host.harness.snapshot(ProviderDoc, front.id, context);
    if (provider !== undefined) cleanupSessionResources(provider.sessionId);
  }

  /** Summarize older context now, keeping goal ids and open commitments; the conversation keeps working meanwhile. */
  async compact(instructions: string | undefined): Promise<void> {
    const focus = instructions?.trim();
    await (
      await this.conversation()
    ).compact(focus ? `${GOALS_COMPACTION_FOCUS} ${focus}` : GOALS_COMPACTION_FOCUS, context);
  }

  /**
   * The root's goals in stored order, including recently closed ones, each with whether it changed since the user last
   * opened it with `seeGoal`.
   */
  async goals(): Promise<readonly (Goal & { changed: boolean })[]> {
    const front = await this.conversation();
    const goals = (await this.host.harness.snapshot(GoalsDoc, front.id, context))?.goals ?? [];
    const seen = await front.commit(async (tx) => {
      const doc = await tx.doc(GoalsSeen, front.id);
      if (!doc.seeded) {
        doc.seeded = true;
        for (const goal of goals) doc.seen[goal.id] = goal.updatedAt;
      }
      return { ...doc.seen };
    }, context);
    return goals.map((goal) => ({ ...goal, changed: goal.updatedAt > (seen[goal.id] ?? 0) }));
  }

  /** Records that the user opened a goal as of its `updatedAt`. */
  async seeGoal(id: string, updatedAt: number): Promise<void> {
    const front = await this.conversation();
    await front.commit(async (tx) => {
      const doc = await tx.doc(GoalsSeen, front.id);
      doc.seen[id] = Math.max(doc.seen[id] ?? 0, updatedAt);
    }, context);
  }

  /** Starts a worker of this root in the front's directory, on the worker role. Not a client call: tests use it. */
  async startWorker(name: string, message: string, requestId: string): Promise<void> {
    if (!name.trim() || !message.trim() || !requestId.trim())
      throw new Error("Worker name, message, and request ID are required");
    const front = await this.conversation();
    const cwd = (await front.agent(context)).cwd ?? this.host.home;
    const { config, preload } = this.host.extensions;
    await front.commit(
      (tx) => startWorker(tx, front.id, name, message, cwd, requestId, config.worker, preload),
      context,
    );
    this.host.harness.resume();
  }

  /** Steers a busy worker's run, or with `followUp` waits for it to finish. */
  async messageWorker(
    name: string,
    message: string,
    requestId: string,
    whenBusy: WhenBusy,
    attachments: readonly Attachment[] = [],
  ): Promise<void> {
    if ((!message.trim() && attachments.length === 0) || !requestId.trim())
      throw new Error("Message and request ID are required");
    const front = await this.conversation();
    const { text } = await attachedInput(this.host.home, message, attachments, undefined);
    await front.commit(
      (tx) => messageWorker(tx, front.id, name, text, requestId, whenBusy),
      context,
    );
    this.host.harness.resume();
  }

  async workers() {
    return listWorkersWithActivity(this.host.harness, (await this.conversation()).id, context);
  }

  /** Moves an idle worker, with its jobs, to another root; that root's front is told. */
  async handOff(workerName: string, toRoot: string): Promise<void> {
    const front = await this.conversation();
    const roots = await this.host.harness.snapshot(RootsDoc, context);
    const from = roots === undefined ? undefined : rootRecord(roots, front.id);
    if (from === undefined) throw new Error(`No root ${this.id}`);
    const to = await this.host.findRoot(toRoot);
    await sendHandOff(
      this.host.harness,
      from,
      to,
      workerName,
      `root-handoff:user:${randomUUID()}`,
      context,
    );
  }

  /**
   * Change a still-queued input of the front, or of the named worker, in place, keeping its place in the queue. A
   * worker notice keeps its label: new text replaces only its body. A deleted input settles unanswered, so a worker
   * report is dropped and a message to a worker reports a failure to its parent. Returns false once the input left
   * the queue.
   */
  async editQueued(
    workerName: string | undefined,
    id: number,
    change: QueueChange,
  ): Promise<boolean> {
    const front = await this.conversation();
    const conversation = await this.target(workerName);
    // Plugins follow only the front's queue. An edit hands them the front's context, read first: the commit can't.
    const events = workerName === undefined ? this.host.extensions.plugin.front : undefined;
    const messages =
      events?.changes === true && change.kind === "text"
        ? (await front.context(context)).messages
        : [];
    return conversation.commit(async (tx) => {
      const inbox = await tx.doc(InboxDoc, conversation.id);
      const index = inbox.items.findIndex((item) => item.id === id);
      const item = inbox.items[index];
      if (item === undefined || item.mode === "write") return false;
      if (change.kind === "mode") {
        item.mode = change.mode;
        await userFirst(tx, conversation.id);
      } else if (change.kind === "delete") {
        tx.settleSubmission(item.id, { status: "unanswered", reason: DELETED_FROM_QUEUE });
        inbox.items.splice(index, 1);
        await events?.change({ submission: item.id, text: undefined, messages: [] }, tx, front.id);
      } else {
        if (!change.text.trim()) throw new Error("A queued message needs text");
        if (typeof item.content !== "string") throw new Error("Only text messages can be edited");
        const notice = parseWorkerNotice(item.content);
        item.content =
          notice === undefined ? change.text : noticeText({ ...notice, text: change.text });
        await events?.change({ submission: item.id, text: change.text, messages }, tx, front.id);
      }
      return true;
    }, context);
  }

  async stopWorker(name: string): Promise<void> {
    await stopWorker(this.host.harness, (await this.conversation()).id, name, context);
  }

  /** Retire an idle worker, as `close_workers` does; refused while it or a sub-worker works. */
  async closeWorker(name: string): Promise<void> {
    await closeNamed(this.host.harness, (await this.conversation()).id, name, context);
  }

  /**
   * Stop the front only. Returns the user's own queued messages, oldest first, withdrawn so the caller can put them
   * back in the editor. What anyone else queued stays (agents, Monchu, a client that sent "keep"), and starts the
   * front's next turn. Withdrawn messages come back whatever fails after: nothing else holds them any more.
   */
  async abort(): Promise<string[]> {
    const front = await this.conversation();
    const { withdrawn } = await front.abort(context);
    // Who sent an input is what `onAbort` said, never how its text reads: the user may paste a notice into a message.
    const mine = withdrawn.filter((item) => item.conversationId === front.id);
    try {
      // The front never gets them, so plugins that follow it drop them too.
      if (mine.length > 0)
        await front.commit(async (tx) => {
          for (const { id } of mine)
            await this.host.extensions.plugin.front.change(
              { submission: id, text: undefined, messages: [] },
              tx,
              front.id,
            );
        }, context);
      const provider = await this.host.harness.snapshot(ProviderDoc, front.id, context);
      if (provider !== undefined) cleanupSessionResources(provider.sessionId);
      await this.continueQueued();
    } catch (error) {
      this.host.report(
        `The front stopped, but its next turn may not start: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return mine.map(inputText);
  }

  /** Start the front's next turn with what is queued while it is idle: a stop, or a crash after one, left it there. */
  async continueQueued(): Promise<void> {
    const front = await this.conversation();
    const inbox = await this.host.harness.snapshot(InboxDoc, front.id, context);
    if (!inbox?.items.some((item) => item.mode !== "write")) return;
    await front.submit({ type: "continue" }, context).catch((error: unknown) => {
      // A run takes them already.
      if (!(error instanceof ConversationBusy)) throw error;
    });
  }

  /** The model and thinking level of the front or a worker, its role's default, and the chat models with credentials. */
  async modelChoice(workerName?: string): Promise<ModelChoice> {
    const agent = await (await this.target(workerName)).agent(context);
    const { models, extensions } = this.host;
    const model =
      agent.model === undefined
        ? undefined
        : models.getModel(agent.model.provider, agent.model.modelId);
    return {
      model,
      thinkingLevel: agent.thinkingLevel,
      thinkingLevels: model === undefined ? thinkingLevels : getSupportedThinkingLevels(model),
      defaults: workerName === undefined ? extensions.config.front : extensions.config.worker,
      models: await models.getAvailable(),
    };
  }

  /**
   * Change the front's or a worker's model or thinking level from its next request. `saveDefault` also writes it to
   * that role's default in `config.json`: `front` for a root, `worker` for workers. Existing workers keep theirs.
   */
  async pickModel(pick: ModelPick, saveDefault: boolean, workerName?: string): Promise<void> {
    this.host.checkPick(pick);
    const conversation = await this.target(workerName);
    if (saveDefault)
      await this.host.saveDefault(workerName === undefined ? "front" : "worker", pick);
    await conversation.commit(async (tx) => {
      if (workerName === undefined)
        (await tx.doc(FrontPicks, conversation.id))["model" in pick ? "model" : "thinkingLevel"] =
          !saveDefault;
      await configure(tx, conversation.id, pick);
      await preloadTools(tx, conversation.id, this.host.extensions.preload);
    }, context);
  }

  async changeDirectory(path: string, workerName?: string): Promise<string> {
    const front = await this.conversation();
    const conversation = await this.target(workerName);
    const agent = await conversation.agent(context);
    const cwd = await resolveDirectory(path, agent.cwd ?? this.host.home);
    await conversation.commit(async (tx) => {
      const live = await tx.doc(LiveDoc, conversation.id);
      if (live.run !== undefined)
        throw new Error(
          "Directory changes require an idle conversation; stop or finish the current run first",
        );
      if (workerName !== undefined && (await hasPendingDelivery(tx, front.id, workerName)))
        throw new Error("Directory changes require an idle worker with no pending deliveries");
      await configure(tx, conversation.id, { cwd });
    }, context);
    return cwd;
  }
}
