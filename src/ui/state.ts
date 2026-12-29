import type { Message, Usage } from "@earendil-works/pi-ai";
import type { ConversationView, EntryRecord, JsonObject } from "@earendil-works/pi-durable";
import { parseAttachmentsNote } from "../api/attachments.ts";
import {
  parseJobNotice,
  parseRootNotice,
  parseWorkerNotice,
  systemNoticeSummary,
} from "../api/notices.ts";
import { contextMarker } from "./transcript.ts";
import type { JsonValue } from "@earendil-works/chord/json";

/** Narrow the JSON document boundary before reading presentation fields. */
function object(value: JsonValue | undefined): JsonObject | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected an object in the Durable view");
  return value;
}

/** A scalar field as text; anything else as its JSON, never "[object Object]". */
function scalar(value: JsonValue | undefined): string {
  return typeof value === "string" ? value : (JSON.stringify(value) ?? "");
}

function text(content: JsonValue | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let joined = "";
  for (const part of content) {
    const block = object(part);
    if (block?.type !== "text" || typeof block.text !== "string") continue;
    // A message's attachments note shows as the files' names.
    const files = parseAttachmentsNote(block.text);
    if (files === undefined) joined += block.text;
    else joined += `${joined ? " " : ""}[attached: ${files.map((file) => file.name).join(", ")}]`;
  }
  return joined;
}

/**
 * A queued inbox item by submission ID: input with its busy mode and text, or a passive write with its entry kind.
 * `others` marks what a front's user didn't queue: what a stop leaves there, and writes.
 */
export type QueuedItem = {
  id: number;
  mode: "steer" | "followUp" | "write";
  text: string;
  others: boolean;
};

/** Who a queued notice is from, what it is when that isn't a plain report, and its text; `undefined` for a message. */
export function queuedNotice(
  content: string,
): { from: string; what: string | undefined; text: string } | undefined {
  const worker = parseWorkerNotice(content);
  if (worker !== undefined)
    return {
      from: worker.name,
      what: worker.status === "completed" ? undefined : worker.status,
      text: worker.text,
    };
  const root = parseRootNotice(content);
  if (root !== undefined) return { from: root.label, what: root.kind, text: root.text };
  const job = parseJobNotice(content);
  if (job !== undefined) return { from: job.name, what: job.header, text: job.text };
  const system = systemNoticeSummary(content);
  if (system !== undefined) return { from: "system", what: undefined, text: system };
  return undefined;
}

/** Only fields the terminal displays; no casts from Durable's erased JSON documents. */
export function presentation(view: ConversationView) {
  const live = view.docs["pi.live"];
  const agent = view.docs["pi.agent"];
  const generation = object(live?.generation);
  const message = object(generation?.message);
  const retry = object(generation?.retry);
  const tools = Array.isArray(live?.tools) ? live.tools : [];
  const running = tools.map(object).filter((slot) => slot?.status === "running");
  const compaction = Array.isArray(live?.compactions) ? object(live.compactions[0]) : undefined;
  const compactionRetry = object(compaction?.retry);
  const blocks = Array.isArray(message?.content) ? message.content.map(object) : [];
  let status = "";
  if (retry)
    status = `Retrying (attempt ${Number(generation?.attempt ?? 0) + 1}): ${scalar(retry.error)}`;
  else if (generation?.deferred) status = "Waiting for provider…";
  else if (compaction)
    status = compactionRetry
      ? `Retrying compaction: ${scalar(compactionRetry.error)}`
      : "Compacting…";
  else if (running.length)
    status = `Running ${running.map((slot) => scalar(slot?.name)).join(", ")}…`;
  else if (blocks.at(-1)?.type === "thinking") status = "Thinking…";
  else if (live?.run) status = "Working…";
  const calls: { id: string; name: string; arguments: JsonObject }[] = [];
  for (const block of blocks) {
    if (block?.type !== "toolCall") continue;
    if (typeof block.id !== "string" || typeof block.name !== "string")
      throw new Error("Invalid tool call in the Durable view");
    calls.push({ id: block.id, name: block.name, arguments: object(block.arguments) ?? {} });
  }
  const output: { id: string; name: string; text: string; details: JsonValue | undefined }[] = [];
  for (const slot of running) {
    if (typeof slot?.callId !== "string" || typeof slot.name !== "string")
      throw new Error("Invalid running tool in the Durable view");
    output.push({
      id: slot.callId,
      name: slot.name,
      text: typeof slot.output === "string" ? slot.output : "",
      details: slot.details,
    });
  }
  const inbox = view.docs["pi.inbox"];
  const queue = (Array.isArray(inbox?.items) ? inbox.items : []).map((value): QueuedItem => {
    const item = object(value);
    if (typeof item?.id !== "number") throw new Error("Invalid inbox item in the Durable view");
    if (item.mode === "write")
      return { id: item.id, mode: "write", text: scalar(object(item.entry)?.kind), others: true };
    if (item.mode !== "steer" && item.mode !== "followUp")
      throw new Error("Invalid inbox item in the Durable view");
    return {
      id: item.id,
      mode: item.mode,
      text: text(item.content),
      others: item.onAbort === "keep",
    };
  });
  const model = object(agent?.model);
  const thinkingLevel = agent?.thinkingLevel;
  return {
    status,
    busy: live?.run !== undefined,
    partial: message === undefined ? undefined : text(message.content),
    calls,
    output,
    queue,
    cwd: typeof agent?.cwd === "string" ? agent.cwd : undefined,
    model: typeof model?.modelId === "string" ? model.modelId : "no model",
    provider: typeof model?.provider === "string" ? model.provider : undefined,
    thinkingLevel: typeof thinkingLevel === "string" ? thinkingLevel : undefined,
  };
}

/**
 * Token use as Pi's footer shows it: the conversation's totals, and `context`, the active context's size, undefined
 * until a reply measures it; `compacted` says it is unknown because a compaction replaced the context the last reply measured.
 */
export type ContextUsage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  context: number | undefined;
  compacted: boolean;
};

/** Pi's request-size measure of a reply's usage. */
function requestTokens(usage: Usage): number {
  return usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

/** Pi's chars/4 estimate of a message not yet measured by a reply. */
function estimate(message: Message): number {
  let chars = 0;
  if (message.role === "assistant")
    for (const part of message.content)
      chars +=
        part.type === "text"
          ? part.text.length
          : part.type === "thinking"
            ? part.thinking.length
            : part.name.length + JSON.stringify(part.arguments).length;
  else if (message.role === "user" || message.role === "toolResult")
    for (const part of typeof message.content === "string"
      ? [{ type: "text" as const, text: message.content }]
      : message.content)
      chars += part.type === "text" ? part.text.length : 4800;
  return Math.ceil(chars / 4);
}

/** When the conversation last did something: its newest message, a reply counted from when it ended. */
export function lastActive(view: ConversationView): number | undefined {
  for (const entry of view.entries.toReversed())
    for (const message of (entry.model ?? []).toReversed()) {
      if (message.role === "system") continue;
      return message.timestamp + (message.role === "assistant" ? (message.durationMs ?? 0) : 0);
    }
  return undefined;
}

const sizes = new WeakMap<readonly EntryRecord[], Pick<ContextUsage, "context" | "compacted">>();

/**
 * The active context's size as Durable's compaction measures it: the newest reply's usage plus estimates of the
 * messages after it. Only a reply appended after the newest context marker measured it; replies kept from before a
 * compaction measured the old one, so the size stays unknown until the next reply. A view's window holds both, or only
 * entries after the marker. Views share unchanged entry arrays, so each is read once.
 */
function contextSize(entries: readonly EntryRecord[]): Pick<ContextUsage, "context" | "compacted"> {
  const cached = sizes.get(entries);
  if (cached !== undefined) return cached;
  const marker = contextMarker(entries);
  let context: number | undefined;
  let trailing = 0;
  for (const entry of entries.toReversed()) {
    if (entry === marker || context !== undefined) break;
    for (const message of (entry.model ?? []).toReversed()) {
      if (message.role === "assistant" && requestTokens(message.usage) > 0) {
        context = requestTokens(message.usage) + trailing;
        break;
      }
      trailing += estimate(message);
    }
  }
  // A reset marker heads itself; a compaction marker heads the first entry it kept.
  const size = {
    context,
    compacted: context === undefined && marker !== undefined && marker.head !== marker.id,
  };
  sizes.set(entries, size);
  return size;
}

/** The conversation's token totals, as Durable counts them over its whole life, and its context's size. */
export function contextUsage(view: ConversationView): ContextUsage {
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const spent of Object.values(object(view.docs["pi.usage"]?.models) ?? {})) {
    const usage = object(spent);
    totals.input += Number(usage?.input ?? 0);
    totals.output += Number(usage?.output ?? 0);
    totals.cacheRead += Number(usage?.cacheRead ?? 0);
    totals.cacheWrite += Number(usage?.cacheWrite ?? 0);
  }
  return { ...totals, ...contextSize(view.entries) };
}

/** A duration compactly: 40s, 12m, 3h, 5d. */
export function span(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

/** Time since a change, compactly: 40s, 12m, 3h, 5d. */
export function age(since: number): string {
  return span(Date.now() - since);
}
