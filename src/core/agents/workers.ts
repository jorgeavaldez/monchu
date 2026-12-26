import {
  cleanupSessionResources,
  getSupportedThinkingLevels,
  type Models,
} from "@earendil-works/pi-ai";
import { StringEnum } from "../string-enum.ts";
import {
  AgentDoc,
  AssistantEntry,
  configure,
  defineDoc,
  defineExtension,
  defineTask,
  defineTool,
  InboxDoc,
  LiveDoc,
  ProviderDoc,
  ResetEntry,
  SubmissionSettled,
  UserEntry,
  type ConversationId,
  type EntryId,
  type Harness,
  type SettledSubmissionRecord,
  type SubmissionId,
  type TaskId,
  type TaskRuntime,
  type ToolExecutionApi,
  type Tx,
} from "@earendil-works/pi-durable";
import { noticeText, systemNoticeText, type WhenBusy } from "../../api/notices.ts";
import { thinkingLevels, type ModelRole, type WorkerProfile } from "../config.ts";
import { isWorker, JobsDoc, targetsOf, type Job, type JobWorker } from "../job-records.ts";
import { preloadTools } from "../tools/tool-search.ts";
import { resolveDirectory } from "../workdir.ts";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { Type } from "typebox";

type WorkerRecords = {
  workers: {
    name: string;
    conversationId: ConversationId;
    reported: EntryId[];
    /** The start of the first brief, which tells the routing helper what the worker is about. */
    brief?: string;
    /** Retired from the active roster; the conversation stays and `reopenWorker` resumes it. Absent means open. */
    closed?: true;
  }[];
  deliveries: {
    requestId: string;
    name: string;
    taskId: TaskId;
    /** The worker input it waits on when not `worker-message:<taskId>`; see `DeliveryInput.awaits`. */
    awaits?: string;
  }[];
};

const RECENT_HISTORY = 200;

export const WorkersDoc = defineDoc<WorkerRecords & { started: number }>({
  kind: "monchu.workers",
  version: 2,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ workers: [], deliveries: [], started: 0 }),
  // At most 31 replay deltas.
  checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 31,
});

/**
 * The parents of workers handed from one root to another, by worker conversation ID. Durable's owner edge is immutable,
 * so it stays the parent of every worker never handed off.
 */
const HandoffsDoc = defineDoc<{ parents: Record<string, ConversationId> }>({
  kind: "monchu.handoffs",
  version: 1,
  scope: "session",
  initial: () => ({ parents: {} }),
  checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 31,
});

/** The conversation a worker reports to: its owner, or the root it was handed to. `undefined` for a root. */
export async function parentOf(tx: Tx, id: ConversationId): Promise<ConversationId | undefined> {
  return (
    (await tx.doc(HandoffsDoc)).parents[String(id)] ??
    (await tx.conversation(id))?.owner?.conversationId
  );
}

/** The root a conversation belongs to, through its parents: itself for a root. */
export async function rootOf(tx: Tx, id: ConversationId): Promise<ConversationId> {
  let root = id;
  for (let parent = await parentOf(tx, root); parent !== undefined;) {
    root = parent;
    parent = await parentOf(tx, root);
  }
  return root;
}

/**
 * Moves an idle worker's record from one parent to another, so its later reports, updates and user messages go there.
 * Refused while it runs, has queued or pending work or busy sub-workers, or when the name is taken there.
 */
export async function moveWorker(
  tx: Tx,
  fromId: ConversationId,
  name: string,
  toId: ConversationId,
): Promise<{ conversationId: ConversationId; brief: string | undefined }> {
  const from = await tx.doc(WorkersDoc, fromId);
  const worker = named(from.workers, name);
  const to = await tx.doc(WorkersDoc, toId);
  if (to.workers.some((item) => item.name === name))
    throw new Error(`The other root already has a worker named ${name}`);
  if (await busyTree(tx, from, worker))
    throw new Error(`${name} is busy; let it finish or stop it before handing it off`);
  from.workers.splice(from.workers.indexOf(worker), 1);
  to.workers.push({ ...worker, reported: [...worker.reported] });
  (await tx.doc(HandoffsDoc)).parents[String(worker.conversationId)] = toId;
  return { conversationId: worker.conversationId, brief: worker.brief };
}

/** Whether a worker or any sub-worker below it runs, has queued input, or has a pending delivery. */
async function busyTree(
  tx: Tx,
  state: WorkerRecords,
  worker: WorkerRecords["workers"][number],
): Promise<boolean> {
  const live = await tx.doc(LiveDoc, worker.conversationId);
  const inbox = await tx.doc(InboxDoc, worker.conversationId);
  if (live.run !== undefined || inbox.items.length > 0) return true;
  // Moving a worker whose report is still posting would orphan that delivery's records in the old parent.
  if (await pendingDelivery(state, worker.name, (id) => tx.task(id), true)) return true;
  const children = await tx.doc(WorkersDoc, worker.conversationId);
  for (const child of children.workers) if (await busyTree(tx, children, child)) return true;
  return false;
}

function named(workers: WorkerRecords["workers"], name: string) {
  const worker = workers.find((item) => item.name === name);
  if (worker === undefined) throw new Error(`No worker named ${name}`);
  return worker;
}

/** The conversation of the parent's worker named `name`. */
export async function workerConversationId(
  reader: Pick<Harness, "snapshot">,
  parentId: ConversationId,
  name: string,
  context: Context,
): Promise<ConversationId> {
  return named((await reader.snapshot(WorkersDoc, parentId, context))?.workers ?? [], name)
    .conversationId;
}

/**
 * Whether the worker has a delivery that has not finished. A delivery that only posts the worker's answer to its parent
 * leaves the worker idle, so it counts only with `reporting`: the parent reads the report before that post finishes.
 */
async function pendingDelivery(
  state: WorkerRecords,
  name: string,
  task: (
    id: TaskId,
  ) => Promise<
    { readonly state: { readonly status: string; readonly checkpoint?: JsonValue } } | undefined
  >,
  reporting = false,
): Promise<boolean> {
  for (const delivery of state.deliveries.filter((item) => item.name === name)) {
    const record = await task(delivery.taskId);
    if (record === undefined || record.state.status === "terminal") continue;
    const { checkpoint } = record.state;
    const answered =
      record.state.status === "completing" ||
      (typeof checkpoint === "object" &&
        checkpoint !== null &&
        !Array.isArray(checkpoint) &&
        (checkpoint.phase === "report" || checkpoint.phase === "post"));
    if (reporting || !answered) return true;
  }
  return false;
}

/** `pendingDelivery` inside a commit, so a change that requires an idle worker cannot race a new delivery. */
export async function hasPendingDelivery(
  tx: Tx,
  parentId: ConversationId,
  name: string,
): Promise<boolean> {
  return pendingDelivery(await tx.doc(WorkersDoc, parentId), name, (id) => tx.task(id));
}

/** Release parked provider resources for a worker and its sub-workers; the next request acquires them again. */
async function releaseProviders(
  reader: Pick<Harness, "snapshot">,
  workerId: ConversationId,
  context: Context,
): Promise<void> {
  const released = [workerId];
  for (const id of released) {
    const provider = await reader.snapshot(ProviderDoc, id, context);
    if (provider !== undefined) cleanupSessionResources(provider.sessionId);
    const children = await reader.snapshot(WorkersDoc, id, context);
    released.push(...(children?.workers.map((child) => child.conversationId) ?? []));
  }
}

/** The worker `name` under `parentId` and its sub-workers at any depth, as jobs name them. */
async function subtree(tx: Tx, parentId: ConversationId, name: string): Promise<JobWorker[]> {
  const found: JobWorker[] = [{ parentId, name }];
  for (const item of found) {
    const { conversationId } = named((await tx.doc(WorkersDoc, item.parentId)).workers, item.name);
    for (const child of (await tx.doc(WorkersDoc, conversationId)).workers)
      found.push({ parentId: conversationId, name: child.name });
  }
  return found;
}

/** An active job that wakes the worker `name` or a sub-worker, and the ones in that subtree it wakes. */
type Waking = { job: Job; woken: JobWorker[] };

/** The jobs that will still wake the worker `name` or a sub-worker: active schedules, and bg commands still running. */
async function wakingJobs(tx: Tx, parentId: ConversationId, name: string): Promise<Waking[]> {
  const workers = await subtree(tx, parentId, name);
  return (await tx.doc(JobsDoc)).jobs.flatMap((job) => {
    const woken = workers.filter((worker) =>
      targetsOf(job).some((target) => isWorker(target, worker)),
    );
    return job.status === "active" && woken.length > 0 ? [{ job, woken }] : [];
  });
}

/** A waking job as a stop or close names it: `name (command 0 9 * * *)`, `name (bg, running, wakes child)`. */
function describeWaking({ job, woken }: Waking, top: JobWorker): string {
  const kind = job.type === "bg" ? "bg, running" : `${job.type} ${job.schedule ?? ""}`;
  const others = woken.filter((worker) => !isWorker({ kind: "worker", ...worker }, top));
  const wakes =
    others.length === 0 ? "" : `, wakes ${others.map((worker) => worker.name).join(", ")}`;
  return `${job.name} (${kind}${wakes})`;
}

/** What a stop or close says about the jobs that still wake the worker, so a front knows before it hands on the line. */
function wakingNote(name: string, jobs: Iterable<string>, closed: boolean): string {
  const list = [...jobs];
  if (list.length === 0) return "";
  const who = list.some((job) => job.includes(", wakes ")) ? `${name} or its sub-workers` : name;
  return ` Its jobs still wake ${who}${closed ? ", reopening it" : ""}: ${list.join(", ")}. Before another worker takes its line, re-create them for that worker, or pause or delete them.`;
}

/**
 * Cancel the worker's current work, pending deliveries, nested background work, and the bg commands that would wake it
 * or a sub-worker when they end, so nothing it started brings it back: a command only they hear is killed, one others
 * hear too keeps running for them alone. Its scheduled jobs stay. Returns the line to report for it.
 */
export async function stopWorker(
  api: Pick<ToolExecutionApi, "snapshot" | "conversation" | "commit">,
  parentId: ConversationId,
  name: string,
  context: Context,
): Promise<string> {
  const worker = await api.conversation(
    await workerConversationId(api, parentId, name, context),
    context,
  );
  if (worker === undefined) throw new Error("Worker conversation is missing");
  const top = { parentId, name };
  const killed = new Set<string>();
  const kept = new Set<string>();
  const scheduled = new Set<string>();
  const unhook = () =>
    api.commit(async (tx) => {
      for (const waking of await wakingJobs(tx, parentId, name)) {
        const { job } = waking;
        if (job.type !== "bg") scheduled.add(describeWaking(waking, top));
        else if (job.stopped === true) continue;
        else {
          const others = targetsOf(job).filter(
            (target) => !waking.woken.some((worker) => isWorker(target, worker)),
          );
          if (others.length > 0) {
            job.notify = others;
            kept.add(job.name);
          } else {
            job.kill = true;
            job.stopped = true;
            killed.add(job.name);
          }
        }
      }
    }, context);
  // Before the abort, a command that ended first left a delivery the abort cancels, and one ending after wakes no one;
  // again after it, for a job the worker created in between.
  await unhook();
  await worker.abort(context, { background: true });
  await unhook();
  // What it posted that its parent has not read yet goes too. Its reports are found in the queue itself: a long queue
  // holds more of them than the records keep.
  await api.commit(async (tx) => {
    const updates = await tx.doc(WorkerUpdatesDoc, worker.id);
    const reports: string[] = [];
    for (const { id } of (await tx.doc(InboxDoc, parentId)).items) {
      const requestId = (await tx.submission(id))?.requestId;
      // By its delivery, not its name: another worker may have had that before.
      const taskId = Number(REPORT_ID.exec(requestId ?? "")?.[1]);
      if (requestId === undefined || !isTaskId(taskId)) continue;
      if ((await tx.task(taskId))?.conversationId === worker.id) reports.push(requestId);
    }
    await withdrawQueued(tx, parentId, [...reports, ...updates.queued], false);
    updates.queued = [];
  }, context);
  // Generation signals end at each tool boundary; release parked provider resources for the stopped subtree too.
  await releaseProviders(api, worker.id, context);
  const kills = killed.size === 0 ? "" : ` Killed its bg jobs ${[...killed].join(", ")}.`;
  const keeps =
    kept.size === 0
      ? ""
      : ` Its bg jobs ${[...kept].join(", ")} keep running for the others they notify, no longer waking it.`;
  return `Stopped ${name}.${kills}${keeps}${wakingNote(name, scheduled, false)}`;
}

/**
 * Retire an idle worker from the active roster. Its conversation and history stay; new messages are rejected until
 * `reopenWorker`. Returns false when it was already closed.
 */
export async function closeWorker(
  tx: Tx,
  parentId: ConversationId,
  name: string,
): Promise<boolean> {
  const state = await tx.doc(WorkersDoc, parentId);
  const worker = named(state.workers, name);
  if (worker.closed) return false;
  // Checked in the closing commit, so no delivery or run can start between the check and the close.
  const live = await tx.doc(LiveDoc, worker.conversationId);
  const inbox = await tx.doc(InboxDoc, worker.conversationId);
  if (
    live.run !== undefined ||
    inbox.items.length > 0 ||
    (await pendingDelivery(state, name, (id) => tx.task(id)))
  )
    throw new Error(`${name} is busy; let it finish or stop it before closing`);
  worker.closed = true;
  return true;
}

/** Return a closed worker to the active roster; its conversation continues where it stopped. */
export async function reopenWorker(tx: Tx, parentId: ConversationId, name: string): Promise<void> {
  delete named((await tx.doc(WorkersDoc, parentId)).workers, name).closed;
}

/** The worker's newest failed reply among its latest entries, if its last run ended in one. */
async function latestError(
  tx: Tx,
  conversationId: ConversationId,
): Promise<{ id: EntryId; message: string } | undefined> {
  const { items } = await tx.scanEntries({ conversationId }, 20);
  for (const entry of items) {
    if (!AssistantEntry.is(entry)) continue;
    const message = entry.model?.[0];
    if (message?.role !== "assistant") continue;
    return message.stopReason === "error"
      ? { id: entry.id, message: message.errorMessage ?? "no error message" }
      : undefined;
  }
  return undefined;
}

/**
 * The parents whose records a transaction already pruned. Pruning reads tasks, which a transaction can't after its first
 * write, so one that delivers to several workers prunes them all first (`prepareDeliveries`).
 */
const prunedIn = new WeakMap<Tx, Set<ConversationId>>();

/** Prune every parent's records before a transaction's first write, so it can then deliver to workers under each. */
export async function prepareDeliveries(
  tx: Tx,
  parentIds: Iterable<ConversationId>,
): Promise<void> {
  for (const parentId of parentIds) await pruneRecords(tx, parentId);
}

/** Keep every active delivery and its settled answer, plus a recent completed retry window. */
async function pruneRecords(tx: Tx, parentId: ConversationId, finishing?: TaskId): Promise<void> {
  if (finishing === undefined) {
    const pruned = prunedIn.get(tx) ?? new Set();
    if (pruned.has(parentId)) return;
    prunedIn.set(tx, pruned.add(parentId));
  }
  const state = await tx.doc(WorkersDoc, parentId);
  const active = new Set<TaskId>();
  const answers = new Set<EntryId>();
  for (const delivery of state.deliveries) {
    const task = await tx.task(delivery.taskId);
    if (delivery.taskId === finishing || task?.state.status === "terminal") continue;
    active.add(delivery.taskId);
    const worker = named(state.workers, delivery.name);
    const submission = await tx.submissionByRequest(
      worker.conversationId,
      awaitedRequest(delivery.taskId, delivery.awaits),
    );
    if (submission?.type === "input" && submission.status === "done")
      answers.add(submission.answer);
  }
  const recent = new Set(
    state.deliveries
      .filter((item) => !active.has(item.taskId))
      .slice(-RECENT_HISTORY)
      .map((item) => item.taskId),
  );
  // Splice in place: replacing a whole array would store the array in every replay delta.
  for (let index = state.deliveries.length - 1; index >= 0; index--) {
    const taskId = state.deliveries[index]?.taskId;
    if (taskId !== undefined && !active.has(taskId) && !recent.has(taskId))
      state.deliveries.splice(index, 1);
  }
  for (const worker of state.workers) {
    const recentAnswers = new Set(
      worker.reported.filter((id) => !answers.has(id)).slice(-RECENT_HISTORY),
    );
    for (let index = worker.reported.length - 1; index >= 0; index--) {
      const id = worker.reported[index];
      if (id !== undefined && !answers.has(id) && !recentAnswers.has(id))
        worker.reported.splice(index, 1);
    }
  }
}

/**
 * Request IDs of a worker's updates that are registered but not admitted yet, or still wait in its parent's queue. A
 * codemode script interrupted between registration and admission is not replayed, so its ID stays until a stop.
 */
const WorkerUpdatesDoc = defineDoc<{ queued: string[] }>({
  kind: "monchu.worker-updates",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ queued: [] }),
  checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 31,
});

/**
 * Withdraw the parent's queued inputs among `requestIds`, except the newest admitted one when `keepNewest`, as
 * `Submission.abort()` does but inside a larger commit. Returns the request IDs not admitted yet or still queued. It
 * ends with table writes, so the caller makes no table reads after it.
 */
async function withdrawQueued(
  tx: Tx,
  parentId: ConversationId,
  requestIds: readonly string[],
  keepNewest: boolean,
): Promise<string[]> {
  const pending: string[] = [];
  const queued: { requestId: string; id: SubmissionId }[] = [];
  for (const requestId of requestIds) {
    const record = await tx.submissionByRequest(parentId, requestId);
    if (record === undefined) pending.push(requestId);
    else if (record.status === "queued") queued.push({ requestId, id: record.id });
  }
  // Submission IDs grow with admission, so every caller agrees on the newest whatever order they run in.
  const newest = keepNewest
    ? queued.reduce<(typeof queued)[number] | undefined>(
        (found, item) => (found === undefined || item.id > found.id ? item : found),
        undefined,
      )
    : undefined;
  const inbox = await tx.doc(InboxDoc, parentId);
  for (const item of queued) {
    if (item === newest) continue;
    tx.settleSubmission(item.id, { status: "unanswered", reason: "aborted" });
    const index = inbox.items.findIndex((queuedItem) => queuedItem.id === item.id);
    if (index >= 0) inbox.items.splice(index, 1);
  }
  return newest === undefined ? pending : [...pending, newest.requestId];
}

type WorkerResult = {
  name: string;
  conversationId: ConversationId;
  requestId: string;
  submissionId: SubmissionId;
  text: string;
} & ({ status: "completed"; answerId: EntryId } | { status: "failed" });

/** Front inputs that are not the user's own words: worker and root notices, routing-helper follow-ups and system notices. */
const NOT_THE_USER = /^\[(Worker |Background worker |Root [k-z]+ |Routing advice|System notice)/;

/** The settlement reason of an input the user deleted from a queue. */
export const DELETED_FROM_QUEUE = "deleted";

/**
 * How a worker's report or update reaches its busy parent. A worker parent is often waiting on it, so it joins that run
 * after the current tool round; a front hears it after its answer.
 */
async function reportWhenBusy(tx: Tx, parentId: ConversationId): Promise<WhenBusy> {
  return (await parentOf(tx, parentId)) === undefined ? "followUp" : "steer";
}

/** The request ID of a worker's report: its delivery's task, and which post of it this is. */
const REPORT_ID = /^worker-report:(\d+)(?::\d+)?$/;

/** Durable's task IDs are positive integers, branded only in types. */
function isTaskId(value: number): value is TaskId {
  return Number.isSafeInteger(value) && value > 0;
}

/**
 * The request ID a delivery posts its worker's report under. A release before `onAbort: "keep"` posted a report a stop
 * had withdrawn again under the next ID of `worker-report:12`, `worker-report:12:1`, and an upgrade can come between the
 * two; the walk past withdrawn ones goes once every device is updated.
 */
async function reportRequestId(tx: Tx, parentId: ConversationId, taskId: TaskId): Promise<string> {
  const first = `worker-report:${taskId}`;
  for (let attempt = 0, id = first; ; id = `${first}:${++attempt}`) {
    const posted = await tx.submissionByRequest(parentId, id);
    if (posted?.reason !== "aborted" || posted.entry !== undefined) return id;
  }
}

/** The key a delivery sleeps on until the input it waits for settles. */
const ANSWERED = "answered";

const Anchor = defineTask<null, { phase: "finish" }, null>({
  name: "monchu.worker-anchor",
  version: 1,
  initial: () => ({ phase: "finish" }),
  phases: {
    finish: (_task, runtime, context) =>
      runtime.commit(
        () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
        context,
      ),
  },
  abort: (_task, runtime, context) =>
    runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

type DeliveryInput = {
  parentId: ConversationId;
  name: string;
  message: string;
  requestId: string;
  whenBusy: WhenBusy;
  /** The parent hears the worker's answer only when it starts with `NEEDS USER` (`needsUser`); failures always. */
  quiet?: true;
  /**
   * The request ID of an input the worker's own sub-worker sends it (`createRelay`), which tells this delivery when it
   * settles, and stays silent if the input is withdrawn before the worker reads it.
   */
  awaits?: string;
};

/** The request ID of the worker input a delivery waits on. */
function awaitedRequest(taskId: TaskId, awaits: string | undefined): string {
  return awaits ?? `worker-message:${taskId}`;
}

/** Whether a quiet delivery's answer asks the parent to bring something to the user. */
function needsUser(text: string): boolean {
  return /^\s*NEEDS USER\b/.test(text);
}

/** A model's prompt cache lifetime in milliseconds; `undefined` when unknown, which never starts a worker fresh. */
export type CacheWindow = (model: { provider: string; modelId: string }) => number | undefined;

/**
 * The handoff that starts an idle worker's next message on a fresh context once its prompt cache has expired:
 * continuing would send its whole context again uncached, and compacting it would read it all again too. A cache lives
 * from the start of the request that last read or wrote it, so this counts from the worker's newest request, and starts
 * fresh a tenth of the window early: a message arriving at the very end would miss by the time its request starts.
 * `undefined` while the worker is busy, still within the window, or holds no reply since its last reset or compaction.
 */
async function expiredHandoff(
  tx: Tx,
  parentId: ConversationId,
  conversationId: ConversationId,
  cacheWindow: CacheWindow,
  now: number,
): Promise<string | undefined> {
  const live = await tx.doc(LiveDoc, conversationId);
  const inbox = await tx.doc(InboxDoc, conversationId);
  if (live.run !== undefined || inbox.items.length > 0) return undefined;
  const model = (await tx.doc(AgentDoc, conversationId)).model;
  const windowMs = model === undefined ? undefined : cacheWindow(model);
  if (windowMs === undefined) return undefined;
  const { items } = await tx.scanEntries({ conversationId }, 50);
  let requestAt: number | undefined;
  let answer = "";
  for (const entry of items) {
    if (entry.head !== undefined) break;
    const message = entry.model?.[0];
    if (!AssistantEntry.is(entry) || message?.role !== "assistant") continue;
    requestAt ??= message.timestamp;
    if (message.stopReason !== "stop") continue;
    answer = message.content
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("\n")
      .trim();
    if (answer !== "") break;
  }
  if (requestAt === undefined || now - requestAt < windowMs * 0.9) return undefined;
  const worker = (await tx.doc(WorkersDoc, parentId)).workers.find(
    (item) => item.conversationId === conversationId,
  );
  if (worker === undefined) return undefined;
  const report = answer.length > 8000 ? `${answer.slice(0, 8000)}…` : answer;
  return systemNoticeText(
    "fresh context",
    [
      `Your earlier context sat idle past its prompt cache window, so it was cleared instead of being sent again in full. You are still ${worker.name}, on the same line.`,
      ...(worker.brief === undefined ? [] : [`Your first brief began: ${worker.brief}`]),
      ...(report === "" ? [] : [`Your last answer:\n${report}`]),
      "Rebuild only what the next message needs from your goal, the vault, your repo and workspaces, and the user's own words (user_messages), then carry on.",
    ].join("\n\n"),
  );
}

/** The share of a `window`-token context window a conversation is capped at; `undefined` for no cap. */
export type ContextCapPercent = (window: number) => number | undefined;

/** A worker's context against its cap: the size its newest reply reported, and the cap its model's window gives. */
async function contextLoad(
  tx: Tx,
  models: Pick<Models, "getModel">,
  conversationId: ConversationId,
  contextCap: ContextCapPercent,
): Promise<{ tokens: number; cap: number } | undefined> {
  const { contextTokens } = await lastActivity(tx, conversationId);
  const model = (await tx.doc(AgentDoc, conversationId)).model;
  const window =
    model === undefined ? undefined : models.getModel(model.provider, model.modelId)?.contextWindow;
  const percent = window === undefined ? undefined : contextCap(window);
  if (contextTokens === undefined || window === undefined || percent === undefined)
    return undefined;
  return { tokens: contextTokens, cap: Math.floor((window * percent) / 100) };
}

/** What the parent hears of a worker past its context cap; `undefined` within it. */
function pastCap(
  name: string,
  load: { tokens: number; cap: number } | undefined,
): string | undefined {
  if (load === undefined || load.tokens <= load.cap) return undefined;
  const k = (tokens: number) => `${Math.round(tokens / 1000)}k`;
  return `${name} is past its context cap (${k(load.tokens)} of ${k(load.cap)})`;
}

const HAND_OFF =
  "hand its next ask to a fresh worker with start_worker and a handoff: intent, state, goal, vault note, workspace and artifacts";

type DeliveryRun = { readonly input: DeliveryInput };

type DeliveryState =
  | { phase: "deliver" }
  | { phase: "answered" }
  | { phase: "report"; result: WorkerResult | null; whenBusy: WhenBusy }
  | { phase: "post"; content: string };

/**
 * Delivery of one message to a worker, and of its answer to the parent. It sleeps while the worker works, until the
 * message settles, so a restart or a crash meanwhile costs it nothing. With `cacheWindow`, a worker idle past it starts
 * the message fresh, and with `contextCap`, a report from a worker past its cap says so.
 */
function deliveryTask(cacheWindow?: CacheWindow, contextCap?: ContextCapPercent) {
  /** What the parent hears of the settled input. */
  const conclude = async (
    task: DeliveryRun,
    runtime: TaskRuntime<DeliveryInput, DeliveryState, null, object>,
    settled: SettledSubmissionRecord,
    context: Context,
  ): Promise<void> => {
    await runtime.commit(async (tx) => {
      let result: WorkerResult | null = null;
      const base = {
        name: task.input.name,
        conversationId: runtime.conversationId,
        requestId: task.input.requestId,
        submissionId: settled.id,
      };
      // A sub-worker's notice withdrawn unread (a newer update, a stopped sub-worker) asked the worker nothing.
      const withdrawn = task.input.awaits !== undefined && settled.entry === undefined;
      if (settled.status === "unanswered" && !withdrawn) {
        // Messages queued into one run all go unanswered when it fails: report that failure once, with its error.
        const state = await tx.doc(WorkersDoc, task.input.parentId);
        const record = state.workers.find((item) => item.conversationId === runtime.conversationId);
        if (record === undefined) throw new Error("Worker record is missing");
        const error = await latestError(tx, runtime.conversationId);
        if (error === undefined) result = { ...base, status: "failed", text: settled.reason };
        else if (!record.reported.includes(error.id)) {
          record.reported.push(error.id);
          result = { ...base, status: "failed", text: `${settled.reason}: ${error.message}` };
        }
      } else if (settled.type === "input" && settled.status === "done") {
        const entry = await tx.entry(AssistantEntry, settled.answer);
        const text = (entry?.model ?? [])
          .flatMap((message) => (message.role === "assistant" ? message.content : []))
          .flatMap((part) => (part.type === "text" ? [part.text] : []))
          .join("\n");
        const state = await tx.doc(WorkersDoc, task.input.parentId);
        const record = state.workers.find((item) => item.conversationId === runtime.conversationId);
        if (record === undefined) throw new Error("Worker record is missing");
        // Inputs that joined one run share its answer, so the first delivery that reports it claims it. A quiet one that
        // stays quiet claims nothing: an ask answered in the same run still reports it.
        if (!record.reported.includes(settled.answer)) {
          if (entry === undefined) throw new Error("Worker answer is missing");
          if (text.trim() !== "" && (task.input.quiet !== true || needsUser(text))) {
            record.reported.push(settled.answer);
            const past =
              contextCap === undefined
                ? undefined
                : pastCap(
                    task.input.name,
                    await contextLoad(tx, runtime.models, runtime.conversationId, contextCap),
                  );
            result = {
              ...base,
              status: "completed",
              answerId: settled.answer,
              text: past === undefined ? text : `${text}\n\n[${past}: ${HAND_OFF}.]`,
            };
          }
        }
      }
      return {
        status: "running",
        checkpoint: {
          phase: "report",
          result,
          whenBusy: await reportWhenBusy(tx, task.input.parentId),
        },
      };
    }, context);
  };
  return defineTask<DeliveryInput, DeliveryState, null>({
    name: "monchu.worker-delivery",
    version: 1,
    initial: () => ({ phase: "deliver" }),
    phases: {
      deliver: async (task, runtime, context) => {
        const worker = await runtime.conversation(runtime.conversationId, context);
        if (worker === undefined) throw new Error("Worker conversation is missing");
        const requestId = awaitedRequest(task.id, task.input.awaits);
        if (cacheWindow !== undefined && task.input.awaits === undefined)
          await runtime.commit(async (tx) => {
            const handoff = await expiredHandoff(
              tx,
              task.input.parentId,
              runtime.conversationId,
              cacheWindow,
              runtime.now(),
            );
            if (handoff !== undefined)
              await tx.appendEntry(runtime.conversationId, {
                kind: ResetEntry.kind,
                head: "self",
                model: [{ role: "user", content: handoff, timestamp: runtime.now() }],
              });
            return undefined;
          }, context);
        // One the sub-worker posted already is the same submission.
        const submission = await worker.submit(
          {
            type: "input",
            content: task.input.message,
            whenBusy: task.input.whenBusy,
            requestId,
            notify: { taskId: task.id, key: ANSWERED },
          },
          context,
        );
        // An input from a release before deliveries slept tells no one: wait for it here, as that release did.
        if ((await submission.status(context)).notify?.taskId !== task.id)
          return conclude(task, runtime, await submission.wait(context), context);
        await runtime.commit(
          () => ({
            status: "sleeping",
            signals: [SubmissionSettled.key(ANSWERED)],
            checkpoint: { phase: "answered" },
          }),
          context,
        );
      },
      answered: async (task, runtime, context) => {
        const signal = await runtime.readSignal(SubmissionSettled, ANSWERED, context);
        if (signal?.kind !== "value") throw new Error("Worker delivery woke without its answer");
        await conclude(task, runtime, signal.value, context);
      },
      // A worker parent gets the report through its relay, which posts it and hears its answer.
      report: (task, runtime, context) =>
        runtime.commit(async (tx) => {
          const { parentId } = task.input;
          const { result, whenBusy } = task.state.checkpoint;
          await pruneRecords(tx, parentId, task.id);
          const content = result === null ? "" : noticeText(result, whenBusy === "steer");
          const requestId = await reportRequestId(tx, parentId, task.id);
          const relayed =
            result === null || (await createRelay(tx, parentId, requestId, content)) !== undefined;
          return relayed
            ? { status: "terminal", outcome: { status: "completed", result: null } }
            : { status: "running", checkpoint: { phase: "post", content } };
        }, context),
      post: async (task, runtime, context) => {
        const front = await runtime.conversation(task.input.parentId, context);
        if (front === undefined) throw new Error("Root conversation is missing");
        let requestId = "";
        await runtime.commit(async (tx) => {
          requestId = await reportRequestId(tx, front.id, task.id);
          return undefined;
        }, context);
        // Starts the front's turn when idle, or waits for its answer.
        await front.submit(
          {
            type: "input",
            content: task.state.checkpoint.content,
            whenBusy: "followUp",
            onAbort: "keep",
            requestId,
          },
          context,
        );
        await runtime.commit(
          () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
          context,
        );
      },
    },
    abort: (task, runtime, context) =>
      runtime.commit(async (tx) => {
        await pruneRecords(tx, task.input.parentId, task.id);
        return { status: "terminal", outcome: { status: "aborted" } };
      }, context),
  });
}

/** The token deliveries are created with; each build registers its own under the same name. */
const Delivery = deliveryTask();

/**
 * Post a helper's notice to its worker as `requestId`, and watch the worker's answer for failures or explicit
 * escalation. The notice wakes the worker, not its parent: ordinary answers stay local. The worker chooses to relay
 * results with `post_update`. A direct ask answered in the same run still reports normally. `undefined` for a front,
 * which has no parent to tell.
 */
async function createRelay(
  tx: Tx,
  workerId: ConversationId,
  requestId: string,
  message: string,
): Promise<TaskId | undefined> {
  const parentId = await parentOf(tx, workerId);
  if (parentId === undefined) return undefined;
  const state = await tx.doc(WorkersDoc, parentId);
  const worker = state.workers.find((item) => item.conversationId === workerId);
  const relayId = `relay:${requestId}`;
  const existing = state.deliveries.find((item) => item.requestId === relayId);
  if (existing !== undefined) return existing.taskId;
  if (worker === undefined) return undefined;
  await pruneRecords(tx, parentId);
  const input: DeliveryInput = {
    parentId,
    name: worker.name,
    message,
    requestId: relayId,
    whenBusy: "steer",
    awaits: requestId,
    quiet: true,
  };
  const taskId = await tx.createTask(Delivery, input, {
    conversationId: workerId,
    ownership: { kind: "conversation" },
    background: true,
  });
  // Not counted in `started`: the parent did not route anything.
  state.deliveries.push({ requestId: relayId, name: worker.name, taskId, awaits: requestId });
  return taskId;
}

export async function startWorker(
  tx: Tx,
  parentId: ConversationId,
  name: string,
  message: string,
  cwd: string,
  requestId: string,
  role: ModelRole,
  preload: readonly string[] = [],
  quiet = false,
): Promise<ConversationId> {
  const state = await tx.doc(WorkersDoc, parentId);
  const previous = state.deliveries.find((item) => item.requestId === requestId);
  if (previous !== undefined) return named(state.workers, previous.name).conversationId;
  const existing = state.workers.find((item) => item.name === name);
  if (existing?.closed)
    throw new Error(`${name} is closed; reopen it with reopen_worker or choose another name`);
  if (existing !== undefined) throw new Error(`${name} already exists; send it a message instead`);
  await pruneRecords(tx, parentId);
  const anchor = await tx.createTask(Anchor, null, {
    conversationId: parentId,
    ownership: { kind: "conversation" },
    background: true,
  });
  const worker = await tx.createConversation({ ownership: { kind: "task", taskId: anchor } });
  await configure(tx, worker.id, {
    // The copied agent carries the deferred tools its parent loaded; a worker loads what its own domain needs.
    modelTools: null,
    model: { provider: role.provider, modelId: role.modelId },
    thinkingLevel: role.thinkingLevel,
    cwd,
    instructions: `You are Monchu's background worker ${name}, a standing worker that owns a domain for the user. Your brief names the domain and the first ask; later asks in that domain will reach you too, so keep your context across them. Own each outcome end to end: decide the approach, and let the scope follow the outcome the user wants rather than the brief's wording. The front relies on your judgment: when the brief is ambiguous or seems to prescribe, read the user's own words with user_messages, and say so when the ask should go elsewhere or be split. Your final answer to each ask is reported to Monchu automatically: say what you did, what you checked and how, what failed or is left, and anything worth remembering about the user or the work; Monchu decides what to save. On a helper-only wake your final answer stays local: choose post_update to relay a result, meaningful progress or a blocker to your parent. Use post_update for progress worth hearing before you finish, never for no-news status. If a decision belongs to the user, stop and say so in your answer. Follow the device rules for the machine you run on.`,
  });
  await preloadTools(tx, worker.id, preload);
  state.workers.push({
    name,
    conversationId: worker.id,
    reported: [],
    brief: message.slice(0, 300),
  });
  const input: DeliveryInput = {
    parentId,
    name,
    message,
    requestId,
    whenBusy: "followUp",
    ...(quiet ? { quiet: true } : {}),
  };
  const taskId = await tx.createTask(Delivery, input, {
    // Keeping deliveries inside the worker's abort scope prevents a pending delivery resurrecting stopped work.
    conversationId: worker.id,
    ownership: { kind: "conversation" },
    background: true,
  });
  state.deliveries.push({ requestId, name, taskId });
  state.started++;
  return worker.id;
}

export async function messageWorker(
  tx: Tx,
  parentId: ConversationId,
  name: string,
  message: string,
  requestId: string,
  whenBusy: WhenBusy,
  quiet = false,
): Promise<ConversationId> {
  const state = await tx.doc(WorkersDoc, parentId);
  const worker = named(state.workers, name);
  if (!state.deliveries.some((item) => item.requestId === requestId)) {
    if (worker.closed) throw new Error(`${name} is closed; reopen it with reopen_worker first`);
    await pruneRecords(tx, parentId);
    const input: DeliveryInput = {
      parentId,
      name,
      message,
      requestId,
      whenBusy,
      ...(quiet ? { quiet: true } : {}),
    };
    const taskId = await tx.createTask(Delivery, input, {
      conversationId: worker.conversationId,
      ownership: { kind: "conversation" },
      background: true,
    });
    state.deliveries.push({ requestId, name, taskId });
    state.started++;
  }
  return worker.conversationId;
}

/**
 * When a worker last did something (its newest message; a reply counts from when it ended) and the context size its
 * newest reply reported, unless a compaction or reset came after it. Scans only the newest entries.
 */
async function lastActivity(
  tx: Tx,
  conversationId: ConversationId,
): Promise<{ at?: number; contextTokens?: number }> {
  const found: { at?: number; contextTokens?: number } = {};
  const { items } = await tx.scanEntries({ conversationId }, 50);
  let settled = false;
  for (const entry of items) {
    // Replies before a context's head marker measured the context it replaced.
    if (entry.head !== undefined) settled = true;
    for (const message of (entry.model ?? []).toReversed()) {
      if (message.role === "system") continue;
      if (found.at === undefined)
        found.at =
          message.timestamp + (message.role === "assistant" ? (message.durationMs ?? 0) : 0);
      if (message.role === "assistant" && !settled) {
        const { input, cacheRead, cacheWrite, output } = message.usage;
        const tokens = input + cacheRead + cacheWrite + output;
        if (tokens > 0) {
          found.contextTokens = tokens;
          settled = true;
        }
      }
      if (found.at !== undefined && settled) return found;
    }
  }
  return found;
}

/** Open workers, or every worker with `includeClosed`. */
export async function listWorkers(
  reader: Pick<Harness, "snapshot" | "getTask">,
  parentId: ConversationId,
  context: Context,
  includeClosed = false,
) {
  const state = await reader.snapshot(WorkersDoc, parentId, context);
  if (state === undefined) return [];
  return Promise.all(
    state.workers
      .filter((worker) => includeClosed || worker.closed !== true)
      .map(async (worker) => {
        const live = await reader.snapshot(LiveDoc, worker.conversationId, context);
        const agent = await reader.snapshot(AgentDoc, worker.conversationId, context);
        return {
          name: worker.name,
          conversationId: worker.conversationId,
          cwd: agent?.cwd,
          model:
            agent?.model === undefined
              ? undefined
              : `${agent.model.provider}/${agent.model.modelId}`,
          thinking: agent?.thinkingLevel,
          closed: worker.closed === true,
          busy:
            live?.run !== undefined ||
            (await pendingDelivery(state, worker.name, (id) => reader.getTask(id, context))),
          // The tools its current round is running, so a call that hangs shows by name.
          running: (live?.tools ?? []).flatMap(({ name, status }) =>
            status === "running" ? [name] : [],
          ),
        };
      }),
  );
}

/**
 * `listWorkers`, each with when it last did something (`activeAt`: while busy, its newest message, so a long silence
 * shows) and the context size its newest reply reported.
 */
export async function listWorkersWithActivity(
  reader: Pick<Harness, "snapshot" | "getTask" | "commit">,
  parentId: ConversationId,
  context: Context,
  includeClosed = false,
) {
  const workers = await listWorkers(reader, parentId, context, includeClosed);
  const activity = await reader.commit(
    (tx) => Promise.all(workers.map((worker) => lastActivity(tx, worker.conversationId))),
    context,
  );
  return workers.map((worker, index) => {
    const { at, contextTokens } = activity[index] ?? {};
    return { ...worker, activeAt: at, contextTokens };
  });
}

/** Names of open sub-workers at any depth below `workerId` that are running or have a pending delivery. */
async function busySubWorkers(
  reader: Pick<Harness, "snapshot" | "getTask">,
  workerId: ConversationId,
  context: Context,
): Promise<string[]> {
  const busy: string[] = [];
  for (const child of await listWorkers(reader, workerId, context)) {
    if (child.busy) busy.push(child.name);
    busy.push(...(await busySubWorkers(reader, child.conversationId, context)));
  }
  return busy;
}

/** Close `parentId`'s worker `name` and release its providers; the line to report for it. */
export async function closeNamed(
  api: Pick<Harness, "commit" | "snapshot" | "getTask">,
  parentId: ConversationId,
  name: string,
  context: Context,
): Promise<string> {
  const workerId = await workerConversationId(api, parentId, name, context);
  // Sub-workers start only from the worker's own runs, which the closing commit rules out.
  const busy = await busySubWorkers(api, workerId, context);
  if (busy.length > 0) throw new Error(`${name} has busy sub-workers: ${busy.join(", ")}`);
  const { closed, jobs } = await api.commit(
    async (tx) => ({
      closed: await closeWorker(tx, parentId, name),
      // Described inside the commit: its records are not readable after it.
      jobs: (await wakingJobs(tx, parentId, name)).map((waking) =>
        describeWaking(waking, { parentId, name }),
      ),
    }),
    context,
  );
  await releaseProviders(api, workerId, context);
  return `${closed ? `Closed ${name}.` : `${name} was already closed.`}${wakingNote(name, jobs, true)}`;
}

/** A worker's model choice as tools take it: a profile name, or a model and thinking level, each optional. */
type ModelChoice = {
  profile?: string;
  model?: string;
  thinking?: ModelRole["thinkingLevel"];
};

const modelChoice = {
  profile: Type.Optional(Type.String({ minLength: 1 })),
  model: Type.Optional(
    Type.String({ minLength: 1, description: "provider/modelId, e.g. openai-codex/gpt-6.2-sol" }),
  ),
  thinking: Type.Optional(StringEnum(thinkingLevels)),
};

function describeRole(role: Pick<ModelRole, "provider" | "modelId" | "thinkingLevel">) {
  return `${role.provider}/${role.modelId}, thinking ${role.thinkingLevel}`;
}

/**
 * The role a choice selects on top of `base`: the profile first, then an explicit model and thinking level. Unknown
 * names, unregistered models, and levels the model doesn't support are errors, never a silent fallback.
 */
export function chooseRole(
  models: Models,
  profiles: Record<string, WorkerProfile>,
  base: ModelRole,
  choice: ModelChoice,
): ModelRole {
  let role = base;
  if (choice.profile !== undefined) {
    const profile = profiles[choice.profile];
    if (profile === undefined)
      throw new Error(
        `No worker profile ${choice.profile}; profiles: ${Object.keys(profiles).join(", ") || "none configured"}`,
      );
    role = {
      provider: profile.provider,
      modelId: profile.modelId,
      thinkingLevel: profile.thinkingLevel,
    };
  }
  if (choice.model !== undefined) {
    const slash = choice.model.indexOf("/");
    if (slash <= 0) throw new Error(`Model ${choice.model} must be provider/modelId`);
    role = {
      ...role,
      provider: choice.model.slice(0, slash),
      modelId: choice.model.slice(slash + 1),
    };
  }
  if (choice.thinking !== undefined) role = { ...role, thinkingLevel: choice.thinking };
  const model = models.getModel(role.provider, role.modelId);
  if (model === undefined)
    throw new Error(`Monchu has no configured model ${role.provider}/${role.modelId}`);
  const levels = getSupportedThinkingLevels(model);
  if (!levels.includes(role.thinkingLevel))
    throw new Error(
      `${role.provider}/${role.modelId} does not support thinking ${role.thinkingLevel} (supported: ${levels.join(", ")})`,
    );
  return role;
}

/** The profiles as the front reads them in the worker tools' descriptions. */
function profileList(profiles: Record<string, WorkerProfile>): string {
  const entries = Object.entries(profiles);
  if (entries.length === 0) return "";
  return ` Profiles: ${entries.map(([name, profile]) => `${name} (${describeRole(profile)}): ${profile.use}`).join(" ")}`;
}

/**
 * Request IDs include the call ID so several calls inside one codemode script stay distinct.
 */
export function createWorkerTools(
  role: () => ModelRole,
  profiles: Record<string, WorkerProfile> = {},
  preload: readonly string[] = [],
  cacheWindow?: CacheWindow,
  contextCap?: ContextCapPercent,
) {
  const profilesText = profileList(profiles);
  return defineExtension({
    name: "monchu.workers",
    tasks: [Anchor, deliveryTask(cacheWindow, contextCap)],
    tools: [
      defineTool({
        name: "start_worker",
        description: `Start a standing background worker for a domain (a project, repo, machine, or area like the user's notes) that no open worker owns; check worker_status first, and route asks in an owned domain with message_worker instead. Name it for the domain, not the task. Give it the outcome the user wants, why, and the context only you have, such as their decisions, never a solution of yours: the worker reads the shared manual, notes, and skills itself and decides the approach and scope. Returns immediately; results arrive automatically. cwd defaults to this conversation's current directory. Only start work the user authorized. Pick the worker's model with a profile, or model and thinking; omitted, it runs on the worker default (${describeRole(role())}). A worker keeps its model for life, so its prompt cache holds; pick at the start.${profilesText}`,
        parameters: Type.Object({
          name: Type.String({ minLength: 1 }),
          task: Type.String({ minLength: 1 }),
          cwd: Type.Optional(Type.String()),
          ...modelChoice,
        }),
        replay: "safe",
        execute: async (args, api, context) => {
          const agent = await api.agent(context);
          if (agent.cwd === undefined) throw new Error("Conversation has no execution directory");
          const cwd = await resolveDirectory(args.cwd ?? agent.cwd, agent.cwd);
          const picked = chooseRole(api.models, profiles, role(), args);
          const id = await api.commit(
            (tx) =>
              startWorker(
                tx,
                api.conversationId,
                args.name,
                args.task,
                cwd,
                `tool:${api.taskId}:${api.callId}`,
                picked,
                preload,
              ),
            context,
          );
          return {
            output: [
              {
                type: "text",
                text: `Started ${args.name} (conversation ${id}) in ${cwd} on ${describeRole(picked)}.`,
              },
            ],
          };
        },
      }),
      defineTool({
        name: "message_worker",
        description:
          "Route an ask to an existing background worker, normally the one that owns its domain. Give it the outcome the user wants and the context it lacks, never a solution of yours. Steers its current run, or starts another run if idle. Returns immediately; the result arrives automatically. The worker keeps its model and thinking level, so its prompt cache holds; only a new worker picks another.",
        parameters: Type.Object({
          name: Type.String({ minLength: 1 }),
          message: Type.String({ minLength: 1 }),
        }),
        replay: "safe",
        execute: async (args, api, context) => {
          if (contextCap !== undefined) {
            const workerId = await workerConversationId(
              api,
              api.conversationId,
              args.name,
              context,
            );
            const past = await api.commit(
              async (tx) =>
                pastCap(args.name, await contextLoad(tx, api.models, workerId, contextCap)),
              context,
            );
            if (past !== undefined)
              throw new Error(`${past}: ${HAND_OFF}; stop_worker it first if it is still running`);
          }
          await api.commit(
            (tx) =>
              messageWorker(
                tx,
                api.conversationId,
                args.name,
                args.message,
                `tool:${api.taskId}:${api.callId}`,
                "steer",
              ),
            context,
          );
          return { output: [{ type: "text", text: `Message committed for ${args.name}.` }] };
        },
      }),
      defineTool({
        name: "worker_status",
        description:
          "List this conversation's persistent background workers: directory, model, whether they have pending work, minutes since each last did something (idleMinutes), its context size in tokens and its cap (pastCap when over it: hand its next ask to a fresh worker). Closed workers are listed only with include_closed.",
        parameters: Type.Object({ include_closed: Type.Optional(Type.Boolean()) }),
        replay: "safe",
        execute: async (args, api, context) => {
          const workers = await listWorkersWithActivity(
            api,
            api.conversationId,
            context,
            args.include_closed === true,
          );
          const now = Date.now();
          // The cap its model's window gives, for a worker on a known model.
          const capOf = (model: string | undefined) => {
            const slash = model?.indexOf("/") ?? -1;
            if (model === undefined || slash < 0 || contextCap === undefined) return undefined;
            const window = api.models.getModel(
              model.slice(0, slash),
              model.slice(slash + 1),
            )?.contextWindow;
            const percent = window === undefined ? undefined : contextCap(window);
            return window === undefined || percent === undefined
              ? undefined
              : Math.floor((window * percent) / 100);
          };
          return {
            output: [
              {
                type: "text",
                text: JSON.stringify(
                  workers.map(({ activeAt, running, ...listed }) => {
                    const cap = capOf(listed.model);
                    const worker = {
                      ...listed,
                      ...(cap === undefined ? {} : { contextCap: cap }),
                      ...(cap !== undefined && (listed.contextTokens ?? 0) > cap
                        ? { pastCap: true }
                        : {}),
                    };
                    const minutes =
                      activeAt === undefined
                        ? undefined
                        : Math.max(0, Math.floor((now - activeAt) / 60_000));
                    // A busy worker's silence, with the calls it is running: a long one may be stuck.
                    return worker.busy
                      ? { ...worker, running, quietMinutes: minutes }
                      : { ...worker, idleMinutes: minutes };
                  }),
                ),
              },
            ],
          };
        },
      }),
      defineTool({
        name: "close_workers",
        description:
          "Retire idle workers, any number in one call: a worker whose line of work is done, the user asks, or that has sat idle past its prompt cache (about an hour) with no ask in its line expected soon. Closing is cheap: its conversation and history are kept, reopen_worker resumes it, and it releases the worker's parked model process. A worker messaged past the cache window starts on a fresh context with a handoff of its brief and last answer, open or reopened. Keep a worker whose line has a next step coming soon. A closed worker leaves the active roster and rejects new messages until reopened; its jobs still wake it, which reopens it, and the answer names them, so re-create, pause or delete them before another worker takes its line. A worker closes once it has answered, even while its report is still arriving; one that is running, has queued messages, or has busy sub-workers stays open. Each name is closed or refused on its own. Tell the user in one line which workers you closed.",
        parameters: Type.Object({
          names: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, uniqueItems: true }),
        }),
        // Closing a closed worker changes nothing, and releasing provider resources again is harmless.
        replay: "safe",
        execute: async (args, api, context) => {
          const lines: string[] = [];
          let refused = false;
          for (const name of args.names) {
            try {
              lines.push(await closeNamed(api, api.conversationId, name, context));
            } catch (error) {
              refused = true;
              lines.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
            }
          }
          if (refused) throw new Error(lines.join("\n"));
          return { output: [{ type: "text", text: lines.join("\n") }] };
        },
      }),
      defineTool({
        name: "reopen_worker",
        description:
          "Reopen a closed worker: it returns to the active roster and accepts messages again, continuing its conversation.",
        parameters: Type.Object({ name: Type.String({ minLength: 1 }) }),
        replay: "safe",
        execute: async (args, api, context) => {
          await api.commit((tx) => reopenWorker(tx, api.conversationId, args.name), context);
          return { output: [{ type: "text", text: `Reopened ${args.name}.` }] };
        },
      }),
      defineTool({
        name: "post_update",
        description:
          "Workers only: send a short progress update to the conversation that started you, for news worth hearing before you finish. A newer update replaces one still waiting. Your final answer is reported automatically; do not repeat it here.",
        parameters: Type.Object({ text: Type.String({ minLength: 1 }) }),
        // Registration and posting are deduplicated by request ID, and every call keeps the same newest update.
        replay: "safe",
        execute: async (args, api, context) => {
          const requestId = `worker-update:${api.taskId}:${api.callId}`;
          const parentId = await api.commit((tx) => parentOf(tx, api.conversationId), context);
          const record =
            parentId === undefined
              ? undefined
              : (await api.snapshot(WorkersDoc, parentId, context))?.workers.find(
                  (item) => item.conversationId === api.conversationId,
                );
          if (parentId === undefined || record === undefined)
            throw new Error("post_update is only available to background workers");
          const parent = await api.conversation(parentId, context);
          if (parent === undefined) throw new Error("Worker parent conversation is missing");
          // Registered before admission, so every later call and a stop's withdrawal see it once it is admitted.
          const whenBusy = await api.commit(async (tx) => {
            const state = await tx.doc(WorkerUpdatesDoc, api.conversationId);
            if (!state.queued.includes(requestId)) state.queued.push(requestId);
            return reportWhenBusy(tx, parentId);
          }, context);
          const past =
            contextCap === undefined
              ? undefined
              : await api.commit(
                  async (tx) =>
                    pastCap(
                      record.name,
                      await contextLoad(tx, api.models, api.conversationId, contextCap),
                    ),
                  context,
                );
          const content = noticeText(
            {
              name: record.name,
              status: "update",
              text: past === undefined ? args.text : `${args.text}\n\n[${past}: ${HAND_OFF}.]`,
            },
            whenBusy === "steer",
          );
          const relay = await api.commit(
            (tx) => createRelay(tx, parentId, requestId, content),
            context,
          );
          await parent.submit(
            {
              type: "input",
              content,
              whenBusy,
              requestId,
              // Stopping a front withdraws only what its user queued; stopping a worker, its helpers' notices too.
              ...(relay === undefined
                ? { onAbort: "keep" as const }
                : { notify: { taskId: relay, key: ANSWERED } }),
            },
            context,
          );
          // Keep only the newest queued update; one already placed is part of the parent's transcript and stays.
          await api.commit(async (tx) => {
            const state = await tx.doc(WorkerUpdatesDoc, api.conversationId);
            state.queued = await withdrawQueued(tx, parentId, state.queued, true);
          }, context);
          return { output: [{ type: "text", text: "Update posted." }] };
        },
      }),
      defineTool({
        name: "user_messages",
        description:
          "Workers only: read the user's own recent messages to Monchu's front, newest last, optionally with the front's replies. Use it when a brief is ambiguous, seems to prescribe, or you need what the user actually said. Worker reports and system notices are left out.",
        parameters: Type.Object({
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
          include_replies: Type.Optional(Type.Boolean()),
        }),
        replay: "safe",
        execute: async (args, api, context) => {
          const limit = args.limit ?? 10;
          const lines = await api.commit(async (tx) => {
            // Workers belong, through their parents, to the root the user talks to.
            const rootId = await rootOf(tx, api.conversationId);
            if (rootId === api.conversationId) return undefined;
            // Newest first, until `limit` user messages; bounded so a long transcript can't stall the call.
            const found: { user: boolean; text: string }[] = [];
            let cursor: Parameters<Tx["scanEntries"]>[2];
            for (let page = 0, users = 0; page < 20 && users < limit; page++) {
              const scanned = await tx.scanEntries({ conversationId: rootId }, 100, cursor);
              for (const entry of scanned.items) {
                const user = UserEntry.is(entry);
                if (!user && !(args.include_replies && AssistantEntry.is(entry))) continue;
                const message = entry.model?.[0];
                if (
                  message === undefined ||
                  (message.role !== "user" && message.role !== "assistant")
                )
                  continue;
                const text = (
                  typeof message.content === "string"
                    ? message.content
                    : message.content
                        .flatMap((part) => (part.type === "text" ? [part.text] : []))
                        .join("\n")
                ).trim();
                if (text === "" || (user && NOT_THE_USER.test(text))) continue;
                const when = new Date(message.timestamp)
                  .toISOString()
                  .slice(0, 16)
                  .replace("T", " ");
                found.push({ user, text: `${user ? "user" : "front"} · ${when}\n${text}` });
                if (user && ++users === limit) break;
              }
              if (scanned.next === undefined) break;
              cursor = scanned.next;
            }
            return found.reverse();
          }, context);
          if (lines === undefined) throw new Error("user_messages is only available to workers");
          const text = lines.map((line) => line.text).join("\n\n");
          return {
            output: [
              { type: "text", text: text || "No user messages in the front's current context." },
            ],
          };
        },
      }),
      defineTool({
        name: "stop_worker",
        description:
          "Explicitly cancel a worker's current work, queued messages, deliveries, nested background work, and the bg jobs that would wake it when they end. Its conversation remains available. Its scheduled jobs stay and wake it again; the answer names them, so re-create, pause or delete them before another worker takes its line. Ordinary chat abort does not stop workers.",
        parameters: Type.Object({ name: Type.String({ minLength: 1 }) }),
        replay: "unsafe",
        execute: async (args, api, context) => ({
          output: [
            { type: "text", text: await stopWorker(api, api.conversationId, args.name, context) },
          ],
        }),
      }),
    ],
  });
}
