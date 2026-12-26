import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { InboxDoc, LiveDoc, type Conversation, type Harness } from "@earendil-works/pi-durable";
import assert from "node:assert";
import { once } from "node:events";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  closeWorker,
  createWorkerTools,
  listWorkers,
  messageWorker,
  moveWorker,
  reopenWorker,
  startWorker,
  WorkersDoc,
  stopWorker,
} from "../src/core/agents/workers.ts";
import { noticeText, parseWorkerNotice, workerNotice } from "../src/api/notices.ts";
import {
  allEntries,
  callTools,
  cleanup,
  context,
  conversationOf,
  deliveryTaskId,
  fauxRole,
  lastMessage,
  open,
  route,
  setup,
  textOf,
  toolResults,
  waitFor,
} from "./support.ts";

afterEach(cleanup);

/** Kinds of the front's model-visible entries in order, with worker reports and updates by name. */
async function transcript(root: Parameters<typeof allEntries>[0]): Promise<string[]> {
  return (await allEntries(root)).flatMap((entry) => {
    const notice = workerNotice(entry);
    if (notice !== undefined)
      return [`${notice.status === "update" ? "update" : "worker"}:${notice.name}`];
    const message = entry.model?.[0];
    if (message === undefined || message.role === "system") return [];
    if (message.role === "assistant")
      return [message.content.some((part) => part.type === "toolCall") ? "call" : "answer"];
    return [message.role];
  });
}

/** Texts of the front's queued inputs, oldest first. */
async function queued(harness: Harness, root: Conversation): Promise<string[]> {
  const inbox = await harness.snapshot(InboxDoc, root.id, context);
  return (inbox?.items ?? []).map((item) =>
    item.mode !== "write" && typeof item.content === "string" ? item.content : "",
  );
}

/** Whether a faux request answers a worker report or update. */
function workerText(text: string): boolean {
  return text.startsWith("[Background worker ") || text.startsWith("[Worker ");
}

/** Wait until every delivery has reported and the front has answered. */
async function settle(harness: Harness, root: Conversation): Promise<void> {
  const state = await harness.snapshot(WorkersDoc, root.id, context);
  for (const delivery of state?.deliveries ?? [])
    await harness.waitForTask(delivery.taskId, context);
  await root.waitForIdle(context);
}

/** Worker reports (not updates) the front received. */
async function reports(root: Parameters<typeof allEntries>[0]) {
  return (await allEntries(root)).filter((entry) => {
    const status = workerNotice(entry)?.status;
    return status === "completed" || status === "failed";
  });
}

/** Inspect actual retained SQLite payloads, not total database-file size. */
function workerRevisions(directory: string) {
  const database = new DatabaseSync(join(directory, "monchu.sqlite"), { readOnly: true });
  try {
    return database
      .prepare(
        `SELECT r.kind, r.version, length(CAST(r.content AS BLOB)) AS bytes,
          CASE WHEN r.kind = 'delta' THEN (
            SELECT count(*) FROM json_each(r.content) AS op
            WHERE json_extract(op.value, '$[0]') = 's'
              AND json_type(op.value, '$[2]') = 'array'
          ) ELSE 0 END AS arrayReplacements
        FROM document_revisions AS r JOIN documents AS d ON d.id = r.document_id
        WHERE d.kind = ? ORDER BY r.seq`,
      )
      .all("monchu.workers");
  } finally {
    database.close();
  }
}

describe("background workers", () => {
  it("bounds completed records and deduplicates recent retries across restart", async () => {
    const value = await setup();
    value.faux.setResponses(
      // Each report gives the front a turn: one front answer per worker answer.
      Array.from({ length: 420 }, () => fauxAssistantMessage([fauxText("done")])),
    );
    let { harness, root } = await open(value);
    const workerId = await root.commit(
      (tx) => startWorker(tx, root.id, "w", "work", value.directory, "request:0", fauxRole),
      context,
    );
    for (let index = 0; index < 205; index++) {
      if (index > 0)
        await root.commit(
          (tx) => messageWorker(tx, root.id, "w", "work", `request:${index}`, "steer"),
          context,
        );
      await harness.waitForTask(await deliveryTaskId(harness, root.id, -1), context);
    }
    await root.waitForIdle(context);
    const before = await harness.snapshot(WorkersDoc, root.id, context);
    expect(before?.started).toBe(205);
    expect(before?.deliveries).toHaveLength(200);
    expect(before?.workers[0]?.reported).toHaveLength(200);
    expect(before?.deliveries.map((delivery) => delivery.requestId)).toEqual(
      Array.from({ length: 200 }, (_, index) => `request:${index + 5}`),
    );
    expect(await reports(root)).toHaveLength(205);
    await harness.close(context);
    const revisions = workerRevisions(value.directory);
    expect(revisions.length).toBeLessThanOrEqual(32);
    expect(revisions[0]?.kind).toBe("base");
    expect(revisions.every((revision) => revision.arrayReplacements === 0)).toBe(true);
    ({ harness, root } = await open(value));
    expect(await harness.snapshot(WorkersDoc, root.id, context)).toEqual(before);
    expect(
      await root.commit(
        (tx) =>
          startWorker(tx, root.id, "other", "ignored", value.directory, "request:204", fauxRole),
        context,
      ),
    ).toBe(workerId);
    await root.commit(
      (tx) => messageWorker(tx, root.id, "w", "ignored", "request:203", "steer"),
      context,
    );
    expect(await harness.snapshot(WorkersDoc, root.id, context)).toEqual(before);
    expect(value.reports).toEqual([]);
    await harness.close(context);
  }, 60_000);

  it("preserves more than 200 active deliveries through recovery and explicit cancellation", async () => {
    const value = await setup();
    value.faux.setResponses(
      Array.from({ length: 420 }, () => async (_request, options) => {
        const signal = options?.signal;
        if (signal === undefined) throw new Error("Worker hold requires cancellation");
        if (!signal.aborted) await once(signal, "abort");
        return fauxAssistantMessage([fauxText("cancelled worker hold")]);
      }),
    );
    let { harness, root } = await open(value);
    const workerId = await root.commit(
      (tx) => startWorker(tx, root.id, "w", "work", value.directory, "pending:0", fauxRole),
      context,
    );
    for (let index = 1; index < 205; index++)
      await root.commit(
        (tx) => messageWorker(tx, root.id, "w", "work", `pending:${index}`, "steer"),
        context,
      );
    const before = await harness.snapshot(WorkersDoc, root.id, context);
    expect(before?.deliveries).toHaveLength(205);
    await harness.close(context);
    ({ harness, root } = await open(value));
    expect(await harness.snapshot(WorkersDoc, root.id, context)).toEqual(before);
    await (await conversationOf(harness, workerId)).abort(context, { background: true });
    for (const delivery of before?.deliveries ?? [])
      await harness.waitForTask(delivery.taskId, context);
    const after = await harness.snapshot(WorkersDoc, root.id, context);
    expect(after?.started).toBe(205);
    expect(after?.deliveries).toHaveLength(200);
    expect(await reports(root)).toHaveLength(0);
    expect(value.reports).toEqual([]);
    await harness.close(context);
  }, 60_000);

  it("queues every report, beyond the recent window too, while the parent is busy", async () => {
    const value = await setup();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    value.faux.setResponses(
      Array.from({ length: 420 }, () => async (request) => {
        if (textOf(lastMessage(request.messages)) === "hold front") await held;
        return fauxAssistantMessage([fauxText("done")]);
      }),
    );
    const { harness, root } = await open(value);
    const front = await root.submit({ type: "input", content: "hold front" }, context);
    await root.commit(
      (tx) => startWorker(tx, root.id, "w", "work", value.directory, "held:0", fauxRole),
      context,
    );
    for (let index = 0; index < 205; index++) {
      if (index > 0)
        await root.commit(
          (tx) => messageWorker(tx, root.id, "w", "work", `held:${index}`, "steer"),
          context,
        );
      const taskId = await deliveryTaskId(harness, root.id, -1);
      await harness.waitForTask(taskId, context);
    }
    expect(await queued(harness, root)).toHaveLength(205);
    expect(await reports(root)).toHaveLength(0);
    release();
    await front.wait(context);
    await root.waitForIdle(context);
    expect(await reports(root)).toHaveLength(205);
    expect(value.reports).toEqual([]);
    await harness.close(context);
  }, 60_000);

  it("withdraws every queued report of a stopped worker, beyond the recent window too, and no other's", async () => {
    const value = await setup();
    const held = Promise.withResolvers<void>();
    value.faux.setResponses(
      Array.from({ length: 420 }, () => async (request) => {
        if (textOf(lastMessage(request.messages)) === "hold front") await held.promise;
        return fauxAssistantMessage([fauxText("done")]);
      }),
    );
    const { harness, root } = await open(value);
    const { id: second } = await harness.commit(
      (tx) => tx.createConversation({ ownership: { kind: "ownerless" } }),
      context,
    );
    const front = await root.submit({ type: "input", content: "hold front" }, context);
    for (const name of ["w", "other"]) {
      await root.commit(
        (tx) => startWorker(tx, root.id, name, "work", value.directory, `${name}:0`, fauxRole),
        context,
      );
      await harness.waitForTask(await deliveryTaskId(harness, root.id, -1), context);
    }
    for (let index = 1; index < 205; index++) {
      await root.commit(
        (tx) => messageWorker(tx, root.id, "w", "work", `w:${index}`, "steer"),
        context,
      );
      await harness.waitForTask(await deliveryTaskId(harness, root.id, -1), context);
    }
    // A worker handed to another root left its report here, and a new one took its name.
    await root.commit((tx) => moveWorker(tx, root.id, "other", second), context);
    await root.commit(
      (tx) => startWorker(tx, root.id, "other", "work", value.directory, "other:1", fauxRole),
      context,
    );
    await harness.waitForTask(await deliveryTaskId(harness, root.id, -1), context);
    expect(await queued(harness, root)).toHaveLength(207);
    await stopWorker(harness, root.id, "w", context);
    expect(await queued(harness, root)).toHaveLength(2);
    await stopWorker(harness, root.id, "other", context);
    expect((await queued(harness, root)).map((text) => parseWorkerNotice(text)?.name)).toEqual([
      "other",
    ]);
    held.resolve();
    await front.wait(context);
    await settle(harness, root);
    expect(value.reports).toEqual([]);
    await harness.close(context);
  }, 60_000);

  it("gives the idle front a turn after a worker report, and its answer follows", async () => {
    const value = await setup();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    route(value.faux, async (request) => {
      const last = lastMessage(request.messages);
      const text = textOf(last);
      if (text === "delegate")
        return fauxAssistantMessage([fauxToolCall("start_worker", { name: "w", task: "slow" })], {
          stopReason: "toolUse",
        });
      if (last?.role === "toolResult") return fauxAssistantMessage([fauxText("started")]);
      if (text === "slow") {
        await held;
        return fauxAssistantMessage([fauxText("worker result")]);
      }
      return fauxAssistantMessage([fauxText(`front saw ${text.split("\n", 1)[0]}`)]);
    });
    const { harness, root } = await open(value);
    await (await root.submit({ type: "input", content: "delegate" }, context)).wait(context);
    expect(await transcript(root)).toEqual(["user", "call", "toolResult", "answer"]);

    release();
    await settle(harness, root);
    expect(await transcript(root)).toEqual([
      "user",
      "call",
      "toolResult",
      "answer",
      "worker:w",
      "answer",
    ]);
    const entries = await allEntries(root);
    const [report, answer] = entries.slice(-2);
    assert(report !== undefined && answer !== undefined);
    expect(workerNotice(report)).toEqual({
      name: "w",
      status: "completed",
      text: "worker result",
    });
    expect(textOf(answer.model?.[0])).toBe(
      "front saw [Background worker w: completed; not a new user instruction]",
    );
    expect(value.reports).toEqual([]);
    await harness.close(context);
  });

  it("queues a report while the front is busy, then gives it one turn after the front's answer", async () => {
    // Slow streaming keeps the front's answer running while the worker finishes.
    const value = await setup({ tokensPerSecond: 40 });
    route(value.faux, (request) => {
      const last = lastMessage(request.messages);
      const text = textOf(last);
      if (last?.role === "toolResult")
        return fauxAssistantMessage([fauxText(`front ${"word ".repeat(80)}`)]);
      if (text === "delegate")
        return fauxAssistantMessage([fauxToolCall("start_worker", { name: "w", task: "quick" })], {
          stopReason: "toolUse",
        });
      if (workerText(text)) return fauxAssistantMessage([fauxText("noted")]);
      return fauxAssistantMessage([fauxText(`done ${text}`)]);
    });
    const { harness, root } = await open(value);

    const front = await root.submit({ type: "input", content: "delegate" }, context);
    // The report waits in the busy front's queue instead of landing inside its run.
    await waitFor(
      async () => (await harness.snapshot(InboxDoc, root.id, context))?.items.length === 1,
    );
    expect((await front.status(context)).status).toBe("placed");
    expect(await transcript(root)).not.toContain("worker:w");
    await settle(harness, root);

    expect(await transcript(root)).toEqual([
      "user",
      "call",
      "toolResult",
      "answer",
      "worker:w",
      "answer",
    ]);
    expect(value.reports).toEqual([]);
    await harness.close(context);
  });

  it("steers a sub-worker's update and report into its busy worker parent's run", async () => {
    const value = await setup();
    const call = (tool: string, args: Record<string, string>) =>
      fauxAssistantMessage([fauxToolCall(tool, args)], { stopReason: "toolUse" });
    route(value.faux, (request) => {
      const last = lastMessage(request.messages);
      const text = textOf(last);
      if (last?.role === "user" && text === "spawn")
        return call("start_worker", { name: "child", task: "quick child" });
      // The child posts and reports while this tool round still runs.
      if (last?.role === "toolResult" && last.toolName === "start_worker")
        return call("bash", { command: "sleep 2" });
      if (last?.role === "toolResult" && last.toolName === "bash")
        return fauxAssistantMessage([fauxText("child not seen")]);
      if (last?.role === "user" && text === "quick child")
        return call("post_update", { text: "halfway" });
      if (last?.role === "toolResult" && last.toolName === "post_update")
        return fauxAssistantMessage([fauxText("child done")]);
      if (last?.role === "user" && text.startsWith("[Worker child update"))
        return call("bash", { command: "true" });
      if (last?.role === "user" && text.startsWith("[Background worker child"))
        return fauxAssistantMessage([fauxText("saw child")]);
      return fauxAssistantMessage([fauxText("ok")]);
    });
    const { harness, root } = await open(value);
    const workerId = await root.commit(
      (tx) => startWorker(tx, root.id, "w", "spawn", value.directory, "start:0", fauxRole),
      context,
    );
    const worker = await conversationOf(harness, workerId);
    await waitFor(async () => (await reports(root)).length === 1);
    await settle(harness, worker);
    // Both joined the run right after its tool round, before it could answer without them.
    expect(await transcript(worker)).toEqual([
      "user",
      "call",
      "toolResult",
      "call",
      "toolResult",
      "update:child",
      "call",
      "toolResult",
      "worker:child",
      "answer",
    ]);
    expect(textOf((await reports(root))[0]?.model?.[0])).toContain("saw child");
    await settle(harness, root);
    expect(value.reports).toEqual([]);
    await harness.close(context);
  });

  it("lets an idle worker explicitly relay results when its helper wakes it", async () => {
    const value = await setup();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const call = (tool: string, args: Record<string, string>) =>
      fauxAssistantMessage([fauxToolCall(tool, args)], { stopReason: "toolUse" });
    route(value.faux, async (request) => {
      const last = lastMessage(request.messages);
      const text = textOf(last);
      if (last?.role === "user" && text === "spawn")
        return call("start_worker", { name: "child", task: "slow child" });
      if (last?.role === "toolResult" && last.toolName === "start_worker")
        return fauxAssistantMessage([fauxText("child started")]);
      if (last?.role === "user" && text === "slow child") {
        await held;
        return call("post_update", { text: "halfway" });
      }
      if (last?.role === "toolResult" && last.toolName === "post_update") {
        // The child finishes once the parent chooses to relay its update.
        if (request.messages.some((message) => textOf(message) === "slow child")) {
          await waitFor(async () =>
            (await allEntries(root)).some(
              (entry) => workerNotice(entry)?.text === "child is halfway",
            ),
          );
          return fauxAssistantMessage([fauxText("child done")]);
        }
        return fauxAssistantMessage([fauxText("local acknowledgement")]);
      }
      if (last?.role === "user" && text.startsWith("[Worker child update"))
        return call("post_update", { text: "child is halfway" });
      if (last?.role === "user" && text.startsWith("[Background worker child"))
        return call("post_update", { text: "child finished, all done" });
      return fauxAssistantMessage([fauxText("ok")]);
    });
    const { harness, root } = await open(value);
    await root.commit(
      (tx) => startWorker(tx, root.id, "w", "spawn", value.directory, "start:0", fauxRole),
      context,
    );
    await waitFor(async () => (await reports(root)).length === 1);
    // The worker chooses what to relay; its local acknowledgements never follow the updates to the front.
    release();
    await waitFor(async () =>
      (await allEntries(root)).some(
        (entry) => workerNotice(entry)?.text === "child finished, all done",
      ),
    );
    const state = await harness.snapshot(WorkersDoc, root.id, context);
    const record = state?.workers[0];
    assert(record !== undefined);
    const worker = await conversationOf(harness, record.conversationId);
    await settle(harness, worker);
    expect((await allEntries(root)).flatMap((entry) => workerNotice(entry) ?? [])).toEqual([
      { name: "w", status: "completed", text: "child started" },
      { name: "w", status: "update", text: "child is halfway" },
      { name: "w", status: "update", text: "child finished, all done" },
    ]);
    await settle(harness, root);
    expect(value.reports).toEqual([]);
    await harness.close(context);
  });

  it("does not deliver empty answers, then reports direct ask results once after restart", async () => {
    const value = await setup();
    route(value.faux, (request) => {
      const text = textOf(lastMessage(request.messages));
      if (text === "empty") return fauxAssistantMessage([fauxText(" \n ")]);
      return fauxAssistantMessage([fauxText("the build failed")]);
    });
    let { harness, root } = await open(value);
    await root.commit(
      (tx) => startWorker(tx, root.id, "w", "empty", value.directory, "empty:0", fauxRole),
      context,
    );
    await settle(harness, root);
    expect(await reports(root)).toHaveLength(0);
    await harness.close(context);
    ({ harness, root } = await open(value));
    await root.commit(
      (tx) => messageWorker(tx, root.id, "w", "real result", "result:0", "steer"),
      context,
    );
    await settle(harness, root);
    expect((await reports(root)).map((entry) => workerNotice(entry)?.text)).toEqual([
      "the build failed",
    ]);
    await harness.close(context);
    ({ harness, root } = await open(value));
    await settle(harness, root);
    expect(await reports(root)).toHaveLength(1);
    expect(value.reports).toEqual([]);
    await harness.close(context);
  });

  it("lets an idle worker keep a helper wake quiet without losing its later real result", async () => {
    const value = await setup();
    const call = (tool: string, args: Record<string, string>) =>
      fauxAssistantMessage([fauxToolCall(tool, args)], { stopReason: "toolUse" });
    let worker: Conversation;
    route(value.faux, async (request) => {
      const last = lastMessage(request.messages);
      const text = textOf(last);
      if (last?.role === "user" && text === "spawn")
        return call("start_worker", { name: "child", task: "helper" });
      if (last?.role === "toolResult" && last.toolName === "start_worker")
        return fauxAssistantMessage([fauxText("started")]);
      if (text === "helper") {
        await waitFor(async () => (await reports(root)).length === 1);
        return call("post_update", { text: "nothing changed" });
      }
      if (last?.role === "toolResult" && last.toolName === "post_update") {
        if (!request.messages.some((message) => textOf(message) === "helper"))
          return fauxAssistantMessage([fauxText("local acknowledgement")]);
        await waitFor(async () =>
          (await allEntries(worker)).some(
            (entry) => textOf(entry.model?.[0]) === "nothing new; still running",
          ),
        );
        await worker.waitForIdle(context);
        return fauxAssistantMessage([fauxText("proof passed")]);
      }
      if (last?.role === "user" && text.startsWith("[Worker child update")) {
        expect(text).toContain("stays local by default");
        return fauxAssistantMessage([fauxText("nothing new; still running")]);
      }
      if (last?.role === "user" && text.startsWith("[Background worker child"))
        return call("post_update", { text: "verified: proof passed" });
      return fauxAssistantMessage([fauxText("ok")]);
    });
    const { harness, root } = await open(value);
    const workerId = await root.commit(
      (tx) => startWorker(tx, root.id, "w", "spawn", value.directory, "start:0", fauxRole),
      context,
    );
    worker = await conversationOf(harness, workerId);
    await waitFor(async () =>
      (await allEntries(root)).some(
        (entry) => workerNotice(entry)?.text === "verified: proof passed",
      ),
    );
    await settle(harness, worker);
    await settle(harness, root);
    expect((await allEntries(root)).flatMap((entry) => workerNotice(entry) ?? [])).toEqual([
      { name: "w", status: "completed", text: "started" },
      { name: "w", status: "update", text: "verified: proof passed" },
    ]);
    expect(value.reports).toEqual([]);
    await harness.close(context);
  });

  it.each(["failure", "decision"])(
    "reports an idle worker's %s after a helper-only wake",
    async (kind) => {
      const value = await setup();
      const call = (tool: string, args: Record<string, string>) =>
        fauxAssistantMessage([fauxToolCall(tool, args)], { stopReason: "toolUse" });
      route(value.faux, async (request) => {
        const last = lastMessage(request.messages);
        const text = textOf(last);
        if (text === "spawn") return call("start_worker", { name: "child", task: "helper" });
        if (last?.role === "toolResult" && last.toolName === "start_worker")
          return fauxAssistantMessage([fauxText("started")]);
        if (text === "helper") {
          await waitFor(async () => (await reports(root)).length === 1);
          return fauxAssistantMessage([fauxText("helper finished")]);
        }
        if (last?.role === "user" && text.startsWith("[Background worker child"))
          return kind === "failure"
            ? fauxAssistantMessage([], {
                stopReason: "error",
                errorMessage: "worker failed after wake",
              })
            : fauxAssistantMessage([fauxText("NEEDS USER choose the next step")]);
        return fauxAssistantMessage([fauxText("ok")]);
      });
      const { harness, root } = await open(value);
      const id = await root.commit(
        (tx) => startWorker(tx, root.id, "w", "spawn", value.directory, "start:0", fauxRole),
        context,
      );
      await waitFor(async () => (await reports(root)).length === 2);
      await settle(harness, await conversationOf(harness, id));
      await settle(harness, root);
      const entry = (await reports(root)).at(-1);
      assert(entry !== undefined);
      const notice = workerNotice(entry);
      expect(notice?.status).toBe(kind === "failure" ? "failed" : "completed");
      expect(notice?.text).toContain(
        kind === "failure" ? "worker failed after wake" : "NEEDS USER",
      );
      expect(value.reports).toEqual([]);
      await harness.close(context);
    },
  );

  it("keeps worker notice bodies readable for both audiences", () => {
    const notice = { name: "helper", status: "completed", text: "result" } as const;
    expect(parseWorkerNotice(noticeText(notice))).toEqual(notice);
    expect(parseWorkerNotice(noticeText(notice, true))).toEqual(notice);
    expect(noticeText(notice, true)).toContain("stays local by default");
  });

  it("keeps helper-woken answers local for both asked and job-only workers", async () => {
    const value = await setup();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const call = (tool: string, args: Record<string, string>) =>
      fauxAssistantMessage([fauxToolCall(tool, args)], { stopReason: "toolUse" });
    route(value.faux, async (request) => {
      const last = lastMessage(request.messages);
      const text = textOf(last);
      if (last?.role === "user" && text.startsWith("spawn "))
        return call("start_worker", { name: "child", task: `slow ${text.slice(6)}` });
      if (last?.role === "toolResult" && last.toolName === "start_worker")
        return fauxAssistantMessage([fauxText("child started")]);
      if (last?.role === "user" && text.startsWith("slow ")) {
        await held;
        return fauxAssistantMessage([fauxText(`${text} done`)]);
      }
      if (last?.role === "user" && text === "job ping")
        return fauxAssistantMessage([fauxText("pong")]);
      if (last?.role === "user" && text.startsWith("[Background worker child"))
        return fauxAssistantMessage([fauxText(`finished: ${text.split("\n").at(-1)}`)]);
      return fauxAssistantMessage([fauxText("ok")]);
    });
    const { harness, root } = await open(value);
    // The front asked "asked"; a job alone started "job-only".
    await root.commit(
      (tx) => startWorker(tx, root.id, "asked", "spawn a", value.directory, "start:0", fauxRole),
      context,
    );
    await root.commit(
      (tx) =>
        startWorker(
          tx,
          root.id,
          "job-only",
          "spawn b",
          value.directory,
          "start:1",
          fauxRole,
          [],
          true,
        ),
      context,
    );
    await waitFor(async () => (await reports(root)).length === 1);
    // A job wakes the asked worker after the front's ask; that wake stays quiet.
    const ping = await root.commit(
      (tx) => messageWorker(tx, root.id, "asked", "job ping", "job:0", "followUp", true),
      context,
    );
    const asked = await conversationOf(harness, ping);
    await waitFor(async () =>
      (await allEntries(asked)).some((entry) => textOf(entry.model?.[0]) === "pong"),
    );
    await asked.waitForIdle(context);
    release();
    for (const worker of (await harness.snapshot(WorkersDoc, root.id, context))?.workers ?? [])
      await settle(harness, await conversationOf(harness, worker.conversationId));
    await settle(harness, root);
    // Ordinary helper-woken replies stay local regardless of who originally started the worker.
    expect((await reports(root)).map((entry) => workerNotice(entry))).toEqual([
      { name: "asked", status: "completed", text: "child started" },
    ]);
    expect(value.reports).toEqual([]);
    await harness.close(context);
  });

  it("stays silent about a sub-worker's update its busy worker never read", async () => {
    const value = await setup();
    const call = (tool: string, args: Record<string, string>) =>
      fauxAssistantMessage([fauxToolCall(tool, args)], { stopReason: "toolUse" });
    route(value.faux, (request) => {
      const last = lastMessage(request.messages);
      const text = textOf(last);
      if (last?.role === "user" && text === "spawn")
        return call("start_worker", { name: "child", task: "two updates" });
      if (last?.role === "toolResult" && last.toolName === "start_worker")
        return call("bash", { command: "sleep 2" });
      if (last?.role === "user" && text === "two updates")
        return call("post_update", { text: "one" });
      if (last?.role === "toolResult" && last.toolName === "post_update")
        return textOf(request.messages.at(-3)) === "two updates"
          ? call("post_update", { text: "two" })
          : fauxAssistantMessage([fauxText("child done")]);
      if (last?.role === "user" && workerText(text))
        return fauxAssistantMessage([fauxText(`saw ${text.split("\n").at(-1)}`)]);
      return fauxAssistantMessage([fauxText("ok")]);
    });
    const { harness, root } = await open(value);
    const workerId = await root.commit(
      (tx) => startWorker(tx, root.id, "w", "spawn", value.directory, "start:0", fauxRole),
      context,
    );
    const worker = await conversationOf(harness, workerId);
    await waitFor(async () => (await reports(root)).length === 1);
    await settle(harness, worker);
    await settle(harness, root);
    // "two" replaced unread "one"; the direct ask reports once, and the later helper-only wake stays local.
    expect((await reports(root)).map((entry) => workerNotice(entry))).toEqual([
      { name: "w", status: "completed", text: "saw two" },
    ]);
    expect(value.reports).toEqual([]);
    await harness.close(context);
  });

  it("reports once when the store closes while the report is queued", async () => {
    const value = await setup();
    let holding = true;
    route(value.faux, async (request, options) => {
      const text = textOf(lastMessage(request.messages));
      if (text === "hold front" && holding) {
        const signal = options?.signal;
        if (signal === undefined) throw new Error("Front hold requires cancellation");
        if (!signal.aborted) await once(signal, "abort");
        return fauxAssistantMessage([fauxText("cancelled front hold")]);
      }
      if (workerText(text)) return fauxAssistantMessage([fauxText("noted")]);
      return fauxAssistantMessage([fauxText(`done ${text}`)]);
    });
    let { harness, root } = await open(value);
    await root.submit({ type: "input", content: "hold front" }, context);
    await root.commit(
      (tx) => startWorker(tx, root.id, "w", "quick", value.directory, "queued:0", fauxRole),
      context,
    );
    await waitFor(
      async () => (await harness.snapshot(InboxDoc, root.id, context))?.items.length === 1,
    );
    await harness.close(context);

    holding = false;
    ({ harness, root } = await open(value));
    await settle(harness, root);
    expect(await transcript(root)).toEqual(["user", "answer", "worker:w", "answer"]);
    await harness.close(context);
    ({ harness, root } = await open(value));
    await settle(harness, root);
    expect(await reports(root)).toHaveLength(1);
    expect(value.reports).toEqual([]);
    await harness.close(context);
  });

  it("deliver one result after the store is closed and reopened mid-work", async () => {
    const value = await setup({ tokensPerSecond: 40 });
    route(value.faux, (request) => {
      const text = textOf(lastMessage(request.messages));
      if (text === "delegate")
        return fauxAssistantMessage([fauxToolCall("start_worker", { name: "w", task: "long" })], {
          stopReason: "toolUse",
        });
      if (lastMessage(request.messages)?.role === "toolResult")
        return fauxAssistantMessage([fauxText("started")]);
      if (workerText(text)) return fauxAssistantMessage([fauxText("noted")]);
      return fauxAssistantMessage([fauxText(`worker ${"step ".repeat(60)}`)]);
    });
    let { harness, root } = await open(value);
    await (await root.submit({ type: "input", content: "delegate" }, context)).wait(context);
    const [worker] = (await harness.snapshot(WorkersDoc, root.id, context))?.workers ?? [];
    assert(worker !== undefined);
    // Close while the worker is still streaming.
    await waitFor(async () => {
      const entries = await allEntries(await conversationOf(harness, worker.conversationId));
      return entries.some((entry) => entry.model?.[0]?.role === "user");
    });
    await harness.close(context);

    ({ harness, root } = await open(value));
    await settle(harness, root);
    expect(await reports(root)).toHaveLength(1);
    expect(await transcript(root)).toEqual([
      "user",
      "call",
      "toolResult",
      "answer",
      "worker:w",
      "answer",
    ]);
    await harness.close(context);
  });

  it("keeps a queued report through /abort, and answers it once", async () => {
    const value = await setup();
    let holding = true;
    route(value.faux, async (request, options) => {
      const text = textOf(lastMessage(request.messages));
      if (text === "hold front" && holding) {
        const signal = options?.signal;
        if (signal === undefined) throw new Error("Front hold requires cancellation");
        if (!signal.aborted) await once(signal, "abort");
        return fauxAssistantMessage([fauxText("cancelled front hold")]);
      }
      if (workerText(text)) return fauxAssistantMessage([fauxText("noted")]);
      return fauxAssistantMessage([fauxText(`done ${text}`)]);
    });
    const { harness, root } = await open(value);
    await root.submit({ type: "input", content: "hold front" }, context);
    await root.commit(
      (tx) => startWorker(tx, root.id, "w", "quick", value.directory, "abort:0", fauxRole),
      context,
    );
    await waitFor(
      async () => (await harness.snapshot(InboxDoc, root.id, context))?.items.length === 1,
    );
    holding = false;
    await root.abort(context);
    expect(await queued(harness, root)).toHaveLength(1);
    await root.submit({ type: "continue" }, context);
    await settle(harness, root);

    // The aborted run leaves no answer; the report starts the next one.
    expect(await transcript(root)).toEqual(["user", "worker:w", "answer"]);
    expect(value.reports).toEqual([]);
    await harness.close(context);
  });

  it("delivers a worker's post_update to the front, and rejects it from the front", async () => {
    const value = await setup();
    route(value.faux, (request) => {
      const last = lastMessage(request.messages);
      const text = textOf(last);
      if (text === "progress")
        return fauxAssistantMessage([fauxToolCall("post_update", { text: "halfway" })], {
          stopReason: "toolUse",
        });
      if (text === "front update")
        return fauxAssistantMessage([fauxToolCall("post_update", { text: "nope" })], {
          stopReason: "toolUse",
        });
      if (last?.role === "toolResult") return fauxAssistantMessage([fauxText(`after ${text}`)]);
      if (workerText(text)) return fauxAssistantMessage([fauxText("noted")]);
      return fauxAssistantMessage([fauxText(`done ${text}`)]);
    });
    const { harness, root } = await open(value);

    await (await root.submit({ type: "input", content: "front update" }, context)).wait(context);
    const rejected = (await allEntries(root)).find(
      (entry) => entry.model?.[0]?.role === "toolResult",
    )?.model?.[0];
    expect(rejected?.role === "toolResult" && rejected.isError).toBe(true);
    expect(textOf(rejected)).toContain("only available to background workers");

    await root.commit(
      (tx) => startWorker(tx, root.id, "w", "progress", value.directory, "update:0", fauxRole),
      context,
    );
    await settle(harness, root);
    const notices = (await allEntries(root)).flatMap((entry) => workerNotice(entry) ?? []);
    expect(notices).toEqual([
      { name: "w", status: "update", text: "halfway" },
      { name: "w", status: "completed", text: "after Update posted." },
    ]);
    expect(value.reports).toEqual([]);
    await harness.close(context);
  });

  it("lets a worker read the user's own messages to the front, without notices", async () => {
    const value = await setup();
    route(value.faux, (request) => {
      const last = lastMessage(request.messages);
      const text = textOf(last);
      if (text === "read them")
        return fauxAssistantMessage([fauxToolCall("user_messages", { limit: 2 })], {
          stopReason: "toolUse",
        });
      if (text === "front reads")
        return fauxAssistantMessage([fauxToolCall("user_messages", {})], {
          stopReason: "toolUse",
        });
      if (last?.role === "toolResult") return fauxAssistantMessage([fauxText(`read: ${text}`)]);
      if (workerText(text)) return fauxAssistantMessage([fauxText("noted")]);
      return fauxAssistantMessage([fauxText(`reply ${text}`)]);
    });
    const { harness, root } = await open(value);
    for (const content of ["first ask", "second ask", "third ask"])
      await (await root.submit({ type: "input", content }, context)).wait(context);
    await (await root.submit({ type: "input", content: "front reads" }, context)).wait(context);
    const rejected = (await allEntries(root)).findLast(
      (entry) => entry.model?.[0]?.role === "toolResult",
    )?.model?.[0];
    expect(textOf(rejected)).toContain("only available to workers");

    await root.commit(
      (tx) => startWorker(tx, root.id, "w", "read them", value.directory, "read:0", fauxRole),
      context,
    );
    await settle(harness, root);
    const report = (await allEntries(root))
      .flatMap((entry) => workerNotice(entry) ?? [])
      .find((notice) => notice.status === "completed");
    // The last two of the user's messages, oldest first, and no worker notice among them.
    expect(report?.text).toMatch(/^read: user · .*\nthird ask\n\nuser · .*\nfront reads$/s);
    expect(report?.text).not.toContain("second ask");
    expect(report?.text).not.toContain("reply");
    expect(value.reports).toEqual([]);
    await harness.close(context);
  });

  it("keeps one queued update per worker: a newer update withdraws the queued one", async () => {
    const value = await setup();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    route(value.faux, async (request) => {
      const last = lastMessage(request.messages);
      const text = textOf(last);
      if (text === "hold front") {
        await held;
        return fauxAssistantMessage([fauxText("front done")]);
      }
      const results = request.messages.filter((message) => message.role === "toolResult").length;
      if (text === "two updates" || (last?.role === "toolResult" && results === 1))
        return fauxAssistantMessage(
          [fauxToolCall("post_update", { text: results === 0 ? "one" : "two" })],
          { stopReason: "toolUse" },
        );
      if (workerText(text)) return fauxAssistantMessage([fauxText("noted")]);
      return fauxAssistantMessage([fauxText("worker done")]);
    });
    const { harness, root } = await open(value);
    await root.submit({ type: "input", content: "hold front" }, context);
    const workerId = await root.commit(
      (tx) => startWorker(tx, root.id, "w", "two updates", value.directory, "updates:0", fauxRole),
      context,
    );
    const worker = await conversationOf(harness, workerId);
    await waitFor(async () => {
      const entries = await allEntries(worker);
      return entries.some((entry) => textOf(entry.model?.[0]) === "worker done");
    });
    // The report queues too once the worker answers; updates are limited, reports are not.
    await waitFor(
      async () => (await harness.snapshot(InboxDoc, root.id, context))?.items.length === 2,
    );
    const items = await queued(harness, root);
    expect(items.map((text) => text.split("\n", 1)[0])).toEqual([
      "[Worker w update; not a new user instruction]",
      "[Background worker w: completed; not a new user instruction]",
    ]);
    expect(items[0]?.endsWith("\ntwo")).toBe(true);

    release();
    await settle(harness, root);
    const notices = (await allEntries(root)).flatMap((entry) => workerNotice(entry) ?? []);
    expect(notices).toEqual([
      { name: "w", status: "update", text: "two" },
      { name: "w", status: "completed", text: "worker done" },
    ]);
    expect(value.reports).toEqual([]);
    await harness.close(context);
  });

  it("leaves one queued update when a worker posts two in parallel", async () => {
    const value = await setup();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    route(value.faux, async (request) => {
      const text = textOf(lastMessage(request.messages));
      if (text === "hold front") {
        await held;
        return fauxAssistantMessage([fauxText("front done")]);
      }
      if (text === "parallel updates")
        return fauxAssistantMessage(
          [
            fauxToolCall("post_update", { text: "one" }),
            fauxToolCall("post_update", { text: "two" }),
          ],
          { stopReason: "toolUse" },
        );
      if (workerText(text)) return fauxAssistantMessage([fauxText("noted")]);
      return fauxAssistantMessage([fauxText("worker done")]);
    });
    const { harness, root } = await open(value);
    await root.submit({ type: "input", content: "hold front" }, context);
    await root.commit(
      (tx) =>
        startWorker(tx, root.id, "w", "parallel updates", value.directory, "parallel:0", fauxRole),
      context,
    );
    await waitFor(async () => (await queued(harness, root)).length === 2);
    expect((await queued(harness, root)).map((text) => text.split("\n", 1)[0])).toEqual([
      "[Worker w update; not a new user instruction]",
      "[Background worker w: completed; not a new user instruction]",
    ]);

    release();
    await settle(harness, root);
    expect((await allEntries(root)).flatMap((entry) => workerNotice(entry)?.status ?? [])).toEqual([
      "update",
      "completed",
    ]);
    expect(value.reports).toEqual([]);
    await harness.close(context);
  });

  it("withdraws a stopped worker's queued report and update", async () => {
    const value = await setup();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    route(value.faux, async (request) => {
      const last = lastMessage(request.messages);
      const text = textOf(last);
      if (text === "hold front") {
        await held;
        return fauxAssistantMessage([fauxText("front done")]);
      }
      if (text === "update then finish")
        return fauxAssistantMessage([fauxToolCall("post_update", { text: "halfway" })], {
          stopReason: "toolUse",
        });
      return fauxAssistantMessage([fauxText("worker done")]);
    });
    const { harness, root } = await open(value);
    await root.submit({ type: "input", content: "hold front" }, context);
    await root.commit(
      (tx) =>
        startWorker(tx, root.id, "w", "update then finish", value.directory, "stop:0", fauxRole),
      context,
    );
    await waitFor(async () => (await queued(harness, root)).length === 2);
    await stopWorker(harness, root.id, "w", context);
    expect(await queued(harness, root)).toEqual([]);

    release();
    await settle(harness, root);
    expect(await transcript(root)).toEqual(["user", "answer"]);
    expect(value.reports).toEqual([]);
    await harness.close(context);
  });
});

describe("worker lifecycle", () => {
  it("starts a worker on a profile or an explicit model, refuses unknown and unsupported choices, and never switches it on a message", async () => {
    const think = { provider: "faux", modelId: "faux-think" };
    const value = await setup(
      { models: [{ id: "faux-1" }, { id: "faux-think", reasoning: true }] },
      {
        quick: { ...think, thinkingLevel: "low", use: "small clear work" },
        deep: { ...think, thinkingLevel: "high", use: "hard work" },
      },
    );
    route(
      value.faux,
      callTools({
        "start quick": {
          tool: "start_worker",
          args: { name: "q", task: "work", profile: "quick" },
        },
        "start unknown": {
          tool: "start_worker",
          args: { name: "u", task: "work", profile: "nope" },
        },
        "start unsupported": {
          tool: "start_worker",
          args: { name: "x", task: "work", model: "faux/faux-1", thinking: "high" },
        },
        "start explicit": {
          tool: "start_worker",
          args: { name: "e", task: "work", profile: "deep", thinking: "medium" },
        },
        "message quick": { tool: "message_worker", args: { name: "q", message: "more" } },
        status: { tool: "worker_status", args: {} },
      }),
    );
    const { harness, root } = await open(value);
    for (const content of [
      "start quick",
      "start unknown",
      "start unsupported",
      "start explicit",
      "message quick",
      "status",
    ]) {
      await (await root.submit({ type: "input", content }, context)).wait(context);
      await settle(harness, root);
    }
    const results = (await toolResults(root)).map((result) => textOf(result));
    expect(results[0]).toMatch(/^Started q .* on faux\/faux-think, thinking low\.$/);
    expect(results[1]).toContain("No worker profile nope; profiles: quick, deep");
    expect(results[2]).toContain("faux/faux-1 does not support thinking high");
    expect(results[3]).toMatch(/on faux\/faux-think, thinking medium\.$/);
    expect(results[4]).toBe("Message committed for q.");
    // The front sees how long each worker has been idle and how big its context is.
    const status: unknown = JSON.parse(results[5] ?? "[]");
    expect(status).toMatchObject([
      { name: "q", idleMinutes: 0 },
      { name: "e", idleMinutes: 0 },
    ]);
    expect(results[5]).toMatch(/"contextTokens":\d+/);
    const workers = await listWorkers(harness, root.id, context);
    expect(workers.map(({ name, model, thinking }) => ({ name, model, thinking }))).toEqual([
      { name: "q", model: "faux/faux-think", thinking: "low" },
      { name: "e", model: "faux/faux-think", thinking: "medium" },
    ]);
    // The tools tell the front which profiles there are.
    const tools = (await root.agent(context)).tools;
    expect(tools.find((tool) => tool.name === "start_worker")?.description).toContain(
      "quick (faux/faux-think, thinking low): small clear work",
    );
    expect(tools.find((tool) => tool.name === "message_worker")?.parameters).not.toHaveProperty(
      "properties.profile",
    );
    expect(value.reports).toEqual([]);
    await harness.close(context);
  });

  it("reports a failed run once with its error, however many messages were queued into it", async () => {
    const value = await setup();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    route(value.faux, async (request) => {
      const text = textOf(lastMessage(request.messages));
      if (text === "hold worker") {
        await held;
        return fauxAssistantMessage([], {
          stopReason: "error",
          errorMessage: "Claude Code returned inconsistent tool-use stop reason",
        });
      }
      return fauxAssistantMessage([fauxText(`answered ${text.split("\n", 1)[0]}`)]);
    });
    const { harness, root } = await open(value);
    const workerId = await root.commit(
      (tx) => startWorker(tx, root.id, "w", "hold worker", value.directory, "start:0", fauxRole),
      context,
    );
    await waitFor(
      async () => (await harness.snapshot(LiveDoc, workerId, context))?.run !== undefined,
    );
    for (const [index, message] of ["first steer", "second steer"].entries())
      await root.commit(
        (tx) => messageWorker(tx, root.id, "w", message, `steer:${index}`, "steer"),
        context,
      );
    release();
    await settle(harness, root);
    const failures = (await allEntries(root))
      .flatMap((entry) => workerNotice(entry) ?? [])
      .filter((notice) => notice.status === "failed");
    expect(failures.map(({ name, status }) => ({ name, status }))).toEqual([
      { name: "w", status: "failed" },
    ]);
    expect(failures[0]?.text).toContain("inconsistent tool-use stop reason");
    await harness.close(context);
  });

  it("closes only an idle worker, hides it, rejects messages until reopened, and keeps it across restart", async () => {
    const value = await setup();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    route(value.faux, async (request) => {
      const text = textOf(lastMessage(request.messages));
      if (text === "hold worker") await held;
      return fauxAssistantMessage([fauxText(`answered ${text.split("\n", 1)[0]}`)]);
    });
    let { harness, root } = await open(value);
    const workerId = await root.commit(
      (tx) => startWorker(tx, root.id, "w", "hold worker", value.directory, "start:0", fauxRole),
      context,
    );
    await waitFor(
      async () => (await harness.snapshot(LiveDoc, workerId, context))?.run !== undefined,
    );
    await expect(root.commit((tx) => closeWorker(tx, root.id, "w"), context)).rejects.toThrow(
      "w is busy",
    );
    release();
    await settle(harness, root);
    expect(await root.commit((tx) => closeWorker(tx, root.id, "w"), context)).toBe(true);
    expect(await root.commit((tx) => closeWorker(tx, root.id, "w"), context)).toBe(false);

    expect(await listWorkers(harness, root.id, context)).toEqual([]);
    expect(await listWorkers(harness, root.id, context, true)).toMatchObject([
      { name: "w", closed: true, busy: false },
    ]);
    await expect(
      root.commit((tx) => messageWorker(tx, root.id, "w", "more", "more:0", "steer"), context),
    ).rejects.toThrow("w is closed; reopen it with reopen_worker first");
    await expect(
      root.commit(
        (tx) => startWorker(tx, root.id, "w", "new", value.directory, "start:1", fauxRole),
        context,
      ),
    ).rejects.toThrow("w is closed");
    // A retry of a message accepted before the close still resolves to the same worker.
    expect(
      await root.commit(
        (tx) => messageWorker(tx, root.id, "w", "hold worker", "start:0", "steer"),
        context,
      ),
    ).toBe(workerId);
    const history = await transcript(await conversationOf(harness, workerId));
    expect(history).toEqual(["user", "answer"]);

    await harness.close(context);
    ({ harness, root } = await open(value));
    expect(await listWorkers(harness, root.id, context)).toEqual([]);
    await root.commit((tx) => reopenWorker(tx, root.id, "w"), context);
    expect(await listWorkers(harness, root.id, context)).toMatchObject([
      { name: "w", closed: false },
    ]);
    await root.commit((tx) => messageWorker(tx, root.id, "w", "more", "more:1", "steer"), context);
    await settle(harness, root);
    // The reopened worker continues the same conversation.
    expect(await transcript(await conversationOf(harness, workerId))).toEqual([
      "user",
      "answer",
      "user",
      "answer",
    ]);
    await harness.close(context);
    ({ harness, root } = await open(value));
    expect(await listWorkers(harness, root.id, context)).toMatchObject([
      { name: "w", closed: false },
    ]);
    expect(value.reports).toEqual([]);
    await harness.close(context);
  });

  it("starts an idle worker's message on a fresh context with a handoff once its prompt cache expired", async () => {
    const value = await setup();
    const hour = 60 * 60_000;
    value.registry.install(
      createWorkerTools(
        () => fauxRole,
        {},
        [],
        () => hour,
      ),
    );
    const seen: Record<string, string[]> = {};
    route(value.faux, (request) => {
      const text = textOf(lastMessage(request.messages));
      seen[text] = request.messages.flatMap((message) =>
        message.role === "system" ? [] : [textOf(message)],
      );
      // The second answer dates from before the cache window, as if the worker had idled since.
      const timestamp = text === "second ask" ? Date.now() - hour : undefined;
      return fauxAssistantMessage(
        [fauxText(`answered ${text.split("\n", 1)[0]}`)],
        timestamp === undefined ? {} : { timestamp },
      );
    });
    const { harness, root } = await open(value);
    const workerId = await root.commit(
      (tx) => startWorker(tx, root.id, "w", "first ask", value.directory, "m:0", fauxRole),
      context,
    );
    await settle(harness, root);
    // Within the window the worker keeps its context.
    await root.commit(
      (tx) => messageWorker(tx, root.id, "w", "second ask", "m:1", "steer"),
      context,
    );
    await settle(harness, root);
    expect(seen["second ask"]).toEqual(["first ask", "answered first ask", "second ask"]);

    await root.commit(
      (tx) => messageWorker(tx, root.id, "w", "third ask", "m:2", "steer"),
      context,
    );
    await settle(harness, root);
    const [handoff, ask, ...rest] = seen["third ask"] ?? [];
    expect([ask, rest]).toEqual(["third ask", []]);
    expect(handoff).toContain("fresh context");
    expect(handoff).toContain("You are still w");
    expect(handoff).toContain("Your first brief began: first ask");
    expect(handoff).toContain("Your last answer:\nanswered second ask");
    // The handoff just written is the newest activity: another message now continues the fresh context.
    await root.commit(
      (tx) => messageWorker(tx, root.id, "w", "fourth ask", "m:3", "steer"),
      context,
    );
    await settle(harness, root);
    expect(seen["fourth ask"]?.slice(1)).toEqual(["third ask", "answered third ask", "fourth ask"]);
    expect(await transcript(await conversationOf(harness, workerId))).toHaveLength(9);
    expect(value.reports).toEqual([]);
    await harness.close(context);
  });

  it("flags a worker past its context cap in its report and status, and refuses it new asks", async () => {
    const value = await setup();
    // A cap of 1% of the faux model's 128000-token window: any worker is past it after one answer.
    value.registry.install(
      createWorkerTools(
        () => fauxRole,
        {},
        [],
        undefined,
        () => 1,
      ),
    );
    route(
      value.faux,
      callTools({
        more: { tool: "message_worker", args: { name: "w", message: "more" } },
        status: { tool: "worker_status", args: {} },
      }),
    );
    const { harness, root } = await open(value);
    await root.commit(
      (tx) => startWorker(tx, root.id, "w", "work", value.directory, "cap:0", fauxRole),
      context,
    );
    await settle(harness, root);
    const [report] = await reports(root);
    assert(report !== undefined);
    expect(workerNotice(report)?.text).toMatch(
      /^ok\n\n\[w is past its context cap \(\d+k of 1k\): hand its next ask to a fresh worker with start_worker and a handoff: intent, state, goal, vault note, workspace and artifacts\.\]$/,
    );
    let asked = 0;
    const ask = async (content: string) => {
      await (
        await root.submit({ type: "input", content, requestId: `${content}:${++asked}` }, context)
      ).wait(context);
      return (await toolResults(root)).at(-1);
    };
    const refused = await ask("more");
    expect(refused?.isError).toBe(true);
    expect(textOf(refused)).toContain("w is past its context cap");
    expect(textOf(refused)).toContain("stop_worker it first if it is still running");
    expect(JSON.parse(textOf(await ask("status")))).toMatchObject([
      { name: "w", contextCap: 1280, pastCap: true },
    ]);
    // Nothing reached the worker: its only ask is the first.
    expect(await harness.snapshot(WorkersDoc, root.id, context)).toMatchObject({ started: 1 });
    expect(value.reports).toEqual([]);
    await harness.close(context);
  });

  it("closes workers in a batch as soon as their reports arrive, reporting each name", async () => {
    const value = await setup();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    route(value.faux, async (request) => {
      const last = lastMessage(request.messages);
      const text = textOf(last);
      if (text === "hold front") await held;
      // The front closes both workers the moment the second report starts its turn.
      if (last?.role === "user" && text.includes("answered b"))
        return fauxAssistantMessage(
          [fauxToolCall("close_workers", { names: ["a", "b", "missing"] })],
          { stopReason: "toolUse" },
        );
      return fauxAssistantMessage([fauxText(`answered ${text.split("\n", 1)[0]}`)]);
    });
    const { harness, root } = await open(value);
    await root.commit(
      (tx) => startWorker(tx, root.id, "a", "a", value.directory, "start:a", fauxRole),
      context,
    );
    await waitFor(async () => (await reports(root)).length === 1);
    await root.waitForIdle(context);
    // b reports while the front is busy, so its delivery is still posting when the report starts the front's next turn.
    await root.submit({ type: "input", content: "hold front", requestId: "hold" }, context);
    await root.commit(
      (tx) => startWorker(tx, root.id, "b", "b", value.directory, "start:b", fauxRole),
      context,
    );
    await waitFor(
      async () => ((await harness.snapshot(InboxDoc, root.id, context))?.items.length ?? 0) > 0,
    );
    release();
    await waitFor(async () => (await toolResults(root)).length === 1);
    const result = (await toolResults(root))[0];
    expect(result?.isError).toBe(true);
    expect(textOf(result)).toContain("Closed a.\nClosed b.\nmissing: No worker named missing");
    expect(await listWorkers(harness, root.id, context)).toEqual([]);
    await settle(harness, root);
    expect(value.reports).toEqual([]);
    await harness.close(context);
  });

  it("refuses close_workers while a sub-worker is busy, then closes and lists through the front's tools", async () => {
    const value = await setup();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls: Record<
      string,
      { tool: string; args: Record<string, string | boolean | string[]> }
    > = {
      spawn: { tool: "start_worker", args: { name: "child", task: "hold child" } },
      close: { tool: "close_workers", args: { names: ["w"] } },
      status: { tool: "worker_status", args: { include_closed: true } },
      reopen: { tool: "reopen_worker", args: { name: "w" } },
    };
    route(value.faux, async (request) => {
      const text = textOf(lastMessage(request.messages));
      if (text === "hold child") await held;
      const call = lastMessage(request.messages)?.role === "user" ? calls[text] : undefined;
      return call === undefined
        ? fauxAssistantMessage([fauxText("ok")])
        : fauxAssistantMessage([fauxToolCall(call.tool, call.args)], { stopReason: "toolUse" });
    });
    const { harness, root } = await open(value);
    const workerId = await root.commit(
      (tx) => startWorker(tx, root.id, "w", "spawn", value.directory, "start:0", fauxRole),
      context,
    );
    const worker = await conversationOf(harness, workerId);
    await waitFor(async () => (await listWorkers(harness, workerId, context))[0]?.busy === true);
    await settle(harness, root);
    await worker.waitForIdle(context);
    let asked = 0;
    const ask = async (content: string) => {
      await (
        await root.submit({ type: "input", content, requestId: `${content}:${++asked}` }, context)
      ).wait(context);
      return (await toolResults(root)).at(-1);
    };
    const refused = await ask("close");
    expect(refused?.isError).toBe(true);
    expect(textOf(refused)).toContain("w has busy sub-workers: child");

    release();
    await waitFor(async () => (await listWorkers(harness, workerId, context))[0]?.busy === false);
    await settle(harness, worker);
    await settle(harness, root);
    const closed = await ask("close");
    expect(closed?.isError).toBe(false);
    expect(textOf(closed)).toBe("Closed w.");
    expect(textOf(await ask("status"))).toContain('"name":"w"');
    expect(textOf((await toolResults(root)).at(-1))).toContain('"closed":true');
    expect(await listWorkers(harness, root.id, context)).toEqual([]);
    expect(textOf(await ask("reopen"))).toBe("Reopened w.");
    expect(await listWorkers(harness, root.id, context)).toMatchObject([{ name: "w" }]);
    await settle(harness, root);
    expect(value.reports).toEqual([]);
    await harness.close(context);
  });
});
