import type {
  Api,
  Model,
  Provider,
  ProviderStreams,
  SimpleStreamOptions,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { cloudflareAIGatewayProvider } from "@earendil-works/pi-ai/providers/cloudflare-ai-gateway";
import { cloudflareWorkersAIProvider } from "@earendil-works/pi-ai/providers/cloudflare-workers-ai";
import { cloudflareStreams } from "@earendil-works/pi-ai/providers/cloudflare-stream";
import { withModels } from "./api-key.ts";
import { GATEWAY_MODELS, RESOLD_MODELS } from "./cloudflare-resold.ts";
import { withLiveCatalog } from "./live.ts";

/** From Cloudflare's own model list, December 2026, which gives neither an output limit nor a price. */
const HOSTED_MODELS = [
  {
    id: "@cf/swiss-ai/apertus-v1.5-8b",
    name: "Apertus v1.5 8B",
    input: ["text" as const, "image" as const],
    contextWindow: 262_144,
  },
  {
    id: "@cf/utter-project/eurollm-9b-it",
    name: "EuroLLM 9B",
    input: ["text" as const],
    contextWindow: 32_000,
  },
].map((model): Model<"openai-completions"> => ({
  ...model,
  type: "chat",
  api: "openai-completions",
  provider: "cloudflare-workers-ai",
  baseUrl: "https://api.cloudflare.com/client/v4/accounts/{CLOUDFLARE_ACCOUNT_ID}/ai/v1",
  reasoning: false,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  maxTokens: 8192,
  compat: {
    supportsStore: false,
    supportsStrictMode: true,
    supportsLongCacheRetention: false,
    sendSessionAffinityHeaders: true,
  },
}));

type Request = readonly [
  model: Model<Api>,
  context: TranscriptContext,
  options: SimpleStreamOptions | undefined,
];

/** `streams` for Cloudflare's addresses, sending what `change` makes of each request. */
function streams(
  run: ProviderStreams,
  change: (...request: Request) => Request = (...request) => request,
): ProviderStreams {
  const at = cloudflareStreams(run);
  return {
    stream: (...[model, context, options]) => at.stream(...change(model, context, options)),
    streamSimple: (...[model, context, options]) =>
      at.streamSimple(...change(model, context, options)),
  };
}

/** `provider`, with the APIs of `more` run by those streams instead of its own. */
function alsoRunning(
  provider: Provider,
  more: Readonly<Partial<Record<Api, ProviderStreams>>>,
): Provider {
  return {
    ...provider,
    stream: (model, context, options) =>
      (more[model.api] ?? provider).stream(model, context, options),
    streamSimple: (model, context, options) =>
      (more[model.api] ?? provider).streamSimple(model, context, options),
  };
}

/** Cloudflare's schema for Grok refuses a message with its thinking in it. */
const withoutThinking = (context: TranscriptContext): TranscriptContext => ({
  ...context,
  messages: context.messages.map((message) =>
    message.role === "assistant"
      ? { ...message, content: message.content.filter((block) => block.type !== "thinking") }
      : message,
  ),
});

/**
 * The models Cloudflare hosts, and other makers' it resells for credits bought in advance, with an API key and account
 * ID from /login or the environment.
 */
export const cloudflare = () =>
  withModels(
    alsoRunning(withLiveCatalog(cloudflareWorkersAIProvider()), {
      "openai-completions": streams(openAICompletionsApi(), (model, context, options) => [
        model,
        model.id.startsWith("xai/") ? withoutThinking(context) : context,
        options,
      ]),
      "openai-responses": streams(openAIResponsesApi()),
      // Pi sends an Anthropic key as `x-api-key`; Cloudflare's API takes a bearer token.
      "anthropic-messages": streams(anthropicMessagesApi(), (model, context, options) => {
        const { apiKey, ...rest } = options ?? {};
        return [
          model,
          context,
          { ...rest, headers: { ...rest.headers, authorization: `Bearer ${apiKey ?? ""}` } },
        ];
      }),
    }),
    [...HOSTED_MODELS, ...RESOLD_MODELS],
  );

const GATEWAY_AUTH = "cf-aig-authorization";

/** Claude, GPT and Gemini models resold through a gateway of the user's own, whose ID its login also asks for. */
export const cloudflareGateway = () =>
  withModels(
    alsoRunning(withLiveCatalog(cloudflareAIGatewayProvider()), {
      // Pi's Gemini client wants a key: Cloudflare takes its own token there, beside the gateway's header.
      "google-generative-ai": streams(googleGenerativeAIApi(), (model, context, options) => [
        model,
        context,
        { ...options, apiKey: options?.headers?.[GATEWAY_AUTH]?.replace(/^Bearer /, "") ?? "" },
      ]),
    }),
    GATEWAY_MODELS,
  );
