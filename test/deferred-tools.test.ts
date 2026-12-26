import { Type } from "typebox";
import {
  fauxAssistantMessage,
  fauxToolCall,
  getCurrentTools,
  type Message,
} from "@earendil-works/pi-ai";
import { defineTool, type Extension } from "@earendil-works/pi-durable";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultConfig } from "../src/core/config.ts";
import { Plugins } from "../src/core/plugins.ts";
import { loadMcpConfig } from "../src/core/mcp/config.ts";
import { createMcpTools } from "../src/core/mcp/tools.ts";
import { runMcpCommand } from "../src/core/mcp/cli.ts";
import { mcpReports } from "../src/core/mcp/manage.ts";
import { McpOAuth } from "../src/core/mcp/auth.ts";
import { McpClients } from "../src/core/mcp/index.ts";
import { createToolSearch, preloadTools, type ToolGroup } from "../src/core/tools/tool-search.ts";
import { startWorker, workerConversationId } from "../src/core/agents/workers.ts";
import {
  cleanup,
  context,
  deliveryTaskId,
  fauxRole,
  fixtureServer,
  lastMessage,
  open,
  route,
  sectionTexts,
  setup,
  textOf,
  toolResults,
  type Setup,
} from "./support.ts";

afterEach(cleanup);

/**
 * An HTTP MCP server behind OAuth (the SDK's demo authorization server: dynamic registration, PKCE, auto-approve),
 * run as a child process. Resolves its MCP URL.
 */
async function oauthServer(directory: string): Promise<{ url: string; stop: () => void }> {
  const script = join(directory, "oauth-server.mjs");
  const url = (specifier: string) => JSON.stringify(import.meta.resolve(specifier));
  const sdk = (path: string) => url(`@modelcontextprotocol/sdk/${path}`);
  await writeFile(
    script,
    `import express from ${url("express")};
import { z } from ${url("zod")};
import { McpServer } from ${sdk("server/mcp.js")};
import { StreamableHTTPServerTransport } from ${sdk("server/streamableHttp.js")};
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from ${sdk("server/auth/router.js")};
import { requireBearerAuth } from ${sdk("server/auth/middleware/bearerAuth.js")};
import { DemoInMemoryAuthProvider } from ${sdk("examples/server/demoInMemoryOAuthProvider.js")};
const app = express();
const listener = app.listen(0, "127.0.0.1");
await new Promise((resolve) => listener.once("listening", resolve));
const base = new URL("http://127.0.0.1:" + listener.address().port);
const mcpUrl = new URL("/mcp", base);
const provider = new DemoInMemoryAuthProvider();
app.use(mcpAuthRouter({ provider, issuerUrl: base, resourceServerUrl: mcpUrl, scopesSupported: ["mcp:tools"] }));
const auth = requireBearerAuth({ verifier: provider, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl) });
app.post("/mcp", auth, express.json(), async (req, res) => {
  const server = new McpServer({ name: "notes", version: "1" });
  server.registerTool("find_page", { description: "Find a page by title", inputSchema: { title: z.string() } }, async ({ title }) => ({ content: [{ type: "text", text: "page: " + title }] }));
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => { void transport.close(); void server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});
console.log(mcpUrl.href);
`,
  );
  const child = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "inherit"] });
  const first: unknown[] = await once(child.stdout, "data");
  return { url: String(first[0]).trim(), stop: () => child.kill() };
}

async function starts(marker: string): Promise<number> {
  return (await readFile(marker, "utf8").catch(() => "")).split("\n").filter(Boolean).length;
}

/** Install tool search over `groups`, as Monchu does. */
function install(value: Setup, groups: readonly ToolGroup[], more: readonly Extension[] = []) {
  const search = createToolSearch(groups);
  for (const extension of [...more, search.extension, ...search.groups])
    value.registry.install(extension);
}

/** Tool names each request declared, in request order. */
function declared(requests: string[][]) {
  return (messages: readonly Message[]) =>
    requests.push(getCurrentTools(messages).map((tool) => tool.name));
}

describe("deferred tools", () => {
  it("lists MCP tools once, keeps direct ones in every request, and loads a deferred group with its guide", async () => {
    const value = await setup();
    const { script, marker } = await fixtureServer(value.directory);
    await writeFile(
      join(value.directory, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          fix: {
            command: process.execPath,
            args: [script, marker],
            description: "fixture web tools",
            exposure: "deferred",
            toolExposure: { echo: "direct" },
          },
        },
      }),
    );
    const { servers } = await loadMcpConfig(value.directory);
    const warnings: string[] = [];
    const clients = new McpClients(value.directory, process.env, (warning) =>
      warnings.push(warning),
    );
    try {
      const mcp = await createMcpTools(servers, clients);
      expect(mcp.warnings).toEqual([]);
      expect(mcp.extension.tools?.map((tool) => tool.name)).toEqual(["mcp__fix__echo"]);
      expect(mcp.groups.map((group) => [group.name, group.tools.map((tool) => tool.name)])).toEqual(
        [["mcp__fix", ["mcp__fix__crawl_site"]]],
      );
      expect(await starts(marker)).toBe(1);

      const requests: string[][] = [];
      const record = declared(requests);
      route(value.faux, (request) => {
        record(request.messages);
        const last = lastMessage(request.messages);
        const text = last?.role === "user" ? textOf(last) : "";
        if (text === "echo")
          return fauxAssistantMessage([fauxToolCall("mcp__fix__echo", { text: "hi" })], {
            stopReason: "toolUse",
          });
        if (text === "load")
          return fauxAssistantMessage([fauxToolCall("tool_search", { query: "crawl a site" })], {
            stopReason: "toolUse",
          });
        if (text === "crawl")
          return fauxAssistantMessage(
            [fauxToolCall("mcp__fix__crawl_site", { url: "https://example.com" })],
            { stopReason: "toolUse" },
          );
        return fauxAssistantMessage("ok");
      });
      install(value, mcp.groups, [mcp.extension]);
      const { harness, root } = await open(value);
      try {
        await (await root.submit({ type: "input", content: "echo" }, context)).wait(context);
        expect(requests[0]).toContain("mcp__fix__echo");
        expect(requests[0]).toContain("tool_search");
        expect(requests[0]).not.toContain("mcp__fix__crawl_site");

        await (await root.submit({ type: "input", content: "load" }, context)).wait(context);
        await (await root.submit({ type: "input", content: "crawl" }, context)).wait(context);
        expect(requests.at(-1)).toContain("mcp__fix__crawl_site");

        const results = await toolResults(root);
        expect(results.map((result) => [result.toolName, result.isError])).toEqual([
          ["mcp__fix__echo", false],
          ["tool_search", false],
          ["mcp__fix__crawl_site", false],
        ]);
        expect(textOf(results[0])).toBe('echo:{"text":"hi"}');
        expect(textOf(results[1])).toContain("Loaded 1 tool.");
        expect(textOf(results[1])).toContain("- mcp__fix__crawl_site:");
        expect(textOf(results[1])).toContain("fixture guide: crawl politely");
        expect(textOf(results[2])).toBe('crawl_site:{"url":"https://example.com"}');
        // One server process served the listing and every call.
        expect(await starts(marker)).toBe(1);
      } finally {
        await harness.close(context);
      }
    } finally {
      await clients.close();
    }

    // A new process builds the same tools from the cached listing without starting the server.
    const again = new McpClients(value.directory, process.env, () => {});
    try {
      const mcp = await createMcpTools(servers, again);
      expect(mcp.groups[0]?.tools.map((tool) => tool.name)).toEqual(["mcp__fix__crawl_site"]);
      expect(await starts(marker)).toBe(1);
    } finally {
      await again.close();
    }
    expect(warnings).toEqual([]);
  });

  it("shows the deferred section on every request, and a worker starts from the base tools", async () => {
    const value = await setup();
    const requests: string[][] = [];
    const sections: string[][] = [];
    const record = declared(requests);
    install(value, [
      {
        name: "notes",
        summary: "save and find notes",
        tools: [
          defineTool({
            name: "save_note",
            description: "Save a note for later",
            parameters: Type.Object({}),
            execute: async () => ({ output: [{ type: "text", text: "saved" }] }),
          }),
        ],
        details: async () => "notes guide",
      },
    ]);
    route(value.faux, (request) => {
      record(request.messages);
      sections.push(sectionTexts(request.messages, "codemode"));
      const last = lastMessage(request.messages);
      if (last?.role === "user" && textOf(last) === "load")
        return fauxAssistantMessage([fauxToolCall("tool_search", { query: "notes" })], {
          stopReason: "toolUse",
        });
      return fauxAssistantMessage("ok");
    });
    const { harness, root } = await open(value);
    try {
      await (await root.submit({ type: "input", content: "load" }, context)).wait(context);
      expect(requests.at(-1)).toContain("save_note");
      // One section in the first system message: loading a group never rewrites the prompt.
      for (const texts of sections) {
        expect(texts).toHaveLength(1);
        expect(texts[0]).toContain("notes: save and find notes");
        expect(texts[0]).not.toContain("save_note");
      }
      const [loaded] = await toolResults(root);
      expect(textOf(loaded)).toContain("<notes_guide>\nnotes guide\n</notes_guide>");

      await root.commit(
        (tx) => startWorker(tx, root.id, "w", "work", value.directory, "w:0", fauxRole),
        context,
      );
      harness.resume();
      await harness.waitForTask(await deliveryTaskId(harness, root.id, -1), context);
      const worker = await harness.conversation(
        await workerConversationId(harness, root.id, "w", context),
        context,
      );
      const workerTools = (await worker?.agent(context))?.tools.map((tool) => tool.name);
      expect(workerTools).toContain("tool_search");
      expect(workerTools).not.toContain("save_note");
      expect((await root.agent(context)).tools.map((tool) => tool.name)).toContain("save_note");
    } finally {
      await harness.close(context);
    }
  });

  it("loads only the matching tools of a group, like Pi, and its guide once", async () => {
    const value = await setup();
    const tool = (name: string, description: string) =>
      defineTool({
        name,
        description,
        parameters: Type.Object({}),
        execute: async () => ({ output: [{ type: "text", text: name }] }),
      });
    install(value, [
      {
        name: "pages",
        summary: "a workspace of pages",
        tools: [
          tool("page_search", "Search pages by keyword"),
          tool("calendar_events", "List calendar events"),
        ],
        details: async () => "pages guide",
      },
    ]);
    const queries = ["search pages", "calendar events"];
    route(value.faux, (request) => {
      const last = lastMessage(request.messages);
      const query = last?.role === "user" ? queries[Number(textOf(last))] : undefined;
      return query === undefined
        ? fauxAssistantMessage("ok")
        : fauxAssistantMessage([fauxToolCall("tool_search", { query, limit: 1 })], {
            stopReason: "toolUse",
          });
    });
    const { harness, root } = await open(value);
    const offered = async () => (await root.agent(context)).tools.map((each) => each.name);
    try {
      await (await root.submit({ type: "input", content: "0" }, context)).wait(context);
      expect(await offered()).toContain("page_search");
      expect(await offered()).not.toContain("calendar_events");
      await (await root.submit({ type: "input", content: "1" }, context)).wait(context);
      expect(await offered()).toEqual(expect.arrayContaining(["page_search", "calendar_events"]));
      const [first, second] = (await toolResults(root)).map((result) => textOf(result));
      expect(first).toContain("Loaded 1 tool.");
      expect(first).toContain("pages guide");
      expect(second).toContain("- calendar_events: List calendar events");
      expect(second).not.toContain("pages guide");
    } finally {
      await harness.close(context);
    }
  });

  it("lets codemode find and call a deferred tool without loading it", async () => {
    const value = await setup();
    install(value, [
      {
        name: "weather",
        summary: "forecasts",
        tools: [
          defineTool({
            name: "weather_forecast",
            description: "Forecast the weather for a city",
            parameters: Type.Object({ city: Type.String() }),
            execute: async ({ city }) => ({
              output: [{ type: "text", text: `sunny in ${city}` }],
            }),
          }),
        ],
      },
    ]);
    const requests: string[][] = [];
    const record = declared(requests);
    route(value.faux, (request) => {
      record(request.messages);
      const last = lastMessage(request.messages);
      if (last?.role === "user" && textOf(last) === "script")
        return fauxAssistantMessage(
          [
            fauxToolCall("codemode", {
              code: `const [found] = await searchTools("weather forecast city");
const typed = found.description.includes("city: string");
return [found.name, typed, await tools[found.name]({ city: "Testville" })];`,
            }),
          ],
          { stopReason: "toolUse" },
        );
      return fauxAssistantMessage("ok");
    });
    const { harness, root } = await open(value);
    try {
      await (await root.submit({ type: "input", content: "script" }, context)).wait(context);
      const [result] = await toolResults(root);
      expect(result?.isError).toBe(false);
      expect(textOf(result)).toContain('["weather_forecast",true,"sunny in Testville"]');
      for (const names of requests) expect(names).not.toContain("weather_forecast");
    } finally {
      await harness.close(context);
    }
  });

  it("adds, signs in to, lists and signs out of an OAuth HTTP server through monchu mcp, like pi mcp", async () => {
    const value = await setup();
    const server = await oauthServer(value.directory);
    const out: string[] = [];
    const errors: string[] = [];
    const run = (...args: string[]) =>
      runMcpCommand(args, {
        home: value.directory,
        env: process.env,
        log: (line) => out.push(line),
        error: (line) => errors.push(line),
        // The demo server approves at once and redirects to the loopback callback, as a browser would.
        openUrl: (url) => void fetch(url),
        interactive: false,
      });
    try {
      expect(await run("add", "notes", "--url", server.url, "--exposure", "deferred")).toBe(0);
      expect(out.at(-1)).toBe(
        "Check it with: monchu mcp list. If it requires sign-in: monchu mcp login notes",
      );
      expect(JSON.parse(await readFile(join(value.directory, "mcp.json"), "utf8"))).toEqual({
        mcpServers: { notes: { url: server.url, exposure: "deferred" } },
      });
      // No Authorization header, so a 401 means OAuth: the server is detected as needing sign-in.
      expect(await run("list")).toBe(1);
      expect(out).toContain("notes: needs sign-in (deferred, sign-in: oauth)");
      expect(out).toContain("  sign in with: monchu mcp login notes");
      const before = await createMcpTools(
        (await loadMcpConfig(value.directory)).servers,
        new McpClients(value.directory, process.env, () => {}),
      );
      expect(before.warnings).toEqual([
        "MCP server notes needs sign-in: run /mcp login notes or monchu mcp login notes",
      ]);
      expect(await run("login", "notes", "--timeout", "20")).toBe(0);
      expect(out.at(-1)).toBe('Signed in to MCP server "notes" (1 tools).');
      // Windows has no POSIX modes to check.
      if (process.platform !== "win32")
        expect((await stat(join(value.directory, "mcp-auth.json"))).mode & 0o777).toBe(0o600);
      expect(await run("login", "notes")).toBe(0);
      expect(out.at(-1)).toBe('Already signed in to MCP server "notes" (1 tools).');
      // The token stays the server's: the name pointed at another URL never sends it there.
      const oauth = new McpOAuth(value.directory);
      const tokenFor = (url: string) => oauth.provider("notes", url, () => ({})).token();
      expect(await tokenFor(server.url)).toEqual(expect.any(String));
      expect(await tokenFor("https://elsewhere.test/mcp")).toBeUndefined();
      // A new process uses the stored token without signing in again.
      const clients = new McpClients(value.directory, process.env, () => {});
      try {
        const after = await createMcpTools((await loadMcpConfig(value.directory)).servers, clients);
        expect(after.warnings).toEqual([]);
        expect(
          after.groups.map((group) => [group.name, group.tools.map((tool) => tool.name)]),
        ).toEqual([["mcp__notes", ["mcp__notes__find_page"]]]);
        const config = (await loadMcpConfig(value.directory)).servers.notes;
        if (config === undefined) throw new Error("notes missing");
        expect(
          await clients.call("notes", config, "find_page", { title: "Roadmap" }, undefined),
        ).toEqual({
          content: [{ type: "text", text: "page: Roadmap" }],
          isError: false,
        });
      } finally {
        await clients.close();
      }
      expect(await run("logout", "notes")).toBe(0);
      expect(out.at(-1)).toBe('Signed out of MCP server "notes".');
      // Off on this device only: mcp.json is untouched, and on again leaves no override behind.
      const synced = await readFile(join(value.directory, "mcp.json"), "utf8");
      expect(await run("disable", "notes")).toBe(0);
      expect(out.at(-1)).toBe('Turned off MCP server "notes" on this device.');
      expect((await loadMcpConfig(value.directory)).servers.notes?.enabled).toBe(false);
      expect(await readFile(join(value.directory, "mcp.json"), "utf8")).toBe(synced);
      expect(await run("enable", "notes")).toBe(0);
      expect(JSON.parse(await readFile(join(value.directory, "mcp.local.json"), "utf8"))).toEqual({
        mcpServers: {},
      });
      expect((await loadMcpConfig(value.directory)).servers.notes?.enabled).toBeUndefined();
      expect(await run("disable", "nothing")).toBe(1);
      expect(errors.splice(0)).toEqual(['No MCP server named "nothing". Configured: notes.']);
      expect(await run("remove", "notes")).toBe(0);
      expect(await run("list")).toBe(0);
      expect(out.at(-1)).toBe("No MCP servers configured. Add one with monchu mcp add.");
      expect(errors).toEqual([]);
    } finally {
      server.stop();
    }
  });

  it("signs in through a client's own callback page, as the web client from a phone, with no loopback", async () => {
    const value = await setup();
    const server = await oauthServer(value.directory);
    await writeFile(
      join(value.directory, "mcp.json"),
      JSON.stringify({ mcpServers: { notes: { url: server.url } } }),
    );
    const clients = new McpClients(value.directory, process.env, () => {});
    const redirected = Promise.withResolvers<string>();
    try {
      const config = (await loadMcpConfig(value.directory)).servers.notes;
      if (config === undefined) throw new Error("notes missing");
      const result = await clients.login(
        "notes",
        config,
        {
          redirectUrl: "https://monchu.example/mcp/callback",
          // The browser lands on the client's page, which hands the URL back as a paste would.
          showAuthorizationUrl: (url) => {
            expect(new URL(url).searchParams.get("redirect_uri")).toBe(
              "https://monchu.example/mcp/callback",
            );
            void fetch(url, { redirect: "manual" }).then((response) =>
              redirected.resolve(response.headers.get("location") ?? ""),
            );
          },
          promptForRedirectUrl: () => redirected.promise,
        },
        AbortSignal.timeout(20_000),
      );
      expect(result.signedIn).toBe(true);
      expect(result.listing.tools.map((tool) => tool.name)).toEqual(["find_page"]);
    } finally {
      await clients.close();
      server.stop();
    }
  });

  it("sends a /login provider's token to an auth.provider server instead of OAuth", async () => {
    const value = await setup();
    const server = await oauthServer(value.directory);
    try {
      await writeFile(
        join(value.directory, "mcp.json"),
        JSON.stringify({
          mcpServers: { notes: { url: server.url, auth: { provider: "notes-login" } } },
        }),
      );
      const asked: string[] = [];
      const clients = new McpClients(
        value.directory,
        process.env,
        () => {},
        async (provider) => {
          asked.push(provider);
          return "not-a-demo-token";
        },
      );
      try {
        const { servers } = await loadMcpConfig(value.directory);
        const report = await mcpReports(value.directory, clients);
        expect(report.servers.map((each) => [each.name, each.auth, each.state])).toEqual([
          ["notes", "provider", "failed"],
        ]);
        expect(asked).toEqual(["notes-login"]);
        expect(servers.notes).toEqual({ url: server.url, auth: { provider: "notes-login" } });
      } finally {
        await clients.close();
      }
    } finally {
      server.stop();
    }
  });

  it("offers codemode-exposed tools only to codemode scripts, and hides hidden ones", async () => {
    const value = await setup();
    const { script, marker } = await fixtureServer(value.directory);
    await writeFile(
      join(value.directory, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          fix: {
            command: process.execPath,
            args: [script, marker],
            toolExposure: { "crawl*": "hidden" },
          },
        },
      }),
    );
    const clients = new McpClients(value.directory, process.env, () => {});
    try {
      const mcp = await createMcpTools((await loadMcpConfig(value.directory)).servers, clients);
      expect(mcp.extension.tools).toEqual([]);
      expect(
        mcp.groups.map((group) => [
          group.name,
          group.codemode,
          group.tools.map((tool) => tool.name),
        ]),
      ).toEqual([["mcp__fix", true, ["mcp__fix__echo"]]]);
      install(value, mcp.groups);
      route(value.faux, (request) => {
        const last = lastMessage(request.messages);
        const text = last?.role === "user" ? textOf(last) : "";
        if (text === "search")
          return fauxAssistantMessage([fauxToolCall("tool_search", { query: "echo" })], {
            stopReason: "toolUse",
          });
        if (text === "script")
          return fauxAssistantMessage(
            [
              fauxToolCall("codemode", {
                code: `const [found] = await searchTools("echo text"); text(await tools[found.name]({ text: "hey" }));`,
              }),
            ],
            { stopReason: "toolUse" },
          );
        return fauxAssistantMessage("ok");
      });
      const { harness, root } = await open(value);
      try {
        for (const content of ["search", "script"])
          await (await root.submit({ type: "input", content }, context)).wait(context);
        const [search, scripted] = await toolResults(root);
        // With no deferred group there is nothing for tool_search to load, so it is not offered.
        expect(textOf(search)).toContain("Tool tool_search is not available");
        expect(textOf(scripted)).toContain('\n\necho:{"text":"hey"}');
        expect((await root.agent(context)).tools.map((tool) => tool.name)).not.toContain(
          "mcp__fix__echo",
        );
      } finally {
        await harness.close(context);
      }
    } finally {
      await clients.close();
    }
  });

  it("leaves out a server whose name would clash with another's, and loads the rest", async () => {
    const value = await setup();
    const { script, marker } = await fixtureServer(value.directory);
    const server = { command: process.execPath, args: [script, marker] };
    await writeFile(
      join(value.directory, "mcp.json"),
      JSON.stringify({ mcpServers: { "a-b": server, a_b: server } }),
    );
    const clients = new McpClients(value.directory, process.env, () => {});
    try {
      const mcp = await createMcpTools((await loadMcpConfig(value.directory)).servers, clients);
      expect(mcp.groups.map((group) => group.name)).toEqual(["mcp__a_b"]);
      expect(mcp.warnings).toEqual([
        "MCP server a_b is off: its name clashes with a-b; rename one",
      ]);
      install(value, mcp.groups);
    } finally {
      await clients.close();
    }
  });

  it("turns a server whose command is missing on this device into one warning", async () => {
    const value = await setup();
    await writeFile(
      join(value.directory, "mcp.json"),
      JSON.stringify({ mcpServers: { gone: { command: "monchu-no-such-command" } } }),
    );
    const clients = new McpClients(value.directory, process.env, () => {});
    try {
      const mcp = await createMcpTools((await loadMcpConfig(value.directory)).servers, clients);
      expect(mcp.warnings).toEqual([
        "monchu-no-such-command is not installed or not on PATH here, so gone's tools are off on this device",
      ]);
      expect(mcp.extension.tools).toEqual([]);
      expect(mcp.groups).toEqual([]);
    } finally {
      await clients.close();
    }
  });

  it("loads every group on the Claude Code bridge and defers the ones not marked preload to its tool search", async () => {
    const value = await setup();
    const tool = (name: string) =>
      defineTool({
        name,
        description: name,
        parameters: Type.Object({}),
        execute: async () => ({ output: [{ type: "text", text: name }] }),
      });
    const search = createToolSearch([
      { name: "small", summary: "small", tools: [tool("small_tool")], preload: true },
      { name: "big", summary: "big", tools: [tool("big_tool")] },
    ]);
    expect(search.preload).toEqual(["small_tool", "big_tool"]);
    expect([...search.claude.deferred]).toEqual(["big_tool"]);
    expect([...search.claude.hidden]).toEqual(["tool_search"]);
    install(value, [
      { name: "small", summary: "small", tools: [tool("small_tool")], preload: true },
      { name: "big", summary: "big", tools: [tool("big_tool")] },
    ]);
    const { harness, root } = await open(value);
    try {
      const claude = await harness.createConversation(
        {
          ownership: { kind: "ownerless" },
          agent: { model: { provider: "claude-code", modelId: "claude-opus-5-5" } },
        },
        context,
      );
      for (const conversation of [root, claude])
        await conversation.commit(
          (tx) => preloadTools(tx, conversation.id, search.preload),
          context,
        );
      const names = async (conversation: typeof root) =>
        (await conversation.agent(context)).tools.map((each) => each.name);
      expect(await names(claude)).toEqual(expect.arrayContaining(["small_tool", "big_tool"]));
      // Codex and other providers load in place without a cache miss, so they keep searching.
      expect(await names(root)).not.toContain("small_tool");
    } finally {
      await harness.close(context);
    }
  });

  // A fake agent-browser is a shell script; Windows would need a .cmd shim.
  it.skipIf(process.platform === "win32")(
    "runs agent_browser in its root's session for the root and its workers, with the CLI guide on load",
    async () => {
      const value = await setup();
      const bin = join(value.directory, "bin");
      await mkdir(bin);
      const fake = join(bin, "agent-browser");
      await writeFile(
        fake,
        `#!/bin/sh\nif [ "$1" = skills ]; then echo "BROWSER GUIDE"; else echo "ran: $*"; fi\n`,
      );
      await chmod(fake, 0o755);
      const path = process.env.PATH;
      process.env.PATH = `${bin}${delimiter}${path ?? ""}`;
      try {
        // The bundled browser plugin as Monchu loads it.
        const plugins = new Plugins({
          home: value.directory,
          report: (warning) => value.reports.push(warning),
          vault: value.vault,
          models: value.models,
          saveSettings: async () => {},
        });
        const loaded = (
          await plugins.load({ ...defaultConfig(), plugins: { classifier: null } })
        ).use({
          tools: new Set(),
          tasks: new Set(),
        });
        const browser = loaded.groups.filter((group) => group.name === "browser");
        expect(browser.map((group) => [group.name, group.preload])).toEqual([["browser", true]]);
        install(value, browser);
        route(value.faux, (request) => {
          const last = lastMessage(request.messages);
          if (last?.role === "user" && textOf(last).includes("BROWSE"))
            return fauxAssistantMessage([fauxToolCall("tool_search", { query: "browser" })], {
              stopReason: "toolUse",
            });
          if (last?.role === "toolResult" && last.toolName === "tool_search")
            return fauxAssistantMessage(
              [fauxToolCall("agent_browser", { args: ["open", "https://example.com"] })],
              { stopReason: "toolUse" },
            );
          return fauxAssistantMessage("done");
        });
        const { harness, root } = await open(value);
        try {
          await (await root.submit({ type: "input", content: "BROWSE" }, context)).wait(context);
          await root.commit(
            (tx) => startWorker(tx, root.id, "w", "BROWSE too", value.directory, "w:0", fauxRole),
            context,
          );
          harness.resume();
          await harness.waitForTask(await deliveryTaskId(harness, root.id, -1), context);
          const worker = await harness.conversation(
            await workerConversationId(harness, root.id, "w", context),
            context,
          );
          if (worker === undefined) throw new Error("worker missing");
          for (const conversation of [root, worker]) {
            const results = await toolResults(conversation);
            const search = results.find((result) => result.toolName === "tool_search");
            expect(textOf(search)).toContain("BROWSER GUIDE");
            const browse = results.find((result) => result.toolName === "agent_browser");
            expect(browse?.isError).toBe(false);
            expect(textOf(browse).trim()).toBe(
              `ran: --session monchu-${root.id} open https://example.com`,
            );
          }
        } finally {
          await harness.close(context);
        }
      } finally {
        process.env.PATH = path;
      }
    },
  );
});
