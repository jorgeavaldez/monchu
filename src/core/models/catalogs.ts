/**
 * What each provider serves beyond what pi-ai can call: its own live model list, whatever the kind of model, and the
 * endpoints that run each. pi-ai knows chat, image and classifier models; embeddings, reranking, speech, transcription
 * and video, and some providers' images, have plain HTTP endpoints the same login reaches. Lists are the provider's,
 * read when asked, so a model it adds is here without a release.
 */
import type { AuthResult } from "@earendil-works/pi-ai";

type ModelKind =
  | "chat"
  | "classifier"
  | "embedding"
  | "rerank"
  | "image"
  | "video"
  | "speech"
  | "transcription"
  | "music"
  | "realtime"
  | "other";

/** One way to run a model: a POST to `url`. The body names the model unless `model` says otherwise. */
type ModelEndpoint = {
  readonly name: string;
  readonly url: string;
  /** `url`: the address names it. `none`: the endpoint serves one model and takes no name. */
  readonly model?: "url" | "none";
};

export type ServedModel = {
  readonly id: string;
  readonly name: string;
  readonly kind: ModelKind;
  readonly input: readonly string[];
  readonly output: readonly string[];
  /** As the provider states it. */
  readonly price: unknown;
  /** Empty for a model with no endpoint a single request can use, such as realtime voice. */
  readonly endpoints: readonly ModelEndpoint[];
};

export type Catalog = {
  /** Where the request fields of its endpoints are documented. */
  readonly docs: string;
  /** Whether the list needs the login too. */
  readonly privateList?: boolean;
  /** The addresses the login may be sent to: every request goes under one of them. */
  bases(auth: AuthResult | undefined): string[];
  /** Headers beyond the bearer token, for a request of `conversation`. */
  headers?(auth: AuthResult, conversation: string): Record<string, string>;
  list(
    get: (url: string) => Promise<unknown>,
    auth: AuthResult | undefined,
  ): Promise<ServedModel[]>;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const texts = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

/** The records under `key` of a list reply; a reply of another shape is an error, not an empty provider. */
function records(reply: unknown, key: string): Record<string, unknown>[] {
  const list = isRecord(reply) ? reply[key] : undefined;
  if (!Array.isArray(list)) throw new Error("its model list has an unknown shape");
  return list.filter(isRecord);
}

const OPENCODE_KINDS: Readonly<Record<string, ModelKind>> = {
  chat: "chat",
  decision: "classifier",
  embedding: "embedding",
  rerank: "rerank",
  image: "image",
  video: "video",
  speech: "speech",
  transcription: "transcription",
  realtime: "realtime",
};

/** OpenCode names each model's APIs and their base addresses; the paths are its docs'. */
function opencodeEndpoints(id: string, api: string, base: string, path: string): ModelEndpoint[] {
  const at = (...paths: string[]) =>
    paths.map((each) => ({ name: each.slice(1), url: base + each }));
  const native = [
    {
      name: "generateContent",
      url: `${base}/models/${encodeURIComponent(id)}:generateContent`,
      model: "url" as const,
    },
  ];
  if (path !== "") return at(path);
  switch (api) {
    case "chat-completions":
      return at("/chat/completions");
    case "responses":
    case "messages":
    case "systemone":
    case "embeddings":
    case "interactions":
      return at(`/${api}`);
    case "generate-content":
      return native;
    case "transcriptions":
    case "speech":
      return at(`/audio/${api}`);
    case "images":
      if (base.includes("/google/")) return native;
      return base.includes("/openrouter/")
        ? at("/images")
        : at("/images/generations", "/images/edits");
    case "videos":
      if (/\/(openrouter|meta)\//.test(base)) return at("/videos");
      return base.includes("/xai/") ? at("/videos/generations") : [];
    default:
      return [];
  }
}

const openCode = (list: string, base: string, docs: string): Catalog => ({
  docs,
  bases: () => [base],
  // OpenCode asks each client for its name and one id per conversation.
  headers: (_auth, conversation) => ({
    "user-agent": "monchu",
    "x-opencode-session": `monchu-${conversation}`,
  }),
  list: async (get) =>
    records(await get(list), "data").map((model) => {
      const id = text(model.id);
      const modalities = isRecord(model.modalities) ? model.modalities : {};
      const apis = isRecord(model.api) ? Object.entries(model.api) : [];
      const endpoints = apis.flatMap(([api, entry]) =>
        isRecord(entry)
          ? opencodeEndpoints(id, api, text(entry.base_url), text(entry.path)).filter(({ url }) =>
              url.startsWith(`${base}/`),
            )
          : [],
      );
      return {
        id,
        name: text(model.name) || id,
        kind: OPENCODE_KINDS[text(model.type)] ?? "other",
        input: texts(modalities.input),
        output: texts(modalities.output),
        price: model.cost ?? null,
        endpoints: endpoints.filter(
          (endpoint, index) => endpoints.findIndex(({ name }) => name === endpoint.name) === index,
        ),
      };
    }),
});

/** The first of these a model outputs says what it is for. */
const OPENROUTER_KINDS: readonly [output: string, kind: ModelKind][] = [
  ["decisions", "classifier"],
  ["embeddings", "embedding"],
  ["rerank", "rerank"],
  ["speech", "speech"],
  ["transcription", "transcription"],
  ["video", "video"],
  ["image", "image"],
  ["audio", "music"],
  ["text", "chat"],
];

const OPENROUTER = "https://openrouter.ai/api/v1";
const OPENROUTER_ALPHA = "https://openrouter.ai/api/alpha";

const openRouter: Catalog = {
  docs: "https://openrouter.ai/docs/llms.txt",
  bases: () => [OPENROUTER, OPENROUTER_ALPHA],
  list: async (get) =>
    records(await get(`${OPENROUTER}/models?output_modalities=all`), "data").map((model) => {
      const id = text(model.id);
      const { input_modalities: input, output_modalities: output } = isRecord(model.architecture)
        ? model.architecture
        : {};
      const outputs = texts(output);
      return {
        id,
        name: text(model.name) || id,
        kind: OPENROUTER_KINDS.find(([each]) => outputs.includes(each))?.[1] ?? "other",
        input: texts(input),
        output: outputs,
        price: model.pricing ?? null,
        // A batch names its models inside an uploaded file, where nothing could check them; `completions` is legacy.
        endpoints: texts(model.endpoints).flatMap((path) => {
          const name = /^\/api\/(?:v1|alpha)\/(.+)$/.exec(path)?.[1];
          return name === undefined || name === "batches" || name === "completions"
            ? []
            : [{ name, url: `https://openrouter.ai${path}` }];
        }),
      };
    }),
};

const XAI = "https://api.x.ai/v1";

/** xAI's voice endpoints serve one model each, which its list may leave out. */
const XAI_VOICE: readonly ServedModel[] = [
  {
    id: "tts",
    name: "Grok text to speech",
    kind: "speech",
    input: ["text"],
    output: ["audio"],
    price: null,
    endpoints: [{ name: "tts", url: `${XAI}/tts`, model: "none" }],
  },
  {
    id: "grok-voice-transcribe-2.0",
    name: "Grok Voice Transcribe 2.0",
    kind: "transcription",
    input: ["audio"],
    output: ["text"],
    price: null,
    endpoints: [{ name: "stt", url: `${XAI}/stt` }],
  },
];

const xai: Catalog = {
  docs: "https://docs.x.ai/developers/models.md",
  privateList: true,
  bases: () => [XAI],
  list: async (get) => {
    const listed = records(await get(`${XAI}/models`), "data").map((model): ServedModel => {
      const id = text(model.id);
      const kind = id.includes("imagine-video")
        ? "video"
        : id.includes("imagine-image")
          ? "image"
          : "chat";
      const paths = {
        video: ["videos/generations", "videos/edits", "videos/extensions"],
        image: ["images/generations", "images/edits"],
        chat: ["responses", "chat/completions"],
      }[kind];
      return {
        id,
        name: id,
        kind,
        input: ["text", "image"],
        output: [kind === "chat" ? "text" : kind],
        // Its fields that say a price, whichever this kind of model has.
        price: Object.fromEntries(
          Object.entries(model).filter(([key]) => /price|pricing/.test(key)),
        ),
        endpoints: paths.map((name) => ({ name, url: `${XAI}/${name}` })),
      };
    });
    return [...listed, ...XAI_VOICE.filter((voice) => !listed.some(({ id }) => id === voice.id))];
  },
};

const CLOUDFLARE_KINDS: Readonly<Record<string, ModelKind>> = {
  "Text Generation": "chat",
  "Image-to-Text": "chat",
  "Text Embeddings": "embedding",
  "Multimodal Embeddings": "embedding",
  "Text-to-Image": "image",
  "Text-to-Speech": "speech",
  "Automatic Speech Recognition": "transcription",
  "Image-to-Image": "image",
  "Text-to-Video": "video",
  "Image-to-Video": "video",
  "video-to-video": "video",
  "Music Generation": "music",
  websocket: "realtime",
};

const cloudflareKind = (id: string, task: string): ModelKind => {
  if (/\/(clef|jev)(-|$)|-decisions?(-|$)/.test(id)) return "classifier";
  return id.includes("reranker") ? "rerank" : (CLOUDFLARE_KINDS[task] ?? "other");
};

const cloudflareBase = (auth: AuthResult | undefined) =>
  `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(auth?.env?.CLOUDFLARE_ACCOUNT_ID ?? "")}/ai`;

const cloudflare: Catalog = {
  docs: "https://developers.cloudflare.com/ai-gateway/usage/rest-api/index.md; a model's fields: https://developers.cloudflare.com/workers-ai/models/<name>/index.md for @cf ones, else https://developers.cloudflare.com/ai/models/<id>/index.md",
  privateList: true,
  bases: (auth) => [cloudflareBase(auth)],
  /** Two lists: the models Cloudflare hosts, each with its own address, and other makers' it sells, all at `run`. */
  list: async (get, auth) => {
    const base = cloudflareBase(auth);
    const pages = async (path: string) => {
      const all: Record<string, unknown>[] = [];
      for (let page = 1; page <= 50; page++) {
        const found = records(await get(`${base}/${path}?per_page=100&page=${page}`), "result");
        all.push(...found);
        if (found.length < 100) break;
      }
      return all;
    };
    const [hosted, sold] = await Promise.all([pages("models/search"), pages("models")]);
    return [
      ...hosted.map((model): ServedModel => {
        const id = text(model.name);
        const task = isRecord(model.task) ? text(model.task.name) : "";
        const properties = Array.isArray(model.properties) ? model.properties.filter(isRecord) : [];
        return {
          id,
          name: id.slice(id.lastIndexOf("/") + 1),
          kind: cloudflareKind(id, task),
          input: [],
          output: task === "" ? [] : [task],
          price: properties.find((each) => each.property_id === "price")?.value ?? null,
          endpoints: [{ name: "run", url: `${base}/run/${id}`, model: "url" }],
        };
      }),
      ...sold.flatMap((model): ServedModel[] => {
        const id = text(model.model_id);
        const task = text(model.task);
        const kind = cloudflareKind(id, task);
        if (id === "" || id.startsWith("@cf/")) return [];
        return [
          {
            id,
            name: text(model.name) || id,
            kind,
            input: [],
            output: task === "" ? [] : [task],
            price: model.pricing ?? null,
            endpoints: kind === "realtime" ? [] : [{ name: "run", url: `${base}/run` }],
          },
        ];
      }),
    ];
  },
};

const CODEX = "https://chatgpt.com/backend-api/codex";

/** The ChatGPT account a Codex token is for, from its claims. */
function chatgptAccount(token: string | undefined): string {
  const claims: unknown = JSON.parse(
    Buffer.from(token?.split(".")[1] ?? "", "base64url").toString() || "{}",
  );
  const auth = isRecord(claims) ? claims["https://api.openai.com/auth"] : undefined;
  const id = isRecord(auth) ? text(auth.chatgpt_account_id) : "";
  if (id === "") throw new Error("The Codex login names no ChatGPT account: run /login again");
  return id;
}

/** What a ChatGPT plan has beside chat: the image model the Codex CLI makes images with, on the CLI's endpoints. */
const codex: Catalog = {
  docs: "https://developers.openai.com/api/docs/guides/image-generation.md",
  bases: () => [CODEX],
  headers: (auth) => ({
    "chatgpt-account-id": chatgptAccount(auth.auth.apiKey),
    originator: "pi",
  }),
  list: async () => [
    {
      id: "gpt-image-2",
      name: "GPT Image 2",
      kind: "image",
      input: ["text", "image"],
      output: ["image"],
      price: null,
      endpoints: ["images/generations", "images/edits"].map((name) => ({
        name,
        url: `${CODEX}/${name}`,
      })),
    },
  ],
};

/** By provider id. Claude Code has none: Anthropic serves chat models only. */
export const CATALOGS: Readonly<Record<string, Catalog>> = {
  "opencode-go": openCode(
    "https://opencode.ai/zen/go/v1/models",
    "https://opencode.ai/inference/go",
    "https://opencode.ai/v2/docs/console/go/",
  ),
  opencode: openCode(
    "https://opencode.ai/zen/v1/models",
    "https://opencode.ai/inference",
    "https://opencode.ai/v2/docs/console/models/",
  ),
  openrouter: openRouter,
  xai,
  "cloudflare-workers-ai": cloudflare,
  "openai-codex": codex,
};
