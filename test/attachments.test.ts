import { createProvider, fauxAssistantMessage, type Message } from "@earendil-works/pi-ai";
import type { ConversationView, EntryRecord } from "@earendil-works/pi-durable";
import { getImageDimensions } from "@earendil-works/pi-tui";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { messageParts, placeOf, UPLOAD_CHUNK_BYTES } from "../src/api/attachments.ts";
import { connectRemote } from "../src/api/connect.ts";
import { attachedInput, storeAttachment } from "../src/core/attachments.ts";
import { shortId } from "../src/api/ids.ts";
import { Monchu } from "../src/core/backend.ts";
import { images } from "../src/core/tools/images.ts";
import { ingress, openCoreHost } from "../src/server/host.ts";
import { attachSocket, serveSocket, socketPath } from "../src/server/socket.ts";
import { pastedImagePaths } from "../src/tui/system.ts";
import { initTheme } from "../src/tui/theme/theme.ts";
import { MonchuTui } from "../src/tui/view.ts";
import { presentation } from "../src/ui/state.ts";
import {
  cleanup,
  context,
  fauxRole,
  front,
  memoryDial,
  open,
  prepareHome,
  route,
  setup,
  waitFor,
  writePng,
  viewState,
} from "./support.ts";
import { encodePng } from "../scripts/png.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

afterEach(cleanup);

const LIMITS = { maxWidth: 2000, maxHeight: 2000, maxBytes: 4.5 * 1024 * 1024 };

describe("attachments", () => {
  it("uploads files over the socket in chunks and sends the front the images inline and every file by path", async () => {
    const value = await setup();
    const home = join(value.directory, "home");
    await mkdir(home);
    await writeFile(
      join(home, "config.json"),
      JSON.stringify({ front: fauxRole, worker: fauxRole, plugins: { classifier: null } }),
    );
    prepareHome(home);
    const requests: Message[][] = [];
    route(value.faux, (request) => {
      requests.push([...request.messages]);
      return fauxAssistantMessage("seen");
    });
    const backend = await Monchu.open(
      home,
      createProvider({
        id: value.faux.provider.id,
        models: value.faux.models,
        api: value.faux.provider,
        auth: { apiKey: { name: "Test key", resolve: async () => ({ auth: {} }) } },
      }),
    );
    const path = socketPath(home);
    const host = await openCoreHost(backend);
    const server = await serveSocket(ingress(host), backend.log, path);
    const attached = await attachSocket(path, () => {});
    try {
      if (attached === undefined) throw new Error("Nothing answered on the socket");
      const root = await front(attached.client);
      // Noise past one upload chunk, and wider than the model takes.
      const png = join(value.directory, "wide.png");
      await writePng(png, 2400, 300);
      const bytes = new Uint8Array(await readFile(png));
      expect(bytes.length).toBeGreaterThan(UPLOAD_CHUNK_BYTES);
      const image = await root.attach("screen shot (1).png", bytes);
      const notes = await root.attach("notes.txt", new TextEncoder().encode("remember this"));
      expect(image).toMatchObject({ name: "screen shot _1_.png", size: bytes.length });

      const view = await root.viewState();
      await root.submit("what is this?", "attach:1", "followUp", [image, notes]);
      await waitFor(() => requests.length > 0 && !presentation(view.value).busy);

      // The model gets the text, the note naming both files by path, and the image shrunk to its limits.
      const last = requests.at(-1)?.at(-1);
      if (last?.role !== "user" || typeof last.content === "string")
        throw new Error("Expected the user's message with attachments");
      const { text, files, images: inline } = messageParts(last.content);
      expect(text).toBe("what is this?");
      expect(files.map((file) => [file.name, file.mimeType, file.detail])).toEqual([
        ["screen shot _1_.png", "image/png", "shown below resized from 2400x300 to 2000x250"],
        ["notes.txt", "text/plain", undefined],
      ]);
      expect(inline).toHaveLength(1);
      // Each file is stored whole in the home, where the agent can read it or hand it on.
      expect(new Uint8Array(await readFile(files[0]?.path ?? ""))).toEqual(bytes);
      expect(await readFile(files[1]?.path ?? "", "utf8")).toBe("remember this");
      expect(files[0]?.path.startsWith(join(home, "attachments"))).toBe(true);

      // A /reply carries its attachments the same way.
      let reply: number | undefined;
      const stop = await root.watchInbox((items) => {
        reply = items.at(-1)?.entry ?? reply;
      });
      await waitFor(() => reply !== undefined);
      stop();
      const before = requests.length;
      await root.reply(shortId(reply ?? 0), "like this", "attach:2", "followUp", [notes]);
      await waitFor(() => requests.length > before && !presentation(view.value).busy);
      const answer = requests.at(-1)?.at(-1);
      if (answer?.role !== "user" || typeof answer.content === "string")
        throw new Error("Expected the user's answer with attachments");
      const answered = messageParts(answer.content);
      expect(answered.text).toMatch(/^\[The user replies to your message #.*\]\nlike this$/);
      expect(answered.files.map((file) => file.name)).toEqual(["notes.txt"]);
      view.dispose();
    } finally {
      await attached?.close();
      await server.close();
      await host.close(context);
      await backend.close();
    }
  }, 60_000);

  it("gives a client that asks for it views and history without images' bytes, and each image as a thumbnail or whole", async () => {
    const value = await setup();
    const home = join(value.directory, "home");
    await mkdir(home);
    await writeFile(
      join(home, "config.json"),
      JSON.stringify({ front: fauxRole, worker: fauxRole, plugins: { classifier: null } }),
    );
    prepareHome(home);
    route(value.faux, () => fauxAssistantMessage("seen"));
    const backend = await Monchu.open(home, value.faux.provider);
    const host = await openCoreHost(backend);
    const attach = async (name: string, placedImages: boolean) => {
      const { dial } = memoryDial(host, { kind: "client", connection: name, person: true });
      const attached = await connectRemote(dial, { onError: () => {}, placedImages });
      if (attached === undefined) throw new Error("Nothing answered");
      return attached;
    };
    const page = await attach("page", true);
    const terminal = await attach("terminal", false);
    const sentImages = (entries: ConversationView["entries"]) =>
      entries.flatMap((entry) =>
        (entry.model ?? []).flatMap((message) =>
          message.role === "user" ? messageParts(message.content).images : [],
        ),
      );
    try {
      const root = await front(page.client);
      const whole = await front(terminal.client);
      const following = await root.viewState();
      const terminalView = await whole.viewState();
      const png = join(value.directory, "wide.png");
      await writePng(png, 1800, 900);
      const file = await root.attach("wide.png", new Uint8Array(await readFile(png)));
      await root.submit("look", "placed:1", "followUp", [file]);
      const answered = (view: ConversationView) =>
        view.entries.some((entry) => entry.kind === "pi.assistant") && !presentation(view).busy;
      await waitFor(() => answered(following.value) && answered(terminalView.value));

      // The view that followed the message and one opened after it are the same, and neither holds the bytes.
      const opened = await root.viewState();
      expect(following.value).toEqual(opened.value);
      const [stored] = sentImages(terminalView.value.entries);
      const [light, ...others] = sentImages(following.value.entries);
      if (stored === undefined || light === undefined) throw new Error("No image was sent");
      expect(others).toEqual([]);
      expect(stored.data.length).toBeGreaterThan(100_000);
      const place = placeOf(light);
      expect(light).toEqual({ type: "image", mimeType: stored.mimeType, data: "", place });
      if (place === undefined) throw new Error("The image says no place");

      expect(await root.image(place, false)).toEqual(stored);
      const thumbnail = await root.image(place, true);
      expect(thumbnail.data.length).toBeLessThanOrEqual(100_000);
      const size = getImageDimensions(thumbnail.data, thumbnail.mimeType);
      expect((size?.widthPx ?? 0) / (size?.heightPx ?? 1)).toBeCloseTo(2, 1);

      // Transparent stays transparent in a thumbnail; JPEG would show what is hidden under it.
      const clear = randomBytes(900 * 500 * 4).map((byte, at) => (at % 4 === 3 ? 0 : byte));
      const hidden = await root.attach("clear.png", encodePng(clear, 900, 500));
      // Held, so the message after it waits in the queue.
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      route(value.faux, async () => {
        await held;
        return fauxAssistantMessage("seen");
      });
      await root.submit("clear", "placed:2", "followUp", [hidden]);
      await root.submit("queued", "placed:3", "followUp", [file]);
      await waitFor(() => presentation(following.value).queue.length === 1);
      const queued = await root.viewState();
      expect(queued.value).toEqual(following.value);
      expect(JSON.stringify(following.value).length).toBeLessThan(100_000);
      release();
      await waitFor(() => sentImages(following.value.entries).length === 3);
      await waitFor(() => !presentation(following.value).busy);
      const clearPlace = placeOf(sentImages(following.value.entries)[1] ?? light);
      const shown = await root.image(clearPlace ?? place, true);
      expect(shown.mimeType).toBe("image/png");
      // The header's color type: RGB with alpha.
      expect(Buffer.from(shown.data, "base64")[25]).toBe(6);
      queued.dispose();

      // Another root can't reach into this one, and a place that holds no image is refused.
      const other = page.client.root(await page.client.createRoot("placed:other"));
      await expect(other.image(place, false)).rejects.toThrow("No such image");
      await expect(root.image({ ...place, index: 1 }, false)).rejects.toThrow("No such image");

      // History says it the same way.
      await root.reset(undefined);
      await waitFor(() => sentImages(following.value.entries).length === 0);
      const [marker] = following.value.entries;
      const earlier = await root.history(marker?.id ?? 0);
      expect(sentImages(earlier.entries)).toHaveLength(3);
      expect(sentImages(earlier.entries)[0]).toEqual(light);
      // With their bytes, images fill pages of their own.
      const entries: EntryRecord[] = [];
      for (let next = marker?.id ?? 0, more = true; more;) {
        const last = await whole.history(next);
        entries.unshift(...last.entries);
        next = last.entries[0]?.id ?? 0;
        more = last.more;
      }
      expect(sentImages(entries)[0]).toEqual(stored);
      for (const view of [following, opened, terminalView]) view.dispose();
    } finally {
      await page.close();
      await terminal.close();
      await host.close(context);
      await backend.close();
    }
  }, 60_000);

  it("names a worker's attachments by path, and refuses images past the conversation's budget", async () => {
    const value = await setup();
    const png = join(value.directory, "shot.png");
    await writePng(png, 300, 300);
    const stored = await storeAttachment(value.directory, "shot.png", await readFile(png));
    const worker = await attachedInput(value.directory, "", [stored], undefined);
    expect(worker.content).toBe(worker.text);
    expect(worker.text).toMatch(
      /^<attachments>\n- .*shot\.png \(image\/png, .*, an image: read it to see it\)\n<\/attachments>$/,
    );

    const input = (held: number, budget: number) =>
      attachedInput(value.directory, "look", [stored], {
        processor: images,
        limits: LIMITS,
        budget,
        held: async () => held,
      });
    expect(messageParts((await input(0, 10 * 1024 * 1024)).content).images).toHaveLength(1);
    await expect(input(10 * 1024 * 1024, 10 * 1024 * 1024)).rejects.toThrow("Images refused");
    // An id outside the attachments folder is refused.
    await expect(
      attachedInput(
        value.directory,
        "x",
        [{ id: "../../etc/passwd", name: "passwd", size: 1 }],
        undefined,
      ),
    ).rejects.toThrow("Invalid attachment");
  });

  it("attaches an image path pasted into the terminal, as a dropped file pastes it", async () => {
    const value = await setup();
    const png = join(value.directory, "my shot.png");
    await writePng(png, 10, 10);
    const escaped = png.replaceAll(" ", "\\ ");
    expect(pastedImagePaths(`'${png}'`)).toEqual([png]);
    expect(pastedImagePaths(pathToFileURL(png).href)).toEqual([png]);
    if (process.platform !== "win32") expect(pastedImagePaths(escaped)).toEqual([png]);
    // Text, a missing file and a file that isn't an image type as usual.
    expect(pastedImagePaths("look at this")).toBeUndefined();
    expect(pastedImagePaths(join(value.directory, "missing.png"))).toBeUndefined();
    expect(pastedImagePaths(join(value.directory, "config.json"))).toBeUndefined();
  });

  it("attaches in the terminal by paste and Ctrl+V, sends the files with the message, and labels them in the transcript", async () => {
    const value = await setup();
    const png = join(value.directory, "shot.png");
    await writePng(png, 40, 40);
    route(value.faux, () => fauxAssistantMessage("seen"));
    const { harness, root } = await open(value);
    initTheme("dark");
    const screen = new VirtualTerminal(80, 24);
    const sent: [string, string[]][] = [];
    let clipboard = 0;
    const ui: MonchuTui = new MonchuTui(screen, value.directory, {
      submit: (text, _whenBusy, files) => sent.push([text, files.map((file) => file.name)]),
      pasteClipboard: () => clipboard++,
      pasted: (text) => {
        const paths = pastedImagePaths(text);
        if (paths === undefined) return false;
        ui.attachFiles(
          paths.map((path) => ({ name: "shot.png", data: new Uint8Array(path.length) })),
        );
        return true;
      },
      editQueued: () => {},
      abort: () => {},
      exit: () => {},
    });
    const viewport = async () => {
      ui.ui.renderNow();
      return (await screen.flushAndGetViewport()).join("\n");
    };
    const state = await viewState(root, context);
    try {
      ui.apply(state.value);
      ui.start();
      screen.sendInput(`\x1b[200~${png}\x1b[201~`);
      await waitFor(async () => (await viewport()).includes("attached · shot.png"));
      // Text pastes type as before.
      screen.sendInput("\x1b[200~plain text\x1b[201~");
      await waitFor(async () => (await viewport()).includes("plain text"));
      screen.sendInput(process.platform === "win32" ? "\x1bv" : "\x16");
      await waitFor(() => clipboard === 1);
      screen.sendInput("\r");
      await waitFor(() => sent.length === 1);
      expect(sent).toEqual([["plain text", ["shot.png"]]]);
      expect(await viewport()).not.toContain("attached · shot.png");
      // Files alone make a message.
      ui.attachFiles([{ name: "a.pdf", data: new Uint8Array(3) }]);
      screen.sendInput("\r");
      await waitFor(() => sent.length === 2);
      expect(sent[1]).toEqual(["", ["a.pdf"]]);

      const stored = await storeAttachment(value.directory, "shot.png", await readFile(png));
      const input = await attachedInput(value.directory, "look", [stored], {
        processor: images,
        limits: LIMITS,
        budget: 10 * 1024 * 1024,
        held: async () => 0,
      });
      await (await root.submit({ type: "input", content: input.content }, context)).wait(context);
      ui.apply(state.value);
      await waitFor(async () => /attached · shot\.png · \d+ KB · image/.test(await viewport()));
    } finally {
      state.dispose();
      ui.stop();
      await harness.close(context);
    }
  });
});
