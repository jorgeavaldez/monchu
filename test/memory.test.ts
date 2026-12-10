import { execFileSync } from "node:child_process";
import { readFile, readdir, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defineExtension } from "@earendil-works/pi-durable";
import { createMemory } from "../src/core/agents/memory.ts";
import { defaultConfig } from "../src/core/config.ts";
import { Plugins } from "../src/core/plugins.ts";
import { callTools, cleanup, context, open, route, setup, textOf, toolResults } from "./support.ts";

afterEach(cleanup);

describe("memory", () => {
  it("declares one object schema, which Claude Code's MCP layer requires", () => {
    const schemas = (createMemory("unused").tools ?? []).map((tool) => tool.parameters);
    expect(schemas).toEqual([expect.objectContaining({ type: "object" })]);
  });

  it("adds, deduplicates, replaces and removes entries in the explicit home", async () => {
    const value = await setup();
    value.registry.install(createMemory(value.directory));
    route(
      value.faux,
      callTools({
        add: { tool: "memory", args: { action: "add", file: "user", entry: "Likes tea" } },
        other: { tool: "memory", args: { action: "add", file: "user", entry: "Works remotely" } },
        replace: {
          tool: "memory",
          args: { action: "replace", file: "user", match: "tea", entry: "Likes coffee" },
        },
        remove: { tool: "memory", args: { action: "remove", file: "user", match: "remotely" } },
        note: {
          tool: "memory",
          args: { action: "add", file: "memory", entry: "Ask when uncertain" },
        },
      }),
    );
    const { harness, root } = await open(value);
    try {
      const elsewhere = join(value.directory, "elsewhere");
      await mkdir(elsewhere);
      await root.configure({ cwd: elsewhere }, context);
      const path = join(value.directory, "memories", "USER.md");
      for (const message of ["add", "add", "other"])
        await (await root.submit({ type: "input", content: message }, context)).wait(context);
      expect(await readFile(path, "utf8")).toBe("Likes tea\n§\nWorks remotely\n");
      for (const message of ["replace", "remove", "note"])
        await (await root.submit({ type: "input", content: message }, context)).wait(context);
      expect(await readFile(path, "utf8")).toBe("Likes coffee\n");
      expect(await readFile(join(value.directory, "memories", "MEMORY.md"), "utf8")).toBe(
        "Ask when uncertain\n",
      );
      expect(await readdir(join(value.directory, "memories"))).toEqual(["MEMORY.md", "USER.md"]);
      expect(await readdir(elsewhere)).toEqual([]);
      expect((await toolResults(root)).map(textOf)).toEqual([
        "Changed. user usage: 10/4000 characters",
        "Unchanged. user usage: 10/4000 characters",
        "Changed. user usage: 27/4000 characters",
        "Changed. user usage: 30/4000 characters",
        "Changed. user usage: 13/4000 characters",
        "Changed. memory usage: 19/4000 characters",
      ]);
    } finally {
      await harness.close(context);
    }
  });

  it("reports a replayed write as done instead of failing to match it again", async () => {
    const value = await setup();
    // A replay runs the call again with the same memos, after its write already landed.
    value.registry.install(
      defineExtension({
        name: "test.replayed-memory",
        tools: (createMemory(value.directory).tools ?? []).map((tool) => ({
          ...tool,
          execute: async (args: never, api: never, context: never) => {
            await tool.execute(args, api, context);
            return tool.execute(args, api, context);
          },
        })),
      }),
    );
    await mkdir(join(value.directory, "memories"));
    const path = join(value.directory, "memories", "USER.md");
    await writeFile(path, "Likes tea\n");
    route(
      value.faux,
      callTools({
        replace: {
          tool: "memory",
          args: { action: "replace", file: "user", match: "tea", entry: "Likes coffee" },
        },
      }),
    );
    const { harness, root } = await open(value);
    try {
      await (await root.submit({ type: "input", content: "replace" }, context)).wait(context);
      expect((await toolResults(root)).map(textOf)).toEqual([
        "Changed. user usage: 13/4000 characters",
      ]);
      expect(await readFile(path, "utf8")).toBe("Likes coffee\n");
    } finally {
      await harness.close(context);
    }
  });

  it("commits only the memory file in a jj home through the jj plugin, and says when main can't be pushed", async () => {
    const value = await setup();
    value.registry.install(createMemory(value.directory));
    // The bundled jj plugin as Monchu loads it: its tool_result handler versions the home.
    const plugins = new Plugins({
      home: value.directory,
      report: (warning) => value.reports.push(warning),
      vault: value.vault,
      models: value.models,
      saveSettings: async () => {},
    });
    const loaded = (await plugins.load({ ...defaultConfig(), plugins: { classifier: null } })).use({
      tools: new Set(),
      tasks: new Set(),
    });
    for (const extension of loaded.bundled.filter(({ name }) => name === "monchu.jj"))
      value.registry.install(extension);
    const jj = (...argv: string[]) =>
      execFileSync("jj", argv, { cwd: value.directory, encoding: "utf8" });
    // Like a seeded home, the store and config stay out of the working copy.
    await writeFile(join(value.directory, ".gitignore"), "*.sqlite*\nconfig.json\n.gitignore\n");
    jj("git", "init", ".");
    jj("config", "set", "--repo", "user.name", "Monchu Test");
    jj("config", "set", "--repo", "user.email", "test@example.com");
    await writeFile(join(value.directory, "other.txt"), "someone else's edit\n");
    route(
      value.faux,
      callTools({
        add: { tool: "memory", args: { action: "add", file: "user", entry: "Likes tea" } },
      }),
    );
    const { harness, root } = await open(value);
    try {
      await (await root.submit({ type: "input", content: "add" }, context)).wait(context);
      const [result] = await toolResults(root);
      expect(textOf(result)).toMatch(
        /^Changed\. user usage: 10\/4000 characters\. Committed locally as [0-9a-f]{8}; pushing main failed/,
      );
      // The commit holds only the memory file; the other edit stays in the working copy.
      expect(jj("log", "--no-graph", "-r", "@-", "-T", "description").trim()).toBe(
        "memory: add in memories/USER.md",
      );
      // jj prints native separators.
      expect(jj("diff", "--name-only", "-r", "@-").trim().replaceAll("\\", "/")).toBe(
        "memories/USER.md",
      );
      expect(jj("diff", "--name-only", "-r", "@").trim()).toBe("other.txt");
    } finally {
      await harness.close(context);
    }
  });

  it("pushes the memory edits a codemode script makes, beside other uncommitted changes", async () => {
    const value = await setup();
    value.registry.install(createMemory(value.directory));
    const plugins = new Plugins({
      home: value.directory,
      report: (warning) => value.reports.push(warning),
      vault: value.vault,
      models: value.models,
      saveSettings: async () => {},
    });
    const loaded = (await plugins.load({ ...defaultConfig(), plugins: { classifier: null } })).use({
      tools: new Set(),
      tasks: new Set(),
    });
    for (const extension of loaded.bundled.filter(({ name }) => name === "monchu.jj"))
      value.registry.install(extension);
    const jj = (...argv: string[]) =>
      execFileSync("jj", argv, { cwd: value.directory, encoding: "utf8" });
    const remote = join(value.directory, "remote.git");
    execFileSync("git", ["init", "--bare", "--quiet", remote]);
    await writeFile(
      join(value.directory, ".gitignore"),
      "*.sqlite*\nconfig.json\n.gitignore\nremote.git/\n",
    );
    jj("git", "init", ".");
    jj("config", "set", "--repo", "user.name", "Monchu Test");
    jj("config", "set", "--repo", "user.email", "test@example.com");
    jj("git", "remote", "add", "origin", remote);
    await writeFile(join(value.directory, "seed.txt"), "seed\n");
    jj("commit", "-m", "seed");
    jj("bookmark", "set", "main", "-r", "@-");
    jj("git", "push", "--bookmark", "main");
    // Someone else's edits sit uncommitted in the home, as they did when script edits were stranded.
    await writeFile(join(value.directory, "other.txt"), "someone else's edit\n");
    route(
      value.faux,
      callTools({
        script: {
          tool: "codemode",
          args: {
            code: `return [await tools.memory({ action: "add", file: "user", entry: "Likes tea" }), await tools.memory({ action: "add", file: "memory", entry: "Ask first" })].join("\\n");`,
          },
        },
      }),
    );
    const { harness, root } = await open(value);
    try {
      await (await root.submit({ type: "input", content: "script" }, context)).wait(context);
      const [result] = await toolResults(root);
      expect(textOf(result)).toMatch(
        /Changed\. user usage: 10\/4000 characters\. Committed and pushed as [0-9a-f]{8}\\nChanged\. memory usage: 10\/4000 characters\. Committed and pushed as [0-9a-f]{8}/,
      );
      const git = (...argv: string[]) =>
        execFileSync("git", ["--git-dir", remote, ...argv], { encoding: "utf8" });
      expect(git("show", "main:memories/USER.md")).toBe("Likes tea\n");
      expect(git("show", "main:memories/MEMORY.md")).toBe("Ask first\n");
      expect(git("log", "--format=%s", "main").trim().split("\n")).toEqual([
        "memory: add in memories/MEMORY.md",
        "memory: add in memories/USER.md",
        "seed",
      ]);
      expect(jj("diff", "--name-only", "-r", "@").trim()).toBe("other.txt");
    } finally {
      await harness.close(context);
    }
  });

  it("rejects ambiguous/missing matches, separator entries, and overflow without changing the file", async () => {
    const value = await setup();
    value.registry.install(createMemory(value.directory));
    const directory = join(value.directory, "memories");
    await mkdir(directory);
    const path = join(directory, "MEMORY.md");
    const initial = "same first\r\n§\r\nsame second\r\n";
    await writeFile(path, initial);
    route(
      value.faux,
      callTools({
        ambiguous: {
          tool: "memory",
          args: { action: "replace", file: "memory", match: "same", entry: "new" },
        },
        remove: { tool: "memory", args: { action: "remove", file: "memory", match: "same" } },
        missing: { tool: "memory", args: { action: "remove", file: "memory", match: "absent" } },
        separator: {
          tool: "memory",
          args: { action: "add", file: "memory", entry: "first\n§\nsecond" },
        },
        limit: { tool: "memory", args: { action: "add", file: "memory", entry: "x".repeat(4000) } },
        replaceLimit: {
          tool: "memory",
          args: { action: "replace", file: "memory", match: "first", entry: "x".repeat(4000) },
        },
      }),
    );
    const { harness, root } = await open(value);
    try {
      for (const message of [
        "ambiguous",
        "remove",
        "missing",
        "separator",
        "limit",
        "replaceLimit",
      ]) {
        await (await root.submit({ type: "input", content: message }, context)).wait(context);
        expect(await readFile(path, "utf8")).toBe(initial);
      }
      const results = await toolResults(root);
      expect(results.every((result) => result.isError)).toBe(true);
      expect(textOf(results[0])).toContain("found 2");
      expect(textOf(results[1])).toContain("found 2");
      expect(textOf(results[2])).toContain("found 0");
      expect(textOf(results[3])).toContain("separator line");
      for (const result of results.slice(4))
        expect(textOf(result)).toContain(`Current usage: ${initial.length}/4000 characters`);
    } finally {
      await harness.close(context);
    }
  });

  it("serializes nested adds and accepts exactly the file limit", async () => {
    const value = await setup();
    value.registry.install(createMemory(value.directory));
    route(
      value.faux,
      callTools({
        parallel: {
          tool: "codemode",
          args: {
            code: `await Promise.all([tools.memory({ action: "add", file: "user", entry: "first" }), tools.memory({ action: "add", file: "user", entry: "second" })]);`,
          },
        },
        full: { tool: "memory", args: { action: "add", file: "memory", entry: "x".repeat(3999) } },
        duplicate: {
          tool: "memory",
          args: { action: "add", file: "memory", entry: "x".repeat(3999) },
        },
        empty: { tool: "memory", args: { action: "remove", file: "memory", match: "xxx" } },
      }),
    );
    const { harness, root } = await open(value);
    try {
      for (const message of ["parallel", "full", "duplicate", "empty"])
        await (await root.submit({ type: "input", content: message }, context)).wait(context);
      const user = await readFile(join(value.directory, "memories", "USER.md"), "utf8");
      expect(user.trim().split("\n§\n").sort()).toEqual(["first", "second"]);
      expect(await readFile(join(value.directory, "memories", "MEMORY.md"), "utf8")).toBe("");
      expect((await toolResults(root)).map(textOf).slice(1)).toEqual([
        "Changed. memory usage: 4000/4000 characters",
        "Unchanged. memory usage: 4000/4000 characters",
        "Changed. memory usage: 0/4000 characters",
      ]);
    } finally {
      await harness.close(context);
    }
  });
});
