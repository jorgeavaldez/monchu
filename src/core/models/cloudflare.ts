import type { Model } from "@earendil-works/pi-ai";
import { cloudflareAIGatewayProvider } from "@earendil-works/pi-ai/providers/cloudflare-ai-gateway";
import { cloudflareWorkersAIProvider } from "@earendil-works/pi-ai/providers/cloudflare-workers-ai";
import { withModels } from "./api-key.ts";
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

/** The models Cloudflare hosts, with an API key and account ID from /login or the environment. */
export const cloudflare = () =>
  withModels(withLiveCatalog(cloudflareWorkersAIProvider()), HOSTED_MODELS);

/** Other makers' models Cloudflare resells, billed to its credits; its login also asks for a gateway's ID. */
export const cloudflareGateway = () => withLiveCatalog(cloudflareAIGatewayProvider());
