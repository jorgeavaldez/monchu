import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createModels, type AnyModel } from "@earendil-works/pi-ai";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import { afterEach, describe, expect, it } from "vitest";
import { FileCredentials } from "../src/core/models/credentials.ts";
import { openModels } from "../src/core/models/index.ts";
import { FileModelsStore, withLiveCatalog } from "../src/core/models/live.ts";
import { Monchu } from "../src/core/backend.ts";
import { cleanup, fauxRole, front, prepareHome, setup, waitFor } from "./support.ts";

afterEach(cleanup);

const login = { prompt: async () => "sk-test-openrouter-key", notify: () => {} };

/** pi.dev as a list served later than this release's, with what it was asked. */
async function live(
  listed: (like: object) => unknown,
  lastModified = "Fri, 01 Jan 2038 00:00:00 GMT",
) {
  const { directory } = await setup();
  const like = openrouterProvider()
    .getModels()
    .find((model) => model.api === "openai-completions");
  if (like === undefined) throw new Error("no model");
  const asked: { url: string; headers: Headers }[] = [];
  const answer: typeof fetch = async (input, init) => {
    asked.push({
      url: input instanceof Request ? input.url : input.toString(),
      headers: new Headers(init?.headers),
    });
    const body = listed(like);
    return body === undefined
      ? new Response("down", { status: 503 })
      : Response.json(body, { headers: { "last-modified": lastModified } });
  };
  const models = createModels({
    credentials: new FileCredentials(join(directory, "auth.json")),
    modelsStore: new FileModelsStore(join(directory, "models-store.json")),
  });
  models.setProvider(withLiveCatalog(openrouterProvider(), answer));
  return { directory, models, asked, like };
}

describe("live model lists", () => {
  it("add the models Pi published since this release, and keep them over a restart", async () => {
    const { directory, models, asked, like } = await live((like) => [
      { ...like, id: "new/model" },
      { ...like, contextWindow: 123_456 },
    ]);
    const known = models.getModels("openrouter").length;
    // Without a login there is nothing to list them for.
    await models.refresh();
    expect(asked).toEqual([]);
    await models.login("openrouter", "api_key", login);
    expect([...(await models.refresh()).errors]).toEqual([]);
    expect(asked.map(({ url }) => url)).toEqual([
      "https://pi.dev/api/models/providers/openrouter?types=chat,image,classifier",
    ]);
    // Pi's server gets no login.
    expect(JSON.stringify([...(asked[0]?.headers ?? [])])).not.toContain("sk-test");
    expect(models.getModels("openrouter")).toHaveLength(known + 1);
    expect(models.getModel("openrouter", like.id)?.contextWindow).toBe(123_456);
    // Asked again only after a while.
    await models.refresh();
    expect(asked).toHaveLength(1);
    const reopened = await openModels(directory);
    expect(reopened.getModel("openrouter", "new/model")?.api).toBe("openai-completions");
  });

  it("take no model that would send the login elsewhere, or that Monchu can't run", async () => {
    const { models } = await live((like) => [
      { ...like, id: "bad/host", baseUrl: "https://evil.example/api/v1" },
      // The same host, but another plan's address.
      { ...like, id: "bad/path", baseUrl: "https://openrouter.ai/other/v1" },
      { ...like, id: "bad/api", api: "unknown-api" },
      { ...like, id: "bad/provider", provider: "xai" },
      { ...like, id: "bad/window", contextWindow: undefined },
      {
        ...like,
        id: "bad/tiers",
        cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, tiers: 5 },
      },
      "not a model",
      { ...like, id: "good/model" },
    ]);
    await models.login("openrouter", "api_key", login);
    await models.refresh();
    const ids = models.getAllModels().map((model) => model.id);
    expect(ids).toContain("good/model");
    expect(ids.filter((id) => id.startsWith("bad/"))).toEqual([]);
  });

  it("keep the known models when pi.dev is down, older than the release, or its stored list is broken", async () => {
    const down = await live(() => undefined);
    await down.models.login("openrouter", "api_key", login);
    const known = down.models.getModels("openrouter").length;
    expect((await down.models.refresh()).errors.get("openrouter")?.message).toContain("503");
    expect(down.models.getModels("openrouter")).toHaveLength(known);

    const old = await live(
      (like) => [{ ...like, id: "old/model" }],
      "Thu, 01 Jan 2026 00:00:00 GMT",
    );
    await old.models.login("openrouter", "api_key", login);
    await old.models.refresh();
    expect(old.models.getModels("openrouter")).toHaveLength(known);

    for (const broken of [
      "{",
      "[]",
      '{"openrouter":{"models":[1,{"id":2}],"lastModified":4e12}}',
    ]) {
      await writeFile(join(old.directory, "models-store.json"), broken);
      const reopened = await openModels(old.directory);
      expect(reopened.getModel("openrouter", old.like.id)).toBeDefined();
    }
  });

  it("keep an earlier list when pi.dev sends one with nothing usable", async () => {
    let list = (like: object): unknown => [{ ...like, id: "new/model" }];
    const { models } = await live((like) => list(like));
    await models.login("openrouter", "api_key", login);
    await models.refresh();
    for (const empty of [[], [{ id: "unknown shape" }]]) {
      list = () => empty;
      const { errors } = await models.refresh({ force: true });
      expect(errors.get("openrouter")?.message).toContain("no usable model");
      expect(models.getModel("openrouter", "new/model")).toBeDefined();
    }
  });

  it("give a configured role its model once they have it", async () => {
    const value = await setup({ models: [{ id: "faux-1" }, { id: "late" }] });
    const { provider } = value.faux;
    let arrived = false;
    const listed = <T extends AnyModel>(models: readonly T[]) =>
      models.filter((model) => arrived || model.id !== "late");
    const home = value.directory;
    prepareHome(home);
    await writeFile(
      join(home, "config.json"),
      JSON.stringify({
        front: { ...fauxRole, modelId: "late" },
        worker: fauxRole,
        plugins: { classifier: null },
      }),
    );
    const backend = await Monchu.open(home, {
      ...provider,
      getModels: () => listed(provider.getModels()),
      getAllModels: () => listed(provider.getAllModels?.() ?? provider.getModels()),
      refreshModels: async (context) => {
        if (context.allowNetwork) await context.publish({ update: () => (arrived = true) });
      },
    });
    try {
      await waitFor(async () => (await (await front(backend)).modelChoice()).model?.id === "late");
    } finally {
      await backend.close();
    }
  });

  it("are fetched again over a stored list with broken entries", async () => {
    const { directory, models } = await live((like) => [{ ...like, id: "new/model" }]);
    await writeFile(
      join(directory, "models-store.json"),
      '{"openrouter":{"models":[null,1,{"id":2}],"lastModified":4e12}}',
    );
    await models.login("openrouter", "api_key", login);
    expect([...(await models.refresh()).errors]).toEqual([]);
    expect(models.getModel("openrouter", "new/model")).toBeDefined();
  });

  it("offer every chat model a provider runs tools on, and none that only takes batches", async () => {
    const { directory } = await setup();
    const models = await openModels(directory);
    for (const [provider, id] of [
      ["opencode", "gpt-5.3-codex-spark"],
      ["xai", "grok-4.20-0309-reasoning"],
      ["cloudflare-workers-ai", "@cf/swiss-ai/apertus-v1.5-8b"],
      ["cloudflare-ai-gateway", "claude-opus-5-6"],
    ] as const)
      expect(models.getModel(provider, id), id).toBeDefined();
    expect(models.getAllModels("openrouter").filter(({ id }) => id.endsWith(":batch"))).toEqual([]);
  });
});
