import type {
  SDKMessage,
  SDKPartialAssistantMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  createSession,
  openSession,
  type Session,
  type ContentBlock,
  type UserContentBlock,
} from "cc-session-io";
import {
  binaryCodec,
  memoryLinkPair,
  TellingLink,
  type Link,
  type Message as WireMessage,
} from "@earendil-works/chord";
import type { ServerStatus } from "../src/api/contract.ts";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  createModels,
  createProvider,
  cleanupSessionResources,
  type ClassifierModel,
  type ClassifierApi,
  type ClassifierContext,
  type ClassifierResult,
  fauxAssistantMessage,
  type FauxProviderHandle,
  type FauxResponseStep,
  type RegisterFauxProviderOptions,
  fauxProvider,
  fauxToolCall,
  type Message,
  type MutableModels,
  type Models,
  type AssistantMessage,
  type Provider,
  type ToolResultMessage,
} from "@earendil-works/pi-ai";
import {
  type Conversation,
  type ConversationId,
  createRegistry,
  type EntryRecord,
  Harness,
  type HarnessSettings,
  type JsonObject,
  type EntryId,
  type Registry,
  type TaskId,
  ToolResultEntry,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { encodePng } from "../scripts/png.ts";
import { parseSync, Visitor, type Node } from "oxc-parser";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createCodemode } from "../src/core/tools/codemode.ts";
import type { ClaudeTools } from "../src/core/tools/tool-search.ts";
import {
  type ClaudeConfig,
  type ModelRole,
  resolveSettings,
  type WorkerProfile,
} from "../src/core/config.ts";
import { createClaudeCodeProvider, type ClaudeQuery } from "../src/core/models/claude-code.ts";
import { openModels } from "../src/core/models/index.ts";
import { FffFinders } from "../src/core/tools/fff.ts";
import { createImages } from "../src/core/tools/images.ts";
import { createPiTools } from "../src/core/tools/pi-tools.ts";
import { MemoryStore, Vault } from "../src/core/secrets/vault.ts";
import { createWorkerTools, WorkersDoc } from "../src/core/agents/workers.ts";
import { rootRecord, RootsDoc } from "../src/core/agents/root-records.ts";
import type { Client, HistoryQuery, RootClient, Watched } from "../src/api/client.ts";
import { Transcript, type Loaded } from "../src/ui/transcript.ts";
import type { Principal } from "../src/api/contract.ts";
import type { CoreHost, CoreProcess } from "../src/server/host.ts";
import { serveUpstream } from "../src/server/child.ts";
import type { Monchu } from "../src/core/backend.ts";
import type { Front } from "../src/core/front.ts";

export const context: Context = BACKGROUND_CONTEXT;

export const fauxRole: ModelRole = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };

/** Direct environment access, including computed property spelling. */
function isProcessEnvironment(node: Node): boolean {
  return (
    node.type === "MemberExpression" &&
    node.object.type === "Identifier" &&
    node.object.name === "process" &&
    (node.computed
      ? node.property.type === "Literal" && node.property.value === "env"
      : node.property.type === "Identifier" && node.property.name === "env")
  );
}

function isEnvironmentTarget(node: Node): boolean {
  return (
    isProcessEnvironment(node) ||
    (node.type === "MemberExpression" && isEnvironmentTarget(node.object))
  );
}

/** Syntax-aware guard: writes, mutation calls and aliases cannot move host setup into library code. */
export function environmentMutations(source: string): number[] {
  const parsed = parseSync("source.ts", source);
  if (parsed.errors.length)
    throw new Error("Cannot parse source for the environment ownership check");
  const mutations: number[] = [];
  new Visitor({
    AssignmentExpression: (node) => {
      if (isEnvironmentTarget(node.left)) mutations.push(node.start);
    },
    UpdateExpression: (node) => {
      if (isEnvironmentTarget(node.argument)) mutations.push(node.start);
    },
    UnaryExpression: (node) => {
      if (node.operator === "delete" && isEnvironmentTarget(node.argument))
        mutations.push(node.start);
    },
    VariableDeclarator: (node) => {
      if (node.init && isProcessEnvironment(node.init)) mutations.push(node.start);
    },
    CallExpression: (node) => {
      if (!node.arguments.some(isProcessEnvironment)) return;
      // These inspect the environment rather than handing its mutable reference to another owner.
      if (
        node.callee.type === "MemberExpression" &&
        !node.callee.computed &&
        node.callee.object.type === "Identifier" &&
        node.callee.object.name === "Object" &&
        node.callee.property.type === "Identifier" &&
        ["keys", "entries", "values"].includes(node.callee.property.name)
      )
        return;
      mutations.push(node.start);
    },
  }).visit(parsed.program);
  return mutations;
}

/** Pending classifier answers, resolved by the test. */
export type ScriptedClassifier = {
  readonly requests: ClassifierContext[];
  answer: (request: ClassifierContext) => ClassifierResult | Promise<ClassifierResult>;
};

export const classifierModel: ClassifierModel<ClassifierApi> = {
  type: "classifier",
  id: "classifier-test",
  name: "classifier-test",
  api: "test-classifier",
  provider: "classifier-test",
  baseUrl: "https://example.test/v1",
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 65536,
};

/** A classifier provider whose answers the test scripts; everything else is the real pi-ai Models. */
export function scriptedClassifier(models: MutableModels): ScriptedClassifier {
  const scripted: ScriptedClassifier = {
    requests: [],
    answer: () => routed("front", 0.9),
  };
  models.setProvider(
    createProvider({
      id: "classifier-test",
      auth: { apiKey: { name: "Test", resolve: async () => ({ auth: {} }) } },
      models: [classifierModel],
      classifiers: {
        "test-classifier": {
          classify: async (_model, request) => {
            scripted.requests.push(request);
            return scripted.answer(request);
          },
        },
      },
    }),
  );
  return scripted;
}

/** A routing-helper answer: who handles the input, with an optional worker pick and the split. */
export function routed(
  route: "front" | "worker",
  routeProbability: number,
  more: {
    worker?: [string, number];
    split?: ["one" | "several", number];
    profile?: [string, number];
  } = {},
): ClassifierResult {
  const choice = (picked: string, other: string, probability: number) => ({
    type: "choice" as const,
    choice: picked,
    confidence: 2 * probability - 1,
    probabilities: { [picked]: probability, [other]: 1 - probability },
  });
  const [split, splitProbability] = more.split ?? ["one", 0.9];
  return {
    api: "test-classifier",
    provider: "classifier-test",
    model: "classifier-test",
    answers: {
      route: choice(route, route === "worker" ? "front" : "worker", routeProbability),
      ...(more.worker === undefined
        ? {}
        : { worker: choice(more.worker[0], "new", more.worker[1]) }),
      split: choice(split, split === "one" ? "several" : "one", splitProbability),
      ...(more.profile === undefined
        ? {}
        : { profile: choice(more.profile[0], "other", more.profile[1]) }),
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

/** Models and registry that survive a close and reopen, like the host process's own objects. */
export type Setup = {
  readonly faux: FauxProviderHandle;
  readonly models: MutableModels;
  readonly registry: Registry;
  readonly reports: unknown[];
  /** A fresh temp directory: this test's home and default execution directory. */
  readonly directory: string;
  /** Decoy Pi directory inside this test home; not created. */
  readonly agentDir: string;
  readonly finders: FffFinders;
  /** This home's secrets, kept in memory: tests never need a secret store plugin. */
  readonly vault: Vault;
  readonly secretStore: MemoryStore;
};

const directories = new Set<string>();
const findersToClose = new Set<FffFinders>();
// The suite-wide sandbox vitest.config.ts sets; each test narrows it to its own directory.
const sandbox = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  MONCHU_DEV_HOME: process.env.MONCHU_DEV_HOME,
  MONCHU_TEST_SHELL_ENV: process.env.MONCHU_TEST_SHELL_ENV,
};

export async function cleanup(): Promise<void> {
  cleanupSessionResources();
  for (const finders of findersToClose) await finders.close();
  findersToClose.clear();
  for (const [key, value] of Object.entries(sandbox)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const directory of directories) await rm(directory, { recursive: true, force: true });
  directories.clear();
}

/** Prepare the process for an explicit test home, just as the entry point does before opening Monchu. */
export function prepareHome(home: string): void {
  directories.add(home);
  Object.assign(process.env, {
    HOME: home,
    USERPROFILE: home,
    MONCHU_TEST_SHELL_ENV: "unchanged-process-value",
  });
}

/**
 * The front's tools as Monchu installs them in a fresh temp home.
 * Default user resources (`~/.agents`, `~/.pi/agent`) resolve inside it. Call `cleanup` after each test.
 */
export async function setup(
  options: RegisterFauxProviderOptions = {},
  profiles: Record<string, WorkerProfile> = {},
): Promise<Setup> {
  const faux = fauxProvider(options);
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  registry.install(createWorkerTools(() => fauxRole, profiles));
  registry.install(createCodemode([]));
  const directory = await mkdtemp(join(tmpdir(), "monchu-test-"));
  directories.add(directory);
  await writeFile(
    join(directory, "config.json"),
    JSON.stringify({ front: fauxRole, worker: fauxRole, plugins: { classifier: null } }),
  );
  const agentDir = join(directory, ".pi", "agent");
  prepareHome(directory);
  const reports: unknown[] = [];
  const finders = new FffFinders(directory, (warning) => reports.push(warning));
  findersToClose.add(finders);
  const secretStore = new MemoryStore();
  const vault = new Vault(join(directory, "secrets"), { store: secretStore });
  registry.install(createPiTools(resolveSettings({}), finders, vault).extension);
  registry.install(createImages(directory));
  return { faux, models, registry, reports, directory, agentDir, finders, vault, secretStore };
}

export async function open(
  value: Pick<Setup, "directory" | "registry" | "reports"> & { models: Models },
  settings?: HarnessSettings,
): Promise<{ readonly harness: Harness; readonly root: Conversation }> {
  const harness = await Harness.open(
    await openNodeSqliteStorage(join(value.directory, "monchu.sqlite")),
    {
      models: value.models,
      registry: value.registry,
      ...(settings === undefined ? {} : { settings }),
      env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? value.directory }),
      onReport: (error) => value.reports.push(error),
    },
    context,
  );
  const root = await harness.root(context, {
    agent: { model: { provider: "faux", modelId: "faux-1" }, cwd: value.directory },
  });
  // Like the backend, the reserved root is recorded as a root, which makes it a front.
  await harness.commit(async (tx) => {
    const state = await tx.doc(RootsDoc);
    if (rootRecord(state, root.id) === undefined)
      state.roots.push({ id: root.id, label: "", named: false, createdAt: Date.now() });
  }, context);
  harness.resume();
  return { harness, root };
}

/** A conversation that must exist. */
export async function conversationOf(harness: Harness, id: ConversationId): Promise<Conversation> {
  const conversation = await harness.conversation(id, context);
  if (conversation === undefined) throw new Error(`No conversation ${id}`);
  return conversation;
}

/** The task of the parent's delivery at `index` (`-1` is the newest), which must exist. */
export async function deliveryTaskId(
  harness: Harness,
  parentId: ConversationId,
  index: number,
): Promise<TaskId> {
  const delivery = (await harness.snapshot(WorkersDoc, parentId, context))?.deliveries.at(index);
  if (delivery === undefined) throw new Error(`No delivery at ${index}`);
  return delivery.taskId;
}

/** Raw entries of a conversation, oldest first. */
export async function allEntries(conversation: Conversation): Promise<EntryRecord[]> {
  const page = await conversation.entries({}, 1000, undefined, context);
  return [...page.items].reverse();
}

/** Tool results in a conversation's transcript, oldest first. */
export async function toolResults(conversation: Conversation): Promise<ToolResultMessage[]> {
  return (await allEntries(conversation)).flatMap((entry) =>
    ToolResultEntry.is(entry) && entry.model?.[0]?.role === "toolResult" ? [entry.model[0]] : [],
  );
}

export function textOf(message: Message | undefined): string {
  if (message === undefined || message.role === "system") return "";
  if (typeof message.content === "string") return message.content;
  return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

/** The last non-system message of a request: what the faux model is answering. */
export function lastMessage(messages: readonly Message[]): Message | undefined {
  return messages.findLast((message) => message.role !== "system");
}

/** Prompt section texts a request carries, in order; only sections named `name` when given. */
export function sectionTexts(messages: readonly Message[], name?: string): string[] {
  return messages.flatMap((message) =>
    message.role === "system"
      ? Object.entries(message.sections ?? {}).flatMap(([key, text]) =>
          text !== null && (name === undefined || key === name) ? [text] : [],
        )
      : [],
  );
}

/** A PNG of `width` by `height` noise at `path`, so it doesn't compress away. */
export async function writePng(path: string, width: number, height: number): Promise<void> {
  const pixels = randomBytes(width * height * 4).map((value, index) =>
    index % 4 === 3 ? 255 : value,
  );
  await writeFile(path, encodePng(pixels, width, height));
}

/** One response factory reused for every request. */
export function route(faux: FauxProviderHandle, step: FauxResponseStep): void {
  faux.setResponses(Array.from({ length: 100 }, () => step));
}

/** Answer a user message named in `calls` with that tool call, and anything else with "ok". */
export function callTools(calls: Record<string, { tool: string; args: JsonObject }>) {
  return (request: { messages: readonly Message[] }) => {
    const last = lastMessage(request.messages);
    const call = last?.role === "user" ? calls[textOf(last)] : undefined;
    return call === undefined
      ? fauxAssistantMessage("ok")
      : fauxAssistantMessage([fauxToolCall(call.tool, call.args)], { stopReason: "toolUse" });
  };
}

/** Inject only the Claude SDK boundary; mirror its persisted sessions and open prompt input. */
export function scriptedClaude(
  home: string,
  config: ClaudeConfig,
  respond: (input: Parameters<ClaudeQuery>[0]) => AsyncIterable<SDKMessage>,
  claudeTools?: () => ClaudeTools,
) {
  const requests: {
    input: Parameters<ClaudeQuery>[0];
    prompt: SDKUserMessage[];
    history: Session["messages"];
    path: string | undefined;
  }[] = [];
  let closed = 0;
  let interrupted = 0;
  const query: ClaudeQuery = (input) => {
    let isClosed = false;
    return {
      [Symbol.asyncIterator]: async function* (): AsyncGenerator<SDKMessage> {
        const options = input.options;
        if (
          options === undefined ||
          options.cwd === undefined ||
          options.env?.CLAUDE_CONFIG_DIR === undefined
        )
          throw new Error("Claude script needs explicit isolated options");
        if (typeof input.prompt === "string") throw new Error("Claude script needs streamed input");
        const source = input.prompt[Symbol.asyncIterator]();
        const first = await source.next();
        if (first.done) throw new Error("Claude script needs an initial prompt");
        const prompt = [first.value];
        const session =
          options.resume === undefined
            ? createSession({
                projectPath: options.cwd,
                cwd: options.cwd,
                claudeDir: options.env.CLAUDE_CONFIG_DIR,
                model: options.model ?? "claude-sonnet-4-6",
              })
            : openSession({
                sessionId: options.resume,
                projectPath: options.cwd,
                claudeDir: options.env.CLAUDE_CONFIG_DIR,
              });
        requests.push({ input, prompt, history: [...session.messages], path: session.jsonlPath });
        // Keep consuming so a steer gets its write acknowledgement, just as with the real SDK stdin pump.
        const drain = (async () => {
          for (;;) {
            const item = await source.next();
            if (item.done) break;
            prompt.push(item.value);
          }
        })();
        const content = first.value.message.content;
        if (typeof content === "string") session.addUserMessage(content);
        else
          session.addUserMessage(
            content.flatMap((block): UserContentBlock[] => {
              if (block.type === "text") return [{ type: "text", text: block.text }];
              if (block.type === "image" && block.source.type === "base64")
                return [{ type: "image", source: block.source }];
              throw new Error("Claude script received an unsupported prompt block");
            }),
          );
        session.save();
        yield {
          type: "system",
          subtype: "init",
          uuid: randomUUID(),
          session_id: session.sessionId,
          apiKeySource: "none",
          claude_code_version: "injected",
          cwd: options.cwd,
          tools: [],
          mcp_servers: [],
          model: options.model ?? "claude-sonnet-4-6",
          permissionMode: "default",
          slash_commands: [],
          output_style: "default",
          skills: [],
          plugins: [],
        };
        for await (const message of respond(input)) {
          if (message.type === "assistant") {
            const blocks: ContentBlock[] = [];
            for (const block of message.message.content) {
              if (block.type === "text") blocks.push({ type: "text", text: block.text });
              else if (block.type === "thinking")
                blocks.push({
                  type: "thinking",
                  thinking: block.thinking,
                  signature: block.signature,
                });
              else if (block.type === "tool_use")
                blocks.push({
                  type: "tool_use",
                  id: block.id,
                  name: block.name,
                  input: block.input,
                });
            }
            session.addAssistantMessage(blocks, {
              model: message.message.model,
              stopReason: message.message.stop_reason ?? "end_turn",
            });
            const written = session.messages.at(-1);
            if (written?.type === "assistant") written.message.id = message.message.id;
            session.save();
          }
          yield { ...message, session_id: session.sessionId };
        }
        yield {
          type: "result",
          subtype: "success",
          uuid: randomUUID(),
          session_id: session.sessionId,
          duration_ms: 0,
          duration_api_ms: 0,
          is_error: false,
          num_turns: 1,
          result: "",
          stop_reason: "end_turn",
          total_cost_usd: 0,
          modelUsage: {},
          permission_denials: [],
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
            server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
            service_tier: "standard",
            inference_geo: "",
            iterations: [],
            speed: "standard",
            fallback_credit: null,
            output_tokens_details: { thinking_tokens: 0 },
          },
        };
        await drain;
      },
      interrupt: () => {
        interrupted++;
        return Promise.resolve();
      },
      close: () => {
        if (!isClosed) {
          isClosed = true;
          closed++;
        }
      },
    };
  };
  return {
    provider: createClaudeCodeProvider(home, config, query, claudeTools),
    requests,
    closed: () => closed,
    interrupted: () => interrupted,
  };
}

/**
 * Claude Code and Anthropic's prompt cache, as far as the cache depends on them. The session file is kept the way
 * Claude Code keeps it: its own records, with a reminder attachment after every input that a rebuilt or re-rendered
 * history doesn't have. A request is the system prompt and the file's records, and reads from cache the longest whole
 * request sent before at a TTL it can read: a 5m request reads what 1h ones wrote, not the reverse (as measured on
 * real sessions). Unpinned, it picks the TTL as Claude Code does: 1h, and 5m once a response in the process reported
 * the account drawing on overage. `answer` gives the response to a turn's prompt in each round of tool calls.
 */
export function simulatedClaudeCode(
  home: string,
  config: ClaudeConfig,
  answer: (prompt: string, round: number) => AssistantMessage["content"],
  account: { overage: boolean },
) {
  let cache: { ttl: string; blocks: string[] }[] = [];
  const ttls: string[] = [];
  const query: ClaudeQuery = (input) => {
    const options = input.options;
    const signal = options?.abortController?.signal;
    return {
      [Symbol.asyncIterator]: async function* (): AsyncGenerator<SDKMessage> {
        if (
          options === undefined ||
          options.cwd === undefined ||
          options.env?.CLAUDE_CONFIG_DIR === undefined
        )
          throw new Error("Claude simulation needs explicit isolated options");
        if (typeof input.prompt === "string")
          throw new Error("Claude simulation needs streamed input");
        const source = input.prompt[Symbol.asyncIterator]();
        const first = await source.next();
        if (first.done) throw new Error("Claude simulation needs an initial prompt");
        void (async () => {
          while (!(await source.next()).done);
        })();
        const session =
          options.resume === undefined
            ? createSession({
                projectPath: options.cwd,
                cwd: options.cwd,
                claudeDir: options.env.CLAUDE_CONFIG_DIR,
                model: options.model ?? "claude-sonnet-4-6",
              })
            : openSession({
                sessionId: options.resume,
                projectPath: options.cwd,
                claudeDir: options.env.CLAUDE_CONFIG_DIR,
              });
        const server = options.mcpServers?.monchu;
        const client = new McpClient({ name: "simulated-claude-code", version: "1" });
        if (server?.type === "sdk") {
          const [left, right] = InMemoryTransport.createLinkedPair();
          await server.instance.connect(right);
          await client.connect(left);
        }
        const content = first.value.message.content;
        const prompt =
          typeof content === "string"
            ? content
            : content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
        session.addUserMessage(prompt);
        session.addAttachment({ type: "total_tokens_reminder" });
        session.save();
        yield {
          type: "system",
          subtype: "init",
          uuid: randomUUID(),
          session_id: session.sessionId,
          apiKeySource: "none",
          claude_code_version: "simulated",
          cwd: options.cwd,
          tools: [],
          mcp_servers: [],
          model: options.model ?? "claude-sonnet-4-6",
          permissionMode: "default",
          slash_commands: [],
          output_style: "default",
          skills: [],
          plugins: [],
        };
        let reported = false;
        try {
          for (let round = 0; ; round++) {
            const ttl =
              options.settings !== undefined &&
              typeof options.settings !== "string" &&
              options.settings.promptCacheTtl !== undefined
                ? options.settings.promptCacheTtl
                : account.overage && reported
                  ? "5m"
                  : "1h";
            ttls.push(ttl);
            const blocks = [
              JSON.stringify(options.systemPrompt),
              ...session.records.map((record) =>
                JSON.stringify(
                  "message" in record
                    ? record.message
                    : "attachment" in record
                      ? record.attachment
                      : "",
                ),
              ),
            ];
            const size = (list: string[]) => list.reduce((sum, block) => sum + block.length, 0);
            const read = Math.max(
              0,
              ...cache
                .filter(
                  (entry) =>
                    (entry.ttl === ttl || entry.ttl === "1h") &&
                    entry.blocks.length <= blocks.length &&
                    entry.blocks.every((block, index) => blocks[index] === block),
                )
                .map((entry) => size(entry.blocks)),
            );
            cache.push({ ttl, blocks });
            const reply = answer(prompt, round);
            const calls = reply.flatMap((block) => (block.type === "toolCall" ? [block] : []));
            const id = `msg_${randomUUID().replaceAll("-", "")}`;
            yield* claudeResponse(reply, calls.length ? "tool_use" : "end_turn", {
              id,
              input: 0,
              cacheRead: read,
              cacheWrite: size(blocks) - read,
            });
            if (!reported && account.overage)
              yield {
                type: "rate_limit_event",
                rate_limit_info: { status: "rejected", isUsingOverage: true },
                uuid: randomUUID(),
                session_id: session.sessionId,
              };
            reported = true;
            if (signal?.aborted) return;
            session.addAssistantMessage(
              reply.map((block): ContentBlock => {
                if (block.type === "text") return { type: "text", text: block.text };
                if (block.type === "thinking")
                  return {
                    type: "thinking",
                    thinking: block.thinking,
                    signature: block.thinkingSignature ?? "",
                  };
                return {
                  type: "tool_use",
                  id: block.id,
                  name: `mcp__monchu__${block.name}`,
                  input: block.arguments,
                };
              }),
              { stopReason: calls.length ? "tool_use" : "end_turn" },
            );
            // Its records carry the response's own id, as Claude Code's do.
            const written = session.messages.at(-1);
            if (written?.type === "assistant") written.message.id = id;
            session.save();
            if (!calls.length) break;
            const results = await Promise.all(
              calls.map((call) =>
                client.callTool({
                  name: call.name,
                  arguments: call.arguments,
                  _meta: { "claudecode/toolUseId": call.id },
                }),
              ),
            );
            if (signal?.aborted) return;
            session.addToolResults(
              calls.map((call, index) => ({
                toolUseId: call.id,
                content: JSON.stringify(results[index]?.content ?? []),
              })),
            );
            session.addAttachment({ type: "total_tokens_reminder" });
            session.save();
          }
        } catch (error) {
          if (signal?.aborted) return;
          throw error;
        } finally {
          await client.close();
        }
        yield {
          type: "result",
          subtype: "success",
          uuid: randomUUID(),
          session_id: session.sessionId,
          duration_ms: 0,
          duration_api_ms: 0,
          is_error: false,
          num_turns: 1,
          result: "",
          stop_reason: "end_turn",
          total_cost_usd: 0,
          modelUsage: {},
          permission_denials: [],
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
            server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
            service_tier: "standard",
            inference_geo: "",
            iterations: [],
            speed: "standard",
            fallback_credit: null,
            output_tokens_details: { thinking_tokens: 0 },
          },
        };
      },
      interrupt: () => Promise.resolve(),
      close: () => {},
    };
  };
  return {
    provider: createClaudeCodeProvider(home, config, query),
    /** Each request's TTL, in order. */
    ttls,
    /** Forget everything cached, as an expired cache would. */
    bust: () => {
      cache = [];
    },
  };
}

/** Authenticated test setup through Monchu's real credential and login seam. */
export async function openClaudeModels(
  home: string,
  provider: Provider,
  token: string,
): Promise<Models> {
  const models = await openModels(home, provider);
  await models.login("claude-code", "oauth", { prompt: async () => token, notify: () => {} });
  return models;
}

/** The model dropping the mcp__monchu__ prefix: tool calls whose ID starts with `bare` stream their bare name. */
export function bareToolCalls(messages: SDKMessage[]): SDKMessage[] {
  return messages.map((message) =>
    message.type === "stream_event" &&
    message.event.type === "content_block_start" &&
    message.event.content_block.type === "tool_use" &&
    message.event.content_block.id.startsWith("bare")
      ? {
          ...message,
          event: {
            ...message.event,
            content_block: {
              ...message.event.content_block,
              name: message.event.content_block.name.replace(/^mcp__monchu__/, ""),
            },
          },
        }
      : message,
  );
}

/** SDK frames, not faux Pi events: exercise streaming, signed thinking and tool argument assembly. */
export function claudeResponse(
  content: AssistantMessage["content"],
  stopReason: "end_turn" | "stop_sequence" | "tool_use" | "max_tokens" | "refusal" = "end_turn",
  response: { id: string; input: number; cacheRead: number; cacheWrite: number } = {
    id: "msg_script",
    input: 10,
    cacheRead: 20,
    cacheWrite: 30,
  },
): SDKMessage[] {
  const events: SDKPartialAssistantMessage["event"][] = [
    {
      type: "message_start",
      message: {
        id: response.id,
        type: "message",
        role: "assistant",
        model: "claude-sonnet-4-6",
        content: [],
        container: null,
        context_management: null,
        diagnostics: null,
        stop_reason: null,
        stop_sequence: null,
        stop_details: null,
        usage: {
          input_tokens: response.input,
          output_tokens: 1,
          cache_read_input_tokens: response.cacheRead,
          cache_creation_input_tokens: response.cacheWrite,
          cache_creation: null,
          fallback_credit: null,
          inference_geo: null,
          iterations: null,
          output_tokens_details: null,
          server_tool_use: null,
          service_tier: null,
          speed: null,
        },
      },
    },
  ];
  for (const [index, block] of content.entries()) {
    if (block.type === "text") {
      events.push(
        {
          type: "content_block_start",
          index,
          content_block: { type: "text", text: "", citations: null },
        },
        { type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } },
      );
    } else if (block.type === "thinking") {
      events.push(
        {
          type: "content_block_start",
          index,
          content_block: { type: "thinking", thinking: "", signature: "" },
        },
        {
          type: "content_block_delta",
          index,
          delta: { type: "thinking_delta", thinking: block.thinking, estimated_tokens: 2 },
        },
        {
          type: "content_block_delta",
          index,
          delta: { type: "signature_delta", signature: block.thinkingSignature ?? "signed_script" },
        },
      );
    } else {
      const args = JSON.stringify(block.arguments);
      const split = Math.floor(args.length / 2);
      events.push(
        {
          type: "content_block_start",
          index,
          content_block: {
            type: "tool_use",
            id: block.id,
            name: `mcp__monchu__${block.name}`,
            input: {},
          },
        },
        {
          type: "content_block_delta",
          index,
          delta: { type: "input_json_delta", partial_json: args.slice(0, split) },
        },
        {
          type: "content_block_delta",
          index,
          delta: { type: "input_json_delta", partial_json: args.slice(split) },
        },
      );
    }
    events.push({ type: "content_block_stop", index });
  }
  events.push(
    {
      type: "message_delta",
      context_management: null,
      delta: {
        stop_reason: stopReason,
        stop_sequence: null,
        stop_details:
          stopReason === "refusal"
            ? {
                type: "refusal",
                category: "cyber",
                explanation: "scripted refusal",
                fallback_credit_token: null,
                fallback_has_prefill_claim: null,
                recommended_model: null,
              }
            : null,
        container: null,
      },
      usage: {
        input_tokens: null,
        output_tokens: 7,
        cache_read_input_tokens: null,
        cache_creation_input_tokens: null,
        fallback_credit: null,
        iterations: null,
        output_tokens_details: { thinking_tokens: 3 },
        server_tool_use: null,
      },
    },
    { type: "message_stop" },
  );
  const messages: SDKMessage[] = events.map((event) => ({
    type: "stream_event",
    event,
    parent_tool_use_id: null,
    uuid: randomUUID(),
    session_id: "script",
  }));
  const start = events[0];
  if (start?.type !== "message_start") throw new Error("Claude response needs message_start");
  const blocks: typeof start.message.content = content.map((block) => {
    if (block.type === "text") return { type: "text", text: block.text, citations: null };
    if (block.type === "thinking")
      return {
        type: "thinking",
        thinking: block.thinking,
        signature: block.thinkingSignature ?? "signed_script",
      };
    return {
      type: "tool_use",
      id: block.id,
      name: `mcp__monchu__${block.name}`,
      input: block.arguments,
    };
  });
  messages.push({
    type: "assistant",
    uuid: randomUUID(),
    session_id: "script",
    parent_tool_use_id: null,
    message: { ...start.message, content: blocks, stop_reason: stopReason },
  });
  return messages;
}

/** Poll `check` in real time until it holds. */
export async function waitFor(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("Condition was not reached");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/**
 * Resolves once `client` reaches the new core after a restart. It gets its session and `root` back one after the other,
 * and calls fail once the session counts as lost, so a root that answers does not yet say the next call will: wait for
 * both.
 */
export async function reachedAgain(client: Client, root: RootClient): Promise<void> {
  await waitFor(
    () =>
      Promise.all([root.workers(), client.currentRoot()]).then(
        () => true,
        () => false,
      ),
    30_000,
  );
}

/**
 * What a home's structured log says, one record body per line, for checks on what was logged. Decoded, not raw: JSON
 * escapes the backslashes of Windows paths.
 */
export async function logText(home: string): Promise<string> {
  const directory = join(home, "logs");
  const files = (await readdir(directory).catch(() => [])).toSorted((a, b) => a.localeCompare(b));
  // Only whole lines: a process may be writing the last one as the test reads it.
  const lines = (
    await Promise.all(files.map((name) => readFile(join(directory, name), "utf8")))
  ).flatMap((text) => text.split("\n").slice(0, -1));
  return lines
    .flatMap((line) => {
      if (!line) return [];
      const record: unknown = JSON.parse(line);
      return typeof record === "object" && record !== null && "body" in record
        ? [String(record.body)]
        : [];
    })
    .join("\n");
}

/**
 * A Durable conversation as Monchu's clients show it: what they loaded of it, the current value once soon, then each
 * new one. `transcript` pages it as they do.
 */
export async function viewState(
  conversation: Conversation,
  context: Context,
): Promise<Watched<Loaded> & { transcript: Transcript }> {
  const watch = await conversation.watch(context);
  const listeners = new Set<(value: Loaded) => void>();
  const tell = () => {
    for (const listener of listeners) listener(transcript.loaded);
  };
  const isEntryId = (id: number | undefined): id is EntryId => id !== undefined;
  const history = async ({ minEntryId, maxEntryId, order }: HistoryQuery) => {
    const page = await conversation.entries(
      {
        ...(isEntryId(minEntryId) ? { minEntryId } : {}),
        ...(isEntryId(maxEntryId) ? { maxEntryId } : {}),
        ...(order === undefined ? {} : { order }),
      },
      50,
      undefined,
      context,
    );
    return { entries: page.items, more: page.next !== undefined };
  };
  const transcript = new Transcript({ history }, undefined, watch.value, tell);
  watch.start(async (call) => {
    if (call.kind !== "value") return;
    transcript.merge(call.value);
    tell();
  });
  return {
    transcript,
    get value() {
      return transcript.loaded;
    },
    subscribe(listener) {
      listeners.add(listener);
      queueMicrotask(() => {
        if (listeners.has(listener)) listener(transcript.loaded);
      });
      return () => listeners.delete(listener);
    },
    dispose() {
      listeners.clear();
      transcript.close();
      void watch.stop();
    },
  };
}

/** The current root of a client, where tests send what the user types: the in-process `Front`, or a remote root. */
export async function front(client: Monchu): Promise<Front>;
export async function front(client: Client): Promise<RootClient>;
export async function front(client: Client): Promise<RootClient> {
  return client.root(await client.currentRoot());
}

/**
 * A link whose messages a test rewrites on their way out or in, as a client that breaks its contract would; a rewrite
 * returning `undefined` drops the message, and a sending one may return several, in order (messages it held back, then
 * this one). Messages cross in Chord's binary codec, every host's default.
 */
export function tamper(
  link: Link,
  rewrite: {
    send?: (message: WireMessage) => WireMessage | readonly WireMessage[] | undefined;
    receive?: (message: WireMessage) => WireMessage | undefined;
  },
): Link {
  const pass = (message: WireMessage) => message;
  const out = rewrite.send ?? pass;
  const into = rewrite.receive ?? pass;
  return {
    send: (bytes) => {
      const sent = out(binaryCodec.decode(bytes));
      const messages: readonly WireMessage[] =
        sent === undefined ? [] : "kind" in sent ? [sent] : sent;
      for (const message of messages) link.send(binaryCodec.encode(message));
    },
    onMessage: (listener) =>
      link.onMessage((bytes) => {
        const received = into(binaryCodec.decode(bytes));
        if (received !== undefined) listener(binaryCodec.encode(received));
      }),
    onClose: (listener) => link.onClose(listener),
    close: () => link.close(),
  };
}

/**
 * Dial a core host over memory links, the way a client dials the socket: each dial is a new pair, accepted as
 * `principal`, or as the one it makes for each dial, as the server stamps every socket. `links` holds the core's ends,
 * so a test can drop a connection as a restarting core does, and `closed` says which of them closed.
 */
export function memoryDial(
  host: CoreHost,
  principal: Principal | (() => Principal),
  wrap: (link: Link) => Link = (link) => link,
): { dial: () => Promise<Link>; links: Link[]; closed: boolean[] } {
  const links: Link[] = [];
  const closed: boolean[] = [];
  return {
    links,
    closed,
    dial: async () => {
      const [core, client] = memoryLinkPair();
      const index = links.length;
      closed.push(false);
      const told = new TellingLink(core, {
        linkLost: () => (closed[index] = true),
        linkClosed: () => (closed[index] = true),
      });
      links.push(told);
      host.accept(
        told,
        { principal: typeof principal === "function" ? principal() : principal },
        context,
      );
      return wrap(client);
    },
  };
}

/**
 * The core "process" in this test process: each start opens a backend and serves it over a memory link, as the forked
 * child does over IPC; a stop closes it the same graceful way. `starts` counts the cores it opened.
 */
export function memoryCore(
  open: () => Promise<Monchu>,
): CoreProcess & { readonly starts: number; readonly host: CoreHost | undefined } {
  let running: { link: Link; host: CoreHost; close(): Promise<void> } | undefined;
  let starting: Promise<Link> | undefined;
  let state: ServerStatus["core"]["state"] = "stopped";
  let starts = 0;
  let since: number | null = null;
  const listeners = new Set<() => void>();
  const set = (next: ServerStatus["core"]["state"]) => {
    state = next;
    for (const listener of listeners) listener();
  };
  const start = (): Promise<Link> => {
    if (running !== undefined) return Promise.resolve(running.link);
    starting ??= (async () => {
      set("starting");
      const backend = await open();
      const [up, down] = memoryLinkPair();
      const served = await serveUpstream(backend, up);
      running = { link: down, host: served.host, close: served.close };
      starts++;
      since = Date.now();
      set("running");
      starting = undefined;
      return down;
    })();
    // A start that failed is tried again by the next, as a forked core's is.
    starting.catch(() => {
      starting = undefined;
      set("stopped");
    });
    return starting;
  };
  const stop = async () => {
    const current = running;
    if (current === undefined) return;
    set("stopping");
    running = undefined;
    await current.close();
    since = null;
    set("stopped");
  };
  // One step at a time, as the server runs them: a start waits for a stop that runs.
  let queue: Promise<unknown> = Promise.resolve();
  const serialized = <T>(step: () => Promise<T>): Promise<T> => {
    const next = queue.then(step, step);
    queue = next.catch(() => {});
    return next;
  };
  return {
    start: () => serialized(start),
    stop: () => serialized(stop),
    lost: () => serialized(stop),
    replace: () =>
      serialized(async () => {
        await stop();
        await start();
      }),
    get status() {
      return { state, pid: running === undefined ? null : starts, since };
    },
    get starts() {
      return starts;
    },
    get host() {
      return running?.host;
    },
    onStatus: (listener) => void listeners.add(listener),
  };
}

/**
 * A home for Monchu's real entry point in smoke mode (faux models, secrets in memory), with `plugins` written as
 * `plugins/<name>/index.js`. Removed at `cleanup`.
 */
export async function smokeHome(plugins: Record<string, string> = {}): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "monchu-smoke-"));
  directories.add(home);
  for (const [name, source] of Object.entries(plugins)) {
    await mkdir(join(home, "plugins", name), { recursive: true });
    await writeFile(join(home, "plugins", name, "index.js"), source);
  }
  return home;
}

/** A stdio MCP server built on the SDK's own server, appending a line to `marker` each time it starts. */
export async function fixtureServer(
  directory: string,
): Promise<{ script: string; marker: string }> {
  const script = join(directory, "fixture-server.mjs");
  const marker = join(directory, "starts.txt");
  const url = (specifier: string) => JSON.stringify(import.meta.resolve(specifier));
  await writeFile(
    script,
    `import { Server } from ${url("@modelcontextprotocol/sdk/server/index.js")};
import { StdioServerTransport } from ${url("@modelcontextprotocol/sdk/server/stdio.js")};
import { CallToolRequestSchema, ListToolsRequestSchema } from ${url("@modelcontextprotocol/sdk/types.js")};
import { appendFileSync } from "node:fs";
appendFileSync(process.argv[2], "start\\n");
const server = new Server(
  { name: "fixture", version: "1.0.0" },
  { capabilities: { tools: {} }, instructions: "fixture guide: crawl politely" },
);
server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: [
    { name: "echo", description: "Echo text back", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] }, annotations: { readOnlyHint: true } },
    { name: "crawl_site", description: "Crawl a whole site from a seed URL", inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] } },
  ],
}));
server.setRequestHandler(CallToolRequestSchema, (request) => ({
  content: [{ type: "text", text: request.params.name + ":" + JSON.stringify(request.params.arguments) }],
}));
await server.connect(new StdioServerTransport());
`,
  );
  return { script, marker };
}

/** A running entry point: `seen` resolves once its output contains the awaited text, `exited` when it ends. */
export type EntryRun = {
  readonly seen: Promise<void>;
  readonly exited: Promise<{ code: number | null; output: string }>;
  output(): string;
};

/**
 * Run Monchu's real entry point as its own process on the smoke `home`; `until` resolves `seen` once its output
 * contains that text. The entry is this checkout's `src/main.ts`, or an installed release's `dist/main.js` named by
 * `MONCHU_E2E_ENTRY`, as CI checks the tarball it publishes. Only a temp `monchu-smoke-*` home is accepted, and
 * nothing from the caller's environment that could reach a real Monchu or Herdr gets through.
 */
/** An entry run's own entry point (an installed release's `dist/main.js`) and environment variables. */
export type EntryOptions = { entry?: string; env?: Record<string, string> };

/** How to start Monchu's real entry point on the smoke `home` with `args`; see `runEntry`. */
export function entryProcess(home: string, args: string[], options: EntryOptions = {}) {
  if (dirname(home) !== tmpdir() || !basename(home).startsWith("monchu-smoke-"))
    throw new Error(`Monchu's entry point only runs on a temp smoke home here, not ${home}`);
  const entry =
    options.entry ??
    process.env.MONCHU_E2E_ENTRY ??
    fileURLToPath(new URL("../src/main.ts", import.meta.url));
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.startsWith("HERDR_") && !key.startsWith("MONCHU_"),
    ),
  );
  return {
    file: process.execPath,
    args: [entry, ...args],
    // The suite's sandboxed HOME stays: smoke mode never reads it.
    env: { ...env, ...options.env, MONCHU_DEV_FAUX: "1", MONCHU_DEV_HOME: home, PI_OFFLINE: "1" },
  };
}

/**
 * Run Monchu's real entry point as its own process on the smoke `home`; `until` resolves `seen` once its output
 * contains that text. The entry is this checkout's `src/main.ts`, or an installed release's `dist/main.js` named by
 * `MONCHU_E2E_ENTRY`, as CI checks the tarball it publishes. Only a temp `monchu-smoke-*` home is accepted, and
 * nothing from the caller's environment that could reach a real Monchu or Herdr gets through.
 */
export function runEntry(
  home: string,
  args: string[],
  until?: string,
  options: EntryOptions = {},
): EntryRun {
  const run = entryProcess(home, args, options);
  const child = spawn(run.file, run.args, {
    env: run.env,
    stdio: ["ignore", "pipe", "pipe"],
    // A cold Windows runner type-strips every source module first; it takes 13-15 s there, for each process.
    timeout: 240_000,
  });
  let output = "";
  const seen = Promise.withResolvers<void>();
  const read = (data: Buffer) => {
    output += data.toString();
    if (until !== undefined && output.includes(until)) seen.resolve();
  };
  child.stdout.on("data", read);
  child.stderr.on("data", read);
  const exited = new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      seen.reject(new Error(`exited before "${until}":\n${output}`));
      resolve({ code, output });
    });
  });
  seen.promise.catch(() => {});
  return { seen: seen.promise, exited, output: () => output };
}
