/**
 * pi-ai's bundled catalogs, kept current between its releases: Pi publishes each provider's catalog at pi.dev as
 * providers add models, in the shape this pi-ai reads, and pi-ai's `Models.refresh()` fetches and stores them. The
 * overlay adds and updates models: a bundled one Pi drops stays until the next release, an added one goes with it.
 */
import {
  type AnyModel,
  formatUserAgent,
  getModelType,
  isModelType,
  type ModelsStore,
  type ModelsStoreEntry,
  type Provider,
} from "@earendil-works/pi-ai";
import { getBuiltinModelDataGeneratedAt } from "@earendil-works/pi-ai/providers/model-data-generated-at";
import { readFile } from "node:fs/promises";
import { replaceFile } from "../config.ts";

/** Pi's own interval between checks. */
export const LIVE_MODELS_MS = 4 * 60 * 60_000;

const TIMEOUT_MS = 15_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isPositive = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

/**
 * Whether `value` is a model `provider` can run: complete, on an API it implements, and at the address its bundled
 * models of that kind use: it gets the login, and one host can bill different plans by path.
 */
function runs(provider: Provider, known: readonly AnyModel[], value: unknown): value is AnyModel {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.name !== "string")
    return false;
  const { type, api, baseUrl } = value;
  return (
    value.provider === provider.id &&
    known.some((model) => model.type === type && model.api === api && model.baseUrl === baseUrl) &&
    Array.isArray(value.input) &&
    isRecord(value.cost) &&
    ["input", "output", "cacheRead", "cacheWrite"].every(
      (each) => isRecord(value.cost) && typeof value.cost[each] === "number",
    ) &&
    (value.cost.tiers === undefined ||
      (Array.isArray(value.cost.tiers) && value.cost.tiers.every(isRecord))) &&
    (value.type !== "chat" || (isPositive(value.contextWindow) && isPositive(value.maxTokens)))
  );
}

/** `provider` with the newer models pi.dev lists for it. */
export function withLiveCatalog(
  provider: Provider,
  fetch: typeof globalThis.fetch = globalThis.fetch,
): Provider {
  const bundled = provider.getAllModels?.() ?? provider.getModels();
  let models = bundled;
  let chat = provider.getModels();
  const show = (entry: ModelsStoreEntry | undefined) => {
    // A release's own catalog can be newer than the stored one.
    const newer = (entry?.lastModified ?? 0) > (getBuiltinModelDataGeneratedAt() ?? 0);
    const merged = new Map<string, AnyModel>();
    for (const model of [...bundled, ...(newer ? (entry?.models ?? []) : [])])
      merged.set(`${getModelType(model)} ${model.id}`, model);
    models = [...merged.values()];
    chat = models.filter((model) => isModelType(model, "chat"));
  };
  return {
    ...provider,
    getModels: () => chat,
    getAllModels: () => models,
    // pi.dev takes no login; a provider without one is left alone.
    refreshModelsAuth: "configured",
    refreshModels: async (context) => {
      const { stored, allowNetwork, force, signal } = context;
      const known = stored && {
        ...stored,
        models: stored.models.filter((model) => runs(provider, bundled, model)),
      };
      if (!(await context.publish({ update: () => show(known) })) || !allowNetwork) return;
      if (force !== true && Date.now() - (stored?.checkedAt ?? 0) < LIVE_MODELS_MS) return;
      const response = await fetch(
        `https://pi.dev/api/models/providers/${encodeURIComponent(provider.id)}?types=chat,image,classifier`,
        {
          // Pi serves the catalog that fits the pi-ai version named here.
          headers: {
            accept: "application/json",
            "user-agent": formatUserAgent({ client: "monchu" }),
          },
          signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
        },
      );
      if (!response.ok) throw new Error(`pi.dev answered ${response.status} for ${provider.id}`);
      const listed: unknown = await response.json();
      if (!Array.isArray(listed))
        throw new Error(`pi.dev's ${provider.id} list has an unknown shape`);
      const usable = listed.filter((model: unknown) => runs(provider, bundled, model));
      // Never a real list: saving it would take away models conversations run on.
      if (usable.length === 0) throw new Error(`pi.dev's ${provider.id} list has no usable model`);
      const entry = {
        models: usable,
        lastModified: Date.parse(response.headers.get("last-modified") ?? "") || 0,
        checkedAt: Date.now(),
      };
      await context.publish({ persist: entry, update: () => show(entry) });
    },
  };
}

/** `models-store.json` in the home: a cache of this device, so a broken or missing file only means fetching again. */
export class FileModelsStore implements ModelsStore {
  private entries: Promise<Map<string, ModelsStoreEntry>> | undefined;
  private saving: Promise<void> = Promise.resolve();
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  private load(): Promise<Map<string, ModelsStoreEntry>> {
    this.entries ??= readFile(this.path, "utf8").then(
      (raw) => {
        const entries = new Map<string, ModelsStoreEntry>();
        try {
          const value: unknown = JSON.parse(raw);
          for (const [id, entry] of Object.entries(isRecord(value) ? value : {}))
            if (isRecord(entry) && Array.isArray(entry.models))
              entries.set(id, {
                // Pi reads their type before the provider checks them.
                models: entry.models.filter((model: unknown): model is AnyModel => isRecord(model)),
                ...(typeof entry.lastModified === "number"
                  ? { lastModified: entry.lastModified }
                  : {}),
                ...(typeof entry.checkedAt === "number" ? { checkedAt: entry.checkedAt } : {}),
              });
        } catch {
          // Not JSON: fetched again.
        }
        return entries;
      },
      () => new Map(),
    );
    return this.entries;
  }

  private async save(change: (entries: Map<string, ModelsStoreEntry>) => void): Promise<void> {
    const entries = await this.load();
    change(entries);
    // One write at a time, each of everything known by then.
    this.saving = this.saving
      .catch(() => {})
      .then(() => replaceFile(this.path, Object.fromEntries(entries)));
    await this.saving;
  }

  async read(id: string): Promise<ModelsStoreEntry | undefined> {
    return (await this.load()).get(id);
  }

  write(id: string, entry: ModelsStoreEntry): Promise<void> {
    return this.save((entries) => entries.set(id, entry));
  }

  delete(id: string): Promise<void> {
    return this.save((entries) => entries.delete(id));
  }
}
