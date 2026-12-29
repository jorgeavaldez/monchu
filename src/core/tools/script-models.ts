/** `settings.scriptModels`: the models agents may call from their scripts, for whatever the user pays. */

/** Where `allowed` first names the model, by itself or by its provider; -1 when it doesn't. */
export function rank(allowed: readonly string[], provider: string, id: string): number {
  return allowed.findIndex((entry) => entry === `${provider}/${id}` || entry === `${provider}/*`);
}

/** Refuses a model the user hasn't listed, saying what to do instead. */
export function requireAllowed(allowed: readonly string[], provider: string, id: string): void {
  if (rank(allowed, provider, id) < 0)
    throw new Error(
      `${provider}/${id} can charge the user, who hasn't allowed scripts to use it. Allowed (settings.scriptModels in config.json): ${allowed.join(", ") || "none"}. Use one of those, or ask the user to allow this one`,
    );
}
