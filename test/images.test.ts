import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import {
  getImageDimensions,
  resetCapabilitiesCache,
  setCapabilities,
} from "@earendil-works/pi-tui";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { imageBudget, images as processor } from "../src/core/tools/images.ts";
import { ToolExecutionComponent } from "../src/tui/components/tool-execution.ts";
import { initTheme } from "../src/tui/theme/theme.ts";
import { MonchuTui } from "../src/tui/view.ts";
import {
  callTools,
  cleanup,
  context,
  open,
  route,
  setup,
  textOf,
  toolResults,
  waitFor,
  writePng,
} from "./support.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

afterEach(cleanup);

const images = (message: Awaited<ReturnType<typeof toolResults>>[number] | undefined) =>
  (message?.content ?? []).filter((part) => part.type === "image");

describe("images", () => {
  it("read returns an image shrunk to the model's limits, with the scale", async () => {
    const value = await setup();
    await writePng(join(value.directory, "wide.png"), 3000, 200);
    route(value.faux, callTools({ look: { tool: "read", args: { path: "wide.png" } } }));
    const { harness, root } = await open(value);
    try {
      await (await root.submit({ type: "input", content: "look" }, context)).wait(context);
      const [result] = await toolResults(root);
      expect(result?.isError).toBe(false);
      expect(images(result)).toHaveLength(1);
      expect(textOf(result)).toContain("Resized from 3000x200 to 2000x133");
    } finally {
      await harness.close(context);
    }
  });

  it("fits the images of any tool to the model's limits, keeping the originals, and leaves the rest as they are", async () => {
    const value = await setup();
    const shot = async (name: string, width: number, height: number) => {
      const path = join(value.directory, name);
      await writePng(path, width, height);
      return readFile(path);
    };
    const small = await shot("small.png", 40, 30);
    const wide = await shot("wide.png", 2400, 300);
    const damaged = wide.subarray(0, 5000);
    value.registry.install(
      defineExtension({
        name: "test.screenshots",
        tools: [
          defineTool({
            name: "screenshots",
            description: "Returns screenshots",
            parameters: Type.Object({}),
            execute: async () => ({
              output: [
                { type: "text", text: "three shots" },
                ...[small, wide, damaged].map((bytes) => ({
                  type: "image" as const,
                  data: bytes.toString("base64"),
                  mimeType: "image/png",
                })),
              ],
            }),
          }),
        ],
      }),
    );
    route(value.faux, callTools({ look: { tool: "screenshots", args: {} } }));
    const { harness, root } = await open(value);
    try {
      await (await root.submit({ type: "input", content: "look" }, context)).wait(context);
      const [result] = await toolResults(root);
      expect(result?.isError).toBe(false);
      const [first, second, ...rest] = images(result);
      expect(rest).toEqual([]);
      expect(first).toEqual({
        type: "image",
        data: small.toString("base64"),
        mimeType: "image/png",
      });
      expect(getImageDimensions(second?.data ?? "", second?.mimeType ?? "")).toEqual({
        widthPx: 2000,
        heightPx: 250,
      });
      const text = textOf(result);
      expect(text).toContain("three shots");
      expect(text).toContain("Resized from 2400x300 to 2000x250");
      expect(text).toContain("cannot be prepared for the model and was left out");
      const saved = [...text.matchAll(/The original is saved at (\S+\.png)\./g)].map(
        (match) => match[1] ?? "",
      );
      expect(await Promise.all(saved.map((path) => readFile(path)))).toEqual([wide, damaged]);
    } finally {
      await harness.close(context);
    }
  });

  it("refuses an image past the conversation's budget and keeps the conversation working", async () => {
    const value = await setup();
    const path = join(value.directory, "shot.png");
    await writePng(path, 300, 300);
    const size = Buffer.from(await readFile(path)).toString("base64").length;
    // Room for one image, not two.
    value.registry.install(
      defineExtension({ name: "test.budget", hooks: imageBudget(size * 1.5) }),
    );
    route(
      value.faux,
      callTools({
        first: { tool: "read", args: { path: "shot.png" } },
        second: { tool: "read", args: { path: "shot.png" } },
      }),
    );
    const { harness, root } = await open(value);
    try {
      for (const message of ["first", "second", "after"])
        await (await root.submit({ type: "input", content: message }, context)).wait(context);
      const [first, second] = await toolResults(root);
      expect(first?.isError).toBe(false);
      expect(images(first)).toHaveLength(1);
      expect(second?.isError).toBe(true);
      expect(images(second)).toHaveLength(0);
      expect(textOf(second)).toContain("Image refused");
      // The next turn still answers.
      const last = (await root.entries({}, 1, undefined, context)).items[0];
      expect(last?.model?.[0]?.role).toBe("assistant");
    } finally {
      await harness.close(context);
    }
  });

  it("draws a JPEG in a Kitty terminal, which takes only PNG", async () => {
    const value = await setup();
    const path = join(value.directory, "photo.png");
    await writePng(path, 200, 100);
    // Noise is far smaller as JPEG, which the byte limit asks for.
    const jpeg = await processor.prepare(await readFile(path), "image/png", {
      maxWidth: 200,
      maxHeight: 100,
      maxBytes: 40_000,
    });
    expect(jpeg?.mimeType).toBe("image/jpeg");
    initTheme("dark");
    setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
    try {
      const ui = new MonchuTui(new VirtualTerminal(80, 24), "/", {
        submit: () => {},
        editQueued: () => {},
        abort: () => {},
        exit: () => {},
      });
      const card = new ToolExecutionComponent("read", { path }, ui.ui, "/", () => {});
      card.updateResult({
        content: [{ type: "image", data: jpeg?.data ?? "", mimeType: "image/jpeg" }],
        isError: false,
      });
      // The PNG signature, in base64, after the header of Kitty's graphics escape.
      await waitFor(() => card.render(80).join("\n").includes(";iVBORw0KGgo"));
    } finally {
      resetCapabilitiesCache();
    }
  });
});
