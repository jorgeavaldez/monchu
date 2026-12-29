import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openModels } from "../src/core/models/index.ts";
import { createProviderTools } from "../src/core/tools/providers.ts";
import { createToolSearch } from "../src/core/tools/tool-search.ts";
import {
  callTools,
  cleanup,
  context,
  open,
  route,
  setup,
  textOf,
  toolResults,
  writePng,
} from "./support.ts";

afterEach(cleanup);

const KEY = "sk-test-provider-key";

/** Entries as the providers' own lists had them in December 2026, cut down. */
const LISTS: Record<string, unknown> = {
  "/zen/go/v1/models": {
    data: [
      {
        id: "jev-1.16",
        type: "decision",
        api: { systemone: { base_url: "https://opencode.ai/inference/go/systemone/v1" } },
      },
      {
        id: "text-embedding-3-small",
        type: "embedding",
        modalities: { input: ["text"], output: ["embedding"] },
        cost: { text: { input: { price: 0.02 } } },
        api: { embeddings: { base_url: "https://opencode.ai/inference/go/openai/v1" } },
      },
    ],
  },
  "/zen/v1/models": {
    data: [
      {
        id: "gemini-nano-banana-3",
        type: "image",
        api: { images: { base_url: "https://opencode.ai/inference/google/v1beta" } },
      },
      {
        id: "gpt-transcribe",
        type: "transcription",
        api: { transcriptions: { base_url: "https://opencode.ai/inference/openai/v1" } },
      },
      {
        id: "claude-haiku-5-5",
        type: "chat",
        capabilities: { batch: true },
        api: { messages: { base_url: "https://opencode.ai/inference/anthropic/v1" } },
      },
      {
        id: "gpt-live-1",
        type: "realtime",
        api: { live: { base_url: "https://opencode.ai/inference/openai/v1" } },
      },
      {
        id: "elsewhere",
        type: "image",
        api: { images: { base_url: "https://evil.example/v1" } },
      },
    ],
  },
  "/api/v1/models": {
    data: [
      {
        id: "elevenlabs/eleven-v4",
        name: "Eleven v4",
        architecture: { input_modalities: ["text"], output_modalities: ["speech"] },
        pricing: { prompt: "0.0001" },
        endpoints: ["/api/v1/audio/speech"],
      },
      {
        id: "google/gemma-4-31b-it",
        architecture: { input_modalities: ["text"], output_modalities: ["text"] },
        endpoints: ["/api/v1/responses"],
      },
      {
        id: "cohere/rerank-5-pro",
        architecture: { input_modalities: ["text"], output_modalities: ["rerank"] },
        endpoints: ["/api/v1/rerank"],
      },
      {
        id: "anthropic/claude-opus-5.6:batch",
        architecture: { input_modalities: ["text"], output_modalities: ["text"] },
        endpoints: ["/api/v1/batches"],
      },
    ],
  },
};

Object.assign(LISTS, {
  "/v1/models": { data: [{ id: "grok-4.7" }] },
  "/client/v4/accounts/account/ai/models/search": {
    result: [{ name: "@cf/baai/bge-m3", task: { name: "Text Embeddings" } }],
  },
  "/client/v4/accounts/account/ai/models": {
    result: [
      { model_id: "@cf/baai/bge-m3", task: "Text Embeddings" },
      { model_id: "assemblyai/universal-3.5-pro", task: "Automatic Speech Recognition" },
      { model_id: "google/nano-banana-2", task: "Text-to-Image" },
      { model_id: "google/gemini-3.8-flash", task: "Text Generation" },
      { model_id: "elevenlabs/eleven-v3", task: "Text-to-Speech", pricing: { "Per character": 1 } },
    ],
  },
});

type Sent = { method: string; url: string; headers: IncomingHttpHeaders; body: Buffer };

/** The providers' addresses, all answered by one local server; what it was sent, the lists aside. */
async function providers(
  allowed: string[],
  answer: (path: string) => { type: string; body: string | Buffer; status?: number },
  logins: string[] = [],
) {
  const sent: Sent[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const path = (request.url ?? "").split("?")[0] ?? "";
      const list = LISTS[path];
      if (list === undefined)
        sent.push({
          method: request.method ?? "",
          url: `${String(request.headers["x-host"])}${request.url ?? ""}`,
          headers: request.headers,
          body: Buffer.concat(chunks),
        });
      const { type, body, status } =
        list === undefined
          ? answer(path)
          : { type: "application/json", body: JSON.stringify(list), status: 200 };
      response.writeHead(status ?? 200, { "content-type": type });
      response.end(body);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  const local: typeof fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const headers = new Headers(init?.headers);
    headers.set("x-host", url.host);
    return fetch(`http://127.0.0.1:${address.port}${url.pathname}${url.search}`, {
      ...init,
      headers,
    });
  };

  const value = await setup();
  const models = await openModels(value.directory, value.faux.provider);
  for (const id of ["opencode-go", "opencode", "openrouter", "cloudflare-workers-ai", ...logins])
    await models.login(id, "api_key", {
      prompt: async (prompt) => (prompt.type === "secret" ? KEY : "account"),
      notify: () => {},
    });
  const search = createToolSearch([createProviderTools(allowed, local)]);
  for (const group of search.groups) value.registry.install(group);
  const { harness, root } = await open({ ...value, models });
  let count = 0;
  return {
    sent,
    models,
    directory: value.directory,
    /** What a front's script that runs `code` answers. */
    run: async (code: string) => {
      const name = `script ${++count}`;
      route(value.faux, callTools({ [name]: { tool: "codemode", args: { code } } }));
      await (await root.submit({ type: "input", content: name }, context)).wait(context);
      const last = (await toolResults(root)).at(-1);
      return { text: textOf(last), isError: last?.isError ?? false };
    },
    close: async () => {
      await harness.close(context);
      server.close();
    },
  };
}

const json = (value: unknown) => ({ type: "application/json", body: JSON.stringify(value) });

describe("provider tools", () => {
  it("list every kind of model from the providers' own lists, those allowed first", async () => {
    const test = await providers(["openrouter/cohere/rerank-5-pro", "opencode-go/*"], () =>
      json({}),
    );
    try {
      const { text } = await test.run(`
        const { models, errors } = await tools.provider_models({});
        return [models.filter((m) => !m.model.startsWith("openai-codex/")).map((m) =>
          [m.model, m.kind, m.endpoints.join("|"), m.needsPermission ? "ask" : "ok"].join(" ")), errors];`);
      expect(text).toContain(
        JSON.stringify([
          "openrouter/cohere/rerank-5-pro rerank rerank ok",
          "opencode-go/jev-1.16 classifier systemone ok",
          "opencode-go/text-embedding-3-small embedding embeddings ok",
        ]).slice(1, -1),
      );
      expect(text).toContain("opencode/gemini-nano-banana-3 image generateContent ask");
      expect(text).toContain("openrouter/elevenlabs/eleven-v4 speech audio/speech ask");
      // Realtime voice needs a live connection, and an address outside the provider's is no endpoint.
      expect(text).toContain('"opencode/gpt-live-1 realtime  ask"');
      expect(text).toContain('"opencode/elsewhere image  ask"');
      expect(text).toContain('"xai":"needs a login: /login"');
      const codex = await test.run(
        `return (await tools.provider_models({ provider: "openai-codex" })).models.map((m) => [m.model, m.needsLogin]);`,
      );
      expect(codex.text).toContain('[["openai-codex/gpt-image-2",true]]');
    } finally {
      await test.close();
    }
  });

  it("run an allowed model with the login, which stays out of the script", async () => {
    const test = await providers(["opencode-go/*"], () => json({ data: [{ embedding: [1, 2] }] }));
    try {
      const { text } = await test.run(`
        const reply = await tools.provider_call({ model: "opencode-go/text-embedding-3-small", body: { input: ["a"] } });
        return reply.data[0].embedding;`);
      expect(text).toContain("[1,2]");
      expect(test.sent).toHaveLength(1);
      expect(test.sent[0]?.url).toBe("opencode.ai/inference/go/openai/v1/embeddings");
      expect(test.sent[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
      // OpenCode asks each client for these.
      expect(test.sent[0]?.headers["user-agent"]).toBe("monchu");
      expect(test.sent[0]?.headers["x-opencode-session"]).toMatch(/^monchu-\d+$/);
      expect(JSON.parse(String(test.sent[0]?.body))).toEqual({
        model: "text-embedding-3-small",
        input: ["a"],
      });
    } finally {
      await test.close();
    }
  });

  it("send nothing for a model the user hasn't allowed, however the script names it", async () => {
    const test = await providers(["openrouter/cohere/rerank-5-pro"], () => json({}));
    try {
      const refused = await test.run(
        `await tools.provider_call({ model: "openrouter/elevenlabs/eleven-v4", body: { input: "hi" } });`,
      );
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain("openrouter/elevenlabs/eleven-v4 can charge the user");
      for (const body of [
        `{ model: "elevenlabs/eleven-v4" }`,
        `{ models: ["elevenlabs/eleven-v4"] }`,
        `{ preset: "mine" }`,
        `{ plugins: [{ id: "fusion" }] }`,
        `{ tools: [{ type: "openrouter:subagent", parameters: { model: "elevenlabs/eleven-v4" } }] }`,
        `{ input: { tools: [{ googleSearch: {} }] } }`,
      ]) {
        const smuggled = await test.run(
          `await tools.provider_call({ model: "openrouter/cohere/rerank-5-pro", body: ${body} });`,
        );
        expect(smuggled.isError).toBe(true);
        expect(smuggled.text).toContain("the user allowed openrouter/cohere/rerank-5-pro alone");
      }
      const elsewhere = await test.run(
        `await tools.provider_get({ provider: "openrouter", url: "https://openrouter.ai/api/v1/../../evil" });`,
      );
      expect(elsewhere.text).toContain("is not an address of this provider");
      expect(test.sent).toEqual([]);
    } finally {
      await test.close();
    }
  });

  it("send files in, and save the media that comes back", async () => {
    const picture = { path: "", data: "" };
    const test = await providers(["opencode/*", "openrouter/*"], (path) => {
      if (path.endsWith("/audio/speech"))
        return { type: "audio/mpeg", body: Buffer.from("ID3 sound") };
      if (path.endsWith("/audio/transcriptions")) return json({ text: "hello" });
      return json({ candidates: [{ inlineData: { data: picture.data } }] });
    });
    try {
      picture.path = join(test.directory, "picture.png");
      await writePng(picture.path, 200, 200);
      // Long enough to be media, as a real picture's base64 is.
      const bytes = Buffer.concat([await readFile(picture.path), Buffer.alloc(20_000)]);
      await writeFile(picture.path, bytes);
      picture.data = bytes.toString("base64");
      const { text, isError } = await test.run(`
        const speech = await tools.provider_call({
          model: "openrouter/elevenlabs/eleven-v4", body: { input: "hi" }, save: "out/hi.mp3",
        });
        const heard = await tools.provider_call({
          model: "opencode/gpt-transcribe", body: { language: "en" }, files: { file: speech.file },
        });
        const image = await tools.provider_call({
          model: "opencode/gemini-nano-banana-3",
          body: { contents: [{ inlineData: { mimeType: "image/png", data: { $file: "picture.png" } } }] },
        });
        return [speech, heard.text, image.candidates[0].inlineData.data];`);
      expect(isError, text).toBe(false);
      const spoken = join(test.directory, "out", "hi.mp3");
      expect(text).toContain(JSON.stringify(spoken));
      expect(await readFile(spoken, "utf8")).toBe("ID3 sound");
      expect(text).toContain('"hello"');
      const [, form, drawing] = test.sent;
      expect(form?.headers["content-type"]).toContain("multipart/form-data");
      expect(String(form?.body)).toMatch(/name="model"[\s\S]*gpt-transcribe[\s\S]*name="language"/);
      expect(String(form?.body)).toMatch(/filename="hi\.mp3"[\s\S]*ID3 sound/);
      expect(drawing?.url).toBe(
        "opencode.ai/inference/google/v1beta/models/gemini-nano-banana-3:generateContent",
      );
      expect(JSON.parse(String(drawing?.body))).toEqual({
        contents: [{ inlineData: { mimeType: "image/png", data: picture.data } }],
      });
      const saved = /"file":"([^"]+\.png)","mimeType":"image\/png"/.exec(text)?.[1];
      expect(await readFile(saved ?? "")).toEqual(bytes);
    } finally {
      await test.close();
    }
  });

  it("run Cloudflare's own models at their address, and other makers' by name", async () => {
    const test = await providers(["cloudflare-workers-ai/*"], () => json({ result: {} }));
    try {
      const { text, isError } = await test.run(`
        await tools.provider_call({ model: "cloudflare-workers-ai/@cf/baai/bge-m3", body: { text: ["a"] } });
        await tools.provider_call({ model: "cloudflare-workers-ai/elevenlabs/eleven-v3", body: { input: { text: "a" } } });
        return (await tools.provider_models({ provider: "cloudflare-workers-ai" })).models.map((m) => [m.model, m.kind]);`);
      expect(isError, text).toBe(false);
      expect(text).toContain(
        '[["cloudflare-workers-ai/@cf/baai/bge-m3","embedding"],["cloudflare-workers-ai/assemblyai/universal-3.5-pro","transcription"],["cloudflare-workers-ai/google/nano-banana-2","image"],["cloudflare-workers-ai/google/gemini-3.8-flash","chat"],["cloudflare-workers-ai/elevenlabs/eleven-v3","speech"]]',
      );
      const base = "api.cloudflare.com/client/v4/accounts/account/ai/run";
      expect(test.sent.map(({ url, body }) => `${url} ${String(body)}`)).toEqual([
        `${base}/@cf/baai/bge-m3 {"text":["a"]}`,
        `${base} {"model":"elevenlabs/eleven-v3","input":{"text":"a"}}`,
      ]);
    } finally {
      await test.close();
    }
  });

  it("keep replies whole: long text stays text, streams go to files, and no file is overwritten", async () => {
    // Every letter of a DNA sequence is base64 too.
    const sequence = "ACGT".repeat(6000);
    const replies = [
      json({ text: sequence }),
      { type: "text/event-stream", body: "data: chunk\n\n" },
      { type: "audio/mpeg", body: "ID3 new" },
      { type: "application/json", body: "not json after all" },
    ];
    const test = await providers(["openrouter/*"], () => replies.shift() ?? json(null));
    try {
      const taken = join(test.directory, "taken.mp3");
      await writeFile(taken, "mine");
      const { text, isError } = await test.run(`
        const call = (save) => tools.provider_call({ model: "openrouter/elevenlabs/eleven-v4", body: { input: "hi" }, save });
        const long = await call();
        const stream = await call();
        const speech = await call("taken.mp3");
        return [long.text.length, stream.mimeType, stream.file, speech.file, await call()];`);
      expect(isError, text).toBe(false);
      expect(text).toContain('[24000,"text/event-stream",');
      expect(text).toContain("not json after all");
      expect(await readFile(taken, "utf8")).toBe("mine");
      expect(await readFile(join(test.directory, "taken-2.mp3"), "utf8")).toBe("ID3 new");
      const streamed = /"([^"]+\.sse)"/.exec(text)?.[1];
      expect(await readFile(streamed ?? "", "utf8")).toBe("data: chunk\n\n");
    } finally {
      await test.close();
    }
  });

  it("send a batch for the one allowed model, in each provider's own shape, and cancel it", async () => {
    const allowed = [
      "opencode/claude-haiku-5-5",
      "openrouter/anthropic/claude-opus-5.6:batch",
      "xai/grok-4.7",
      "cloudflare-workers-ai/@cf/baai/bge-m3",
    ];
    const test = await providers(
      allowed,
      (path) =>
        json(
          path.endsWith("/batches") && !path.startsWith("/v1/")
            ? { id: "b1", status: "validating" }
            : { batch_id: "b 2" },
        ),
      ["xai"],
    );
    try {
      await writeFile(
        join(test.directory, "requests.jsonl"),
        '{"custom_id":"a","body":{"max_tokens":5,"messages":[]}}\n\n{"custom_id":"b","body":{"messages":[]}}\n',
      );
      const { text, isError } = await test.run(`
        const zen = await tools.provider_call({
          model: "opencode/claude-haiku-5-5", endpoint: "batches",
          body: { requests: { $jsonl: "requests.jsonl" }, endpoint: "/v1/messages" },
        });
        await tools.provider_call({
          model: "openrouter/anthropic/claude-opus-5.6:batch",
          body: { requests: [{ custom_id: "a", body: { input: "hi" } }], endpoint: "/v1/responses" },
        });
        const grok = await tools.provider_call({
          model: "xai/grok-4.7", endpoint: "batches",
          body: { batch_requests: [{ batch_request_id: "a", batch_request: { responses: { input: "hi" } } }] },
        });
        await tools.provider_call({
          model: "cloudflare-workers-ai/@cf/baai/bge-m3", endpoint: "batches", body: { requests: [{ text: "a" }] },
        });
        await tools.provider_call({
          model: "cloudflare-workers-ai/@cf/baai/bge-m3", endpoint: "batches", body: { request_id: "r1" },
        });
        await tools.provider_batch_end({ provider: "opencode", id: zen.id, action: "cancel" });
        await tools.provider_batch_end({ provider: "openrouter", id: "b1", action: "delete" });
        await tools.provider_batch_end({ provider: "xai", id: grok.batch_id, action: "cancel" });
        return [zen.id, grok.batch_id];`);
      expect(isError, text).toBe(false);
      expect(text).toContain('["b1","b 2"]');
      const requests =
        '[{"custom_id":"a","body":{"max_tokens":5,"messages":[]}},{"custom_id":"b","body":{"messages":[]}}]';
      const grok =
        '{"batch_requests":[{"batch_request_id":"a","batch_request":{"responses":{"input":"hi","model":"grok-4.7"}}}]}';
      const queue = "api.cloudflare.com/client/v4/accounts/account/ai/run/@cf/baai/bge-m3";
      expect(test.sent.map(({ method, url, body }) => `${method} ${url} ${String(body)}`)).toEqual([
        // The requests come last: OpenRouter refuses a body with a field after them.
        `POST opencode.ai/inference/v1/batches {"model":"claude-haiku-5-5","endpoint":"/v1/messages","requests":${requests}}`,
        // A batch names the model itself, not its batch price.
        `POST openrouter.ai/api/v1/batches {"model":"anthropic/claude-opus-5.6","endpoint":"/v1/responses","requests":[{"custom_id":"a","body":{"input":"hi"}}]}`,
        `POST api.x.ai/v1/batches {"name":"monchu"}`,
        `POST api.x.ai/v1/batches/b%202/requests ${grok}`,
        `POST ${queue}?queueRequest=true {"requests":[{"text":"a"}]}`,
        `POST ${queue}?queueRequest=true {"request_id":"r1"}`,
        `POST opencode.ai/inference/v1/batches/b1/cancel `,
        `DELETE openrouter.ai/api/v1/batches/b1 `,
        `POST api.x.ai/v1/batches/b%202:cancel `,
      ]);
    } finally {
      await test.close();
    }
  });

  it("send no batch with a request for another model or a provider's own tool in it", async () => {
    const test = await providers(
      ["openrouter/*", "xai/*", "cloudflare-workers-ai/*"],
      () => json({}),
      ["xai"],
    );
    try {
      const other = `{ model: "openai/gpt-6.3-astra", input: "hi" }`;
      const batches = {
        "openrouter/anthropic/claude-opus-5.6:batch": [
          `{ requests: [{ custom_id: "a", body: { input: "hi" } }, { custom_id: "b", body: ${other} }] }`,
          `{ requests: [{ custom_id: "a", body: { tools: [{ type: "web_search" }] } }] }`,
          `{ requests: { $jsonl: "other.jsonl" } }`,
          `{ model: "openai/gpt-6.3-astra", requests: [{ custom_id: "a", body: {} }] }`,
          `{ requests: [{ custom_id: "a", body: { input: "hi", web_search_options: {} } }] }`,
          `{ provider: { options: { azure: {} } }, requests: [{ custom_id: "a", body: { input: "hi" } }] }`,
        ],
        "xai/grok-4.7": [
          `{ batch_requests: [{ batch_request: { responses: { input: "hi", search_parameters: {} } } }] }`,
          `{ batch_requests: [{ batch_request: { responses: ${other} } }] }`,
        ],
        "cloudflare-workers-ai/@cf/baai/bge-m3": [`{ requests: [${other}] }`],
      };
      await writeFile(
        join(test.directory, "other.jsonl"),
        '{"custom_id":"a","body":{"model":"openai/gpt-6.3-astra"}}',
      );
      const send = (model: string, body: string) =>
        test.run(
          `await tools.provider_call({ model: "${model}", endpoint: "batches", body: ${body} });`,
        );
      for (const [model, bodies] of Object.entries(batches))
        for (const body of bodies) {
          const smuggled = await send(model, body);
          expect(smuggled.isError).toBe(true);
          expect(smuggled.text).toContain(
            body.startsWith("{ model") ? "Leave model out" : `the user allowed ${model} alone`,
          );
        }
      for (const [body, said] of [
        [`{ input: { uri: "gs://mine/requests" }, requests: [{ body: {} }] }`, "Leave input out"],
        [`{ input_file_id: "f1", requests: [{ body: {} }] }`, "Leave input_file_id out"],
        [`{ requests: [] }`, "a list of requests"],
        [`{ requests: [{ custom_id: "a" }] }`, "body.requests[0] is not a request"],
        [`{ requests: [{ plugins: [], body: {} }] }`, "body.requests[0] is not a request"],
      ] as const)
        expect((await send("openrouter/anthropic/claude-opus-5.6:batch", body)).text).toContain(
          said,
        );
      const stored = `{ input_file_id: "f1", batch_requests: [{ batch_request: { responses: { input: "hi" } } }] }`;
      expect((await send("xai/grok-4.7", stored)).text).toContain("Leave input_file_id out");
      expect(
        (
          await test.run(
            `await tools.provider_batch_end({ provider: "xai", id: "b1", action: "delete" });`,
          )
        ).text,
      ).toContain("xai can't delete a batch");
      expect(test.sent).toEqual([]);
    } finally {
      await test.close();
    }
  });

  it("send nothing that buys a service beside the allowed model, wherever the body says it", async () => {
    const test = await providers(
      ["xai/*", "opencode/*", "openrouter/*", "cloudflare-workers-ai/*"],
      () => json({}),
      ["xai"],
    );
    const refused: Record<string, readonly (readonly [body: string, named: string])[]> = {
      "xai/grok-4.7": [
        [`{ input: "hi", web_search_options: {} }`, "web_search_options"],
        [`{ input: "hi", search_parameters: { mode: "on" } }`, "search_parameters"],
        [`{ input: "hi", tools: [{ type: "web_search" }] }`, "every tool but functions"],
        [
          `{ input: "hi", tools: [{ name: "web", google_search: {} }] }`,
          "every tool but functions",
        ],
        [`{ input: "hi", service_tier: "priority" }`, 'service_tier "priority"'],
        [`{ input: "hi", speed: "fast" }`, 'speed "fast"'],
        [`{ input: "hi", prompt: { id: "pmpt_1" } }`, "a stored prompt"],
        [`{ contents: [], serviceTier: "priority" }`, 'serviceTier "priority"'],
        [
          `{ messages: [{ role: "user", content: [{ type: "text", text: "q", file: { file_id: "f" } }] }] }`,
          "messages with a file",
        ],
        [`{ input: "hi", previous_response_id: "resp_1" }`, "previous_response_id"],
        [`{ input: "hi", a_field_added_later: true }`, "a_field_added_later"],
        // xAI searches an attached file, for a price.
        [
          `{ input: [{ role: "user", content: [{ type: "input_file", file_id: "f1" }] }] }`,
          'input of type "input_file"',
        ],
        [
          `{ input: [{ type: "additional_tools", tools: [{ type: "web_search" }] }] }`,
          'input of type "additional_tools"',
        ],
        [
          `{ messages: [{ role: "system", tools: [{ type: "web_search" }] }] }`,
          "every tool but functions",
        ],
        [
          `{ messages: [{ role: "user", content: [{ type: "tool_result", content: [{ type: "document" }] }] }] }`,
          'messages of type "document"',
        ],
      ],
      "openrouter/elevenlabs/eleven-v4": [
        [
          `{ input: "hi", provider: { options: { azure: { web_grounding: true } } } }`,
          "provider.options",
        ],
        [`{ input: "hi", separate_tracks: true }`, "separate_tracks"],
        [`{ content: [{ type: "document" }] }`, 'content of type "document"'],
        [`{ prompt: "hi", extra: { search: true } }`, "extra but prompt_expansion_mode"],
        [`{ input: "hi", provider: '{"options":{}}' }`, "provider as text"],
        [
          `{ input: "hi", provider: { only: ["openai/fast"] } }`,
          "a host's variant in provider.only",
        ],
      ],
      "opencode/gemini-nano-banana-3": [
        [
          `{ contents: [], tools: [{ functionDeclarations: [], googleSearch: {} }] }`,
          "every tool but functions",
        ],
        [`{ contents: [], cachedContent: "cachedContents/1" }`, "cachedContent"],
      ],
      "cloudflare-workers-ai/assemblyai/universal-3.5-pro": [
        [`{ input: { audio_url: "https://example.com/a.mp3", domain: "medical-v1" } }`, "domain"],
      ],
      "cloudflare-workers-ai/google/nano-banana-2": [
        [`{ input: { prompt: "a cat", google_search: true } }`, "google_search"],
        [`{ input: { prompt: "a cat", extra: { image_search: true } } }`, "extra.image_search"],
      ],
      "cloudflare-workers-ai/google/gemini-3.8-flash": [
        [`{ input: { messages: [], web_search_options: {} } }`, "web_search_options"],
        [
          `{ input: { messages: [] }, options: { extraHeaders: { a: "b" } } }`,
          "options but background, webhookUrl, webhookFormat",
        ],
      ],
    };
    try {
      for (const [model, bodies] of Object.entries(refused))
        for (const [body, named] of bodies) {
          const { text, isError } = await test.run(
            `await tools.provider_call({ model: "${model}", body: ${body} });`,
          );
          expect(isError, body).toBe(true);
          expect(text).toContain(`Leave ${named}`);
          expect(text).toContain(`the user allowed ${model} alone`);
        }
      const form = await test.run(
        `await tools.provider_call({ model: "opencode/gpt-transcribe", body: { "keyterms[]": ["a"] }, files: { file: "a.mp3" } });`,
      );
      expect(form.text).toContain("Leave keyterms[] out of body");
      const field = await test.run(
        `await tools.provider_call({ model: "cloudflare-workers-ai/google/nano-banana-2", body: { prompt: "a cat" }, files: { google_search: "a.json" } });`,
      );
      expect(field.text).toContain("Leave google_search out of body");
      // A file sent as the whole request isn't read, so it can't be one that asks for more.
      const request = join(test.directory, "request.json");
      await writeFile(request, JSON.stringify({ contents: [], tools: [{ google_search: {} }] }));
      for (const model of [
        "opencode/gemini-nano-banana-3",
        "cloudflare-workers-ai/@cf/baai/bge-m3",
      ]) {
        const raw = await test.run(
          `await tools.provider_call({ model: "${model}", upload: ${JSON.stringify(request)} });`,
        );
        expect(raw.text).toContain("upload sends an audio, image or video file alone");
      }
      expect(test.sent).toEqual([]);
    } finally {
      await test.close();
    }
  });

  it("send what belongs to the model's own run as the script wrote it", async () => {
    const test = await providers(
      ["xai/*", "opencode/*", "openrouter/*", "cloudflare-workers-ai/*"],
      () => json({}),
      ["xai"],
    );
    // Data that only looks like a service: a function's schema, a call's arguments, a reply's shape.
    const search = { type: "object", properties: { google_search: { type: "web_search" } } };
    const wanted: (readonly [model: string, body: object])[] = [
      [
        "xai/grok-4.7",
        {
          instructions: "Be brief.",
          input: [
            {
              role: "user",
              content: [
                { type: "input_text", text: "hi" },
                { type: "input_image", image_url: "https://example.com/a.png" },
              ],
            },
            { type: "reasoning", summary: [{ type: "summary_text", text: "hm" }] },
            { type: "function_call", call_id: "c1", name: "look", arguments: "{}" },
            { type: "function_call_output", call_id: "c1", output: "found" },
          ],
          tools: [{ type: "function", name: "look", parameters: search }],
          tool_choice: "auto",
          text: { format: { type: "json_schema", name: "reply", schema: search } },
          reasoning: { effort: "low" },
          max_output_tokens: 100,
          service_tier: "default",
          store: false,
        },
      ],
      [
        "opencode/claude-haiku-5-5",
        {
          max_tokens: 100,
          system: [{ type: "text", text: "Be brief.", cache_control: { type: "ephemeral" } }],
          messages: [
            { role: "user", content: "hi" },
            {
              role: "assistant",
              content: [
                {
                  type: "tool_use",
                  id: "t1",
                  name: "look",
                  input: { type: "web_search", tools: [1] },
                },
              ],
            },
            {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "t1",
                  content: [{ type: "text", text: "found" }],
                },
              ],
            },
          ],
          tools: [
            { name: "look", description: "Look", input_schema: search, input_examples: [{}] },
          ],
          thinking: { type: "enabled", budget_tokens: 50 },
        },
      ],
      [
        "opencode/gemini-nano-banana-3",
        {
          contents: [{ role: "user", parts: [{ text: "a cat" }] }],
          tools: [{ functionDeclarations: [{ name: "look", parameters: search }] }],
          generationConfig: { responseModalities: ["IMAGE"], imageConfig: { aspectRatio: "1:1" } },
        },
      ],
      [
        "openrouter/elevenlabs/eleven-v4",
        { input: "hi", voice: "Rachel", speed: 1.1, provider: { sort: "price" } },
      ],
      [
        "cloudflare-workers-ai/google/nano-banana-2",
        {
          input: { prompt: "a cat", aspect_ratio: "1:1", background: "auto", google_search: false },
        },
      ],
      [
        "cloudflare-workers-ai/google/gemini-3.8-flash",
        { input: { messages: [{ role: "user", content: "hi" }] } },
      ],
    ];
    wanted.push(
      [
        "opencode/gemini-nano-banana-3",
        {
          content: [
            { type: "text", text: "a cat" },
            {
              type: "image_url",
              image_url: { url: "https://example.com/a.png" },
              role: "first_frame",
            },
          ],
          resolution: "768P",
          duration: 5,
          ratio: "16:9",
          extra: { prompt_expansion_mode: "disabled" },
        },
      ],
      [
        "opencode/gemini-nano-banana-3",
        { input: { type: "text", text: "a cat" }, serviceTier: "flex" },
      ],
      [
        "opencode/gemini-nano-banana-3",
        { prompt: "a cat", area: "2K", disable_prompt_enhanced: true },
      ],
      [
        "opencode/gemini-nano-banana-3",
        {
          input: {
            type: "video",
            uri: "https://example.com/a.mp4",
            processing: { type: "static", fps: 1 },
          },
        },
      ],
      ["xai/grok-4.7", { prompt: "a cat", last_frame: { url: "https://example.com/b.png" } }],
      [
        "cloudflare-workers-ai/google/gemini-3.8-flash",
        {
          input: { messages: [{ role: "user", content: "hi" }] },
          options: {
            background: true,
            webhookUrl: "https://example.com/hook",
            webhookFormat: "raw",
          },
        },
      ],
    );
    wanted.push([
      "cloudflare-workers-ai/@cf/baai/bge-m3",
      { text: ["a"], guided_json: { summary: { type: "string" }, search_query: search } },
    ]);
    try {
      for (const [model, body] of wanted) {
        const { text, isError } = await test.run(
          `await tools.provider_call({ model: "${model}", body: ${JSON.stringify(body)} });`,
        );
        expect(isError, text).toBe(false);
        expect(JSON.parse(String(test.sent.at(-1)?.body))).toMatchObject(body);
      }
      expect(test.sent).toHaveLength(wanted.length);
      // What the account could turn on by itself is said to be off.
      const plugins = [{ id: "web", enabled: false }];
      for (const [tier, said] of [
        ["", "default"],
        [`, service_tier: "auto"`, "default"],
        [`, service_tier: "flex"`, "flex"],
      ]) {
        await test.run(
          `await tools.provider_call({ model: "openrouter/google/gemma-4-31b-it", body: { input: "hi"${tier} } });`,
        );
        expect(JSON.parse(String(test.sent.at(-1)?.body))).toEqual({
          model: "google/gemma-4-31b-it",
          input: "hi",
          service_tier: said,
          plugins,
        });
      }
      const sound = join(test.directory, "a.mp3");
      await writeFile(sound, "sound");
      await test.run(
        `await tools.provider_call({ model: "cloudflare-workers-ai/@cf/baai/bge-m3", upload: ${JSON.stringify(sound)} });`,
      );
      expect(String(test.sent.at(-1)?.body)).toBe("sound");
      expect(test.sent.at(-1)?.headers["content-type"]).toBe("audio/mpeg");
    } finally {
      await test.close();
    }
  });

  it("list the other providers when one login is broken", async () => {
    const test = await providers([], () => json({}));
    try {
      const xai = test.models.getProvider("xai");
      if (xai === undefined) throw new Error("no xai");
      const resolve = () => Promise.reject(new Error("refresh failed"));
      test.models.setProvider({ ...xai, auth: { apiKey: { name: "Broken", resolve } } });
      const { text } = await test.run(`
        const { models, errors } = await tools.provider_models({ kind: "embedding" });
        return [models.map((m) => m.model), errors];`);
      expect(text).toContain("opencode-go/text-embedding-3-small");
      expect(text).toMatch(/"xai":"[^"]+"/);
      expect(text).not.toContain('"xai":"needs a login');
    } finally {
      await test.close();
    }
  });

  it("say what the provider said, without the key it may repeat", async () => {
    const test = await providers(["opencode-go/*"], () => ({
      type: "application/json",
      status: 429,
      body: `{"error":"limit reached for ${KEY}"}`,
    }));
    try {
      const { text, isError } = await test.run(
        `await tools.provider_call({ model: "opencode-go/text-embedding-3-small", body: { input: "a" } });`,
      );
      expect(isError).toBe(true);
      expect(text).toContain("opencode.ai answered 429");
      expect(text).toContain("limit reached for [key]");
      expect(text).not.toContain(KEY);
      expect(test.sent).toHaveLength(1);
    } finally {
      await test.close();
    }
  });
});
