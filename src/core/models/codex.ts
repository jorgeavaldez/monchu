import type { AnyModel, Provider } from "@earendil-works/pi-ai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";

/**
 * A model's window ends where its long-context price starts (272k for GPT-6), however much more Codex takes: past it a
 * request costs double. Every limit follows the window, so Durable compacts a long run before it gets there too.
 */
function withinBasePrice<T extends AnyModel>(model: T): T {
  if (!("contextWindow" in model) || !("tiers" in model.cost)) return model;
  const starts = (model.cost.tiers ?? []).map((tier) => tier.inputTokensAbove);
  return { ...model, contextWindow: Math.min(model.contextWindow, ...starts) };
}

/** Still in pi-ai's catalog, but retired from Codex's ChatGPT login in December 2026: requests to them fail. */
const retired = new Set(["gpt-5.6-sol", "gpt-5.6-terra"]);

function catalog<T extends AnyModel>(models: readonly T[]): T[] {
  return models.filter((model) => !retired.has(model.id)).map(withinBasePrice);
}

/** Monchu always uses device-code OAuth, including when tests supply a faux Codex provider. */
export function createCodexProvider(provider: Provider = openaiCodexProvider()): Provider {
  const oauth = provider.auth.oauth;
  if (oauth === undefined) throw new Error("Codex requires OAuth");
  return {
    ...provider,
    getModels: () => catalog(provider.getModels()),
    getAllModels: () => catalog(provider.getAllModels?.() ?? provider.getModels()),
    auth: {
      ...provider.auth,
      oauth: {
        ...oauth,
        login: (interaction, options) =>
          oauth.login(
            {
              ...interaction,
              prompt: (prompt) =>
                prompt.type === "select" &&
                prompt.options.some((option) => option.id === "device_code")
                  ? Promise.resolve("device_code")
                  : interaction.prompt(prompt),
            },
            options,
          ),
      },
    },
  };
}
