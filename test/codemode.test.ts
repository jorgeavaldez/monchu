import { createProvider, type MutableModels } from "@earendil-works/pi-ai";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WorkersDoc } from "../src/core/agents/workers.ts";
import { createCodemode } from "../src/core/tools/codemode.ts";
import {
  callTools,
  cleanup,
  context,
  open,
  route,
  scriptedClassifier,
  setup,
  textOf,
  toolResults,
  writePng,
} from "./support.ts";

afterEach(cleanup);

describe("codemode", () => {
  it("calls other tools from a script, keeps store values, and leaves those tools callable", async () => {
    const value = await setup();
    route(
      value.faux,
      callTools({
        script: {
          tool: "codemode",
          args: {
            code: `
              const echo = await tools.bash({ command: "echo from-bash" });
              await Promise.all([
                tools.start_worker({ name: "a", task: "task a" }),
                tools.start_worker({ name: "b", task: "task b" }),
              ]);
              store("runs", (load("runs") ?? 0) + 1);
              text(echo.output.trim());
              return load("runs");`,
          },
        },
        again: {
          tool: "codemode",
          args: { code: `store("runs", load("runs") + 1); return load("runs");` },
        },
        direct: { tool: "bash", args: { command: "echo direct" } },
      }),
    );
    const { harness, root } = await open(value);

    for (const message of ["script", "again", "direct"])
      await (await root.submit({ type: "input", content: message }, context)).wait(context);

    const results = await toolResults(root);
    expect(
      results.map((result) => [
        result.toolName,
        // A script's output follows its status and wall time.
        textOf(result)
          .replace(/^Script completed\n[^\n]*\nOutput:\n\n/, "")
          .trim(),
        result.isError,
      ]),
    ).toEqual([
      ["codemode", "==> text 1/2 <==\nfrom-bash\n==> text 2/2 <==\n1", false],
      ["codemode", "2", false],
      ["bash", "direct", false],
    ]);
    // Two start_worker calls inside one codemode call stay two workers with distinct request IDs.
    const workers = await harness.snapshot(WorkersDoc, root.id, context);
    expect(workers?.workers.map((worker) => worker.name).sort()).toEqual(["a", "b"]);
    expect(new Set(workers?.deliveries.map((delivery) => delivery.requestId)).size).toBe(2);
    for (const delivery of workers?.deliveries ?? [])
      await harness.waitForTask(delivery.taskId, context);
    await harness.close(context);
  });

  it("reports script and nested tool failures as an error result", async () => {
    const value = await setup();
    route(
      value.faux,
      callTools({
        throws: { tool: "codemode", args: { code: `throw new Error("boom")` } },
        nested: { tool: "codemode", args: { code: `await tools.read({ path: "missing.txt" })` } },
        exit: {
          tool: "codemode",
          args: { code: `return await tools.bash({ command: "echo partial; exit 3" })` },
        },
      }),
    );
    const { harness, root } = await open(value);
    for (const message of ["throws", "nested", "exit"])
      await (await root.submit({ type: "input", content: message }, context)).wait(context);

    const [thrown, nested, exited] = await toolResults(root);
    // A nonzero exit is the script's to read, not a failure of it.
    expect(exited?.isError).toBe(false);
    expect(textOf(exited)).toContain('"exitCode":3');
    expect(textOf(exited)).toContain("partial");
    expect(thrown?.isError).toBe(true);
    expect(textOf(thrown)).toContain("boom");
    expect(nested?.isError).toBe(true);
    expect(textOf(nested)).toContain("missing.txt");
    await harness.close(context);
  });
});

/** An image provider with two models that answer every prompt with `data`; the prompts it was sent. */
function painter(models: MutableModels, data: string): string[] {
  const prompts: string[] = [];
  models.setProvider(
    createProvider({
      id: "paint",
      auth: { apiKey: { name: "Test", resolve: async () => ({ auth: {} }) } },
      models: ["small", "large"].map((id) => ({
        type: "image" as const,
        id,
        name: id,
        api: "test-images",
        provider: "paint",
        baseUrl: "https://example.test/v1",
        input: ["text" as const],
        output: ["image" as const],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      })),
      images: {
        "test-images": {
          generateImages: async (model, request) => {
            prompts.push(`${model.id}: ${JSON.stringify(request.input)}`);
            return {
              api: model.api,
              provider: model.provider,
              model: model.id,
              output: [{ type: "image", data, mimeType: "image/png" }],
              stopReason: "stop",
              timestamp: Date.now(),
            };
          },
        },
      },
    }),
  );
  return prompts;
}

const CLASSIFY = `
  const model = await models.getModelOfType("classifier", "classifier-test", "classifier-test");
  const { answers } = await models.classify(model, {
    state: { message: "hi" },
    questions: { route: { type: "bool", instructions: "?", criteria: { true: "a", false: "b" } } },
  });
  return answers.route.choice;`;

describe("codemode's models", () => {
  it("calls no classifier or image model the user hasn't allowed, however a script asks", async () => {
    const value = await setup();
    const classifier = scriptedClassifier(value.models);
    const prompts = painter(value.models, "");
    value.registry.install(createCodemode(["paint/small"]));
    const input = `{ input: [{ type: "text", text: "a cat" }] }`;
    route(
      value.faux,
      callTools({
        classify: { tool: "codemode", args: { code: CLASSIFY } },
        paint: {
          tool: "codemode",
          args: {
            code: `await models.generateImages({ provider: "paint", id: "large" }, ${input});`,
          },
        },
        internal: {
          tool: "codemode",
          args: {
            code: `await tools["pi.codemode.models.generateImages"]({ model: { provider: "paint", id: "large" }, context: ${input} });`,
          },
        },
        list: {
          tool: "codemode",
          args: {
            code: `
              const ids = async (type) =>
                (await models.getAvailableOfType(type)).map((model) => [model.id, model.needsPermission ?? false]);
              return [await ids("classifier"), await ids("image"), (await ids("chat")).length > 0];`,
          },
        },
      }),
    );
    const { harness, root } = await open(value);
    try {
      for (const message of ["classify", "paint", "internal", "list"])
        await (await root.submit({ type: "input", content: message }, context)).wait(context);
      const [classify, paint, internal, list] = await toolResults(root);
      expect(classify?.isError).toBe(true);
      expect(textOf(classify)).toContain(
        "classifier-test/classifier-test can charge the user, who hasn't allowed scripts to use it. Allowed (settings.scriptModels in config.json): paint/small",
      );
      expect(paint?.isError).toBe(true);
      expect(textOf(paint)).toContain("paint/large can charge the user");
      expect(internal?.isError).toBe(true);
      expect(textOf(list)).toContain(
        '[[["classifier-test",true]],[["small",false],["large",true]],true]',
      );
      expect(classifier.requests).toEqual([]);
      expect(prompts).toEqual([]);
    } finally {
      await harness.close(context);
    }
  });

  it("classifies and paints with allowed models, showing the image and saving it", async () => {
    const value = await setup();
    const classifier = scriptedClassifier(value.models);
    const picture = join(value.directory, "picture.png");
    await writePng(picture, 30, 20);
    const original = await readFile(picture);
    const prompts = painter(value.models, original.toString("base64"));
    value.registry.install(createCodemode(["classifier-test/*", "paint/large", "paint/*"]));
    route(
      value.faux,
      callTools({
        classify: { tool: "codemode", args: { code: CLASSIFY } },
        paint: {
          tool: "codemode",
          args: {
            code: `
              const [model] = await models.getAvailableOfType("image");
              const { output } = await models.generateImages(model, { input: [{ type: "text", text: "a cat" }] });
              for (const block of output) image(block);`,
          },
        },
      }),
    );
    const { harness, root } = await open(value);
    try {
      for (const message of ["classify", "paint"])
        await (await root.submit({ type: "input", content: message }, context)).wait(context);
      const [classify, paint] = await toolResults(root);
      expect(textOf(classify)).toContain("front");
      expect(classifier.requests).toHaveLength(1);
      expect(prompts).toEqual(['large: [{"type":"text","text":"a cat"}]']);
      const shown = (paint?.content ?? []).flatMap((part) => (part.type === "image" ? [part] : []));
      expect(shown).toHaveLength(1);
      expect(shown[0]?.data).toBe(original.toString("base64"));
      const saved = /Image saved to (.+?) \(/.exec(textOf(paint))?.[1];
      expect(await readFile(saved ?? "")).toEqual(original);
    } finally {
      await harness.close(context);
    }
  });
});
