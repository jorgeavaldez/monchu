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

/** Monchu always uses device-code OAuth, including when tests supply a faux Codex provider. */
export function createCodexProvider(provider: Provider = openaiCodexProvider()): Provider {
  const oauth = provider.auth.oauth;
  if (oauth === undefined) throw new Error("Codex requires OAuth");
  return {
    ...provider,
    getModels: () => provider.getModels().map(withinBasePrice),
    getAllModels: () => (provider.getAllModels?.() ?? provider.getModels()).map(withinBasePrice),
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
