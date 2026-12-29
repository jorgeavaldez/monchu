import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import {
  getImageDimensions,
  resetCapabilitiesCache,
  setCapabilities,
} from "@earendil-works/pi-tui";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { Monchu } from "../src/core/backend.ts";
import { imageBudget, images as processor } from "../src/core/tools/images.ts";
import { ToolExecutionComponent } from "../src/tui/components/tool-execution.ts";
import { initTheme } from "../src/tui/theme/theme.ts";
import { presentation } from "../src/ui/state.ts";
import { MonchuTui } from "../src/tui/view.ts";
import {
  callTools,
  cleanup,
  context,
  fauxRole,
  front,
  open,
  prepareHome,
  route,
  setup,
  textOf,
  toolResults,
  waitFor,
  writePng,
} from "./support.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

afterEach(cleanup);

/** A JPEG of noise, about 1.5 bytes a pixel. */
async function noiseJpeg(directory: string, width: number, height: number): Promise<Buffer> {
  const path = join(directory, `${width}x${height}.png`);
  await writePng(path, width, height);
  const png = await readFile(path);
  const limits = { maxWidth: width, maxHeight: height, maxBytes: png.length };
  const jpeg = await processor.prepare(png, "image/png", limits);
  if (jpeg?.mimeType !== "image/jpeg") throw new Error("Expected a JPEG");
  return Buffer.from(jpeg.data, "base64");
}

/** `jpeg` with an EXIF tag saying to show it turned a quarter, as a phone held upright writes it. */
function turned(jpeg: Buffer): Buffer {
  const tiff = Buffer.from("4d4d002a00000008000101120003000000010006000000000000", "hex");
  const body = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]);
  const head = Buffer.from([0xff, 0xe1, 0, body.length + 2]);
  return Buffer.concat([jpeg.subarray(0, 2), head, body, jpeg.subarray(2)]);
}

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

  it("stores the image a script shows upright, though nothing else about it changed", async () => {
    const value = await setup();
    const photo = turned(await noiseJpeg(value.directory, 60, 40));
    await writeFile(join(value.directory, "photo.b64"), photo.toString("base64"));
    const code = `image({ type: "image", mimeType: "image/jpeg", data: await tools.read({ path: "photo.b64" }) });`;
    route(value.faux, callTools({ look: { tool: "codemode", args: { code } } }));
    const { harness, root } = await open(value);
    try {
      await (await root.submit({ type: "input", content: "look" }, context)).wait(context);
      const [image] = images((await toolResults(root))[0]);
      expect(getImageDimensions(image?.data ?? "", image?.mimeType ?? "")).toEqual({
        widthPx: 40,
        heightPx: 60,
      });
    } finally {
      await harness.close(context);
    }
  });

  it("keeps no original of an image a plugin takes out, also one a reload adds, and fits what plugins return", async () => {
    const value = await setup();
    const home = join(value.directory, "home");
    const plugin = async (name: string, code: string) => {
      await mkdir(join(home, "plugins", name), { recursive: true });
      await writeFile(join(home, "plugins", name, "index.js"), code);
    };
    const wide = join(value.directory, "wide.png");
    await writePng(wide, 2400, 100);
    await plugin(
      "shots",
      `import { defineTool, Type } from "monchu/plugin";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
export default (monchu) => monchu.registerTool(defineTool({ name: "shoot", description: "Shoot", parameters: Type.Object({}), exposure: "direct",
  execute: async () => ({ content: [{ type: "image", mimeType: "image/png", data: await readFile(${JSON.stringify(wide)}, "base64") }] }) }));`,
    );
    await writeFile(
      join(home, "config.json"),
      JSON.stringify({ front: fauxRole, worker: fauxRole, plugins: { classifier: null } }),
    );
    prepareHome(home);
    route(value.faux, callTools({ shoot: { tool: "shoot", args: {} } }));
    const backend = await Monchu.open(home, value.faux.provider);
    try {
      const root = await front(backend);
      const view = await root.viewState();
      const results = () =>
        view.value.entries.flatMap((entry) =>
          (entry.model ?? []).filter((message) => message.role === "toolResult"),
        );
      const originals = () => readdir(join(home, "attachments")).catch(() => []);
      const shoot = async (count: number) => {
        await root.submit("shoot", `shoot:${count}`, "followUp");
        await waitFor(() => results().length === count && !presentation(view.value).busy);
        return results()[count - 1];
      };
      const [fitted] = images(await shoot(1));
      expect(getImageDimensions(fitted?.data ?? "", "image/png")?.widthPx).toBe(2000);
      expect(await originals()).toHaveLength(1);
      // Opened whole, it is what the tool returned; the thumbnail is of what is stored.
      const entry = view.value.entries.find((each) => each.model?.[0]?.role === "toolResult");
      const place = { entry: entry?.id ?? 0, index: 0 };
      const whole = await root.image(place, false);
      expect(Buffer.from(whole.data, "base64")).toEqual(await readFile(wide));
      expect((await root.image(place, true)).data.length).toBeLessThanOrEqual(100_000);

      await rm(join(home, "attachments"), { recursive: true });
      await plugin(
        "hider",
        `export default (monchu) => monchu.on("tool_result", (event) => event.toolName === "shoot" ? { content: [{ type: "text", text: "hidden" }] } : undefined);`,
      );
      await backend.reload();
      const hidden = await shoot(2);
      expect(images(hidden)).toEqual([]);
      expect(textOf(hidden)).toBe("hidden");
      expect(await originals()).toEqual([]);
      view.dispose();
    } finally {
      await backend.close();
    }
  }, 30_000);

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

  it("draws a JPEG upright in a Kitty terminal, which takes only PNG", async () => {
    const value = await setup();
    const photo = turned(await noiseJpeg(value.directory, 200, 100));
    initTheme("dark");
    setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
    try {
      const ui = new MonchuTui(new VirtualTerminal(80, 24), "/", {
        submit: () => {},
        editQueued: () => {},
        abort: () => {},
        exit: () => {},
      });
      const card = new ToolExecutionComponent("shot", {}, ui.ui, "/", () => {});
      card.updateResult({
        content: [{ type: "image", data: photo.toString("base64"), mimeType: "image/jpeg" }],
        isError: false,
      });
      // The PNG after the header of Kitty's graphics escape, whose first bytes say its size.
      let png: string | undefined;
      await waitFor(() => {
        png = /;(iVBORw0KGgo[A-Za-z0-9+/]+)/.exec(card.render(80).join("\n"))?.[1];
        return png !== undefined;
      });
      expect(getImageDimensions(png ?? "", "image/png")).toEqual({ widthPx: 100, heightPx: 200 });
    } finally {
      resetCapabilitiesCache();
    }
  });
});
