/**
 * Every kind of model a provider serves, for codemode scripts: `provider_models` lists the provider's own live catalog,
 * and `provider_call` posts to one model's endpoint with the login's credential, which the script never sees. What
 * pi-ai has a call for (chat for agents, `models.classify()`, `models.generateImages()`) keeps it; this reaches the rest:
 * embeddings, reranking, speech, transcription, video, and images of providers pi-ai can't generate them with.
 *
 * A call can charge the user like `models.classify()`, so it runs only the models `settings.scriptModels` allows, and
 * only the model it names: the body can't name another, and only a catalog's own endpoints take a POST.
 */
import type { Models } from "@earendil-works/pi-ai";
import { isJsonValue, type JsonValue } from "@earendil-works/chord/json";
import { defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { randomUUID } from "node:crypto";
import { createWriteStream, openAsBlob } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Type } from "typebox";
import { type BatchShape, CATALOGS, type Catalog, type ServedModel } from "../models/catalogs.ts";
import { rank, requireAllowed } from "./script-models.ts";
import type { ToolGroup } from "./tool-search.ts";

/** How long a list is reused: a script asks for the same one many times, and providers add a few models a week. */
const LIST_MS = 10 * 60_000;

const DEFAULT_SECONDS = 300;

/** Shorter base64 stays in the reply: an icon, a signature. */
const MEDIA_CHARS = 2000;

/** The fields that hold base64 media whose bytes don't say what they are, such as raw PCM. */
const MEDIA_FIELDS = new Set(["b64_json", "data", "audio"]);

/** A larger JSON or text reply goes to a file: each result is kept in the conversation's store. */
const REPLY_BYTES = 8 * 1024 * 1024;

const STREAM = "text/event-stream";

const EXTENSIONS: Readonly<Record<string, string>> = {
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/ogg": "ogg",
  "audio/flac": "flac",
  "audio/pcm": "pcm",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/svg+xml": "svg",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "application/json": "json",
  "application/x-ndjson": "ndjson",
  "text/event-stream": "sse",
  "text/plain": "txt",
};
const TYPES = new Map<string, string>([
  ...Object.entries(EXTENSIONS).map(([type, extension]) => [`.${extension}`, type] as const),
  [".jpeg", "image/jpeg"] as const,
  [".m4a", "audio/mp4"] as const,
  [".wav", "audio/wav"] as const,
]);
const typeOf = (path: string) =>
  TYPES.get(extname(path).toLowerCase()) ?? "application/octet-stream";

/** The type the first bytes of media say, as base64 replies seldom state it. */
function sniff(bytes: Buffer): string | undefined {
  const ascii = bytes.toString("latin1", 0, 12);
  if (ascii.startsWith("\x89PNG")) return "image/png";
  if (ascii.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (ascii.startsWith("RIFF")) return ascii.endsWith("WEBP") ? "image/webp" : "audio/wav";
  if (ascii.slice(4, 8) === "ftyp") return "video/mp4";
  if (ascii.startsWith("ID3") || ascii.startsWith("\xff\xfb") || ascii.startsWith("\xff\xf3"))
    return "audio/mpeg";
  if (ascii.startsWith("OggS")) return "audio/ogg";
  if (ascii.startsWith("fLaC")) return "audio/flac";
  return undefined;
}

type SavedFile = { file: string; mimeType: string; bytes: number };

/**
 * Files of one reply, at `save` when the script gave a path, else in the temp folder. A name already taken gets a
 * number, so nothing is overwritten and a reply that was paid for is never lost to a clash.
 */
function saver(save: string | undefined) {
  return async (content: Uint8Array | Readable, mimeType: string): Promise<SavedFile> => {
    const extension = EXTENSIONS[mimeType] ?? "bin";
    const wanted = save ?? join(tmpdir(), `monchu-provider-${randomUUID()}.${extension}`);
    // JSON or text kept whole isn't the media `save` was named for.
    const suffix =
      extname(wanted) === "" || /json|sse|txt/.test(extension) ? `.${extension}` : extname(wanted);
    const stem = join(dirname(wanted), basename(wanted, extname(wanted)));
    await mkdir(dirname(wanted), { recursive: true });
    for (let count = 1; ; count++) {
      const file = count === 1 ? `${stem}${suffix}` : `${stem}-${count}${suffix}`;
      try {
        await writeFile(file, "", { flag: "wx" });
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "EEXIST") continue;
        throw error;
      }
      try {
        if (content instanceof Readable) await pipeline(content, createWriteStream(file));
        else await writeFile(file, content);
      } catch (error) {
        await rm(file, { force: true });
        throw error;
      }
      return { file, mimeType, bytes: (await stat(file)).size };
    }
  };
}

const BASE64 = /^[A-Za-z0-9+/\r\n]+={0,2}\s*$/;

/** A reply with each piece of base64 media as the file it was saved to; other long text, vectors included, stays. */
async function withoutMedia(
  value: JsonValue,
  save: ReturnType<typeof saver>,
  field = "",
): Promise<JsonValue> {
  if (typeof value === "string") {
    if (value.length < MEDIA_CHARS) return value;
    const data = /^data:([^;,]+)[^,]*;base64,/.exec(value);
    const encoded = data === null ? value : value.slice(data[0].length);
    if (!BASE64.test(encoded)) return value;
    const bytes = Buffer.from(encoded, "base64");
    const type =
      data?.[1] ??
      sniff(bytes) ??
      (MEDIA_FIELDS.has(field) ? "application/octet-stream" : undefined);
    return type === undefined ? value : save(bytes, type);
  }
  if (Array.isArray(value)) {
    // A vector: nothing in it to save, and thousands of them to walk.
    if (typeof value[0] === "number") return value;
    const items: JsonValue[] = [];
    for (const item of value) items.push(await withoutMedia(item, save, field));
    return items;
  }
  if (typeof value !== "object" || value === null) return value;
  const entries: [string, JsonValue][] = [];
  for (const [key, item] of Object.entries(value))
    entries.push([key, await withoutMedia(item, save, key)]);
  return Object.fromEntries(entries);
}

/**
 * The body with each `{ "$file": path }` as the file's base64, `{ "$dataUrl": path }` as its data URL, and
 * `{ "$jsonl": path }` as the list of its lines, so a large batch stays out of the script and the store.
 */
async function withFiles(value: JsonValue, at: (path: string) => string): Promise<JsonValue> {
  if (Array.isArray(value)) return Promise.all(value.map((item) => withFiles(item, at)));
  if (typeof value !== "object" || value === null) return value;
  const [[key, path] = ["", null], ...rest] = Object.entries(value);
  if (rest.length === 0 && typeof path === "string" && key === "$jsonl")
    return (await readFile(at(path), "utf8")).split("\n").flatMap((line, index) => {
      if (line.trim() === "") return [];
      const item = parse(line);
      if (!isJsonValue(item)) throw new Error(`${path} line ${index + 1} is not JSON`);
      return [item];
    });
  if (rest.length === 0 && typeof path === "string" && (key === "$file" || key === "$dataUrl")) {
    const data = (await readFile(at(path))).toString("base64");
    return key === "$file" ? data : `data:${typeOf(path)};base64,${data}`;
  }
  return Object.fromEntries(
    await Promise.all(
      Object.entries(value).map(async ([name, item]) => [name, await withFiles(item, at)] as const),
    ),
  );
}

/** Body fields that make a router run, and charge for, models or tools other than the model the call names. */
const OTHERS = ["model", "models", "fallbacks", "preset", "plugins", "mcp_servers"];

/** Whether `tool` only describes a function for the model to ask for; any other runs at the provider, for a price. */
const describesFunction = (tool: JsonValue): boolean => {
  if (typeof tool !== "object" || tool === null || Array.isArray(tool)) return false;
  if (tool.type !== undefined) return tool.type === "function" || tool.type === "custom";
  const keys = Object.keys(tool);
  return (
    tool.name !== undefined ||
    (keys.length === 1 && /^function_?declarations$/i.test(keys[0] ?? ""))
  );
};

/** Refuses a body that would run something besides `model`, which is all the user allowed. */
function requireAlone(body: JsonValue, model: string): void {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return;
  const other = OTHERS.find((key) => Object.hasOwn(body, key));
  if (other !== undefined)
    throw new Error(`Leave ${other} out of body: the call runs ${model} alone`);
  const { tools } = body;
  if (tools !== undefined && !(Array.isArray(tools) && tools.every(describesFunction)))
    throw new Error(
      `Only function tools in body.tools: the provider's own run other models or services, and the call runs ${model} alone`,
    );
  // Cloudflare's envelope holds the model's own body.
  if (body.input !== undefined) requireAlone(body.input, model);
}

type JsonRecord = { readonly [key: string]: JsonValue };

const isJsonRecord = (value: JsonValue | undefined): value is JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** What a batch may say beside its requests. */
const BATCH_FIELDS: Readonly<Record<BatchShape, readonly string[]>> = {
  openai: ["endpoint", "completion_window", "provider", "callback_url", "metadata"],
  xai: ["name"],
  cloudflare: [],
};

/**
 * A batch's body as its provider takes it, every request in it checked to run `model` alone, as the user allowed that
 * one only. `name` is the model's at the provider.
 */
function batchBody(shape: BatchShape, body: JsonRecord, model: string, name: string): JsonRecord {
  const field = shape === "xai" ? "batch_requests" : "requests";
  const { [field]: requests, ...rest } = body;
  // Cloudflare's queue reads results with a request too; it runs nothing.
  if (shape === "cloudflare" && requests === undefined && typeof rest.request_id === "string")
    return { request_id: rest.request_id };
  if (!Array.isArray(requests) || requests.length === 0)
    throw new Error(`A batch needs body.${field}, a list of requests`);
  requireAlone(rest, model);
  // Anything else could name a file of requests kept at the provider, which nothing here could check.
  const unknown = Object.keys(rest).find((key) => !BATCH_FIELDS[shape].includes(key));
  if (unknown !== undefined)
    throw new Error(
      `Leave ${unknown} out of body: a batch takes ${[field, ...BATCH_FIELDS[shape]].join(", ")}`,
    );
  const checked = requests.map((request, index) => {
    const wrong = () =>
      new Error(`body.${field}[${index}] is not a request as ${model.split("/")[0]} takes it`);
    if (!isJsonRecord(request)) throw wrong();
    requireAlone(request, model);
    if (shape === "cloudflare") return request;
    if (shape === "openai") {
      if (!isJsonRecord(request.body)) throw wrong();
      requireAlone(request.body, model);
      return request;
    }
    // One entry, named for the endpoint that would take the request alone: { responses: { input } }.
    const [entry, ...others] = isJsonRecord(request.batch_request)
      ? Object.entries(request.batch_request)
      : [];
    if (entry === undefined || others.length > 0 || !isJsonRecord(entry[1])) throw wrong();
    requireAlone(entry[1], model);
    return { ...request, batch_request: { [entry[0]]: { ...entry[1], model: name } } };
  });
  return { ...(shape === "openai" ? { model: name } : {}), ...rest, [field]: checked };
}

async function* chunks(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** JSON, or `undefined` for text that isn't: a reply that was paid for comes back either way. */
function parse(content: string): unknown {
  try {
    return JSON.parse(content);
  } catch {
    return undefined;
  }
}

const PRICE_NOTE =
  "It can charge the user, so it runs only what `settings.scriptModels` in the home's config.json lists; ask the user before adding a model, naming it and its price.";

/** `at`: the paths scripts give, from the conversation's directory. */
const pathsOf = (api: ToolExecutionApi) => (path: string) =>
  resolve(api.env?.cwd ?? homedir(), path.replace(/^~(?=\/|$)/, homedir()));

export function createProviderTools(
  /** `settings.scriptModels`. */
  allowed: readonly string[],
  fetch: typeof globalThis.fetch = globalThis.fetch,
): ToolGroup {
  const lists = new Map<string, { at: number; models: Promise<ServedModel[]> }>();

  /** The provider with its credential; refuses one that isn't in the catalog or has no login. */
  async function connect(models: Models, provider: string, signal?: AbortSignal) {
    const catalog = Object.hasOwn(CATALOGS, provider) ? CATALOGS[provider] : undefined;
    if (catalog === undefined)
      throw new Error(
        `Unknown provider ${provider}; providers: ${Object.keys(CATALOGS).join(", ")}`,
      );
    const auth = await models.getAuth(provider, signal === undefined ? {} : { signal });
    return { catalog, auth };
  }

  async function request(
    { catalog, auth }: Awaited<ReturnType<typeof connect>>,
    url: string,
    init: RequestInit,
    conversation = "",
  ): Promise<Response> {
    const key = auth?.auth.apiKey;
    // The credential goes to the provider's own addresses only, and never along a redirect.
    const target = new URL(url);
    if (!catalog.bases(auth).some((base) => target.href.startsWith(`${base}/`)))
      throw new Error(
        `${url} is not an address of this provider: ${catalog.bases(auth).join(", ")}`,
      );
    const response = await fetch(target, {
      ...init,
      redirect: "manual",
      headers: {
        ...(auth === undefined ? {} : catalog.headers?.(auth, conversation)),
        ...(key === undefined ? {} : { authorization: `Bearer ${key}` }),
        ...(typeof init.body === "string" ? { "content-type": "application/json" } : {}),
      },
    });
    if (response.ok) return response;
    const elsewhere = response.headers.get("location");
    if (elsewhere !== null)
      throw new Error(`${target.host} sends this to ${elsewhere}: fetch that without the login`);
    const said = (await response.text()).slice(0, 2000);
    throw new Error(
      `${target.host} answered ${response.status}: ${key === undefined ? said : said.replaceAll(key, "[key]")}. Request fields: ${catalog.docs}`,
    );
  }

  function served(
    provider: string,
    connection: { catalog: Catalog; auth: Awaited<ReturnType<Models["getAuth"]>> },
  ): Promise<ServedModel[]> {
    const { catalog, auth } = connection;
    // Another login can see another list.
    const key = `${provider} ${catalog.privateList === true ? (auth?.auth.apiKey ?? "") : ""}`;
    const cached = lists.get(key);
    if (cached !== undefined && Date.now() - cached.at < LIST_MS) return cached.models;
    const get = async (url: string): Promise<unknown> => {
      const signal = AbortSignal.timeout(30_000);
      if (catalog.privateList === true) return (await request(connection, url, { signal })).json();
      const response = await fetch(url, { signal });
      if (!response.ok) throw new Error(`its model list answered ${response.status}`);
      return response.json();
    };
    const models = catalog.list(get, auth);
    lists.set(key, { at: Date.now(), models });
    // A failed list is asked for again.
    models.catch(() => lists.delete(key));
    return models;
  }

  /** An xAI batch: made under a name, then given its requests, which start running as they arrive. */
  async function submitToXai(
    connection: Awaited<ReturnType<typeof connect>>,
    url: string,
    { batch_requests, ...made }: JsonRecord,
    signal: AbortSignal,
  ): Promise<Response> {
    const post = (to: string, body: JsonRecord) =>
      request(connection, to, { method: "POST", body: JSON.stringify(body), signal });
    const batch: unknown = await (await post(url, { name: "monchu", ...made })).json();
    const id =
      typeof batch === "object" && batch !== null && "batch_id" in batch ? batch.batch_id : "";
    if (typeof id !== "string" || id === "") throw new Error("xAI made no batch");
    const at = `${url}/${encodeURIComponent(id)}`;
    try {
      await post(`${at}/requests`, { batch_requests: batch_requests ?? [] });
    } catch (error) {
      // Some may run already: whoever asked needs the batch to look, or to cancel it.
      throw new Error(`Batch ${id}: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
    // Its state is a provider_get away; reading it here could fail, and lose the id of a batch that runs.
    return Response.json({ batch_id: id });
  }

  /** What a script gets of a reply: JSON or text as it is, media and very long JSON as files. */
  async function reply(response: Response, save: string | undefined): Promise<JsonValue> {
    const stated = (response.headers.get("content-type") ?? "").split(";")[0]?.trim() ?? "";
    const keep = saver(save);
    const { body } = response;
    if (body === null) return null;
    const isText = stated.endsWith("json") || (stated.startsWith("text/") && stated !== STREAM);
    // Media goes to disk as it comes, whatever its size; so does an event stream, which can carry it.
    if (!isText) return keep(Readable.from(chunks(body)), stated || "application/octet-stream");
    const whole = await response.text();
    const parsed: unknown = stated.endsWith("json") ? parse(whole) : undefined;
    const value = isJsonValue(parsed) ? await withoutMedia(parsed, keep) : whole;
    return Buffer.byteLength(JSON.stringify(value)) > REPLY_BYTES
      ? keep(Buffer.from(whole), stated)
      : value;
  }

  const result = (value: JsonValue) => ({
    output: [{ type: "text" as const, text: JSON.stringify(value).slice(0, 20_000) }],
    structuredOutput: value,
  });

  const timeout = (context: Context, seconds: number) => {
    const limit = AbortSignal.timeout(seconds * 1000);
    return context.abortSignal === undefined
      ? limit
      : AbortSignal.any([context.abortSignal, limit]);
  };

  const list = defineTool({
    name: "provider_models",
    description:
      "Every model the user's providers serve, from their live lists, whatever its kind: chat, classifier, embedding, rerank, image, video, speech, transcription, music, realtime, other. Returns { models: [{ model: \"<provider>/<id>\", name, kind, input, output, price, endpoints, needsLogin?, needsPermission? }], errors: { <provider>: why it has no list }, docs: { <provider>: url } }. `price` is as the provider states it. Models you may call come first, in the user's order of preference; `needsPermission` ones only after the user allows them. No `endpoints`: no single request runs it.",
    parameters: Type.Object({
      provider: Type.Optional(
        Type.String({ description: `One of ${Object.keys(CATALOGS).join(", ")}; default all` }),
      ),
      kind: Type.Optional(Type.String({ description: "One kind, such as embedding" })),
      search: Type.Optional(Type.String({ description: "Text the model's id or name contains" })),
    }),
    structuredOutputSchema: Type.Unknown(),
    replay: "safe",
    execute: async ({ provider, kind, search }, api, context) => {
      const errors: Record<string, string> = {};
      const docs: Record<string, string> = {};
      const wanted = search?.toLowerCase() ?? "";
      const found: { at: number; entry: Record<string, JsonValue> }[] = [];
      await Promise.all(
        (provider === undefined ? Object.keys(CATALOGS) : [provider]).map(async (id) => {
          const failed = (error: unknown) => {
            errors[id] = error instanceof Error ? error.message : String(error);
            return undefined;
          };
          const connection = await connect(api.models, id, context.abortSignal).catch(failed);
          if (connection === undefined) return;
          docs[id] = connection.catalog.docs;
          if (connection.auth === undefined && connection.catalog.privateList === true) {
            errors[id] = "needs a login: /login";
            return;
          }
          for (const model of (await served(id, connection).catch(failed)) ?? []) {
            if (kind !== undefined && model.kind !== kind) continue;
            if (!`${model.id} ${model.name}`.toLowerCase().includes(wanted)) continue;
            const at = rank(allowed, id, model.id);
            found.push({
              at: at < 0 ? allowed.length : at,
              entry: {
                model: `${id}/${model.id}`,
                name: model.name,
                kind: model.kind,
                input: [...model.input],
                output: [...model.output],
                price: isJsonValue(model.price) ? model.price : null,
                endpoints: model.endpoints.map((endpoint) => endpoint.name),
                ...(connection.auth === undefined ? { needsLogin: true } : {}),
                ...(at < 0 ? { needsPermission: true } : {}),
              },
            });
          }
        }),
      );
      return result({
        models: found.toSorted((a, b) => a.at - b.at).map(({ entry }) => entry),
        errors,
        docs,
      });
    },
  });

  const call = defineTool({
    name: "provider_call",
    description: `Run one model of \`provider_models\`: a POST to its endpoint with the provider's own request fields (see its docs), such as { model: "opencode-go/text-embedding-3-small", body: { input: ["a", "b"] } }. ${PRICE_NOTE} Never put a model in \`body\`, or a tool the provider runs itself. In \`body\`, { "$file": path } becomes that file's base64 and { "$dataUrl": path } its data URL. \`files\` sends a multipart form with \`body\` as its other fields, \`upload\` a file as the raw request. Resolves to the JSON or text reply; audio, images and video, in base64 too, are saved and come as { file, mimeType, bytes }, as does a reply past 8 MB or a streamed one, whole. A video is usually a job: poll it with \`provider_get\`. A model with the endpoint "batches" takes many requests at once, usually cheaper, and answers within about a day: give \`body\` the provider's batch fields without the models, the requests inline or as { "$jsonl": path }, keep the batch's id, and read it later with \`provider_get\` (on Cloudflare, by calling again with only its request_id). Failed calls aren't retried.`,
    parameters: Type.Object({
      model: Type.String({ description: "<provider>/<id>" }),
      endpoint: Type.Optional(
        Type.String({ description: "One of the model's endpoints; default its first" }),
      ),
      body: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
      files: Type.Optional(
        Type.Record(Type.String(), Type.Union([Type.String(), Type.Array(Type.String())]), {
          description: "Form field to a file path, or several",
        }),
      ),
      upload: Type.Optional(Type.String({ description: "Path of the file to send as the body" })),
      save: Type.Optional(
        Type.String({
          description: "Where to save returned media, numbered if taken; default the temp folder",
        }),
      ),
      timeout_seconds: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 3600 })),
    }),
    structuredOutputSchema: Type.Unknown(),
    // It may have run, and been charged, before a restart cut it off.
    replay: "unsafe",
    execute: async (args, api, context) => {
      const slash = args.model.indexOf("/");
      const provider = args.model.slice(0, Math.max(0, slash));
      const id = args.model.slice(slash + 1);
      requireAllowed(allowed, provider, id);
      const signal = timeout(context, args.timeout_seconds ?? DEFAULT_SECONDS);
      const connection = await connect(api.models, provider, signal);
      if (connection.auth === undefined)
        throw new Error(`${provider} has no login; the user can add one with /login`);
      const model = (await served(provider, connection)).find((each) => each.id === id);
      if (model === undefined)
        throw new Error(`${provider} serves no ${id}; provider_models lists what it does`);
      const names = model.endpoints.map((each) => each.name).join(", ");
      const endpoint =
        args.endpoint === undefined
          ? model.endpoints[0]
          : model.endpoints.find((each) => each.name === args.endpoint);
      if (endpoint === undefined)
        throw new Error(
          names === ""
            ? `No single request runs ${args.model} (${model.kind})`
            : `${args.model} has no endpoint ${args.endpoint}; it has ${names}`,
        );
      const given = args.body ?? {};
      if (!isJsonValue(given)) throw new Error("body must be JSON");
      const at = pathsOf(api);
      const filled = await withFiles(given, at);
      if (!isJsonRecord(filled)) throw new Error("body must be an object");
      const name = typeof endpoint.model === "object" ? endpoint.model.as : id;
      if (endpoint.batch !== undefined) {
        if (args.upload !== undefined || args.files !== undefined)
          throw new Error(
            'A batch takes no files: put its requests in body, as { "$jsonl": path }',
          );
        const body = batchBody(endpoint.batch, filled, args.model, name);
        const response =
          endpoint.batch === "xai"
            ? await submitToXai(connection, endpoint.url, body, signal)
            : await request(
                connection,
                endpoint.url,
                { method: "POST", body: JSON.stringify(body), signal },
                String(api.conversationId),
              );
        return result(await reply(response, args.save === undefined ? undefined : at(args.save)));
      }
      requireAlone(filled, args.model);
      const fields = {
        ...(endpoint.model === "url" || endpoint.model === "none" ? {} : { model: name }),
        ...filled,
      };
      let body: BodyInit = JSON.stringify(fields);
      if (args.upload !== undefined) {
        if (args.files !== undefined || args.body !== undefined || endpoint.model !== "url")
          throw new Error(
            "upload sends the file alone, to an endpoint whose address names the model: use files or $file",
          );
        body = await openAsBlob(at(args.upload), { type: typeOf(args.upload) });
      } else if (args.files !== undefined) {
        const form = new FormData();
        for (const [name, value] of Object.entries(fields))
          for (const item of Array.isArray(value) ? value : [value])
            form.append(name, typeof item === "string" ? item : JSON.stringify(item));
        // Last: some providers read the fields before the file and stop there.
        for (const [name, paths] of Object.entries(args.files))
          for (const path of [paths].flat())
            form.append(name, await openAsBlob(at(path), { type: typeOf(path) }), basename(path));
        body = form;
      }
      const response = await request(
        connection,
        endpoint.url,
        { method: "POST", body, signal },
        String(api.conversationId),
      );
      return result(await reply(response, args.save === undefined ? undefined : at(args.save)));
    },
  });

  const get = defineTool({
    name: "provider_get",
    description:
      "Read from a provider with its login, free of charge: a video job's state or file, or the account's usage. `url` is a full address of that provider, such as \"https://openrouter.ai/api/v1/videos/<id>\". Replies come as from `provider_call`. A signed download link elsewhere needs no login: fetch it with the shell.",
    parameters: Type.Object({
      provider: Type.String(),
      url: Type.String(),
      save: Type.Optional(
        Type.String({ description: "Where to save returned media; default the temp folder" }),
      ),
    }),
    structuredOutputSchema: Type.Unknown(),
    replay: "safe",
    execute: async ({ provider, url, save }, api, context) => {
      const signal = timeout(context, DEFAULT_SECONDS);
      const connection = await connect(api.models, provider, signal);
      if (connection.auth === undefined)
        throw new Error(`${provider} has no login; the user can add one with /login`);
      const response = await request(connection, url, { signal });
      return result(await reply(response, save === undefined ? undefined : pathsOf(api)(save)));
    },
  });

  const end = defineTool({
    name: "provider_batch_end",
    description:
      "Cancel a running batch that `provider_call` started (what already ran is still charged, sometimes without its results, and the batch may finish anyway), or delete an ended one with its results from the provider. Only batches of your own work, or ones the user names. Not every provider can do both.",
    parameters: Type.Object({
      provider: Type.String(),
      id: Type.String({ description: "The batch's id" }),
      action: Type.Union([Type.Literal("cancel"), Type.Literal("delete")]),
    }),
    structuredOutputSchema: Type.Unknown(),
    replay: "safe",
    execute: async ({ provider, id, action }, api, context) => {
      const signal = timeout(context, DEFAULT_SECONDS);
      const connection = await connect(api.models, provider, signal);
      if (connection.auth === undefined)
        throw new Error(`${provider} has no login; the user can add one with /login`);
      const { batches } = connection.catalog;
      if (batches === undefined || (action === "delete" && !batches.deletes))
        throw new Error(`${provider} can't ${action} a batch`);
      const url = `${batches.url}/${encodeURIComponent(id)}`;
      const response = await request(
        connection,
        action === "cancel" ? `${url}${batches.cancel}` : url,
        { method: action === "cancel" ? "POST" : "DELETE", signal },
        String(api.conversationId),
      );
      return result(await reply(response, undefined));
    },
  });

  return {
    name: "providers",
    summary:
      "every model the user's providers serve, called with their logins: embeddings, reranking, speech, transcription, video, images, one-off chat, and batches of requests",
    tools: [list, call, get, end],
    codemode: true,
  };
}
