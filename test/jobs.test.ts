import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  configure,
  LiveDoc,
  UserEntry,
  type Conversation,
  type Harness,
  type JsonObject,
} from "@earendil-works/pi-durable";
import assert from "node:assert";
import { readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { JobsDoc, type JobEvent } from "../src/core/job-records.ts";
import { createJobs, nextSlot, parseCron } from "../src/core/jobs.ts";
import { shortId } from "../src/api/ids.ts";
import { parseJobNotice, workerNotice } from "../src/api/notices.ts";
import { RootsDoc } from "../src/core/agents/root-records.ts";
import { WorkersDoc } from "../src/core/agents/workers.ts";
import {
  allEntries,
  callTools,
  toolResults,
  cleanup,
  context,
  conversationOf,
  fauxRole,
  lastMessage,
  open,
  route,
  setup,
  textOf,
  waitFor,
} from "./support.ts";

afterEach(cleanup);

const local = (text: string) => new Date(text).getTime();

describe("cron", () => {
  it("finds the next local slot for steps, ranges, lists and weekdays", () => {
    const at = local("2026-10-16T09:58:30");
    expect(nextSlot(parseCron("*/15 * * * *"), at)).toBe(local("2026-10-16T10:00:00"));
    expect(nextSlot(parseCron("58 9 * * 1-5"), at)).toBe(local("2026-10-19T09:58:00"));
    expect(nextSlot(parseCron("0 8,20 * * *"), at)).toBe(local("2026-10-16T20:00:00"));
    expect(nextSlot(parseCron("@monthly"), at)).toBe(local("2026-11-01T00:00:00"));
    // Day of month or day of week, as cron reads both.
    expect(nextSlot(parseCron("0 0 20 * 0"), at)).toBe(local("2026-10-18T00:00:00"));
    expect(() => parseCron("61 * * * *")).toThrow(/minute/);
    expect(() => parseCron("* * *")).toThrow(/five fields/);
    expect(() => nextSlot(parseCron("0 0 30 2 *"), at)).toThrow(/no upcoming slot/);
  });

  it("skips a slot that a DST gap removes, and never goes back in the hour one repeats", () => {
    const tz = process.env.TZ;
    process.env.TZ = "America/New_York";
    try {
      expect(
        new Date(nextSlot(parseCron("30 2 * * *"), local("2026-03-08T00:00:00"))).getDate(),
      ).toBe(9);
      // The hour the clock repeats in autumn: 01:02 EST, whose next minute isn't 01:03 EDT, an hour ago.
      const second = Date.UTC(2026, 10, 1, 6, 2, 12);
      expect(nextSlot(parseCron("* * * * *"), second)).toBe(Date.UTC(2026, 10, 1, 6, 3));
      expect(nextSlot(parseCron("0 3 * * *"), second)).toBe(Date.UTC(2026, 10, 1, 8));
      // 01:30 comes twice that night: a job for every hour runs at both, one for 01:30 at the first.
      const first = Date.UTC(2026, 10, 1, 5, 30);
      expect(nextSlot(parseCron("30 * * * *"), first)).toBe(Date.UTC(2026, 10, 1, 6, 30));
      expect(nextSlot(parseCron("30 1 * * *"), first)).toBe(Date.UTC(2026, 10, 2, 6, 30));
    } finally {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    }
  });
});

/** Never during a test: only the baseline and run_now run a command job. */
const NEVER = "0 0 1 1 *";

/** Longer than `list` shows, so only `show` reads them back whole. */
const LONG_PROMPT = `${"say what's left for today, nothing done. ".repeat(20)}end there.`;
const LONG_COMMAND = `${"echo checking; ".repeat(20)}cat state.txt`;

const FRONT_CALLS: Record<string, { tool: string; args: JsonObject }> = {
  watch: {
    tool: "job",
    args: {
      action: "create",
      name: "pr",
      type: "command",
      schedule: NEVER,
      command: "cat state.txt",
      prompt: "check the PR",
    },
  },
  daily: {
    tool: "job",
    args: {
      action: "create",
      name: "brief",
      type: "agent",
      schedule: "0 9 * * *",
      prompt: "write the brief",
      model: "faux/faux-1",
      thinking: "off",
    },
  },
  "poll pr": { tool: "job", args: { action: "run_now", name: "pr" } },
  "pause pr": { tool: "job", args: { action: "pause", name: "pr" } },
  "resume pr": { tool: "job", args: { action: "resume", name: "pr" } },
  "delete pr": { tool: "job", args: { action: "delete", name: "pr" } },
  "delete other": { tool: "job", args: { action: "delete", name: "other" } },
  "start w": { tool: "start_worker", args: { name: "w", task: "make watch" } },
  "make watch": {
    tool: "job",
    args: {
      action: "create",
      name: "mine",
      type: "command",
      schedule: NEVER,
      command: "cat state.txt",
      prompt: "mine changed",
    },
  },
  "poll mine": { tool: "job", args: { action: "run_now", name: "mine" } },
  "agent for w": {
    tool: "job",
    args: {
      action: "create",
      name: "nudge",
      type: "agent",
      schedule: "@daily",
      prompt: "nudge",
      worker: "w",
      thinking: "off",
    },
  },
  "run brief": { tool: "job", args: { action: "run_now", name: "brief" } },
  list: { tool: "job", args: { action: "list" } },
  "long nudge": {
    tool: "job",
    args: {
      action: "create",
      name: "nudge",
      type: "agent",
      schedule: "30 7 * * 1-5",
      prompt: LONG_PROMPT,
      model: "faux/faux-1",
      thinking: "off",
    },
  },
  "long watch": {
    tool: "job",
    args: {
      action: "create",
      name: "sweep",
      type: "command",
      schedule: NEVER,
      command: LONG_COMMAND,
      prompt: "check the sweep",
      notify: ["front"],
    },
  },
  "show nudge": { tool: "job", args: { action: "show", name: "nudge" } },
  "show sweep": { tool: "job", args: { action: "show", name: "sweep" } },
  build: {
    tool: "job",
    args: {
      action: "create",
      name: "build",
      type: "bg",
      command: "echo compiling; sleep 1; echo built; exit 3",
      prompt: "see how the build went",
    },
  },
  long: {
    tool: "job",
    args: {
      action: "create",
      name: "long",
      type: "bg",
      command: "echo line1; echo line2; sleep 30 & echo $! > child.pid; wait",
    },
  },
  "secret watch": {
    tool: "job",
    args: {
      action: "create",
      name: "api",
      type: "command",
      schedule: NEVER,
      command: 'printf %s "$JOB_TOKEN" > seen.txt; cat state.txt; echo "token $JOB_TOKEN"',
    },
  },
  "poll api": { tool: "job", args: { action: "run_now", name: "api" } },
  "secret build": {
    tool: "job",
    args: { action: "create", name: "deploy", type: "bg", command: 'echo "using ${JOB_TOKEN}"' },
  },
  "tail long": { tool: "job", args: { action: "output", name: "long", lines: 1 } },
  "kill long": { tool: "job", args: { action: "kill", name: "long" } },
  "delete long": { tool: "job", args: { action: "delete", name: "long" } },
};

async function withJobs() {
  const value = await setup();
  const jobs = createJobs(() => fauxRole, value.directory, value.vault);
  value.registry.install(jobs.extension);
  await writeFile(join(value.directory, "state.txt"), "pending\n");
  /** What a job's worker answers; the front's requests follow `FRONT_CALLS`. */
  let answer = "ok";
  const jobMessages: string[] = [];
  const front = callTools(FRONT_CALLS);
  route(value.faux, (request) => {
    const text = textOf(lastMessage(request.messages));
    if (text.startsWith("[Job ")) {
      jobMessages.push(text);
      return fauxAssistantMessage(answer);
    }
    return front(request);
  });
  return {
    ...value,
    jobs,
    jobMessages,
    answer: (text: string) => {
      answer = text;
    },
  };
}

async function send(root: Conversation, message: string) {
  await (await root.submit({ type: "input", content: message }, context)).wait(context);
}

async function events(harness: Harness): Promise<readonly JobEvent[]> {
  return (await harness.snapshot(JobsDoc, context))?.events ?? [];
}

async function waitForEvent(harness: Harness, count: number) {
  await waitFor(async () => (await events(harness)).length >= count);
  return events(harness);
}

/** Worker reports the front received. */
async function reports(root: Conversation) {
  return (await allEntries(root)).flatMap((entry) => {
    const notice = workerNotice(entry);
    return notice === undefined ? [] : [notice];
  });
}

describe("jobs", () => {
  it("watches a command, wakes a fresh worker only on change, and tells the front only what needs the user", async () => {
    const value = await withJobs();
    const { harness, root } = await open(value);
    await send(root, "watch");
    // The first poll takes a baseline and wakes no one.
    expect(await waitForEvent(harness, 2)).toMatchObject([
      { job: "pr", kind: "created" },
      { job: "pr", kind: "fired", text: "baseline taken" },
    ]);
    expect((await harness.snapshot(WorkersDoc, root.id, context))?.workers ?? []).toEqual([]);

    // An unchanged poll wakes no model.
    await send(root, "poll pr");
    await waitFor(async () => (await harness.snapshot(JobsDoc, context))?.jobs[0]?.runs === 2);
    expect(await events(harness)).toHaveLength(2);
    expect(value.jobMessages).toEqual([]);

    // A change wakes the job's own worker; its plain answer stays out of the front.
    await writeFile(join(value.directory, "state.txt"), "approved\n");
    await send(root, "poll pr");
    const changed = await waitForEvent(harness, 3);
    expect(changed[2]).toMatchObject({ kind: "changed", worker: "job-pr" });
    await waitFor(() => value.jobMessages.length === 1);
    // Clients fold it to the job's name and what woke it, the prompt and output under them.
    const notice = parseJobNotice(value.jobMessages[0] ?? "");
    expect(notice).toMatchObject({ name: "pr", header: "change" });
    expect(notice?.text).toContain("check the PR");
    expect(notice?.text).toContain("approved");
    const worker = await conversationOf(
      harness,
      (await harness.snapshot(WorkersDoc, root.id, context))?.workers[0]?.conversationId ?? root.id,
    );
    await worker.waitForIdle(context);
    await root.waitForIdle(context);
    expect(await reports(root)).toEqual([]);

    // An answer that needs the user reaches the front.
    value.answer("NEEDS USER: review requested");
    await writeFile(join(value.directory, "state.txt"), "changes requested\n");
    await send(root, "poll pr");
    await waitFor(async () => (await reports(root)).length === 1);
    expect((await reports(root))[0]).toMatchObject({ name: "job-pr", status: "completed" });
    await harness.close(context);
  });

  it("keeps running a job past the runs one runner task serves, with a task that doesn't grow for good", async () => {
    const value = await withJobs();
    const { harness, root } = await open(value);
    await send(root, "watch");
    const job = async () => (await harness.snapshot(JobsDoc, context))?.jobs[0];
    await waitFor(async () => (await job())?.runs === 1);
    const first = (await job())?.taskId;
    for (let runs = 2; runs <= 102; runs++) {
      await harness.commit((tx) => value.jobs.controlJob(tx, "pr", "run_now"), context);
      await waitFor(async () => (await job())?.runs === runs);
    }
    const now = await job();
    expect(now?.taskId).not.toBe(first);
    expect(now).toMatchObject({ status: "active", runs: 102 });
    expect(now?.nextAt).toBeGreaterThan(Date.now());
    assert(first !== undefined);
    expect((await harness.getTask(first, context))?.state).toMatchObject({
      status: "terminal",
      outcome: { status: "completed" },
    });
    await harness.close(context);
  }, 60_000);

  it("keeps a job across restart, and pauses, resumes and deletes it", async () => {
    const value = await withJobs();
    let { harness, root } = await open(value);
    await send(root, "watch");
    await waitForEvent(harness, 2);
    await harness.close(context);

    ({ harness, root } = await open(value));
    await writeFile(join(value.directory, "state.txt"), "merged\n");
    await send(root, "poll pr");
    expect((await waitForEvent(harness, 3))[2]).toMatchObject({ kind: "changed" });

    await send(root, "pause pr");
    const paused = (await harness.snapshot(JobsDoc, context))?.jobs[0];
    assert(paused !== undefined);
    expect(paused.status).toBe("paused");
    await harness.waitForTask(paused.taskId, context);
    await send(root, "resume pr");
    const resumed = (await harness.snapshot(JobsDoc, context))?.jobs[0];
    assert(resumed !== undefined);
    expect(resumed.status).toBe("active");
    expect(resumed.taskId).not.toBe(paused.taskId);
    await send(root, "delete pr");
    await harness.waitForTask(resumed.taskId, context);
    expect((await harness.snapshot(JobsDoc, context))?.jobs).toEqual([]);
    expect((await events(harness)).map((event) => event.kind)).toEqual([
      "created",
      "fired",
      "changed",
      "paused",
      "resumed",
      "deleted",
    ]);
    await harness.close(context);
  });

  it("gives a scheduled job whose runner ended a new one, which runs it", async () => {
    const value = await withJobs();
    const { harness, root } = await open(value);
    await send(root, "watch");
    await waitForEvent(harness, 2);
    const job = (await harness.snapshot(JobsDoc, context))?.jobs[0];
    assert(job !== undefined);
    // Its runner ends without the job, as a fault would end it; another's too.
    await harness.abortTask(job.taskId, context);
    await harness.waitForTask(job.taskId, context);
    const other = { ...job, name: "other" };
    await harness.commit(async (tx) => {
      const { jobs } = await tx.doc(JobsDoc);
      jobs.push(other);
      // It ended on a slot, whose run may be what ended it.
      for (const each of jobs) each.nextAt = Date.now() - 3_600_000;
    }, context);
    expect((await harness.snapshot(JobsDoc, context))?.jobs[0]?.status).toBe("active");
    expect(await harness.commit((tx) => value.jobs.reviveJobs(tx), context)).toEqual([
      "pr",
      "other",
    ]);
    const revived = (await harness.snapshot(JobsDoc, context))?.jobs[0];
    assert(revived !== undefined);
    expect(revived.taskId).not.toBe(job.taskId);
    // It waits for the next slot instead of running that one again.
    expect(revived.nextAt).toBeGreaterThan(Date.now());
    await waitFor(
      async () => (await harness.getTask(revived.taskId, context))?.state.status === "sleeping",
    );
    expect((await harness.snapshot(JobsDoc, context))?.jobs[0]?.runs).toBe(job.runs);
    // The new runner takes run now, as the old one would have.
    await writeFile(join(value.directory, "state.txt"), "merged\n");
    await send(root, "poll pr");
    expect((await waitForEvent(harness, 5)).map((event) => event.kind)).toContain("changed");
    await send(root, "delete other");
    expect(await harness.commit((tx) => value.jobs.reviveJobs(tx), context)).toEqual([]);
    await harness.close(context);
  });

  it("schedules a cron job that waits for its slot and runs on demand", async () => {
    const value = await withJobs();
    const { harness, root } = await open(value);
    await send(root, "daily");
    const job = (await harness.snapshot(JobsDoc, context))?.jobs[0];
    await waitFor(
      async () => (await harness.snapshot(JobsDoc, context))?.jobs[0]?.nextAt !== undefined,
    );
    expect(
      new Date((await harness.snapshot(JobsDoc, context))?.jobs[0]?.nextAt ?? 0).getHours(),
    ).toBe(9);
    expect(job).toMatchObject({
      worker: { parentId: root.id, name: "job-brief" },
      role: { provider: "faux", modelId: "faux-1", thinkingLevel: "off" },
    });
    await send(root, "run brief");
    expect((await waitForEvent(harness, 2))[1]).toMatchObject({
      kind: "fired",
      text: "ran now",
      worker: "job-brief",
    });
    await waitFor(() => value.jobMessages.some((text) => text.includes("write the brief")));
    await harness.close(context);
  });

  it("reads back a job's whole definition, a long prompt and command uncut", async () => {
    const value = await withJobs();
    const { harness, root } = await open(value);
    await send(root, "long nudge");
    await send(root, "long watch");
    await send(root, "show nudge");
    const nudge = textOf((await toolResults(root)).at(-1));
    expect(nudge).toContain(`\nprompt:\n${LONG_PROMPT}`);
    expect(nudge).toContain("schedule: 30 7 * * 1-5");
    expect(nudge).toContain("worker: job-nudge");
    expect(nudge).toContain("model: faux/faux-1 (thinking off)");
    await send(root, "show sweep");
    const sweep = textOf((await toolResults(root)).at(-1));
    expect(sweep).toContain(`\ncommand:\n${LONG_COMMAND}\nprompt:\ncheck the sweep`);
    expect(sweep).toContain(`cwd: ${value.directory}`);
    expect(sweep).toContain("notify: front");
    await harness.close(context);
  });

  it("lets a worker create a job it owns, and wakes that worker", async () => {
    const value = await withJobs();
    const { harness, root } = await open(value);
    await send(root, "start w");
    await waitForEvent(harness, 2);
    expect((await harness.snapshot(JobsDoc, context))?.jobs[0]).toMatchObject({
      name: "mine",
      createdBy: "w",
      worker: { parentId: root.id, name: "w" },
    });
    await writeFile(join(value.directory, "state.txt"), "done\n");
    await send(root, "poll mine");
    expect((await waitForEvent(harness, 3))[2]).toMatchObject({ kind: "changed", worker: "w" });
    await waitFor(() => value.jobMessages.some((text) => text.includes("mine changed")));
    const workers = (await harness.snapshot(WorkersDoc, root.id, context))?.workers ?? [];
    expect(workers.map((worker) => worker.name)).toEqual(["w"]);
    // An existing worker keeps its model for life, so a job naming it can't pick one.
    await send(root, "agent for w");
    expect(textOf((await toolResults(root)).at(-1))).toContain("keeps for life");
    await send(root, "list");
    expect(textOf((await toolResults(root)).at(-1))).toMatch(/^- mine \(active\) command /);
    await harness.close(context);
  });
});

/** A second root, recorded like the backend records one. */
async function secondRoot(harness: Harness, directory: string): Promise<Conversation> {
  const id = await harness.commit(async (tx) => {
    const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
    await configure(tx, created.id, {
      model: { provider: "faux", modelId: "faux-1" },
      cwd: directory,
    });
    (await tx.doc(RootsDoc)).roots.push({
      id: created.id,
      label: "other",
      named: true,
      createdAt: Date.now(),
    });
    return created.id;
  }, context);
  return conversationOf(harness, id);
}

/** The job notices a conversation received as input. */
async function jobInputs(conversation: Conversation) {
  return (await allEntries(conversation)).flatMap((entry) => {
    const message = UserEntry.is(entry) ? entry.model?.[0] : undefined;
    if (message?.role !== "user" || typeof message.content !== "string") return [];
    const notice = parseJobNotice(message.content);
    return notice === undefined ? [] : [{ notice, text: message.content }];
  });
}

describe("job notify", () => {
  it("tells the fronts a job names, another root's too, with no worker in between", async () => {
    const value = await withJobs();
    const { harness, root } = await open(value);
    const other = await secondRoot(harness, value.directory);
    FRONT_CALLS["ci for other"] = {
      tool: "job",
      args: {
        action: "create",
        name: "ci",
        type: "bg",
        command: "echo green",
        prompt: "CI for the fix ended",
        notify: ["front", `root:${shortId(other.id)}`],
      },
    };
    await send(root, "ci for other");
    const ended = await waitForEvent(harness, 2);
    expect(ended[1]).toMatchObject({
      kind: "exited",
      worker: `front, root:${shortId(other.id)}`,
    });
    await waitFor(async () => (await jobInputs(other)).length === 1);
    await waitFor(async () => (await jobInputs(root)).length === 1);
    const [heard] = await jobInputs(other);
    expect(heard?.notice.name).toBe("ci");
    expect(heard?.notice.header).toMatch(/^bg exited 0 /);
    expect(heard?.notice.text).toContain("CI for the fix ended");
    expect(heard?.notice.text).toContain("green");
    // A front gets a front's guidance, not a worker's NEEDS USER rule.
    expect(heard?.text).not.toContain("NEEDS USER");
    // No worker was started or woken for it.
    expect((await harness.snapshot(WorkersDoc, root.id, context))?.workers ?? []).toEqual([]);
    await send(root, "list");
    expect(textOf((await toolResults(root)).at(-1))).toContain(
      `notify front, root:${shortId(other.id)}`,
    );
    await other.waitForIdle(context);
    await harness.close(context);
  });

  it("wakes the job's own worker too when notify names it, and refuses a target that isn't there", async () => {
    const value = await withJobs();
    const { harness, root } = await open(value);
    FRONT_CALLS["ci for me"] = {
      tool: "job",
      args: {
        action: "create",
        name: "mine",
        type: "bg",
        command: "echo built",
        notify: ["job-mine", "front"],
      },
    };
    FRONT_CALLS["ci for nobody"] = {
      tool: "job",
      args: { action: "create", name: "lost", type: "bg", command: "true", notify: ["nobody"] },
    };
    await send(root, "ci for nobody");
    expect(textOf((await toolResults(root)).at(-1))).toContain("no worker nobody");
    expect((await harness.snapshot(JobsDoc, context))?.jobs ?? []).toEqual([]);
    await send(root, "ci for me");
    expect((await waitForEvent(harness, 2))[1]).toMatchObject({ worker: "job-mine, front" });
    // The worker and the front each hear it once.
    await waitFor(() => value.jobMessages.length === 2);
    expect(value.jobMessages.filter((text) => text.includes("NEEDS USER"))).toHaveLength(1);
    await root.waitForIdle(context);
    await harness.close(context);
  });
  it("lets a worker at any depth notify itself and its parent by plain name, not the front", async () => {
    const value = await withJobs();
    const { harness, root } = await open(value);
    FRONT_CALLS["start top"] = { tool: "start_worker", args: { name: "top", task: "start mid" } };
    FRONT_CALLS["start mid"] = { tool: "start_worker", args: { name: "mid", task: "start leaf" } };
    FRONT_CALLS["start leaf"] = { tool: "start_worker", args: { name: "leaf", task: "leaf ci" } };
    FRONT_CALLS["leaf ci"] = {
      tool: "job",
      args: {
        action: "create",
        name: "deep",
        type: "bg",
        command: "echo green",
        notify: ["leaf", "mid"],
      },
    };
    await send(root, "start top");
    const ended = await waitForEvent(harness, 2);
    const workerUnder = async (parent: Conversation, name: string) => {
      const record = (await harness.snapshot(WorkersDoc, parent.id, context))?.workers.find(
        (item) => item.name === name,
      );
      assert(record !== undefined);
      return conversationOf(harness, record.conversationId);
    };
    const mid = await workerUnder(await workerUnder(root, "top"), "mid");
    const leaf = await workerUnder(mid, "leaf");
    expect((await harness.snapshot(JobsDoc, context))?.jobs[0]).toMatchObject({
      createdBy: "leaf",
      worker: { parentId: mid.id, name: "leaf" },
      notify: [
        { kind: "worker", parentId: mid.id, name: "leaf" },
        { kind: "worker", parentId: (await workerUnder(root, "top")).id, name: "mid" },
      ],
    });
    expect(ended[1]).toMatchObject({ kind: "exited", worker: "leaf, mid" });
    await waitFor(async () => (await jobInputs(leaf)).length === 1);
    await waitFor(async () => (await jobInputs(mid)).length === 1);
    expect((await jobInputs(mid))[0]?.notice.text).toContain("green");
    await root.waitForIdle(context);
    expect(await jobInputs(root)).toEqual([]);
    await harness.close(context);
  });
});

describe("job secrets", () => {
  const token = "job-token-value-42";

  it("gives a command job the secrets it names, and redacts them from what it keeps and sends", async () => {
    const value = await withJobs();
    await value.vault.set({ name: "JOB_TOKEN", kind: "value", value: token });
    const { harness, root } = await open(value);
    await send(root, "secret watch");
    await waitForEvent(harness, 2);
    expect(await readFile(join(value.directory, "seen.txt"), "utf8")).toBe(token);
    await writeFile(join(value.directory, "state.txt"), "rotated\n");
    await send(root, "poll api");
    expect((await waitForEvent(harness, 3))[2]).toMatchObject({ kind: "changed" });
    await waitFor(() => value.jobMessages.length === 1);
    expect(value.jobMessages[0]).toContain("rotated\ntoken [secret JOB_TOKEN]");
    expect(value.jobMessages[0]).not.toContain(token);
    expect((await value.vault.info("JOB_TOKEN"))?.usedAt).toBeTypeOf("number");
    await harness.close(context);
  });

  it("gives a bg job the secrets it names, and keeps them out of its log and message", async () => {
    const value = await withJobs();
    await value.vault.set({ name: "JOB_TOKEN", kind: "value", value: token });
    const { harness, root } = await open(value);
    await send(root, "secret build");
    expect((await waitForEvent(harness, 2))[1]).toMatchObject({
      kind: "exited",
      text: /^exited 0/,
    });
    await waitFor(() => value.jobMessages.length === 1);
    expect(value.jobMessages[0]).toContain("using [secret JOB_TOKEN]");
    expect(value.jobMessages[0]).not.toContain(token);
    const log = (await harness.snapshot(JobsDoc, context))?.jobs[0]?.log ?? "";
    expect(await readFile(log, "utf8")).toBe("using [secret JOB_TOKEN]\n");
    await harness.close(context);
  });
});

/** Whether a process with this pid still runs. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The pid the `long` process wrote, once it has. */
async function childPid(directory: string): Promise<number> {
  const file = join(directory, "child.pid");
  await waitFor(async () => existsSync(file) && (await readFile(file, "utf8")).trim() !== "");
  return Number((await readFile(file, "utf8")).trim());
}

describe("process jobs", () => {
  it("starts a command in the background and pings its worker once, with code and output, when it exits", async () => {
    const value = await withJobs();
    const { harness, root } = await open(value);
    await send(root, "build");
    // The tool returned while the command still runs.
    const started = (await harness.snapshot(JobsDoc, context))?.jobs[0];
    expect(started).toMatchObject({ type: "bg", status: "active" });
    expect(started?.ended).toBeUndefined();
    expect((await events(harness))[0]).toMatchObject({ kind: "started" });
    const ended = await waitForEvent(harness, 2);
    expect(ended[1]).toMatchObject({ kind: "exited", worker: "job-build" });
    expect(ended[1]?.text).toMatch(/^exited 3 after/);
    await waitFor(() => value.jobMessages.length === 1);
    expect(value.jobMessages[0]).toContain("bg exited 3");
    expect(value.jobMessages[0]).toContain("see how the build went");
    expect(value.jobMessages[0]).toMatch(/compiling\nbuilt/);
    const job = (await harness.snapshot(JobsDoc, context))?.jobs[0];
    expect(job).toMatchObject({ status: "done", ended: { reason: "exited", code: 3 } });
    expect(await readFile(job?.log ?? "", "utf8")).toBe("compiling\nbuilt\n");
    await harness.close(context);
  });

  it("steers a result into its busy worker's run, and the ask that run answers still reaches the front", async () => {
    const value = await withJobs();
    const front = callTools({
      "start builder": { tool: "start_worker", args: { name: "builder", task: "build and wait" } },
    });
    const call = (tool: string, args: JsonObject) =>
      fauxAssistantMessage([fauxToolCall(tool, args)], { stopReason: "toolUse" });
    route(value.faux, (request) => {
      const last = lastMessage(request.messages);
      const text = textOf(last);
      if (last?.role === "user" && text === "build and wait")
        return call("job", { action: "create", name: "ci", type: "bg", command: "echo green" });
      // The job ends while this tool round still runs.
      if (last?.role === "toolResult" && last.toolName === "job")
        return call("bash", { command: "sleep 2" });
      if (last?.role === "toolResult" && last.toolName === "bash")
        return fauxAssistantMessage("built, CI not seen");
      if (last?.role === "user" && text.startsWith("[Job "))
        return fauxAssistantMessage("built, CI green");
      return front(request);
    });
    const { harness, root } = await open(value);
    await send(root, "start builder");
    // Placed after the tool round, the result is answered in the same run as the ask.
    await waitFor(async () => (await reports(root)).length === 1);
    expect((await reports(root))[0]).toMatchObject({
      name: "builder",
      status: "completed",
      text: "built, CI green",
    });
    const worker = await conversationOf(
      harness,
      (await harness.snapshot(WorkersDoc, root.id, context))?.workers[0]?.conversationId ?? root.id,
    );
    await worker.waitForIdle(context);
    const answers = (await allEntries(worker)).flatMap((entry) => {
      const message = entry.model?.[0];
      return message?.role === "assistant" ? [textOf(message)].filter(Boolean) : [];
    });
    expect(answers).toEqual(["built, CI green"]);
    await root.waitForIdle(context);
    await harness.close(context);
  });

  it("reports the front's ask that joined a job-woken run, though the job's own delivery stays quiet", async () => {
    const value = await withJobs();
    const front = callTools({
      go: { tool: "job", args: { action: "create", name: "go", type: "bg", command: "true" } },
      "ask go": { tool: "message_worker", args: { name: "job-go", message: "status?" } },
    });
    route(value.faux, (request) => {
      const last = lastMessage(request.messages);
      const text = textOf(last);
      if (last?.role === "user" && text.startsWith("[Job ")) {
        value.jobMessages.push(text);
        return fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 3" })], {
          stopReason: "toolUse",
        });
      }
      if (last?.role === "user" && text === "status?") return fauxAssistantMessage("all fine");
      if (last?.role === "toolResult" && last.toolName === "bash")
        return fauxAssistantMessage("quietly done");
      return front(request);
    });
    const { harness, root } = await open(value);
    await send(root, "go");
    // The job starts its worker; while that run sleeps, the front's message steers into it.
    await waitFor(() => value.jobMessages.length === 1);
    await send(root, "ask go");
    await waitFor(async () => (await reports(root)).length === 1);
    expect((await reports(root))[0]).toMatchObject({ name: "job-go", text: "all fine" });
    await root.waitForIdle(context);
    await harness.close(context);
  });

  it("shows a running process's output, kills it on request, and deletes it with its log", async () => {
    const value = await withJobs();
    const { harness, root } = await open(value);
    await send(root, "long");
    const pid = await childPid(value.directory);
    await send(root, "tail long");
    expect(textOf((await toolResults(root)).at(-1))).toMatch(/running .*\nline2$/);
    await send(root, "kill long");
    expect((await waitForEvent(harness, 2))[1]).toMatchObject({
      kind: "killed",
      worker: "job-long",
    });
    // Git Bash reports its own pids, which Node cannot signal on Windows.
    if (process.platform !== "win32") await waitFor(() => !alive(pid));
    await waitFor(() => value.jobMessages.some((text) => text.includes("bg killed")));
    const log = (await harness.snapshot(JobsDoc, context))?.jobs[0]?.log ?? "";
    await send(root, "delete long");
    expect((await harness.snapshot(JobsDoc, context))?.jobs).toEqual([]);
    expect(existsSync(log)).toBe(false);
    await harness.close(context);
  });

  it("kills a running process when Monchu closes, and reports it interrupted once after reopening", async () => {
    const value = await withJobs();
    let { harness, root } = await open(value);
    await send(root, "long");
    const pid = await childPid(value.directory);
    await harness.close(context);
    // Git Bash reports its own pids, which Node cannot signal on Windows.
    if (process.platform !== "win32") await waitFor(() => !alive(pid));

    ({ harness, root } = await open(value));
    expect((await waitForEvent(harness, 2))[1]).toMatchObject({
      kind: "interrupted",
      worker: "job-long",
    });
    await waitFor(() => value.jobMessages.length === 1);
    expect(value.jobMessages[0]).toContain("bg interrupted");
    expect(value.jobMessages[0]).toContain("line2");
    await root.waitForIdle(context);
    await harness.close(context);

    // Another restart neither starts it again nor pings twice.
    ({ harness, root } = await open(value));
    await harness.waitForIdle(context);
    expect((await events(harness)).map((event) => event.kind)).toEqual(["started", "interrupted"]);
    expect((await harness.snapshot(JobsDoc, context))?.jobs[0]?.status).toBe("done");
    await harness.close(context);
  });
});

describe("stopping and closing a job's worker", () => {
  it("kills the bg command a stopped worker started, so its end does not start the worker again", async () => {
    const value = await withJobs();
    const front = callTools({
      "start builder": { tool: "start_worker", args: { name: "builder", task: "build" } },
      "stop builder": { tool: "stop_worker", args: { name: "builder" } },
      "close builder": { tool: "close_workers", args: { names: ["builder"] } },
    });
    const call = (tool: string, args: JsonObject) =>
      fauxAssistantMessage([fauxToolCall(tool, args)], { stopReason: "toolUse" });
    route(value.faux, (request) => {
      const last = lastMessage(request.messages);
      const text = textOf(last);
      if (last?.role === "user" && text === "build")
        return call("job", {
          action: "create",
          name: "replay",
          type: "bg",
          // Ends by itself soon after the stop, as a long replay did.
          command: "sleep 2 & echo $! > child.pid; wait; echo replayed",
        });
      if (last?.role === "toolResult" && last.toolName === "job")
        return call("bash", { command: "sleep 30" });
      if (last?.role === "user" && text.startsWith("[Job ")) {
        value.jobMessages.push(text);
        return fauxAssistantMessage("back at it");
      }
      return front(request);
    });
    const { harness, root } = await open(value);
    await send(root, "start builder");
    const pid = await childPid(value.directory);
    const workerId =
      (await harness.snapshot(WorkersDoc, root.id, context))?.workers[0]?.conversationId ?? root.id;
    await waitFor(async () =>
      ((await harness.snapshot(LiveDoc, workerId, context))?.tools ?? []).some(
        (tool) => tool.name === "bash" && tool.status === "running",
      ),
    );

    await send(root, "stop builder");
    expect(textOf((await toolResults(root)).at(-1))).toBe(
      "Stopped builder. Killed its bg jobs replay.",
    );
    const killed = (await waitForEvent(harness, 2))[1];
    expect(killed).toMatchObject({ job: "replay", kind: "killed" });
    expect(killed?.text).toMatch(/: its worker was stopped$/);
    expect(killed?.worker).toBeUndefined();
    // Git Bash reports its own pids, which Node cannot signal on Windows.
    if (process.platform !== "win32") await waitFor(() => !alive(pid));

    // Past the time the command would have ended by itself, nothing has woken the worker.
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(value.jobMessages).toEqual([]);
    expect((await harness.snapshot(LiveDoc, workerId, context))?.run).toBeUndefined();
    await send(root, "close builder");
    expect(textOf((await toolResults(root)).at(-1))).toBe("Closed builder.");
    expect((await harness.snapshot(WorkersDoc, root.id, context))?.workers[0]?.closed).toBe(true);
    await root.waitForIdle(context);
    await harness.close(context);
  });

  it("keeps a stopped worker's bg command running for the others it notifies, no longer waking the worker", async () => {
    const value = await withJobs();
    const front = callTools({
      "start builder": { tool: "start_worker", args: { name: "builder", task: "watch ci" } },
      "stop builder": { tool: "stop_worker", args: { name: "builder" } },
    });
    const call = (tool: string, args: JsonObject) =>
      fauxAssistantMessage([fauxToolCall(tool, args)], { stopReason: "toolUse" });
    route(value.faux, (request) => {
      const last = lastMessage(request.messages);
      const text = textOf(last);
      if (last?.role === "user" && text === "watch ci")
        return call("job", {
          action: "create",
          name: "ci",
          type: "bg",
          command: "sleep 2; echo green",
          notify: ["front", "builder"],
        });
      if (last?.role === "toolResult" && last.toolName === "job")
        return call("bash", { command: "sleep 30" });
      if (last?.role === "user" && text.startsWith("[Job ")) return fauxAssistantMessage("seen");
      return front(request);
    });
    const { harness, root } = await open(value);
    await send(root, "start builder");
    const workerId =
      (await harness.snapshot(WorkersDoc, root.id, context))?.workers[0]?.conversationId ?? root.id;
    await waitFor(async () =>
      ((await harness.snapshot(LiveDoc, workerId, context))?.tools ?? []).some(
        (tool) => tool.name === "bash" && tool.status === "running",
      ),
    );

    await send(root, "stop builder");
    expect(textOf((await toolResults(root)).at(-1))).toBe(
      "Stopped builder. Its bg jobs ci keep running for the others they notify, no longer waking it.",
    );
    const ended = (await waitForEvent(harness, 2))[1];
    expect(ended).toMatchObject({ job: "ci", kind: "exited", worker: "front" });
    await waitFor(async () => (await jobInputs(root)).length === 1);
    expect((await jobInputs(root))[0]?.text).toContain("green");
    expect(await jobInputs(await conversationOf(harness, workerId))).toEqual([]);
    expect((await harness.snapshot(LiveDoc, workerId, context))?.run).toBeUndefined();
    await root.waitForIdle(context);
    await harness.close(context);
  });

  it("names the scheduled jobs that still wake a stopped or closed worker, which reopen it", async () => {
    const value = await withJobs();
    const front = callTools({
      ...FRONT_CALLS,
      "stop w": { tool: "stop_worker", args: { name: "w" } },
      "close w": { tool: "close_workers", args: { names: ["w"] } },
    });
    route(value.faux, (request) => {
      const text = textOf(lastMessage(request.messages));
      if (text.startsWith("[Job ")) {
        value.jobMessages.push(text);
        return fauxAssistantMessage("ok");
      }
      return front(request);
    });
    const { harness, root } = await open(value);
    await send(root, "start w");
    await waitForEvent(harness, 2);
    const workerId =
      (await harness.snapshot(WorkersDoc, root.id, context))?.workers[0]?.conversationId ?? root.id;
    await (await conversationOf(harness, workerId)).waitForIdle(context);

    await send(root, "stop w");
    const advice =
      "Before another worker takes its line, re-create them for that worker, or pause or delete them.";
    expect(textOf((await toolResults(root)).at(-1))).toBe(
      `Stopped w. Its jobs still wake w: mine (command ${NEVER}). ${advice}`,
    );
    await send(root, "close w");
    expect(textOf((await toolResults(root)).at(-1))).toBe(
      `Closed w. Its jobs still wake w, reopening it: mine (command ${NEVER}). ${advice}`,
    );

    // As the close said: the job's next wake reopens the worker and runs it.
    await writeFile(join(value.directory, "state.txt"), "done\n");
    await send(root, "poll mine");
    await waitFor(() => value.jobMessages.some((text) => text.includes("mine changed")));
    expect(
      (await harness.snapshot(WorkersDoc, root.id, context))?.workers[0]?.closed,
    ).toBeUndefined();
    await root.waitForIdle(context);
    await harness.close(context);
  });
});
