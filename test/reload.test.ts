import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  defineExtension,
  type ConversationDocToken,
  type Extension,
  type Task,
} from "@earendil-works/pi-durable";
import { defineFacet, defineRegistry, local } from "@earendil-works/chord";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  createReloadControls,
  Extensions,
  installExtensions,
  RestartRequest,
} from "../src/core/reload.ts";
import {
  cleanup,
  classifierModel,
  context,
  fauxRole,
  lastMessage,
  open,
  route,
  scriptedClassifier,
  sectionTexts,
  setup,
  textOf,
  toolResults,
  waitFor,
} from "./support.ts";

afterEach(cleanup);

const config = {
  front: fauxRole,
  worker: fauxRole,
  profiles: {},
  plugins: { classifier: { provider: classifierModel.provider, modelId: classifierModel.id } },
  settings: {},
  claude: { executable: undefined, plan: "pro" as const, longContextExtraUsage: false },
  chosen: { front: true, worker: true },
  web: undefined,
};

type VersionedModule = {
  extension: Extension;
  Doc: ConversationDocToken<{ value: string }>;
  Task: Task<null, { phase: "run" }, string, object>;
  started: Promise<void>;
  release: () => void;
};

/** Real edited ESM file: every import defines fresh doc/task tokens of the same kind/name/version. */
function source(version: string, gated = false) {
  return `
    import { Type } from ${JSON.stringify(import.meta.resolve("typebox"))};
    import { defineDoc, defineExtension, defineTask, defineTool } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-durable"))};
    export const Doc = defineDoc({ kind: "test.reload", version: 1, scope: "conversation", history: "latest", fork: "initial", initial: () => ({ value: "initial" }), checkpointWhen: () => false });
    const gate = Promise.withResolvers();
    const start = Promise.withResolvers();
    export const started = start.promise;
    export const release = () => gate.resolve();
    export const Task = defineTask({
      name: "test.reload-task", version: 1, initial: () => ({ phase: "run" }),
      phases: { run: async (_task, api, context) => {
        await api.commit(async tx => {
          (await tx.doc(Doc, api.conversationId)).value = ${JSON.stringify(version)};
          return { status: "terminal", outcome: { status: "completed", result: ${JSON.stringify(version)} } };
        }, context);
      } },
      abort: (_task, api, context) => api.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
    });
    export const extension = defineExtension({ name: "test.versioned", tasks: [Task], tools: [defineTool({
      name: "version", description: "Version", parameters: Type.Object({}), replay: "safe",
      execute: async (_args, api, context) => {
        start.resolve();
        ${gated ? "await gate.promise;" : ""}
        const value = (await api.snapshot(Doc, api.conversationId, context))?.value;
        return { output: [{ type: "text", text: ${JSON.stringify(version)} + ":" + value }] };
      },
    })] });
  `;
}

async function fixture(directory: string) {
  const path = join(directory, "versioned.mjs");
  await writeFile(path, source("v1", true));
  const load = async (version: string): Promise<VersionedModule> =>
    // oxlint-disable-next-line typescript/no-unsafe-return -- The fixture is generated source; `VersionedModule` names its exports.
    import(`${pathToFileURL(path).href}?v=${version}`);
  const initial = await load("initial");
  return { path, load, initial };
}

async function results(root: Awaited<ReturnType<typeof open>>["root"]) {
  return (await toolResults(root)).map(textOf);
}

describe("in-process reload", () => {
  it("keeps a running call on old code and uses edited code with existing document state on the next call", async () => {
    const value = await setup();
    const module = await fixture(value.directory);
    value.registry.install(module.initial.extension);
    route(value.faux, (request) =>
      lastMessage(request.messages)?.role === "user"
        ? fauxAssistantMessage(fauxToolCall("version", {}), { stopReason: "toolUse" })
        : fauxAssistantMessage("done"),
    );
    const { harness, root } = await open(value);
    try {
      await root.commit(async (tx) => {
        (await tx.doc(module.initial.Doc, root.id)).value = "kept";
      }, context);
      const running = await root.submit({ type: "input", content: "version?" }, context);
      await module.initial.started;
      await writeFile(module.path, source("v2"));
      installExtensions(value.registry, [(await module.load("v2")).extension]);
      module.initial.release();
      await running.wait(context);
      await (await root.submit({ type: "input", content: "now?" }, context)).wait(context);
      expect(await results(root)).toEqual(["v1:kept", "v2:kept"]);
      const fresh = await module.load("doc-read");
      expect(fresh.Doc).not.toBe(module.initial.Doc);
      expect(await harness.snapshot(fresh.Doc, root.id, context)).toEqual({ value: "kept" });
    } finally {
      module.initial.release();
      await harness.close(context);
    }
  });

  it("validates registry collisions before publishing anything", async () => {
    const value = await setup();
    const module = await fixture(value.directory);
    value.registry.install(module.initial.extension);
    const before = value.registry.snapshot();
    expect(() =>
      installExtensions(value.registry, [
        defineExtension({ name: "valid" }),
        defineExtension({ name: "collision", tasks: [module.initial.Task] }),
      ]),
    ).toThrow("already installed");
    expect(value.registry.snapshot()).toBe(before);
  });

  it("resumes a pending task with a fresh same-name/version token and existing doc after reopen", async () => {
    const value = await setup();
    const module = await fixture(value.directory);
    let { harness, root } = await open(value);
    const id = await root.commit(async (tx) => {
      (await tx.doc(module.initial.Doc, root.id)).value = "kept";
      return tx.createTask(module.initial.Task, null, {
        conversationId: root.id,
        ownership: { kind: "conversation" },
        background: true,
      });
    }, context);
    // Definition is deliberately absent, so the pending task cannot start.
    await harness.close(context);
    ({ harness, root } = await open(value));
    try {
      expect((await harness.getTask(id, context))?.state.status).not.toBe("terminal");
      await writeFile(module.path, source("v2"));
      const fresh = await module.load("fresh-token");
      expect(fresh.Task).not.toBe(module.initial.Task);
      expect(await harness.snapshot(fresh.Doc, root.id, context)).toEqual({ value: "kept" });
      installExtensions(value.registry, [(await module.load("v2")).extension]);
      await waitFor(async () => (await harness.getTask(id, context))?.state.status === "terminal");
      expect(await harness.snapshot(module.initial.Doc, root.id, context)).toEqual({ value: "v2" });
    } finally {
      await harness.close(context);
    }
  });

  it("records restart requests from any role without restarting, and exposes the reload tool", async () => {
    const value = await setup();
    const module = await fixture(value.directory);
    await writeFile(module.path, source("v2"));
    const { harness, root } = await open(value);
    let reloads = 0;
    value.registry.install(
      createReloadControls(async () => {
        reloads++;
        installExtensions(value.registry, [(await module.load("v2")).extension]);
        return [module.path];
      }),
    );
    route(value.faux, (request) =>
      lastMessage(request.messages)?.role === "user"
        ? fauxAssistantMessage(
            textOf(lastMessage(request.messages)) === "reload"
              ? fauxToolCall("reload_extensions", {})
              : fauxToolCall("request_restart", { reason: "host changed" }),
            {
              stopReason: "toolUse",
            },
          )
        : fauxAssistantMessage("done"),
    );
    try {
      await (await root.submit({ type: "input", content: "request" }, context)).wait(context);
      const request = (await harness.snapshot(RestartRequest, context))?.request;
      expect(request?.reason).toBe("host changed");
      expect(typeof request?.requestedAt).toBe("number");
      const worker = await harness.createConversation(
        {
          ownership: { kind: "ownerless" },
          agent: { model: { provider: "faux", modelId: "faux-1" } },
        },
        context,
      );
      // One request per home: any conversation's request is the one every front sees.
      await (await worker.submit({ type: "input", content: "request" }, context)).wait(context);
      expect((await harness.snapshot(RestartRequest, context))?.request?.reason).toBe(
        "host changed",
      );
      expect(reloads).toBe(0);
      await (await worker.submit({ type: "input", content: "reload" }, context)).wait(context);
      expect(reloads).toBe(1);
      expect((await results(worker)).at(-1)).toBe(`Reloaded: ${module.path}`);
      expect((await root.agent(context)).tools.map((tool) => tool.name)).toContain(
        "reload_extensions",
      );
      expect((await root.agent(context)).tools.map((tool) => tool.name)).not.toContain("restart");
    } finally {
      await harness.close(context);
    }
    const reopened = await open(value);
    try {
      expect((await reopened.harness.snapshot(RestartRequest, context))?.request?.reason).toBe(
        "host changed",
      );
    } finally {
      await reopened.harness.close(context);
    }
  });

  it("reloads the real manifest and home skills", async () => {
    const value = await setup();
    await mkdir(join(value.directory, "skills", "sample"), { recursive: true });
    await writeFile(join(value.directory, "AGENTS.md"), "old home guidance");
    await writeFile(
      join(value.directory, "skills", "sample", "SKILL.md"),
      "---\nname: sample\ndescription: old skill\n---\ncontent\n",
    );
    scriptedClassifier(value.models);
    const extensions = await Extensions.load(value.models, config, value.directory, () => {});
    await writeFile(join(value.directory, "AGENTS.md"), "fresh home guidance");
    await writeFile(
      join(value.directory, "skills", "sample", "SKILL.md"),
      "---\nname: sample\ndescription: fresh skill\n---\ncontent\n",
    );
    await writeFile(
      join(value.directory, "config.json"),
      JSON.stringify({ ...config, chosen: undefined }),
    );
    // Concurrent requests share one reload.
    const reloading = extensions.reload();
    expect(extensions.reload()).toBe(reloading);
    expect(await reloading).toEqual(["extensions"]);
    const sections: string[] = [];
    route(value.faux, (request) => {
      sections.push(...sectionTexts(request.messages));
      return fauxAssistantMessage("done");
    });
    const { harness, root } = await open({ ...value, registry: extensions.registry });
    try {
      await (await root.submit({ type: "input", content: "hello" }, context)).wait(context);
      expect(sections.join("\n")).toContain("fresh home guidance");
      expect(sections.join("\n")).not.toContain("old home guidance");
      expect(sections.join("\n")).toContain("fresh skill");
      expect(sections.join("\n")).not.toContain("old skill");
      expect((await root.agent(context)).tools.map((tool) => tool.name)).toContain("bash");
      await writeFile(
        join(value.directory, "config.json"),
        JSON.stringify({ ...config, plugins: { classifier: null }, chosen: undefined }),
      );
      await extensions.reload();
      // Turned off, the classifier plugin stays installed: assessments already accepted still finish.
      expect(extensions.defaults().map((extension) => extension.name)).toContain(
        "monchu.classifier",
      );
      expect(extensions.registry.snapshot().task("monchu.assess")).toBeDefined();
    } finally {
      await harness.close(context);
    }
  });

  it("reloads every facet in one step with the modules they import, and a failing one changes nothing", async () => {
    const value = await setup();
    scriptedClassifier(value.models);
    const extensions = await Extensions.load(value.models, config, value.directory, () => {});
    const directory = join(value.directory, "probe");
    await mkdir(directory);
    const flag = join(directory, "broken");
    const version = (text: string) =>
      writeFile(
        join(directory, "value.ts"),
        `export const value: string = ${JSON.stringify(text)};`,
      );
    await version("v1");
    // A facet beside the extensions: its setup fails once `broken` exists, and its object fails as it opens, after its
    // reload committed, on the value v4.
    await writeFile(
      join(directory, "facet.mjs"),
      `
      import { defineFacet, defineRegistry, local } from ${JSON.stringify(import.meta.resolve("@earendil-works/chord"))};
      import { existsSync } from "node:fs";
      import { value } from "./value.ts";
      const Values = defineRegistry("test.values", { version: 1 });
      const Probe = local("test.probe", { version: 1, params: {}, members: {} });
      export default defineFacet((host, self) => {
        if (existsSync(${JSON.stringify(flag)})) throw new Error("broken probe");
        host.serve(Values, { compose: (table) => table[0]?.value });
        self.contribute(Values, value);
        host.serve(Probe, (_params, self) => {
          self.open(async () => {
            if (value === "v4") throw new Error("broken open");
            return value;
          }, () => {});
          return {};
        });
      });
      `,
    );
    // As the wire's facets are checked: the object goes live on the new code.
    const Probe = local("test.probe", { version: 1, params: {}, members: {} });
    const probe = async () =>
      (await extensions.host.get(Probe, {}, context, { readyTimeout: 1000 })).release();
    try {
      await extensions.loadFacets(
        { name: "test.base", facet: defineFacet(() => {}) },
        [pathToFileURL(join(directory, "facet.mjs"))],
        probe,
      );
      const values = await extensions.host.registry(
        defineRegistry<string, string | undefined>("test.values", { version: 1 }),
        context,
      );
      expect(values.value).toBe("v1");
      await version("v2");
      expect(await extensions.reload()).toEqual(["extensions", "facet"]);
      expect(values.value).toBe("v2");

      const installed = extensions.registry.snapshot();
      const skills = extensions.skills;
      // A typo fails the reload and says where.
      await writeFile(join(directory, "value.ts"), "export const value: string = ;");
      await expect(extensions.reload()).rejects.toThrow(/value\.ts:1: Expression expected/);
      expect(values.value).toBe("v2");
      await version("v3");
      await writeFile(flag, "");
      await expect(extensions.reload()).rejects.toThrow("broken probe");
      expect(values.value).toBe("v2");
      expect(extensions.registry.snapshot()).toBe(installed);
      expect(extensions.skills).toBe(skills);

      await rm(flag);
      await extensions.reload();
      expect(values.value).toBe("v3");
      expect(extensions.skills).not.toBe(skills);

      // New code whose object fails as it opens goes back to the code that served, and installs nothing.
      const served = extensions.registry.snapshot();
      await version("v4");
      await expect(extensions.reload()).rejects.toThrow(/fails to serve.*broken open/);
      expect(values.value).toBe("v3");
      expect(extensions.registry.snapshot()).toBe(served);
      await probe();
    } finally {
      await extensions.close();
    }
  });

  it("leaves installed extensions, config and settings unchanged when replacement preparation fails", async () => {
    const value = await setup();
    const initial = { ...config, settings: { theme: "dark", defaultTools: ["read", "bash"] } };
    await writeFile(
      join(value.directory, "config.json"),
      JSON.stringify({ ...initial, chosen: undefined }),
    );
    scriptedClassifier(value.models);
    const extensions = await Extensions.load(value.models, initial, value.directory, () => {});
    const registry = extensions.registry.snapshot();
    const settings = extensions.settings;
    await writeFile(
      join(value.directory, "config.json"),
      JSON.stringify({
        ...initial,
        chosen: undefined,
        settings: { theme: "light", defaultTools: ["fffind"], httpIdleTimeoutMs: 0.5 },
      }),
    );
    await expect(extensions.reload()).rejects.toThrow("settings.httpIdleTimeoutMs");
    expect(extensions.registry.snapshot()).toBe(registry);
    expect(extensions.settings).toBe(settings);
    expect(extensions.config).toBe(initial);
    expect(settings.theme).toBe("dark");
    const { harness, root } = await open({ ...value, registry: extensions.registry });
    route(value.faux, () => fauxAssistantMessage("old registry works"));
    try {
      expect((await root.agent(context)).tools.map((tool) => tool.name)).toContain("bash");
      expect((await root.agent(context)).tools.map((tool) => tool.name)).not.toContain("fffind");
      await (await root.submit({ type: "input", content: "still works" }, context)).wait(context);
      await writeFile(
        join(value.directory, "config.json"),
        JSON.stringify({ ...initial, chosen: undefined }),
      );
      await extensions.reload();
      expect(extensions.settings).not.toBe(settings);
    } finally {
      await harness.close(context);
    }
  });

  // Workers still get them by inheriting the root's selection; see the backend's worker tool test.
  it("adds goals, memory, roots and the inbox to the root, not the host default, in the real manifest", async () => {
    const value = await setup();
    scriptedClassifier(value.models);
    const extensions = await Extensions.load(value.models, config, value.directory, () => {});
    expect(extensions.root.map((extension) => extension.name)).toEqual([
      "monchu.goals",
      "monchu.memory",
      "monchu.roots",
      "monchu.inbox",
    ]);
    const defaults = extensions.defaults().map((extension) => extension.name);
    expect(defaults).not.toContain("monchu.goals");
    expect(defaults).not.toContain("monchu.memory");
    expect(defaults).not.toContain("monchu.roots");
    expect(defaults).not.toContain("monchu.inbox");
  });
});
