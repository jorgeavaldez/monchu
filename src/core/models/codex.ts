import type { AnyModel, Provider } from "@earendil-works/pi-ai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { withLiveCatalog } from "./live.ts";
import { modelWindow, resolveSettings, type Settings, type WindowModel } from "../config.ts";

/**
 * The largest window Codex serves each model: `max_context_window` in its model list, whose `context_window` is the
 * default pi-ai's catalog carries. As in the Codex CLI, a model runs on its default until the user asks for more.
 */
const MAX_WINDOWS: Readonly<Record<string, number>> = {
  "gpt-5.6-luna": 872_000,
  "gpt-6-astra": 872_000,
  "gpt-6-luna": 872_000,
  "gpt-6-sol": 872_000,
  "gpt-6.1-sol": 872_000,
  "gpt-6.1-terra": 872_000,
  "gpt-6.2-astra": 872_000,
  "gpt-6.2-sol": 872_000,
  "gpt-6.3-astra": 872_000,
};

/** The largest window `model` supports, on Codex or elsewhere; its own where no larger one is known. */
export function maxWindow(model: WindowModel): number {
  const max = model.provider === "openai-codex" ? MAX_WINDOWS[model.id] : undefined;
  return Math.max(max ?? 0, model.contextWindow);
}

/** Still in pi-ai's catalog, but retired from Codex's ChatGPT login in December 2026: requests to them fail. */
const retired = new Set(["gpt-5.6-sol", "gpt-5.6-terra"]);

/** Monchu always uses device-code OAuth, including when tests supply a faux Codex provider. */
export function createCodexProvider(
  provider: Provider = withLiveCatalog(openaiCodexProvider()),
  /** The run settings, read on each lookup: they can open a model's largest window. */
  settings: () => Settings = () => resolveSettings({}),
): Provider {
  const oauth = provider.auth.oauth;
  if (oauth === undefined) throw new Error("Codex requires OAuth");
  const catalog = <T extends AnyModel>(models: readonly T[]): T[] =>
    models
      .filter((model) => !retired.has(model.id))
      .map((model) =>
        "contextWindow" in model
          ? { ...model, contextWindow: modelWindow(settings(), model, maxWindow(model)) }
          : model,
      );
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
