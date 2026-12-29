import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  defineExtension,
  defineTool,
  LiveDoc,
  type Conversation,
  type Harness,
} from "@earendil-works/pi-durable";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { Monchu } from "../src/core/backend.ts";
import { autoCompactCommand, ContextCap } from "../src/core/context-cap.ts";
import { resolveSettings } from "../src/core/config.ts";
import { createContext, harnessSettings } from "../src/core/context.ts";
import { cleanup, context, lastMessage, open, route, setup, textOf, waitFor } from "./support.ts";

afterEach(cleanup);

describe("context cap", () => {
  it.each([
    [40, [], true],
    [undefined, [], false],
    [40, ["off"], false],
    [40, ["off", "on here"], true],
  ])(
    "with a cap of %s%% after /autocompact %j, an answer past it compacts at once: %s",
    async (percent, toggles, compacts) => {
      // A 200000-token window: its 40% is far below where Durable compacts on its own (about 150000).
      const value = await setup({ models: [{ id: "faux-1", contextWindow: 200_000 }] });
      route(value.faux, (request) => {
        const text = textOf(lastMessage(request.messages));
        return fauxAssistantMessage([
          fauxText(text.startsWith("ask") ? `answered ${text.slice(0, 5)}` : "the summary"),
        ]);
      });
      const { harness, root } = await open(value, { compaction: { keepRecentTokens: 10 } });
      const reports: unknown[] = [];
      const cap = new ContextCap(
        harness,
        value.models,
        (model) => percent && (model.contextWindow * percent) / 100,
        () => true,
        (error) => reports.push(error),
        context,
      );
      const observation = harness.observeCommits({
        advance: (publication) => cap.observe(publication),
        end: () => {},
      });
      const stop = () => observation.detach();
      const command = autoCompactCommand({
        settings: () => resolveSettings({ compaction: { maxContextPercent: 40 } }),
        models: value.models,
        save: async () => {},
      });
      const said: string[] = [];
      for (const toggle of toggles)
        await command.handler(toggle, {
          root: root.id,
          conversationId: root.id,
          caller: "person",
          ui: { notify: (line: string) => said.push(line), setStatus: () => {} },
          commit: (work) => harness.commit(work, context),
        });
      expect(said).toEqual(
        toggles.map((toggle) =>
          toggle === "off"
            ? "automatic compaction off everywhere · faux-1 compacts at 80k of its 200k window"
            : "automatic compaction on here · faux-1 compacts at 80k of its 200k window",
        ),
      );

      const first = await (
        await root.submit({ type: "input", content: "ask 1" }, context)
      ).wait(context);
      await root.waitForIdle(context);
      expect((await root.context(context)).head).toBeUndefined();
      const answer =
        first.status === "done" && first.type === "input"
          ? await harness.commit((tx) => tx.entry(AssistantEntry, first.answer), context)
          : undefined;
      const message = answer?.model?.[0];
      const used =
        message?.role === "assistant"
          ? message.usage.input + message.usage.cacheRead + message.usage.cacheWrite
          : 0;
      expect(used).toBeGreaterThan(0);
      expect(used).toBeLessThan(80_000);

      // Past 80000 tokens, at four characters a token.
      const filler = "y".repeat((80_000 - used + 2_000) * 4);
      await (
        await root.submit({ type: "input", content: `ask 2 ${filler}` }, context)
      ).wait(context);
      if (compacts) await waitFor(async () => (await root.context(context)).head !== undefined);
      else await root.waitForIdle(context);
      const { head, messages } = await root.context(context);
      expect(head?.kind).toBe(compacts ? "pi.compaction" : undefined);
      expect(messages.some((item) => textOf(item).includes("the summary"))).toBe(compacts);
      expect(messages.some((item) => textOf(item) === "ask 1")).toBe(!compacts);
      stop();
      expect(reports).toEqual([]);
      expect(value.reports).toEqual([]);
      await harness.close(context);
    },
  );

  it.each([
    [[], 6, true],
    [["off"], 5, false],
    [["off here"], 5, false],
    [["off"], 12, true],
  ])(
    "after /autocompact %j, a run of %i steps past the cap compacts between them and goes on: %s",
    async (toggles, length, compacts) => {
      // The cap is 40% of 200000 tokens. Five or six steps of about 25000 pass it and stay under the window. Twelve of
      // about 50000 would not: then the run compacts whatever /autocompact says, before a request outgrows the window.
      const step = "y".repeat(length === 12 ? 200_000 : 100_000);
      const value = await setup({ models: [{ id: "faux-1", contextWindow: 200_000 }] });
      const settings = resolveSettings({ compaction: { maxContextPercent: 40 } });
      value.registry.install(createContext(value.directory, {}).extension);
      value.registry.install(
        defineExtension({
          name: "test.big",
          tools: [
            defineTool({
              name: "big",
              description: "Big",
              parameters: Type.Object({}),
              outputLimits: { maxBytes: 1_000_000, maxLines: 10 },
              execute: async () => ({ output: [{ type: "text", text: step }] }),
            }),
          ],
        }),
      );
      let steps = 0;
      const sizes: number[] = [];
      route(value.faux, (request) => {
        if (textOf(lastMessage(request.messages)).startsWith("<conversation>"))
          return fauxAssistantMessage([fauxText("the summary")]);
        sizes.push(JSON.stringify(request.messages).length / 4);
        return ++steps <= length
          ? fauxAssistantMessage([fauxToolCall("big", {})], { stopReason: "toolUse" })
          : fauxAssistantMessage([fauxText("finished")]);
      });
      const { harness, root } = await open(
        value,
        harnessSettings(
          { settings, defaults: () => value.registry.snapshot().installed() },
          value.models,
        ),
      );
      const command = autoCompactCommand({
        settings: () => settings,
        models: value.models,
        save: async () => {},
      });
      for (const toggle of toggles)
        await command.handler(toggle, {
          root: root.id,
          conversationId: root.id,
          caller: "person",
          ui: { notify: () => {}, setStatus: () => {} },
          commit: (work) => harness.commit(work, context),
        });
      const settled = await (
        await root.submit({ type: "input", content: "go" }, context)
      ).wait(context);
      // One run, never cut: it took every step and answered.
      expect(settled.status).toBe("done");
      expect(steps).toBe(length + 1);
      const { head } = await root.context(context);
      expect(head?.kind).toBe(compacts ? "pi.compaction" : undefined);
      expect(Math.max(...sizes) < (toggles.length > 0 ? 190_000 : 120_000)).toBe(
        compacts || length === 5,
      );
      expect(value.reports).toEqual([]);
      await harness.close(context);
    },
  );

  it.each([
    ["once", 1, 7, 72_000, "pi.compaction"],
    // Small steps, up to the last ones before a request would wait for a summary.
    ["each time", 100, 33, 20_000, undefined],
  ])(
    "finishes a run past the cap whose summary fails %s",
    async (_label, failures, length, size, compacted) => {
      const value = await setup({ models: [{ id: "faux-1", contextWindow: 200_000 }] });
      const settings = resolveSettings({ compaction: { maxContextPercent: 20 } });
      value.registry.install(createContext(value.directory, {}).extension);
      value.registry.install(
        defineExtension({
          name: "test.big",
          tools: [
            defineTool({
              name: "big",
              description: "Big",
              parameters: Type.Object({}),
              outputLimits: { maxBytes: 1_000_000, maxLines: 10 },
              execute: async () => ({ output: [{ type: "text", text: "y".repeat(size) }] }),
            }),
          ],
        }),
      );
      let steps = 0;
      let summaries = 0;
      route(value.faux, (request) => {
        if (textOf(lastMessage(request.messages)).startsWith("<conversation>")) {
          return ++summaries <= failures
            ? fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid request" })
            : fauxAssistantMessage([fauxText("the summary")]);
        }
        return ++steps <= length
          ? fauxAssistantMessage([fauxToolCall("big", {})], { stopReason: "toolUse" })
          : fauxAssistantMessage([fauxText("finished")]);
      });
      const { harness, root } = await open(
        value,
        harnessSettings(
          { settings, defaults: () => value.registry.snapshot().installed() },
          value.models,
        ),
      );
      const run = await (
        await root.submit({ type: "input", content: "go" }, context)
      ).wait(context);
      expect(run.status).toBe("done");
      expect(steps).toBe(length + 1);
      // Tried again as the context grows, about every 32000 tokens, not at each request.
      expect(summaries).toBeGreaterThan(1);
      expect(summaries).toBeLessThan(6);
      expect((await root.context(context)).head?.kind).toBe(compacted);
      await harness.close(context);
    },
  );

  it("compacts after an answer past the cap when the run's own summary fails late", async () => {
    const value = await setup({ models: [{ id: "faux-1", contextWindow: 200_000 }] });
    const settings = resolveSettings({ compaction: { maxContextPercent: 20 } });
    value.registry.install(createContext(value.directory, {}).extension);
    value.registry.install(
      defineExtension({
        name: "test.big",
        tools: [
          defineTool({
            name: "big",
            description: "Big",
            parameters: Type.Object({}),
            outputLimits: { maxBytes: 1_000_000, maxLines: 10 },
            execute: async () => ({ output: [{ type: "text", text: "y".repeat(100_000) }] }),
          }),
        ],
      }),
    );
    const answered = Promise.withResolvers<void>();
    let steps = 0;
    let summaries = 0;
    route(value.faux, async (request) => {
      if (textOf(lastMessage(request.messages)).startsWith("<conversation>")) {
        if (++summaries > 1) return fauxAssistantMessage([fauxText("the summary")]);
        await answered.promise;
        return fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid request" });
      }
      return ++steps <= 3
        ? fauxAssistantMessage([fauxToolCall("big", {})], { stopReason: "toolUse" })
        : fauxAssistantMessage([fauxText("finished")]);
    });
    const { harness, root } = await open(
      value,
      harnessSettings(
        { settings, defaults: () => value.registry.snapshot().installed() },
        value.models,
      ),
    );
    const cap = new ContextCap(
      harness,
      value.models,
      () => 20,
      () => true,
      () => {},
      context,
    );
    const commits = harness.observeCommits({
      end: () => {},
      advance: (publication) => cap.observe(publication),
    });
    await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
    // Late: once whoever watches the answer has looked at the conversation.
    await root.waitForIdle(context);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(summaries).toBe(1);
    answered.resolve();
    await waitFor(async () => (await root.context(context)).head?.kind === "pi.compaction");
    commits.detach();
    await harness.close(context);
  });

  it("never compacts into a running turn: it summarizes only while idle, and a run keeps one context", async () => {
    // The faux model counts about four characters a token: 360000 characters take this one past 40% of the window
    // (80000) and stay short of where Durable compacts on its own (about 150000).
    const value = await setup({ models: [{ id: "faux-1", contextWindow: 200_000 }] });
    // Monchu's compaction hook, which declines the cap's compaction once a run has started.
    value.registry.install(createContext(value.directory, {}).extension);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let summarized!: () => void;
    const summary = new Promise<void>((resolve) => {
      summarized = resolve;
    });
    let harness!: Harness;
    let root!: Conversation;
    const rounds: string[][] = [];
    // Whether the conversation was running when each summary was asked for.
    const summaries: boolean[] = [];
    route(value.faux, async (request) => {
      const last = lastMessage(request.messages);
      const text = textOf(last);
      if (text === "ask 3" || last?.role === "toolResult")
        rounds.push(request.messages.map((message) => textOf(message).slice(0, 5)));
      if (text.startsWith("ask 2")) await held;
      if (text === "ask 3") {
        // Time for a compaction started at the last answer to finish before this run's next round.
        await Promise.race([summary, new Promise((resolve) => setTimeout(resolve, 1000))]);
        return fauxAssistantMessage([fauxToolCall("worker_status", {})], { stopReason: "toolUse" });
      }
      if (last?.role === "toolResult") return fauxAssistantMessage([fauxText("answered ask 3")]);
      if (text.startsWith("ask"))
        return fauxAssistantMessage([fauxText(`answered ${text.slice(0, 5)}`)]);
      summaries.push((await harness.snapshot(LiveDoc, root.id, context))?.run !== undefined);
      summarized();
      return fauxAssistantMessage([fauxText("the summary")]);
    });
    ({ harness, root } = await open(value, { compaction: { keepRecentTokens: 10 } }));
    const cap = new ContextCap(
      harness,
      value.models,
      () => 40,
      () => true,
      (error) => value.reports.push(error),
      context,
    );
    const observation = harness.observeCommits({
      advance: (publication) => cap.observe(publication),
      end: () => {},
    });
    const stop = () => observation.detach();
    await (await root.submit({ type: "input", content: "ask 1" }, context)).wait(context);
    const big = await root.submit(
      { type: "input", content: `ask 2 ${"y".repeat(360_000)}` },
      context,
    );
    await waitFor(
      async () => (await harness.snapshot(LiveDoc, root.id, context))?.run !== undefined,
    );
    const queued = await root.submit(
      { type: "input", content: "ask 3", whenBusy: "followUp" },
      context,
    );
    release();
    expect((await big.wait(context)).status).toBe("done");
    expect((await queued.wait(context)).status).toBe("done");
    // Both rounds of the queued ask ran on one context: no summary was placed between them.
    expect(rounds).toHaveLength(2);
    expect(rounds.map((round) => round.includes("ask 1"))).toEqual(
      rounds.map(() => rounds[0]?.includes("ask 1")),
    );
    // Summarized only while idle, and compacted by the end.
    await waitFor(async () => (await root.context(context)).head !== undefined);
    expect((await root.context(context)).head?.kind).toBe("pi.compaction");
    expect(summaries.length).toBeGreaterThan(0);
    expect(summaries.every((running) => !running)).toBe(true);
    stop();
    expect(value.reports).toEqual([]);
    await harness.close(context);
  });

  it("moves one model's cap past its default window, up to all it supports, and back", async () => {
    const value = await setup();
    const file = join(value.directory, "config.json");
    const astra = { provider: "openai-codex", modelId: "gpt-6.3-astra" };
    const config = { front: { ...astra, thinkingLevel: "low" }, settings: { theme: "dark" } };
    await writeFile(file, JSON.stringify(config));
    const backend = await Monchu.open(value.directory, value.faux.provider);
    try {
      const root = backend.root(await backend.currentRoot());
      const window = () => backend.model(astra)?.contextWindow;
      const other = backend.model({ ...astra, modelId: "gpt-6.2-sol" })?.contextWindow;
      expect(await root.command("autocompact", "")).toBe(
        "automatic compaction on here · gpt-6.3-astra compacts at 190k of its 272k window · /autocompact max opens 872k",
      );
      // A size the default window holds leaves the window alone.
      expect(await root.command("autocompact", "220k")).toBe(
        "automatic compaction on · gpt-6.3-astra compacts at 220k of its 272k window · /autocompact max opens 872k",
      );
      expect(await root.command("autocompact", "400")).toBe(
        "automatic compaction on · gpt-6.3-astra compacts at 400k of its 872k window",
      );
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
        ...config,
        settings: {
          theme: "dark",
          compaction: { compactAt: { "openai-codex/gpt-6.3-astra": 400_000 } },
        },
      });
      expect(window()).toBe(872_000);
      expect(backend.model({ ...astra, modelId: "gpt-6.2-sol" })?.contextWindow).toBe(other);
      await expect(root.command("autocompact", "1M")).rejects.toThrow(
        "gpt-6.3-astra holds at most 872k",
      );
      expect(await root.command("autocompact", "max")).toBe(
        "automatic compaction on · gpt-6.3-astra compacts at 823k of its 872k window",
      );
      await root.command("autocompact", "default");
      expect(window()).toBe(272_000);
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual(config);
    } finally {
      await backend.close();
    }
  });
});
