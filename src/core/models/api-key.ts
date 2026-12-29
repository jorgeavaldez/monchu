import { hasApi, type Api, type AnyModel, type Model, type Provider } from "@earendil-works/pi-ai";
import { opencodeProvider } from "@earendil-works/pi-ai/providers/opencode";
import { opencodeGoProvider } from "@earendil-works/pi-ai/providers/opencode-go";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import { xaiProvider } from "@earendil-works/pi-ai/providers/xai";
import { withLiveCatalog } from "./live.ts";

/**
 * OpenCode's gateway takes no tools added mid-conversation, whatever the model behind it supports: a Kimi-style
 * `{ role: "system", tools }` message anywhere but last fails the request with "Invalid request parameters", and a
 * tool declared there is never called. Its models declare every tool up front instead.
 */
function toolsUpFront<T extends AnyModel>(model: T): T {
  if (!hasApi(model, "openai-completions") || model.compat?.supportsMidConvoToolAdditions !== true)
    return model;
  return { ...model, compat: { ...model.compat, supportsMidConvoToolAdditions: false } };
}

function withToolsUpFront<TApi extends Api>(provider: Provider<TApi>): Provider<TApi> {
  return {
    ...provider,
    getModels: () => provider.getModels().map(toolsUpFront),
    getAllModels: () => (provider.getAllModels?.() ?? provider.getModels()).map(toolsUpFront),
  };
}

/** `provider` with the chat models it serves and Pi leaves out of its catalog; Pi's own entry wins once it has one. */
export function withModels(provider: Provider, extra: readonly Model<Api>[]): Provider {
  const add = <T extends AnyModel>(models: readonly T[]) => {
    const known = new Set(models.filter((model) => model.type === "chat").map((model) => model.id));
    return [...models, ...extra.filter((model) => !known.has(model.id))];
  };
  return {
    ...provider,
    getModels: () => add(provider.getModels()),
    getAllModels: () => add(provider.getAllModels?.() ?? provider.getModels()),
  };
}

/**
 * OpenRouter lists each model's batch price as a `:batch` model, which only its batch endpoint serves: a chat or image
 * request to one fails. Scripts batch them with `provider_call`.
 */
function withoutBatch(provider: Provider): Provider {
  const direct = (model: AnyModel) => !model.id.endsWith(":batch");
  return {
    ...provider,
    getModels: () => provider.getModels().filter(direct),
    getAllModels: () => (provider.getAllModels?.() ?? provider.getModels()).filter(direct),
  };
}

/** From OpenCode's own model list, December 2026. */
const ZEN_MODELS: readonly Model<"openai-responses">[] = [
  {
    type: "chat",
    id: "gpt-5.3-codex-spark",
    name: "GPT-5.3 Codex Spark",
    api: "openai-responses",
    provider: "opencode",
    baseUrl: "https://opencode.ai/inference/openai/v1",
    reasoning: true,
    thinkingLevelMap: {
      off: null,
      minimal: null,
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: null,
    },
    input: ["text"],
    cost: { input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 128_000,
    compat: { sessionAffinityFormat: "openai-nosession", supportsOpenAIGrammarTools: true },
  },
];

/**
 * From xAI's model pages, December 2026. Neither takes a reasoning effort. Grok 4.20 Multi-agent stays out: xAI gives it
 * no tools of the caller's, so it can't be a front or a worker.
 */
const XAI_MODELS = [
  { id: "grok-4.20-0309-reasoning", name: "Grok 4.20" },
  { id: "grok-4.20-0309-non-reasoning", name: "Grok 4.20 (Non-Reasoning)" },
].map(({ id, name }): Model<"openai-responses"> => ({
  type: "chat",
  id,
  name,
  api: "openai-responses",
  provider: "xai",
  baseUrl: "https://api.x.ai/v1",
  reasoning: false,
  input: ["text", "image"],
  cost: {
    input: 1.25,
    output: 2.5,
    cacheRead: 0.2,
    cacheWrite: 0,
    tiers: [{ inputTokensAbove: 200_000, input: 2.5, output: 5, cacheRead: 0.4, cacheWrite: 0 }],
  },
  contextWindow: 1_000_000,
  maxTokens: 30_000,
  compat: { supportsLongCacheRetention: false },
}));

/**
 * pi-ai's API-key providers: its catalogs, a stored key from /login, else the environment (`OPENCODE_API_KEY`
 * for both OpenCode plans, `OPENROUTER_API_KEY`, `XAI_API_KEY`). xAI also signs in with a Grok or X subscription. Each
 * comes with every model it serves that Monchu can run, whatever its type.
 */
export const openCodeGo = () => withToolsUpFront(withLiveCatalog(opencodeGoProvider()));
export const openCodeZen = () =>
  withToolsUpFront(withModels(withLiveCatalog(opencodeProvider()), ZEN_MODELS));
export const openRouter = () => withoutBatch(withLiveCatalog(openrouterProvider()));
export const xai = () => withModels(withLiveCatalog(xaiProvider()), XAI_MODELS);
