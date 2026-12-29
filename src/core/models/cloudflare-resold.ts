import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";

/**
 * Other makers' tool-capable chat models Cloudflare resells and Pi's Cloudflare catalogs leave out, from Cloudflare's
 * own list (limits it leaves out are the maker's), December 2026. Prices are its own, in dollars per million tokens. Left
 * out: Grok 4.20 Multi-agent, which takes no tools of the caller's, and the DeepSeek and GLM 5.3 models Cloudflare also
 * hosts itself.
 */
type Row = readonly [
  id: string,
  name: string,
  contextWindow: number,
  maxTokens: number,
  /** The efforts it takes, `off` when it can stop thinking; `budget` for a thinking budget; none when it takes neither. */
  levels: string,
  input: "text" | "image",
  /** Input, output, cache read, cache write. */
  cost: Cost,
  /** What a request past that many input tokens costs. */
  tier?: readonly [above: number, cost: Cost],
];
type Cost = readonly [input: number, output: number, cacheRead: number, cacheWrite: number];

const LEVELS: readonly ModelThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

const costs = ([input, output, cacheRead, cacheWrite]: Cost) => ({
  input,
  output,
  cacheRead,
  cacheWrite,
});

function models<TApi extends Api>(
  provider: string,
  api: TApi,
  baseUrl: string,
  rows: readonly Row[],
  compat?: Model<TApi>["compat"],
): Model<TApi>[] {
  return rows.map(([id, name, contextWindow, maxTokens, levels, input, cost, tier]) => {
    const taken = levels.split(" ");
    return {
      type: "chat",
      id,
      name,
      api,
      provider,
      baseUrl,
      reasoning: levels !== "",
      ...(levels === "" || levels === "budget"
        ? {}
        : {
            thinkingLevelMap: Object.fromEntries(
              LEVELS.map((level) => [
                level,
                taken.includes(level) ? (level === "off" ? "none" : level) : null,
              ]),
            ),
          }),
      input: input === "image" ? ["text", "image"] : ["text"],
      cost: {
        ...costs(cost),
        ...(tier === undefined
          ? {}
          : { tiers: [{ inputTokensAbove: tier[0], ...costs(tier[1]) }] }),
      },
      contextWindow,
      maxTokens,
      ...(compat === undefined ? {} : { compat }),
    };
  });
}

const REST = "https://api.cloudflare.com/client/v4/accounts/{CLOUDFLARE_ACCOUNT_ID}/ai/v1";
const GATEWAY =
  "https://gateway.ai.cloudflare.com/v1/{CLOUDFLARE_ACCOUNT_ID}/{CLOUDFLARE_GATEWAY_ID}";

/** Only what Cloudflare's schemas for these models name. */
const COMPLETIONS = {
  supportsStore: false,
  supportsDeveloperRole: false,
  supportsReasoningEffort: true,
  supportsStrictMode: false,
  supportsLongCacheRetention: false,
  requiresNonNullAssistantContent: true,
};

/** Run with the Workers AI login, on Cloudflare's REST API. */
export const RESOLD_MODELS: readonly Model<Api>[] = [
  ...models(
    "cloudflare-workers-ai",
    "openai-completions",
    REST,
    [
      [
        "xai/grok-4.7",
        "Grok 4.7",
        500_000,
        500_000,
        "low medium high xhigh",
        "image",
        [2, 6, 0.5, 0],
        [200_000, [4, 12, 1, 0]],
      ],
      [
        "xai/grok-4.6",
        "Grok 4.6",
        500_000,
        500_000,
        "low medium high",
        "image",
        [2, 6, 0.5, 0],
        [200_000, [4, 12, 1, 0]],
      ],
      [
        "xai/grok-4.5",
        "Grok 4.5",
        500_000,
        500_000,
        "low medium high",
        "image",
        [2, 6, 0.3, 0],
        [200_000, [4, 12, 0.6, 0]],
      ],
      [
        "xai/grok-4.3",
        "Grok 4.3",
        1_000_000,
        30_000,
        "off low medium high",
        "image",
        [1.25, 2.5, 0.2, 0],
        [200_000, [2.5, 5, 0.4, 0]],
      ],
      [
        "xai/grok-4.20-0309-reasoning",
        "Grok 4.20",
        1_000_000,
        30_000,
        "",
        "image",
        [1.25, 2.5, 0.2, 0],
        [200_000, [2.5, 5, 0.4, 0]],
      ],
      [
        "xai/grok-4.20-0309-non-reasoning",
        "Grok 4.20 (Non-Reasoning)",
        1_000_000,
        30_000,
        "",
        "image",
        [1.25, 2.5, 0.2, 0],
        [200_000, [2.5, 5, 0.4, 0]],
      ],
      [
        "minimax/m4",
        "MiniMax M4",
        1_000_000,
        262_144,
        "low medium high xhigh max",
        "image",
        [0.8, 3.1, 0.05, 0.8],
      ],
      [
        "minimax/m3.1-flash",
        "MiniMax M3.1 Flash",
        1_000_000,
        131_072,
        "low medium high xhigh max",
        "image",
        [0.15, 0.6, 0.015, 0.15],
      ],
      [
        "minimax/m3",
        "MiniMax M3",
        1_000_000,
        524_288,
        "",
        "image",
        [0.3, 1.2, 0.06, 0],
        [512_000, [0.6, 2.4, 0.12, 0]],
      ],
      ["minimax/m2.7", "MiniMax M2.7", 128_000, 131_072, "", "text", [0.3, 1.2, 0.06, 0.375]],
      [
        "fireworks/ember-1",
        "Ember-1",
        1_040_000,
        131_072,
        "off low medium high max",
        "image",
        [3, 15, 0.3, 0],
      ],
      [
        "z-ai/glm-5.3-flash",
        "GLM-5.3 Flash",
        1_000_000,
        131_072,
        "low high max",
        "image",
        [1, 4, 0.1, 0],
      ],
      [
        "reflection-ai/beam-1.0-501b-a23b",
        "Beam 1.0 501B",
        262_144,
        131_072,
        "low medium high xhigh max",
        "text",
        [0.3, 1, 0.04, 0],
      ],
      [
        "particle/particle-1",
        "Particle-1",
        1_048_576,
        131_072,
        "off minimal low medium high xhigh max",
        "image",
        [0.25, 1, 0.03, 0],
      ],
      [
        "meta/muse-spark-open",
        "Muse Spark Open",
        1_000_000,
        262_144,
        "low medium high xhigh",
        "image",
        [1.25, 4.25, 0.15, 0],
      ],
      [
        "alibaba/qwen3.8-max",
        "Qwen3.8 Max",
        1_000_000,
        131_072,
        "low medium xhigh",
        "image",
        [2, 6, 0.25, 2.5],
      ],
      [
        "alibaba/qwen3.7-max",
        "Qwen3.7 Max",
        1_000_000,
        131_072,
        "",
        "text",
        [2.5, 7.5, 0.5, 3.125],
      ],
      [
        "alibaba/qwen3.7-plus",
        "Qwen3.7 Plus",
        1_000_000,
        65_536,
        "",
        "image",
        [0.4, 1.6, 0.08, 0.5],
        [256_000, [1.2, 4.8, 0.24, 1.5]],
      ],
      ["alibaba/qwen3.5-397b-a17b", "Qwen3.5 397B", 262_144, 65_536, "", "image", [0.6, 3.6, 0, 0]],
      ["alibaba/qwen3-max", "Qwen3 Max", 262_144, 32_768, "", "text", [1.2, 6, 0, 0]],
    ],
    COMPLETIONS,
  ),
  // These want their own thinking back with every turn.
  ...models(
    "cloudflare-workers-ai",
    "openai-completions",
    REST,
    [
      [
        "moonshotai/kimi-k3.1-pro",
        "Kimi K3.1 Pro",
        1_048_576,
        1_048_576,
        "low high max",
        "image",
        [2, 10, 0.2, 2],
      ],
      [
        "moonshotai/kimi-k3.1-pro-highspeed",
        "Kimi K3.1 Pro Highspeed",
        1_048_576,
        1_048_576,
        "low high max",
        "image",
        [4, 20, 0.2, 4],
      ],
      [
        "moonshotai/kimi-k3",
        "Kimi K3",
        1_048_576,
        1_048_576,
        "low high max",
        "image",
        [3, 15, 0.3, 3],
      ],
      ["xiaomi/mimo-v2.6-pro", "MiMo-V2.6-Pro", 1_048_576, 131_072, "", "image", [4, 8, 0.036, 0]],
    ],
    { ...COMPLETIONS, requiresReasoningContentOnAssistantMessages: true },
  ),
  ...models(
    "cloudflare-workers-ai",
    "openai-responses",
    REST,
    [
      [
        "meta/muse-wonder-1.0",
        "Muse Wonder",
        1_048_576,
        131_072,
        "minimal low medium high xhigh max",
        "image",
        [4, 20, 0.2, 0],
      ],
      [
        "meta/muse-spark-1.3",
        "Muse Spark 1.3",
        1_048_576,
        131_072,
        "minimal low medium high xhigh max",
        "image",
        [1.25, 4.25, 0.15, 0],
      ],
      [
        "meta/muse-spark-1.2",
        "Muse Spark 1.2",
        1_048_576,
        131_072,
        "minimal low medium high xhigh",
        "image",
        [1.25, 4.25, 0.15, 0],
      ],
      [
        "meta/muse-spark-1.1",
        "Muse Spark 1.1",
        1_048_576,
        131_072,
        "minimal low medium high xhigh",
        "image",
        [1.25, 4.25, 0.15, 0],
      ],
      [
        "meta/muse-ember-1.1",
        "Muse Ember 1.1",
        1_048_576,
        524_288,
        "minimal low medium high xhigh max",
        "image",
        [0.07, 0.35, 0.002, 0],
      ],
      [
        "meta/muse-ember-1.0",
        "Muse Ember",
        1_048_576,
        524_288,
        "minimal low medium high xhigh max",
        "image",
        [0.1, 0.5, 0.004, 0],
        [200_000, [0.3, 1.5, 0.012, 0]],
      ],
    ],
    { supportsLongCacheRetention: false },
  ),
  ...models(
    "cloudflare-workers-ai",
    "anthropic-messages",
    REST.replace(/\/v1$/, ""),
    [
      [
        "thinkingmachines/inkling-256k",
        "Inkling 256K",
        262_144,
        32_768,
        "",
        "text",
        [3.74, 9.36, 0.748, 3.74],
      ],
      [
        "thinkingmachines/inkling",
        "Inkling",
        64_000,
        32_768,
        "",
        "text",
        [1.87, 4.68, 0.374, 1.87],
      ],
    ],
    { supportsLongCacheRetention: false },
  ),
];

const GEMINI = "low medium high";

/** Run with the AI Gateway login, each in its maker's own format, as Pi's Claude and GPT models there are. */
export const GATEWAY_MODELS: readonly Model<Api>[] = [
  // Not on the REST API: its chat format loses the thought signatures Gemini 3 and later want back between tool calls.
  ...models(
    "cloudflare-ai-gateway",
    "google-generative-ai",
    `${GATEWAY}/google-ai-studio/v1beta`,
    [
      ["gemini-4-argon", "Gemini 4 Argon", 1_048_576, 65_536, GEMINI, "image", [4, 20, 0.2, 0]],
      ["gemini-4-carbon", "Gemini 4 Carbon", 1_048_576, 65_536, GEMINI, "image", [4, 20, 0.2, 0]],
      [
        "gemini-4-neon",
        "Gemini 4 Neon",
        1_048_576,
        65_536,
        `${GEMINI} xhigh`,
        "image",
        [3, 15, 0.15, 0],
      ],
      [
        "gemini-4-hydrogen",
        "Gemini 4 Hydrogen",
        1_048_576,
        65_536,
        `${GEMINI} xhigh`,
        "image",
        [1.5, 7.5, 0.075, 0],
      ],
      [
        "gemini-helium",
        "Gemini Helium",
        1_048_576,
        65_536,
        `minimal ${GEMINI} xhigh`,
        "image",
        [1.5, 7.5, 0.075, 0],
      ],
      [
        "gemini-3.8-flash",
        "Gemini 3.8 Flash",
        1_048_576,
        65_536,
        GEMINI,
        "image",
        [0.75, 3.75, 0.075, 0],
      ],
      [
        "gemini-3.7-flash",
        "Gemini 3.7 Flash",
        1_048_576,
        65_536,
        GEMINI,
        "image",
        [0.75, 3.75, 0.075, 0],
      ],
      [
        "gemini-3.6-flash",
        "Gemini 3.6 Flash",
        1_048_576,
        65_536,
        `minimal ${GEMINI}`,
        "image",
        [0.75, 3.75, 0.075, 0],
      ],
      [
        "gemini-3.5-flash",
        "Gemini 3.5 Flash",
        1_048_576,
        65_536,
        `minimal ${GEMINI}`,
        "image",
        [1.5, 9, 0.15, 0],
      ],
      [
        "gemini-3.5-flash-lite",
        "Gemini 3.5 Flash-Lite",
        1_048_576,
        65_536,
        `minimal ${GEMINI}`,
        "image",
        [0.3, 2.5, 0.03, 0],
      ],
      [
        "gemini-3.1-pro-preview",
        "Gemini 3.1 Pro",
        1_048_576,
        65_536,
        GEMINI,
        "image",
        [2, 12, 0.2, 0],
        [200_000, [4, 18, 0.4, 0]],
      ],
      [
        "gemini-3.1-flash-lite",
        "Gemini 3.1 Flash-Lite",
        1_048_576,
        65_536,
        `minimal ${GEMINI}`,
        "image",
        [0.25, 1.5, 0.03, 0],
      ],
      [
        "gemini-3-flash-preview",
        "Gemini 3 Flash",
        1_048_576,
        65_536,
        `minimal ${GEMINI}`,
        "image",
        [0.5, 3, 0.05, 0],
      ],
    ],
    { thinkingConfig: "level", requiresToolCallId: true, supportsStrictMode: true },
  ),
  ...models(
    "cloudflare-ai-gateway",
    "google-generative-ai",
    `${GATEWAY}/google-ai-studio/v1beta`,
    [
      [
        "gemini-2.5-pro",
        "Gemini 2.5 Pro",
        1_048_576,
        65_536,
        "budget",
        "image",
        [1.25, 10, 0.125, 0],
      ],
      [
        "gemini-2.5-flash",
        "Gemini 2.5 Flash",
        1_048_576,
        65_536,
        "budget",
        "image",
        [0.3, 2.5, 0.03, 0],
      ],
      [
        "gemini-2.5-flash-lite",
        "Gemini 2.5 Flash-Lite",
        1_048_576,
        65_536,
        "budget",
        "image",
        [0.1, 0.4, 0.01, 0],
      ],
    ],
    { thinkingConfig: "budget", requiresToolCallId: false, supportsStrictMode: false },
  ),
  ...models(
    "cloudflare-ai-gateway",
    "openai-responses",
    `${GATEWAY}/openai`,
    [
      ["gpt-4.1-nano", "GPT-4.1 nano", 1_047_576, 32_768, "", "image", [0.1, 0.4, 0.03, 0]],
      ["o4-mini", "o4-mini", 200_000, 100_000, "low medium high", "image", [1.1, 4.4, 0.275, 0]],
      ["o3-mini", "o3-mini", 200_000, 100_000, "low medium high", "text", [1.1, 4.4, 0.55, 0]],
    ],
    { supportsStrictMode: true },
  ),
  ...models(
    "cloudflare-ai-gateway",
    "anthropic-messages",
    `${GATEWAY}/anthropic`,
    [
      [
        "claude-sonnet-4-5",
        "Claude Sonnet 4.5",
        200_000,
        64_000,
        "budget",
        "image",
        [3, 15, 0.3, 3.75],
      ],
    ],
    { sendSessionAffinityHeaders: true },
  ),
];
