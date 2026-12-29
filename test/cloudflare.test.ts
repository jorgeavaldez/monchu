import { createModels, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { join } from "node:path";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { cloudflare, cloudflareGateway } from "../src/core/models/cloudflare.ts";
import { FileCredentials } from "../src/core/models/credentials.ts";
import { cleanup, setup } from "./support.ts";

afterEach(cleanup);

/** What Cloudflare gets for a second tool turn on `id`, as a stand-in for it sees the request. */
async function sent(provider: "cloudflare-workers-ai" | "cloudflare-ai-gateway", id: string) {
  const { directory } = await setup();
  const models = createModels({ credentials: new FileCredentials(join(directory, "auth.json")) });
  models.setProvider(cloudflare());
  models.setProvider(cloudflareGateway());
  const answers = ["token", "account", "gateway"];
  await models.login(provider, "api_key", {
    prompt: async () => answers.shift() ?? "",
    notify: () => {},
  });
  const model = models.getModel(provider, id);
  if (model === undefined) throw new Error(`no ${id}`);
  let request: Request | undefined;
  await models
    .streamSimple(
      model,
      {
        systemPrompt: "Be brief.",
        tools: [
          {
            name: "read",
            description: "Read a file",
            parameters: Type.Object({ path: Type.String() }),
          },
        ],
        messages: [
          { role: "user", content: "hi", timestamp: 1 },
          turn(model),
          {
            role: "toolResult",
            toolCallId: "call_1",
            toolName: "read",
            content: [{ type: "text", text: "data" }],
            isError: false,
            timestamp: 3,
          },
        ],
      },
      {
        maxRetries: 0,
        fetch: async (input, init) => {
          request = new Request(input instanceof URL ? input.href : input, init);
          return Response.json({ error: { message: "stop" } }, { status: 400 });
        },
      },
    )
    .result();
  if (request === undefined) throw new Error("nothing sent");
  return { url: request.url, headers: request.headers, body: await request.text() };
}

const turn = (model: Model<Api>): AssistantMessage => ({
  role: "assistant",
  api: model.api,
  provider: model.provider,
  model: model.id,
  stopReason: "toolUse",
  timestamp: 2,
  usage: {
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  content: [
    {
      type: "thinking",
      thinking: "private thought",
      thinkingSignature: model.api === "openai-responses" ? "{}" : "reasoning_content",
    },
    {
      type: "toolCall",
      id: "call_1",
      name: "read",
      arguments: { path: "a" },
      thoughtSignature: "c2lnbmVk",
    },
  ],
});

const REST = "https://api.cloudflare.com/client/v4/accounts/account/ai/v1";

describe("models Cloudflare resells", () => {
  it("run on its REST API with the Workers AI login, in the format each takes", async () => {
    const kimi = await sent("cloudflare-workers-ai", "moonshotai/kimi-k3");
    expect(kimi.url).toBe(`${REST}/chat/completions`);
    expect(kimi.headers.get("authorization")).toBe("Bearer token");
    expect(kimi.body).toContain('"model":"moonshotai/kimi-k3"');
    expect(kimi.body).toContain("private thought");
    // Its schema for Grok has no place for thinking.
    const grok = await sent("cloudflare-workers-ai", "xai/grok-4.7");
    expect(grok.body).toContain('"tool_call_id":"call_1"');
    expect(grok.body).not.toContain("private thought");

    const muse = await sent("cloudflare-workers-ai", "meta/muse-spark-1.3");
    expect(muse.url).toBe(`${REST}/responses`);

    const inkling = await sent("cloudflare-workers-ai", "thinkingmachines/inkling");
    expect(inkling.url).toMatch(`${REST}/messages`);
    expect(inkling.headers.get("authorization")).toBe("Bearer token");
    expect(inkling.headers.get("x-api-key")).toBeNull();
  });

  it("send Gemini its thought signatures back, through the user's gateway", async () => {
    const { url, headers, body } = await sent("cloudflare-ai-gateway", "gemini-3.8-flash");
    expect(url).toContain(
      "https://gateway.ai.cloudflare.com/v1/account/gateway/google-ai-studio/v1beta/models/gemini-3.8-flash:",
    );
    expect(headers.get("cf-aig-authorization")).toBe("Bearer token");
    expect(headers.get("x-goog-api-key")).toBe("token");
    expect(body).toContain('"thoughtSignature":"c2lnbmVk"');
  });
});
