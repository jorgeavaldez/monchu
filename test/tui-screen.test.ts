import { createProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Monchu } from "../src/core/backend.ts";
import { openDevMonchu } from "../src/core/dev-faux.ts";
import { loadConfig } from "../src/core/config.ts";
import { monchuHome } from "../src/core/home.ts";
import { runTerminal } from "../src/tui/app.ts";
import { initTheme } from "../src/tui/theme/theme.ts";
import { MonchuTui } from "../src/tui/view.ts";
import {
  cleanup,
  context,
  fauxRole,
  lastMessage,
  open,
  prepareHome,
  route,
  setup,
  textOf,
  viewState,
  waitFor,
  front,
} from "./support.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";
import { shortId } from "../src/api/ids.ts";

/** The footer's name of the shown root, as `withTerminal` opens it. */
let shownRoot = "";

async function withTerminal(
  columns: number,
  theme: string,
  test: (screen: VirtualTerminal, backend: Monchu, home: string) => Promise<void>,
): Promise<void> {
  await setup();
  const home = await mkdtemp(join(tmpdir(), "monchu-smoke-"));
  prepareHome(home);
  const screen = new VirtualTerminal(columns, 40);
  let backend: Monchu | undefined;
  let running: Promise<"quit" | "restart"> | undefined;
  try {
    process.env.MONCHU_DEV_HOME = home;
    await mkdir(join(home, "memories"));
    await mkdir(join(home, "skills"));
    for (const file of [
      "SOUL.md",
      "AGENTS.md",
      "DEVICES.md",
      "memories/USER.md",
      "memories/MEMORY.md",
    ])
      await writeFile(join(home, file), "Smoke home context");
    backend = await openDevMonchu(await monchuHome(true));
    const config = await loadConfig(home);
    await writeFile(
      join(home, "config.json"),
      JSON.stringify({ ...config, settings: { theme }, chosen: undefined }),
    );
    await backend.reload();
    const rootId = await backend.currentRoot();
    shownRoot = `• ${rootId}`;
    running = runTerminal(backend, rootId, screen);
    await Promise.race([waitFor(() => screen.started), running]);
    await visible(screen, "/help · home");
    await test(screen, backend, home);
  } finally {
    try {
      if (running !== undefined) {
        // Ctrl-C closes a panel a failed test left open, or clears the editor, so /quit reaches the editor.
        screen.sendInput("\x03");
        send(screen, "/quit");
        await running;
      }
    } finally {
      try {
        await backend?.close();
      } finally {
        await cleanup();
      }
    }
  }
  expect(screen.stopped).toBe(true);
}

function send(screen: VirtualTerminal, text: string): void {
  screen.sendInput(text);
  screen.sendInput("\r");
}

async function visible(screen: VirtualTerminal, text: string): Promise<string[]> {
  let lines: string[] = [];
  try {
    await waitFor(async () => {
      lines = await screen.flushAndGetViewport();
      return lines.join("\n").includes(text);
    });
  } catch (error) {
    throw new Error(`Missing visible text ${JSON.stringify(text)}:\n${lines.join("\n")}`, {
      cause: error,
    });
  }
  return lines;
}

it("rejects the real Monchu home before configuring resources or opening storage in dev mode", async () => {
  const previousHome = process.env.MONCHU_DEV_HOME;
  try {
    process.env.MONCHU_DEV_HOME = join(homedir(), ".monchu");
    await expect(monchuHome(true)).rejects.toThrow("MONCHU_DEV_HOME must be");
  } finally {
    if (previousHome === undefined) delete process.env.MONCHU_DEV_HOME;
    else process.env.MONCHU_DEV_HOME = previousHome;
  }
});

it("shows reload errors, retains settings on failure, and recovers on the next reload", async () => {
  await withTerminal(60, "dark", async (screen, backend, home) => {
    const path = join(home, "config.json");
    const original = await readFile(path, "utf8");
    const settings = backend.settings;
    await writeFile(
      path,
      JSON.stringify({
        settings: { theme: "light", httpIdleTimeoutMs: 0.5 },
      }),
    );
    send(screen, "/reload");
    await visible(screen, "settings.httpIdleTimeoutMs");
    expect(backend.settings).toBe(settings);
    expect(backend.settings.theme).toBe("dark");
    await writeFile(path, original);
    send(screen, "/reload");
    await visible(screen, "reloaded · config, skills");
    send(screen, "hello");
    await visible(screen, "DONE");
  });
}, 30_000);

it("clears the editor on Ctrl-C without aborting the front, and exits on a quick second press", async () => {
  await withTerminal(60, "dark", async (screen) => {
    screen.sendInput("draft");
    await visible(screen, "draft");
    screen.sendInput("\x03");
    await waitFor(async () => !(await screen.flushAndGetViewport()).join("\n").includes("draft"));
    // Outside the 500 ms double-press window, Ctrl-C only clears again.
    await new Promise((resolve) => setTimeout(resolve, 600));
    screen.sendInput("\x03");
    const cleared = (await screen.flushAndGetViewport()).join("\n");
    expect(cleared).not.toContain("front stopped");
    expect(screen.stopped).toBe(false);
    screen.sendInput("\x03");
    await waitFor(() => screen.stopped);
  });
});

it("drops a closed worker from the roster at once and returns its selected view to the root", async () => {
  await withTerminal(60, "dark", async (screen, backend) => {
    await (await front(backend)).startWorker("reader", "inspect", "start:reader");
    await visible(screen, "Faux front: result received.");
    await visible(screen, "Workers · ○ 1 idle · /agents");
    send(screen, "/agents reader");
    await visible(screen, "• reader");
    // The dock counts a worker idle once its run ends; closing also waits for its report's delivery to finish.
    await waitFor(async () => (await (await front(backend)).workers())[0]?.busy === false);
    // Plain input goes to the shown worker, so the front's close goes through the backend seam the editor uses.
    await (await front(backend)).submit("close reader", "close-reader", "followUp");
    const back = await visible(screen, "worker reader closed · back to root");
    expect(back.findLast((line) => line.includes(shownRoot))).not.toContain("• reader");
    await waitFor(
      async () => !(await screen.flushAndGetViewport()).join("\n").includes("Workers ·"),
    );
    expect(await (await front(backend)).workers()).toEqual([]);
    send(screen, "/agents reader");
    await visible(screen, "No worker named reader");
    // The editor stays usable and talks to the root.
    send(screen, "hello");
    await visible(screen, "Faux reply: hello");
    expect(screen.stopped).toBe(false);
  });
}, 30_000);

it("lists every command with its help and each skill as skill:<name> in the typeahead, and sends a skill", async () => {
  await withTerminal(60, "dark", async (screen, backend, home) => {
    await mkdir(join(home, "skills", "review"), { recursive: true });
    await writeFile(
      join(home, "skills", "review", "SKILL.md"),
      "---\nname: review\ndescription: Review a change adversarially\n---\nRead the diff first.\n",
    );
    await backend.reload();
    screen.sendInput("/re");
    const commands = await visible(screen, "restart Monchu");
    // Help beside each command, even on a narrow screen.
    expect(commands.join("\n")).toMatch(/reload.*apply config, skill and extension/);
    expect(commands.join("\n")).toMatch(/restart.*restart Monchu for its own/);
    for (let index = 0; index < 3; index++) screen.sendInput("\x7f");
    screen.sendInput("/skill:");
    const skills = await visible(screen, "skill:review");
    expect(skills.join("\n")).toMatch(/skill:review.*Review a change/);
    for (let index = 0; index < 7; index++) screen.sendInput("\x7f");
    // A burst and an immediate Enter, as a phone keyboard or a paste sends: the text goes exactly as typed, however
    // far the typeahead's list lags behind it.
    send(screen, "/skill:review check this");
    // The skill's instructions go with the text, frontmatter stripped.
    await visible(screen, "Read the diff first.");
    const sent = await visible(screen, "check this");
    expect(sent.join("\n")).not.toContain("description: Review");
    send(screen, "/skill:missing go");
    await visible(screen, "No skill named missing");
    // A command typed in full goes as typed, never as the list's stale first item.
    send(screen, "/help");
    await visible(screen, "save and close");
  });
}, 30_000);

it("drills down from /model to a conversation or role default, and saves a role default with Ctrl+S", async () => {
  await withTerminal(60, "dark", async (screen, backend, home) => {
    const path = join(home, "config.json");
    // The worker default is set without any worker, and the root keeps its model.
    send(screen, "/model");
    const menu = (await visible(screen, "Pick the model of")).join("\n");
    expect(menu).toMatch(/root[\s\S]*front default[\s\S]*worker default/);
    screen.sendInput("worker default");
    screen.sendInput("\r");
    await visible(screen, "Only showing models from configured providers");
    screen.sendInput("front");
    await visible(screen, "→   front [faux]");
    screen.sendInput("\r");
    await visible(screen, "worker default model · faux/front · saved");
    expect((await loadConfig(home)).worker.modelId).toBe("front");
    expect((await (await front(backend)).modelChoice()).model?.id).toBe("front");
    send(screen, "/thinking");
    await visible(screen, "Pick the thinking level of");
    screen.sendInput("worker default");
    screen.sendInput("\r");
    await visible(screen, "Thinking Level");
    screen.sendInput("\r");
    await visible(screen, "worker default thinking · ");
    await backend.saveDefault("worker", { model: { provider: "faux", modelId: "worker" } });

    const written = await readFile(path, "utf8");
    send(screen, "/model");
    await visible(screen, "Pick the model of");
    screen.sendInput("\r");
    const picker = await visible(screen, "Only showing models from configured providers");
    // As in Pi: the current model first, marked, then the default; the key hints below.
    const rows = picker.filter((line) => line.includes("[faux]"));
    expect(rows[0]).toMatch(/→ ✓ front \[faux\] · default/);
    expect(rows[1]).toMatch(/^\s+worker \[faux\]/);
    expect(picker.join("\n")).toContain("Enter to select · Ctrl+S to set as default");
    screen.sendInput("\x1b[B");
    screen.sendInput("\r");
    const picked = await visible(screen, "root model · faux/worker · this conversation only");
    expect(picked.slice(-2).join("\n")).toMatch(new RegExp(`${shownRoot}[\\s\\S]*worker\\s*$`));
    expect(await readFile(path, "utf8")).toBe(written);
    // The picked model now leads, ahead of the default; the dev front model answers as the root again.
    send(screen, "/model");
    await visible(screen, "Pick the model of");
    screen.sendInput("\r");
    const repicked = (await visible(screen, "→ ✓ worker [faux]")).filter((line) =>
      line.includes("[faux]"),
    );
    expect(repicked[1]).toMatch(/^\s+front \[faux\] · default/);
    screen.sendInput("\x1b[B");
    screen.sendInput("\r");
    await visible(screen, "root model · faux/front");
    // A worker's pick goes to that worker; Ctrl+S also saves the worker default.
    await (await front(backend)).startWorker("reader", "inspect", "start:reader");
    await visible(screen, "Faux front: result received.");
    send(screen, "/agents reader");
    expect((await visible(screen, "• reader")).at(-1)).toMatch(/worker\s*$/);
    // The shown worker leads the menu.
    send(screen, "/model");
    await visible(screen, "Pick the model of");
    screen.sendInput("\r");
    await visible(screen, "→ ✓ worker [faux] · default");
    screen.sendInput("front");
    await visible(screen, "→   front [faux]");
    screen.sendInput("\x13");
    const saved = await visible(screen, "reader model · faux/front · saved as worker");
    expect(saved.slice(-2).join("\n")).toMatch(/• reader[\s\S]*front\s*$/);
    expect((await loadConfig(home)).worker.modelId).toBe("front");
    expect((await loadConfig(home)).front.modelId).toBe("front");
    expect((await (await front(backend)).modelChoice()).model?.id).toBe("front");
    send(screen, "/thinking");
    await visible(screen, "Pick the thinking level of");
    screen.sendInput("\r");
    await visible(screen, "Thinking Level");
    screen.sendInput("\x1b");
    await waitFor(
      async () => !(await screen.flushAndGetViewport()).join("\n").includes("Thinking Level"),
    );
  });
}, 30_000);

describe.each(["root", "worker"])("queued input to the %s shown", (target) => {
  it("steers a running reply in Alt+S steer mode and queues a follow-up otherwise", async () => {
    const value = await setup();
    const release = Promise.withResolvers<void>();
    // The user messages of each request in the held conversation, whose first message is `hold`.
    const requests: string[][] = [];
    route(value.faux, async (request) => {
      const users = request.messages.flatMap((message) =>
        message.role === "user" ? [textOf(message)] : [],
      );
      if (users[0] === "hold") requests.push(users);
      if (textOf(lastMessage(request.messages)) === "hold") {
        await release.promise;
        return fauxAssistantMessage([fauxToolCall("read", { path: "missing.txt" })], {
          stopReason: "toolUse",
        });
      }
      return fauxAssistantMessage(`answered ${users.at(-1)}`);
    });
    const home = join(value.directory, "home");
    await mkdir(home);
    await writeFile(
      join(home, "config.json"),
      JSON.stringify({ front: fauxRole, worker: fauxRole, plugins: { classifier: null } }),
    );
    prepareHome(home);
    const backend = await Monchu.open(home, value.faux.provider);
    const screen = new VirtualTerminal(60, 40);
    const running = runTerminal(backend, await backend.currentRoot(), screen);
    try {
      await visible(screen, "/help · home");
      if (target === "root") send(screen, "hold");
      else {
        await (await front(backend)).startWorker("w", "hold", "start:w");
        send(screen, "/agents w");
        await visible(screen, "• w ");
      }
      await waitFor(() => requests.length === 1);
      screen.sendInput("\x1bs");
      await visible(screen, "steer (Alt+S)");
      send(screen, "steer note");
      await visible(screen, "│ you · steer · steer note");
      screen.sendInput("\x1bs");
      await visible(screen, "follow-up (Alt+S)");
      send(screen, "later note");
      const queued = await visible(screen, "│ you · follow-up · later note");
      // The editor is cleared on send; only the dock shows the queued text.
      expect(queued.filter((line) => line.includes("later note"))).toHaveLength(1);
      release.resolve();
      await visible(screen, "answered later note");
      // The steer joins the running reply after its tool result; the follow-up waits until that reply is done.
      expect(requests).toEqual([
        ["hold"],
        ["hold", "steer note"],
        ["hold", "steer note", "later note"],
      ]);
      // While idle, a message sends at once in either mode.
      screen.sendInput("\x1bs");
      send(screen, "idle note");
      await visible(screen, "answered idle note");
      expect(requests.at(-1)?.at(-1)).toBe("idle note");
    } finally {
      release.resolve();
      send(screen, "/quit");
      await running;
      await backend.close();
      await cleanup();
    }
  }, 30_000);
});

it("ignores Esc while the front is idle and interrupts it while it runs", async () => {
  await withTerminal(60, "dark", async (screen) => {
    screen.sendInput("\x1b");
    // An idle abort would have posted its notice well within this window.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await screen.flushAndGetViewport()).join("\n")).not.toContain("front stopped");
    send(screen, "hello");
    await visible(screen, "Faux reply:");
    screen.sendInput("\x1b");
    const stopped = await visible(screen, "front stopped; workers continue");
    expect(stopped.join("\n")).not.toContain("DONE");
  });
});

it("keeps notices beside their entries through compaction and says the context was compacted", async () => {
  const value = await setup();
  route(value.faux, () => fauxAssistantMessage("noted"));
  await writeFile(
    join(value.directory, "config.json"),
    JSON.stringify({
      front: fauxRole,
      worker: fauxRole,
      plugins: { classifier: null },
      settings: { compaction: { keepRecentTokens: 1 } },
    }),
  );
  const backend = await Monchu.open(value.directory, value.faux.provider);
  const screen = new VirtualTerminal(60, 40);
  const running = runTerminal(backend, await backend.currentRoot(), screen);
  try {
    await visible(screen, "/help · home");
    for (const [index, text] of ["first", "second"].entries()) {
      send(screen, text);
      await waitFor(async () => {
        const chat = (await screen.flushAndGetViewport()).join("\n");
        return chat.match(/noted/g)?.length === index + 1;
      });
    }
    send(screen, "/compact");
    const lines = await visible(screen, "system · context compacted · manual");
    const chat = lines.map((line) => line.trim()).filter(Boolean);
    // What the model no longer sees stays above the mark, each notice beside its entry.
    const mark = chat.indexOf("[Earlier context summarized]");
    expect(chat.slice(0, mark).join("\n")).toMatch(/noted[\s\S]*second[\s\S]*received · root/);
    expect(chat[mark + 1]).toBe("noted");
    expect(chat.slice(mark + 3, mark + 5)).toEqual([
      "system · compaction started",
      "system · context compacted · manual",
    ]);
  } finally {
    send(screen, "/quit");
    await running;
    await backend.close();
    await cleanup();
  }
});

it("opens a long conversation at its end, loads what is above as the reader scrolls back, and keeps their line", async () => {
  const value = await setup();
  await writeFile(
    join(value.directory, "config.json"),
    JSON.stringify({ front: fauxRole, worker: fauxRole, plugins: { classifier: null } }),
  );
  prepareHome(value.directory);
  route(value.faux, () => fauxAssistantMessage("a new reply"));
  const backend = await Monchu.open(value.directory, value.faux.provider);
  const root = await front(backend);
  const conversation = await root.conversation();
  const call = fauxAssistantMessage(
    [fauxToolCall("bash", { command: "split.txt" }, { id: "split" })],
    {
      stopReason: "toolUse",
    },
  );
  await conversation.commit(async (tx) => {
    const say = (content: string) =>
      tx.appendEntry(conversation.id, {
        kind: "pi.user",
        model: [{ role: "user", content, timestamp: 1700000000000 }],
      });
    for (let index = 0; index < 250; index++) await say(`note ${index}.`);
    // The newest 50 entries start with this call's result, so its call comes with the page before.
    await tx.appendEntry(conversation.id, { kind: "pi.assistant", model: [call] });
    await tx.appendEntry(conversation.id, {
      kind: "pi.tool-result",
      model: [
        {
          role: "toolResult",
          toolCallId: "split",
          toolName: "bash",
          content: [{ type: "text", text: "split output" }],
          isError: false,
          timestamp: 1700000000000,
        },
      ],
    });
    for (let index = 250; index < 299; index++) await say(`note ${index}.`);
  }, context);
  const screen = new VirtualTerminal(60, 30);
  const running = runTerminal(backend, await backend.currentRoot(), screen);
  const shown = async () =>
    (await screen.flushAndGetViewport()).flatMap((line) => /note (\d+)\./.exec(line)?.[1] ?? []);
  try {
    await visible(screen, "note 298.");
    // A page at a time up to the start: nothing is skipped or shown twice, whatever loads above meanwhile.
    const seen: number[] = [];
    let calls = 0;
    for (let page = 0; page < 200 && !seen.includes(0); page++) {
      const before = (await shown()).map(Number);
      expect(before).toEqual(before.toSorted((x, y) => x - y));
      for (const each of before) if (!seen.includes(each)) seen.push(each);
      const view = (await screen.flushAndGetViewport()).join("\n");
      if (view.includes("split output")) {
        expect(view.match(/split output/g)).toHaveLength(1);
        if (view.includes("split.txt")) calls++;
      }
      screen.sendInput("\x1b[5~");
      // Half the page moved at least, and what was at the top is still in sight.
      await waitFor(async () => {
        const now = (await shown()).map(Number);
        return now[0] !== before[0] || before[0] === 0;
      });
    }
    expect(seen.toSorted((x, y) => x - y)).toEqual(Array.from({ length: 299 }, (_, i) => i));
    expect(calls).toBeGreaterThan(0);
    expect((await screen.flushAndGetViewport()).join("\n")).not.toContain("earlier messages");
    // A reply arriving meanwhile leaves the reader where they are.
    const place = await shown();
    await root.submit("hello", "hello", "followUp");
    const view = await root.viewState();
    await waitFor(() =>
      view.value.entries.some((entry) => textOf(entry.model?.[0]) === "a new reply"),
    );
    view.dispose();
    expect(await shown()).toEqual(place);
  } finally {
    send(screen, "/quit");
    await running;
    await backend.close();
    await cleanup();
  }
}, 60_000);

it("keeps the reader's line when the call of the result at its top loads", async () => {
  const value = await setup();
  const { harness, root } = await open(value);
  const call = fauxAssistantMessage(
    [fauxToolCall("bash", { command: "split.txt" }, { id: "split" })],
    {
      stopReason: "toolUse",
    },
  );
  await root.commit(async (tx) => {
    const say = (content: string) =>
      tx.appendEntry(root.id, {
        kind: "pi.user",
        model: [{ role: "user", content, timestamp: 1700000000000 }],
      });
    for (let index = 0; index < 100; index++) await say(`note ${index}.`);
    await tx.appendEntry(root.id, { kind: "pi.assistant", model: [call] });
    await tx.appendEntry(root.id, {
      kind: "pi.tool-result",
      model: [
        {
          role: "toolResult",
          toolCallId: "split",
          toolName: "bash",
          content: [{ type: "text", text: "split output" }],
          isError: false,
          timestamp: 1700000000000,
        },
      ],
    });
    for (let index = 100; index < 149; index++) await say(`note ${index}.`);
  }, context);
  initTheme("dark");
  const screen = new VirtualTerminal(60, 20);
  // The page loads only when the test says so, after the reader reached the top.
  const ui = new MonchuTui(screen, value.directory, {
    submit: () => {},
    editQueued: () => {},
    abort: () => {},
    exit: () => {},
  });
  const state = await viewState(root, context);
  const stop = state.subscribe((view) => ui.apply(view));
  const top = async () =>
    (await screen.flushAndGetViewport())
      .map((line) => line.trim())
      .find((line) => /^note \d+\.$/.test(line));
  try {
    ui.start();
    ui.apply(state.value);
    ui.ui.renderNow(true);
    ui.ui.scrollToTop();
    ui.ui.renderNow(true);
    expect((await screen.flushAndGetViewport()).join("\n")).toContain("split output");
    expect(await top()).toBe("note 100.");
    const [earlier] = state.value.rows;
    if (earlier === undefined || earlier.kind === "entry") throw new Error("No earlier row");
    await state.transcript.load(earlier);
    ui.ui.renderNow(true);
    const view = (await screen.flushAndGetViewport()).join("\n");
    expect(view).toContain("note 100.");
    expect(view.match(/split output/g)).toHaveLength(1);
  } finally {
    stop();
    state.dispose();
    ui.stop();
    await harness.close(context);
    await cleanup();
  }
});

it("searches the whole context, though only its newest entries were loaded", async () => {
  const value = await setup();
  await writeFile(
    join(value.directory, "config.json"),
    JSON.stringify({ front: fauxRole, worker: fauxRole, plugins: { classifier: null } }),
  );
  prepareHome(value.directory);
  const backend = await Monchu.open(value.directory, value.faux.provider);
  const conversation = await (await front(backend)).conversation();
  await conversation.commit(async (tx) => {
    for (let index = 0; index < 300; index++)
      await tx.appendEntry(conversation.id, {
        kind: "pi.user",
        model: [{ role: "user", content: `note ${index}.`, timestamp: 1700000000000 }],
      });
  }, context);
  const screen = new VirtualTerminal(60, 30);
  const running = runTerminal(backend, await backend.currentRoot(), screen);
  try {
    await visible(screen, "note 299.");
    screen.sendInput("\x1b[102;6u");
    screen.sendInput("note 7.");
    await visible(screen, "1/1");
    screen.sendInput("\r");
    await waitFor(async () => (await screen.flushAndGetViewport()).join("\n").includes("note 8."));
    screen.sendInput("\x1b");
  } finally {
    send(screen, "/quit");
    await running;
    await backend.close();
    await cleanup();
  }
}, 30_000);

it("keeps the match a search selected when the rest of the context loads", async () => {
  const value = await setup();
  const { harness, root } = await open(value);
  await root.commit(async (tx) => {
    for (let index = 0; index < 300; index++)
      await tx.appendEntry(root.id, {
        kind: "pi.user",
        model: [
          {
            role: "user",
            content: `note ${index}.${index % 10 === 0 ? " needle" : index === 41 ? " thimble" : index % 50 === 45 ? " bobbin, bobbin, bobbin" : ""}`,
            timestamp: 1700000000000,
          },
        ],
      });
  }, context);
  initTheme("dark");
  const screen = new VirtualTerminal(60, 20);
  // The context loads only when the test says so, after the query was typed.
  const ui = new MonchuTui(screen, value.directory, {
    submit: () => {},
    editQueued: () => {},
    abort: () => {},
    exit: () => {},
  });
  const states: Awaited<ReturnType<typeof viewState>>[] = [];
  const show = async () => {
    const state = await viewState(root, context);
    states.push(state);
    state.subscribe((view) => ui.apply(view));
    ui.apply(state.value, undefined, true);
    ui.ui.renderNow(true);
    return state.transcript;
  };
  const type = (keys: string) => {
    screen.sendInput(keys);
    ui.ui.renderNow();
  };
  /** The highlighted line, and the search box's count. */
  const selected = async () => {
    ui.ui.renderNow();
    const line = ui.ui.getScreenLines().find((each) => each.includes("\x1b[1;7m"));
    const view = (await screen.flushAndGetViewport()).join("\n");
    return [/note \d+/.exec(line ?? "")?.[0], / (\d+\/\d+|No matches) /.exec(view)?.[1]];
  };
  const search = "\x1b[102;6u";
  const previous = "\x1b[13;2u";
  try {
    ui.start();
    let transcript = await show();
    type(search);
    type("needle");
    type(previous);
    type(previous);
    const [line, count] = await selected();
    expect(line).toBeDefined();
    const loaded = Number(count?.split("/")[1]);
    const place = (await screen.flushAndGetViewport()).filter((each) => each.includes("note"));
    await transcript.loadContext();
    const [nth] = (count ?? "").split("/").map(Number);
    // The same line stays selected and in place; the count tells how many came in above it.
    expect(await selected()).toEqual([line, `${(nth ?? 0) + 30 - loaded}/30`]);
    expect((await screen.flushAndGetViewport()).filter((each) => each.includes("note"))).toEqual(
      place,
    );
    type(previous);
    expect((await selected())[0]).toBe(`note ${Number(line?.slice(5)) - 10}`);
    type("\x1b");

    // A reader who scrolled away from the match stays where they are, and goes on from it.
    transcript = await show();
    type(search);
    type("needle");
    const at = Number((await selected())[0]?.slice(5));
    for (let page = 0; page < 3; page++) type("\x1b[5~");
    expect((await selected())[0]).toBeUndefined();
    const away = (await screen.flushAndGetViewport()).filter((each) => each.includes("note"));
    await transcript.loadContext();
    expect(await selected()).toEqual([undefined, `${at / 10 + 1}/30`]);
    expect((await screen.flushAndGetViewport()).filter((each) => each.includes("note"))).toEqual(
      away,
    );
    type(previous);
    expect(await selected()).toEqual([`note ${at - 10}`, `${at / 10}/30`]);
    type("\x1b");

    // Of several matches on one line, the same one stays selected, and the next is the one after it.
    for (const nth of [1, 2, 3]) {
      transcript = await show();
      type(search);
      type("bobbin");
      type("\x1b[1;5F");
      // From the last match, so the count from the end is the same however much is loaded.
      while (!/^(\d+)\/\1$/.test((await selected())[1] ?? "")) type("\r");
      for (let back = 3; back > nth; back--) type(previous);
      const on = () => {
        const line = ui.ui.getScreenLines().find((each) => each.includes("\x1b[1;7m")) ?? "";
        return line.slice(0, line.indexOf("\x1b[1;7m")).split("bobbin").length;
      };
      expect(on()).toBe(nth);
      await transcript.loadContext();
      expect(await selected()).toEqual(["note 295", `${15 + nth}/18`]);
      expect(on()).toBe(nth);
      expect((await screen.flushAndGetViewport()).join("\n")).toContain("bobbin, bobbin, bobbin");
      type(previous);
      expect((await selected())[1]).toBe(`${14 + nth}/18`);
      type("\x1b");
    }

    // A query with nothing to find yet shows its match once that loads.
    transcript = await show();
    type(search);
    // A key at a time: its first letters match something the whole query doesn't.
    for (const key of "thimble") type(key);
    expect(await selected()).toEqual([undefined, "No matches"]);
    await transcript.loadContext();
    expect(await selected()).toEqual(["note 41", "1/1"]);
  } finally {
    for (const state of states) state.dispose();
    ui.stop();
    await harness.close(context);
    await cleanup();
  }
});

it("keeps API-key login prompts out of chat, editor history and raw terminal output", async () => {
  const value = await setup({ provider: "opencode" });
  const home = join(value.directory, "home");
  await mkdir(home);
  const role = { ...fauxRole, provider: "opencode" };
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({ front: role, worker: role, plugins: { classifier: null } }),
  );
  const provider = createProvider({
    id: value.faux.provider.id,
    models: value.faux.models,
    api: value.faux.provider,
    auth: {
      apiKey: {
        name: "Faux OpenCode",
        resolve: async () => ({ auth: {} }),
        login: async (interaction) => {
          const key = await interaction.prompt({ type: "secret", message: "Enter test API key" });
          const account = await interaction.prompt({
            type: "text",
            message: "Enter test account ID",
          });
          if (account === "fail") throw new Error(`Provider failure containing ${key}`);
          return { type: "api_key", key, env: { CLOUDFLARE_ACCOUNT_ID: account } };
        },
      },
    },
  });
  prepareHome(home);
  const backend = await Monchu.open(home, provider);
  const screen = new VirtualTerminal(60, 40);
  const running = runTerminal(backend, await backend.currentRoot(), screen);
  const state = await (await front(backend)).viewState();
  try {
    await visible(screen, "/help · home");
    send(screen, "/login");
    await visible(screen, "Choose provider:");
    // OpenCode Zen is sixth.
    for (let down = 0; down < 5; down++) screen.sendInput("\x1b[B");
    screen.sendInput("\r");
    await visible(screen, "Enter test API key");
    screen.sendInput("private-key-123");
    const masked = await visible(screen, "•••");
    expect(masked.join("\n")).not.toContain("private-key-123");
    screen.sendInput("\r");
    await visible(screen, "Enter test account ID");
    send(screen, "test-account");
    await visible(screen, "logged in · opencode");
    expect(state.value.entries).toEqual([]);
    screen.sendInput("\x1b[A");
    const history = await visible(screen, "/login");
    expect(history.join("\n")).not.toContain("private-key-123");
    expect(history.join("\n")).not.toContain("test-account");
    screen.sendInput("\x05"); // move to the history entry end before clearing it
    screen.sendInput("\x15");
    const auth: unknown = JSON.parse(await readFile(join(home, "auth.json"), "utf8"));
    expect(auth).toMatchObject({ opencode: { key: "private-key-123" } });
    // Raw provider errors must not echo the submitted key, even after another login fails.
    send(screen, "/login");
    await visible(screen, "Choose provider:");
    for (let down = 0; down < 5; down++) screen.sendInput("\x1b[B");
    screen.sendInput("\r");
    await visible(screen, "Enter test API key");
    send(screen, "never-echo-key");
    await visible(screen, "Enter test account ID");
    send(screen, "fail");
    const failed = await visible(screen, "login failed");
    expect(failed.join("\n")).not.toContain("never-echo-key");
    expect(screen.output).not.toContain("private-key-123");
    expect(screen.output).not.toContain("never-echo-key");
    expect(state.value.entries).toEqual([]);
  } finally {
    state.dispose();
    process.emit("SIGTERM");
    await running;
    await backend.close();
    await cleanup();
  }
}, 30_000);

it("offers /login on a fresh home without credentials and cancels without calling a provider", async () => {
  const value = await setup();
  const home = join(value.directory, "fresh");
  prepareHome(home);
  const backend = await Monchu.open(home);
  const screen = new VirtualTerminal(40, 32);
  const running = runTerminal(backend, await backend.currentRoot(), screen);
  try {
    await visible(screen, "/help · home");
    send(screen, "/login");
    await visible(screen, "Choose provider:");
    screen.sendInput("\x1b");
    await visible(screen, "login cancelled");
    const auth: unknown = JSON.parse(await readFile(join(backend.home, "auth.json"), "utf8"));
    expect(auth).toEqual({});
  } finally {
    send(screen, "/quit");
    await running;
    await backend.close();
    await cleanup();
  }
}, 30_000);

it("logs in to Claude Code with a setup-token from /login", async () => {
  const value = await setup();
  const home = join(value.directory, "claude");
  prepareHome(home);
  const backend = await Monchu.open(home);
  const screen = new VirtualTerminal(60, 32);
  const running = runTerminal(backend, await backend.currentRoot(), screen);
  try {
    await visible(screen, "/help · home");
    send(screen, "/login");
    await visible(screen, "Choose provider:");
    screen.sendInput("\x1b[B");
    screen.sendInput("\r");
    await visible(screen, "claude setup-token");
    send(screen, "sk-ant-oat01-private-token");
    await visible(screen, "logged in · claude-code");
    // No role is chosen in config.json, so the front follows the provider just logged in to.
    await visible(screen, "claude-sonnet-5-6");
    expect(screen.output).not.toContain("sk-ant-oat01-private-token");
    const auth: unknown = JSON.parse(await readFile(join(backend.home, "auth.json"), "utf8"));
    expect(auth).toMatchObject({ "claude-code": { access: "sk-ant-oat01-private-token" } });
  } finally {
    send(screen, "/quit");
    await running;
    await backend.close();
    await cleanup();
  }
}, 30_000);

// Transport emulation only: entry commands, Monchu, Durable, models, and tools are real.
describe.each([
  { columns: 40, theme: "dark" },
  { columns: 40, theme: "light" },
  { columns: 60, theme: "dark" },
  { columns: 60, theme: "light" },
])("visible TUI at $columns columns ($theme)", ({ columns, theme }) => {
  it("keeps streaming above an available editor, renders a tool, and resizes without stale content", async () => {
    await withTerminal(columns, theme, async (screen) => {
      send(screen, "hello");
      const partial = await visible(screen, "Faux reply:");
      expect(partial.join("\n")).not.toContain("DONE");
      expect(partial.join("\n")).toContain("Working");
      // The old readline prompt was emitted before the answer had finished.
      expect(partial.join("\n")).not.toContain("you>");
      screen.sendInput("draft");
      const editing = await visible(screen, "draft");
      expect(editing.findIndex((line) => line.includes("draft"))).toBeGreaterThan(
        editing.findIndex((line) => line.includes("Faux reply:")),
      );
      let answer = "";
      await waitFor(async () => {
        answer = (await screen.flushAndGetViewport()).join("\n");
        expect(answer).not.toContain("you>");
        return answer.includes("DONE") && !answer.includes("Working");
      });
      expect(answer.match(/Faux reply:/g)).toHaveLength(1);
      screen.sendInput("\x15"); // clear the unsubmitted draft
      send(screen, "read");
      await visible(screen, "missing-file.txt");
      const tools = await visible(screen, "Faux tool finished.");
      expect(tools.join("\n")).toContain("ENOENT");
      screen.resize(columns === 40 ? 60 : 40, 28);
      await waitFor(async () => {
        const lines = await screen.flushAndGetViewport();
        const borders = lines.filter((line) => line.trim().startsWith("─"));
        return borders.length === 2 && borders.every((line) => line.length === screen.columns);
      });
      const resized = await visible(screen, "Faux tool finished.");
      expect(resized).toHaveLength(28);
      expect(resized.join("\n")).toContain("missing-file.txt");
      expect(
        resized.filter((line) => line.trim().startsWith("─")).map((line) => line.length),
      ).toEqual([screen.columns, screen.columns]);
      screen.resize(columns, 40);
      await visible(screen, "Faux reply:");
    });
  }, 30_000);

  it("lists /goals concisely above the footer, drills into a goal, scrolls on resize, and closes back to the editor", async () => {
    await withTerminal(columns, theme, async (screen) => {
      send(screen, "goal");
      await visible(screen, "Faux tool finished.");
      send(screen, "/goals");
      const panel = await visible(screen, "Goals · 1 open");
      const title = panel.findIndex((line) => line.includes("Goals · 1 open"));
      // Pinned in the editor's place: below the transcript, directly above the footer; never a chat notice.
      expect(title).toBeGreaterThan(
        panel.findIndex((line) => line.includes("Faux tool finished.")),
      );
      const answered = panel.findIndex((line) => line.includes("Faux tool finished."));
      expect(panel.slice(answered + 1, title).join("\n")).not.toMatch(/smoke|system ·/i);
      // One row per goal; the next step shows only in the goal's detail view.
      // A goal that existed when /goals was first opened is not news.
      expect(panel[title + 1]).toMatch(/^› ● Smoke goal\s+\d+s\s*$/);
      expect(panel.slice(title).join("\n")).not.toContain("first step");
      expect(panel[title + 3]?.trim()).toMatch(/^─+$/);
      expect(panel[title + 4]).toContain(shownRoot);
      // Typing goes to the panel, not the editor; Enter drills into the goal.
      screen.sendInput("z");
      screen.sendInput("\r");
      const detail = await visible(screen, "Esc back");
      expect(detail.join("")).not.toContain("\r");
      expect(detail.join("\n")).toMatch(/active · endeavor · \d+s ago/);
      // Each stored line break, CRLF or LF, becomes its own row under its heading; a wrapped field keeps its indent.
      const next = detail.findIndex((line) => line.trim() === "Next");
      for (const [index, step] of ["first", "second", "third", "fourth", "fifth"].entries())
        expect(detail[next + 1 + index]).toMatch(new RegExp(`^ {3}${step} step\\s*$`));
      const now = detail.findIndex((line) => line.trim() === "Now");
      expect(detail[now + 1]).toMatch(/^ {3}Checking/);
      expect(detail[now + 2]).toMatch(/^ {3}\S/);
      // Just the goal: now, then next; no workers, project or vault.
      expect(detail.findIndex((line) => line.trim() === "Now")).toBeLessThan(next);
      expect(detail.slice(next).join("\n")).not.toMatch(
        /Workers|reader|Vault|projects\/smoke|Project/,
      );
      // A short terminal caps the panel and scrolls it.
      screen.resize(columns, 14);
      const short = await visible(screen, "1-4 of");
      expect(short).toHaveLength(14);
      expect(short.at(-2)).toContain(shownRoot);
      screen.sendInput("\x1b[B");
      await visible(screen, "2-5 of");
      screen.resize(columns, 40);
      // Esc goes back to the list, then closes it.
      screen.sendInput("\x1b");
      await visible(screen, "Goals · 1 open");
      screen.sendInput("\x1b");
      await waitFor(
        async () => !(await screen.flushAndGetViewport()).join("\n").includes("Goals · 1 open"),
      );
      const closed = await screen.flushAndGetViewport();
      const done = closed.findIndex((line) => line.includes("Faux tool finished."));
      expect(closed.slice(done + 1).join("\n")).not.toMatch(/smoke|system ·|Goals/i);
      screen.sendInput("draft");
      const editing = await visible(screen, "draft");
      expect(editing.join("\n")).not.toContain("zdraft");
      screen.sendInput("\x03");
      // q closes it too, from the list or a goal.
      send(screen, "/goals");
      await visible(screen, "Goals · 1 open");
      screen.sendInput("\r");
      await visible(screen, "Esc back");
      screen.sendInput("q");
      await waitFor(
        async () => !(await screen.flushAndGetViewport()).join("\n").includes("Esc back"),
      );
      // A goal changed since it was last opened gets a dot until opened; a waiting goal says so in yellow.
      send(screen, "goal waiting");
      await waitFor(async () => {
        const lines = await screen.flushAndGetViewport();
        return lines.filter((line) => line.includes("Faux tool finished.")).length === 2;
      });
      send(screen, "/goals");
      const changed = await visible(screen, "1 waiting");
      expect(changed.findLast((line) => line.includes("Smoke goal"))).toMatch(
        /^› ◐ Smoke goal\s+• wait \d+s\s*$/,
      );
      screen.sendInput("\r");
      await visible(screen, "Esc back");
      screen.sendInput("\x1b");
      const opened = await visible(screen, "1 waiting");
      expect(opened.findLast((line) => line.includes("Smoke goal"))).toMatch(
        /^› ◐ Smoke goal\s+wait \d+s\s*$/,
      );
      screen.sendInput("q");
      // Opened stays opened: the next /goals has no dot.
      send(screen, "/goals");
      const again = await visible(screen, "1 waiting");
      expect(again.findLast((line) => line.includes("Smoke goal"))).not.toContain("•");
      screen.sendInput("q");
    });
  }, 30_000);

  it("pins a reply with /pin and its typeahead, then /pins filters, opens it in full and unpins it", async () => {
    await withTerminal(columns, theme, async (screen, backend) => {
      send(screen, "hello pins");
      await visible(screen, "DONE");
      const view = await (await front(backend)).viewState();
      const reply = view.value.entries.findLast(
        (entry) =>
          entry.kind === "pi.assistant" &&
          entry.model?.some(
            (message) => message.role === "assistant" && textOf(message).includes("hello pins"),
          ),
      );
      view.dispose();
      if (reply === undefined) throw new Error("No reply to pin");
      const code = shortId(reply.id);
      // The argument typeahead offers the shown transcript's messages by id.
      screen.sendInput(`/pin ${code.slice(0, 1)}`);
      await visible(screen, `→ ${code}`);
      screen.sendInput("\x15");
      send(screen, `/pin ${code}`);
      await visible(screen, `pinned · ${code}`);
      send(screen, `/pin ${code}`);
      await visible(screen, `already pinned · ${code}`);
      send(screen, "/pins");
      const panel = await visible(screen, "Pins · 1");
      expect(panel.join("\n")).toContain("★ Faux reply");
      // Typing filters over the whole text; Backspace widens it again.
      screen.sendInput("zzz");
      await visible(screen, "No pin matches.");
      for (let index = 0; index < 3; index++) screen.sendInput("\x7f");
      screen.sendInput("DONE");
      await visible(screen, "Pins · 1");
      screen.sendInput("\r");
      const open = await visible(screen, "Esc back");
      expect(open.join("\n")).toContain(`${code} · monchu`);
      expect(open.join("\n")).toContain("Streaming stays");
      // Delete unpins, from the message or the list.
      screen.sendInput("\x1b[3~");
      await visible(screen, "Nothing pinned yet");
      screen.sendInput("\x1b");
      await waitFor(
        async () => !(await screen.flushAndGetViewport()).join("\n").includes("Pins ·"),
      );
    });
  }, 30_000);

  it("rules worker updates/reports by kind, selects and messages a worker, and shows reload success", async () => {
    await withTerminal(columns, theme, async (screen, backend) => {
      await (await front(backend)).startWorker("reader", "inspect", "start:reader");
      // The worker's name, when it was sent and its short id are the only label: the rule's style tells an update from a
      // report.
      const update = await visible(screen, "│ Faux worker progress: checking.");
      expect(update[update.findIndex((line) => line.includes("worker progress")) - 1]).toMatch(
        /^│ reader · .*\d:\d{2}.* · [k-z]{1,4}\s*$/,
      );
      await visible(screen, "Faux front: result received.");
      const shown = (await screen.flushAndGetViewport()).join("\n");
      expect(shown).not.toMatch(/worker · reader|not a new user instruction/);
      await visible(screen, "Workers · ○ 1 idle · /agents");
      // Overflow the transcript so the row above the bar is the last message's timestamp, not filler.
      screen.resize(columns, 14);
      let docked: string[] = [];
      await waitFor(async () => {
        docked = await screen.flushAndGetViewport();
        return (
          docked.some((line) => line.includes("result received.")) &&
          docked.some((line) => line.includes("Workers · ○ 1 idle")) &&
          // The whole dock, down to the footer, has settled at the new height.
          docked.some((line) => line.includes(shownRoot))
        );
      });
      const bar = docked.findIndex((line) => line.includes("Workers · ○ 1 idle"));
      // A blank row separates the bar from the last message's timestamp and short id.
      expect(docked[bar - 1]?.trim()).toBe("");
      expect(docked[bar - 2]).toMatch(/\d:\d{2}.* · [k-z]{4}\s*$/);
      // The footer keeps the view and model but drops the command hints.
      const footer = docked.findLast((line) => line.includes(shownRoot));
      expect(footer).toBeDefined();
      expect(footer).not.toContain("/agents");
      expect(footer).not.toContain("/help");
      screen.resize(columns, 40);
      send(screen, "/agents");
      const panel = await visible(screen, "Enter view");
      // The panel lists the root and each worker with status and context, behind the dock's compact counts.
      // An idle agent shows how long ago it last did something, beside its status.
      expect(panel.join("\n")).toMatch(/root\s+○ idle \d+s\s+\d+\.\d%/);
      expect(panel.join("\n")).toMatch(/reader\s+○ idle \d+s\s+\d+\.\d%/);
      screen.sendInput("\x1b[B"); // down to the worker, then select with the actual keyboard path
      screen.sendInput("\r");
      // The worker's context leads the footer, and the root's stays beside it.
      const meters = (await visible(screen, "• reader")).at(-1);
      expect(meters).toMatch(/reader \d+\.\d%\/128k · root \d+\.\d%\/128k/);
      send(screen, "more");
      await visible(screen, "│ message · reader · received");
      await waitFor(async () => {
        const lines = await screen.flushAndGetViewport();
        // The worker answers the new message; its first answer may have scrolled above it.
        const more = lines.findIndex((line) => line.trim() === "more");
        // The user's input is stamped like a reply.
        if (more !== -1)
          expect(lines.slice(more + 2, more + 3).join()).toMatch(/\d:\d{2}.* · [k-z]{4}/);
        return (
          more !== -1 &&
          lines.slice(more).some((line) => line.includes("Faux worker result: done."))
        );
      });
      send(screen, "/agents root");
      await waitFor(async () =>
        (await screen.flushAndGetViewport()).some(
          (line) => line.includes(shownRoot) && !line.includes("• reader"),
        ),
      );
      send(screen, "/reload");
      await visible(screen, "reloaded · config, skills");
      expect(screen.stopped).toBe(false);
    });
  }, 30_000);
});

it("shows active roots as footer dots, and lists, switches, renames and archives roots from /roots", async () => {
  await withTerminal(48, "dark", async (screen, backend) => {
    const first = await backend.currentRoot();
    const second = await backend.createRoot("create:second");
    await backend.root(second).submit("hello two", "hello-two", "followUp");
    // Finished while not shown: one dot, in the footer, before the shown root.
    const footer = (lines: string[]) => lines.findLast((line) => line.includes(`• ${first}`)) ?? "";
    await waitFor(async () => footer(await screen.flushAndGetViewport()).startsWith(" ● "));

    send(screen, "/roots");
    const panel = await visible(screen, "Enter open");
    const rows = panel.filter((line) => line.includes(first) || line.includes(second));
    // Newest input first; the shown root is selected and marked.
    expect(rows[0]).toMatch(new RegExp(`^  ${second} ● hello two`));
    expect(rows[1]).toMatch(new RegExp(`^› ${first} ○ new root \\(here\\)`));
    screen.sendInput("\x1b[A");
    screen.sendInput("\r");
    await visible(screen, `root · ${second} · hello two`);
    // Shown is seen: the dot goes, and the footer names the root with its label.
    await waitFor(async () => {
      const line = (await screen.flushAndGetViewport()).findLast((each) =>
        each.includes(`• ${second}`),
      );
      return line !== undefined && /^ [^●]/.test(line) && line.includes("hello two");
    });

    send(screen, "/roots rename garden");
    await visible(screen, "root renamed · garden");
    send(screen, "/roots");
    await visible(screen, "Enter open");
    screen.sendInput("\x1b[B");
    screen.sendInput("a");
    await visible(screen, "Nothing is deleted");
    screen.sendInput("a");
    await visible(screen, "archived · h shows it");
    // Archived roots leave the list until h shows them.
    await waitFor(
      async () =>
        !(await screen.flushAndGetViewport()).some(
          (line) => /^[ ›] [k-z]+ /.test(line) && line.includes(first),
        ),
    );
    screen.sendInput("h");
    await visible(screen, `${first} archived`);
    screen.sendInput("\x1b[B");
    screen.sendInput("a");
    await visible(screen, "unarchived");
    screen.sendInput("\x1b");
    send(screen, `/roots ${first}`);
    await visible(screen, `root · ${first} · new root`);
    expect(screen.stopped).toBe(false);
  });
}, 30_000);
