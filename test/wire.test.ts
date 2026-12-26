import { createProvider, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { memberNames, type Contract, type Message } from "@earendil-works/chord";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { UPLOAD_CHUNK_BYTES } from "../src/api/attachments.ts";
import { connectRemote, OUTDATED_CORE } from "../src/api/connect.ts";
import { Root, Session, type Principal } from "../src/api/contract.ts";
import { shortId } from "../src/api/ids.ts";
import { noticeText, rootNoticeText, systemNoticeText } from "../src/api/notices.ts";
import { Monchu } from "../src/core/backend.ts";
import { MemoryStore } from "../src/core/secrets/vault.ts";
import { openCoreHost, type CoreHost } from "../src/server/host.ts";
import { presentation } from "../src/ui/state.ts";
import {
  cleanup,
  context,
  fauxRole,
  front,
  memoryDial,
  prepareHome,
  route,
  setup,
  tamper,
  textOf,
  waitFor,
} from "./support.ts";

afterEach(cleanup);

const person = (connection: string): Principal => ({ kind: "client", connection, person: true });

/** A core over a test home, whose faux provider also takes an API key login. */
async function openCore() {
  const value = await setup();
  const home = join(value.directory, "home");
  await mkdir(home);
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({ front: fauxRole, worker: fauxRole, plugins: { classifier: null } }),
  );
  prepareHome(home);
  const provider = createProvider({
    id: value.faux.provider.id,
    models: value.faux.models,
    api: value.faux.provider,
    auth: {
      apiKey: {
        name: "Test key",
        resolve: async () => ({ auth: {} }),
        login: async (interaction) => ({
          type: "api_key",
          key: await interaction.prompt({ type: "secret", message: "Test key" }),
        }),
      },
    },
  });
  route(value.faux, async (request, options) => {
    const text = textOf(request.messages.at(-1));
    const signal = options?.signal;
    if (text === "hold" && signal !== undefined && !signal.aborted) await once(signal, "abort");
    return fauxAssistantMessage(`echo: ${text}`);
  });
  const backend = await Monchu.open(home, provider, { secretStore: new MemoryStore() });
  const host = await openCoreHost(backend);
  return {
    backend,
    host,
    close: async () => {
      await host.close(context);
      await backend.close();
    },
  };
}

async function attach(
  host: CoreHost,
  principal: Principal | (() => Principal),
  rewrite: Parameters<typeof tamper>[1] = {},
  /** Redials wait for it: a core that is still restarting. */
  redial: Promise<void> = Promise.resolve(),
) {
  const dialer = memoryDial(host, principal, (link) => tamper(link, rewrite));
  let dials = 0;
  const dial = async () => {
    if (dials++ > 0) await redial;
    return dialer.dial();
  };
  const attached = await connectRemote(dial, { onError: () => {} });
  if (attached === undefined) throw new Error("Nothing answered");
  return { ...attached, links: dialer.links };
}

/** A method's index on a link: into the sorted names of every method of the contract, as a person's binding has them. */
function methodIndex(type: Contract, name: string): number {
  const index = memberNames(type).methods.toSorted().indexOf(name);
  if (index < 0) throw new Error(`No method ${name}`);
  return index;
}

/** A part's JSON value, as the codec gives it: text, or UTF-8 bytes. */
function partValue(part: unknown): unknown {
  if (typeof part === "string") return JSON.parse(part);
  if (part instanceof Uint8Array) return JSON.parse(new TextDecoder().decode(part));
  throw new Error("A compressed part");
}

/** The next call message rewritten to call `method` with `args`, as a client outside the contract would send it. */
function calling(method: number, args?: unknown): (message: Message) => Message {
  let done = false;
  return (message) => {
    if (done || message.kind !== "call") return message;
    done = true;
    return { ...message, method, ...(args === undefined ? {} : { args: JSON.stringify(args) }) };
  };
}

/** Records the ids of the holds a client opens for type `name`, passing every message on. */
function holdsOf(name: string, holds: Set<number>): (message: Message) => Message {
  return (message) => {
    if (message.kind === "hold" && message.type === name) holds.add(message.hold);
    return message;
  };
}

describe("wire", () => {
  it("a stop hands back the user's queued messages and answers each one a bridge sent to keep", async () => {
    const core = await openCore();
    const user = await attach(core.host, person("user"));
    const bridge = await attach(core.host, person("bridge"));
    try {
      const id = await user.client.currentRoot();
      const mine = user.client.root(id);
      const theirs = bridge.client.root(id);
      const view = await mine.viewState();
      try {
        await mine.submit("reply: first", "u:0", "followUp");
        await waitFor(() => !presentation(view.value).busy && view.value.entries.length > 1);
        const said = view.value.entries.at(-1);
        if (said === undefined) throw new Error("The front said nothing");
        await mine.submit("hold", "u:1", "followUp");
        await waitFor(() => presentation(view.value).busy);
        await theirs.submit("chat one", "b:1", "followUp", [], "keep");
        await mine.submit("mine", "u:2", "followUp");
        // Pasted from the transcript with a question under it: the words are the user's all the same.
        const pasted = [
          `${systemNoticeText("home check", "2 problems")}\nwhat is this?`,
          `${noticeText({ name: "w", status: "completed", text: "done" })}\nis it?`,
          `${rootNoticeText({ from: id, label: "other", kind: "message", text: "hi" })}\nwho?`,
        ];
        for (const [index, text] of pasted.entries())
          await mine.submit(text, `u:pasted:${index}`, "followUp");
        await theirs.reply(shortId(said.id), "chat two", "b:2", "followUp", [], "keep");
        await waitFor(() => presentation(view.value).queue.length === 6);

        expect(await mine.abort()).toEqual(["mine", ...pasted]);

        const texts = (role: string) =>
          view.value.entries.flatMap(({ model }) =>
            model?.[0]?.role === role ? [textOf(model[0])] : [],
          );
        await waitFor(() => texts("assistant").at(-1)?.includes("chat two") === true);
        const [one, two] = texts("user").slice(-2);
        expect(texts("user")).toHaveLength(4);
        expect(one).toBe("chat one");
        expect(two).toContain("chat two");
        // A turn each, so a bridge can tell which message an answer is to.
        expect(texts("assistant").slice(-2)).toEqual([`echo: ${one}`, `echo: ${two}`]);
        // Sent again after a dropped link, it isn't taken twice.
        await theirs.submit("chat one", "b:1", "followUp", [], "keep");
        await mine.submit("after", "u:3", "followUp");
        await waitFor(() => texts("assistant").at(-1) === "echo: after");
        expect(texts("user").filter((text) => text === "chat one")).toHaveLength(1);
      } finally {
        view.dispose();
      }
    } finally {
      await bridge.close();
      await user.close();
      await core.close();
    }
  });

  it("runs a call only with arguments that pass its schema, and only a method of the binding", async () => {
    const core = await openCore();
    let rewrite: (message: Message) => Message = (message) => message;
    const { client, close } = await attach(core.host, person("a"), {
      send: (message) => rewrite(message),
    });
    try {
      const root = client.root(await client.currentRoot());
      expect(await root.workers()).toEqual([]);
      const submit = methodIndex(Root, "submit");
      rewrite = calling(submit, { message: 42, requestId: "r", whenBusy: "followUp" });
      await expect(root.workers()).rejects.toMatchObject({ code: "invalid", reason: "args" });
      rewrite = calling(submit, { message: "hi", requestId: "r", whenBusy: "later" });
      await expect(root.workers()).rejects.toMatchObject({ code: "invalid", reason: "args" });
      rewrite = calling(submit, { message: "hi", requestId: "r", whenBusy: "followUp", extra: 1 });
      await expect(root.workers()).rejects.toMatchObject({ code: "invalid", reason: "args" });
      rewrite = (message) => message;
      await root.submit("checked", "r:1", "followUp");
      expect(await root.workers()).toEqual([]);
    } finally {
      await close();
      await core.close();
    }
  });

  it("refuses a core that speaks another protocol", async () => {
    const core = await openCore();
    try {
      const hello = (message: Message): Message =>
        message.kind === "hello" ? { ...message, protocol: message.protocol + 1 } : message;
      // The core says another version: the client refuses it, and learns it is outdated.
      await expect(attach(core.host, person("b"), { receive: hello })).rejects.toThrow(
        OUTDATED_CORE,
      );
      // The client says another version: the core refuses it and closes.
      await expect(attach(core.host, person("a"), { send: hello })).rejects.toThrow(
        "Connection to Monchu lost",
      );
    } finally {
      await core.close();
    }
  });

  it("sends a view's snapshot, then ops that rebuild it", async () => {
    const core = await openCore();
    const holds = new Set<number>();
    const seen: string[] = [];
    const { client, close } = await attach(core.host, person("a"), {
      send: holdsOf("monchu.conversation", holds),
      receive: (message) => {
        if (message.kind === "bound" && message.holds.some((entry) => holds.has(entry.hold)))
          seen.push("bound");
        if (message.kind === "state" && message.holds.some((entry) => holds.has(entry.hold)))
          seen.push("state");
        return message;
      },
    });
    try {
      const root = await front(client);
      const view = await root.viewState();
      await root.submit("hello over the wire", "wire:1", "followUp");
      const local = await (await front(core.backend)).viewState();
      await waitFor(
        () =>
          view.value.entries.some((entry) =>
            (entry.model ?? []).some((message) => textOf(message) === "echo: hello over the wire"),
          ) &&
          !presentation(local.value).busy &&
          !presentation(view.value).busy,
      );
      await waitFor(() => JSON.stringify(view.value) === JSON.stringify(local.value));
      expect(seen[0]).toBe("bound");
      expect(seen.slice(1).every((kind) => kind === "state")).toBe(true);
      expect(seen.length).toBeGreaterThan(2);
      local.dispose();
      view.dispose();
    } finally {
      await close();
      await core.close();
    }
  });

  it("keeps the last values through a reconnect, fails calls meanwhile, then picks up fresh", async () => {
    const core = await openCore();
    const back = Promise.withResolvers<void>();
    const { client, close, links } = await attach(core.host, person("a"), {}, back.promise);
    try {
      const id = await client.currentRoot();
      const labels: string[] = [];
      const stop = await client.watchRoots((roots) => {
        const label = roots.find((root) => root.id === id)?.label;
        if (label !== undefined && label !== "" && labels.at(-1) !== label) labels.push(label);
      });
      await client.renameRoot(id, "first");
      await waitFor(() => labels.at(-1) === "first");
      const notices: string[] = [];
      const stopNotices = client.onReport((message) => notices.push(message));

      // The core drops the connection, as a restart does, and answers again only later.
      links[0]?.close();
      await waitFor(() => notices.includes("connection to Monchu lost · reconnecting"));
      await expect(client.renameRoot(id, "lost")).rejects.toThrow("Not connected to Monchu");
      await core.backend.renameRoot(id, "while away");
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(labels.at(-1)).toBe("first");
      expect(client.release.version).toBe(core.backend.release.version);
      back.resolve();
      await waitFor(() => notices.includes("reconnected to Monchu"));
      await waitFor(() => labels.at(-1) === "while away");
      await client.renameRoot(id, "back");
      await waitFor(() => labels.at(-1) === "back");
      expect(labels).toEqual(["first", "while away", "back"]);
      stop();
      stopNotices();
    } finally {
      await close();
      await core.close();
    }
  });

  it("tells a client whose contracts the core outgrew that it is outdated, without waiting", async () => {
    const core = await openCore();
    const holds = new Set<number>();
    let outgrown = false;
    const errors: string[] = [];
    const dialer = memoryDial(core.host, person("a"), (link) =>
      tamper(link, {
        send: holdsOf("monchu.session", holds),
        // As a core updated to a new Session version answers this client's reference.
        receive: (message) => {
          if (!outgrown || message.kind !== "state") return message;
          const entry = message.holds.find((each) => holds.has(each.hold));
          if (entry === undefined) return message;
          return {
            kind: "failed",
            hold: entry.hold,
            cause: {
              kind: "waiting",
              error: { kind: "chord", error: { code: "contract_mismatch", message: "changed" } },
            },
          };
        },
      }),
    );
    const attached = await connectRemote(dialer.dial, {
      onError: (error) => errors.push(error.message),
    });
    try {
      const id = await attached?.client.currentRoot();
      if (id === undefined) throw new Error("Nothing answered");
      outgrown = true;
      await core.backend.renameRoot(id, "outgrown");
      await waitFor(() => errors.length > 0, 2000);
      expect(errors).toEqual([OUTDATED_CORE]);
    } finally {
      await attached?.close();
      await core.close();
    }
  });

  it("tells a client whose first message to a root meets an outgrown contract that it is outdated", async () => {
    const core = await openCore();
    const holds = new Set<number>();
    // As a core already on a new Root version answers this client, whose Session it still serves.
    const dialer = memoryDial(core.host, person("a"), (link) =>
      tamper(link, {
        send: holdsOf("monchu.root", holds),
        receive: (message) => {
          if (message.kind !== "bound") return message;
          const entry = message.holds.find((each) => holds.has(each.hold));
          if (entry === undefined) return message;
          return {
            kind: "failed",
            hold: entry.hold,
            cause: {
              kind: "waiting",
              error: { kind: "chord", error: { code: "contract_mismatch", message: "changed" } },
            },
          };
        },
      }),
    );
    const errors: string[] = [];
    const attached = await connectRemote(dialer.dial, {
      onError: (error) => errors.push(error.message),
    });
    if (attached === undefined) throw new Error("Nothing answered");
    try {
      const root = attached.client.root(await attached.client.currentRoot());
      await expect(root.submit("hello", "o:1", "followUp")).rejects.toThrow("changed");
      expect(errors).toEqual([OUTDATED_CORE]);
    } finally {
      await attached.close();
      await core.close();
    }
  });

  it("tells a client the core refuses from its first reference that it is outdated", async () => {
    const core = await openCore();
    const holds = new Set<number>();
    // As a core already on a new Session version answers this client's first hold.
    const dialer = memoryDial(core.host, person("a"), (link) =>
      tamper(link, {
        send: holdsOf("monchu.session", holds),
        receive: (message) => {
          if (message.kind !== "bound") return message;
          const entry = message.holds.find((each) => holds.has(each.hold));
          if (entry === undefined) return message;
          return {
            kind: "failed",
            hold: entry.hold,
            cause: {
              kind: "waiting",
              error: { kind: "chord", error: { code: "contract_mismatch", message: "changed" } },
            },
          };
        },
      }),
    );
    try {
      await expect(connectRemote(dialer.dial, { onError: () => {} })).rejects.toThrow(
        OUTDATED_CORE,
      );
    } finally {
      await core.close();
    }
  });

  it("uploads an attachment through dropped connections, before it starts and between its chunks", async () => {
    const core = await openCore();
    const back = Promise.withResolvers<void>();
    let cut: (() => void) | undefined;
    const upload = methodIndex(Root, "upload");
    const { client, close, links } = await attach(
      core.host,
      person("a"),
      {
        // The second chunk never arrives: the link drops under it, as a phone suspending the page does.
        send: (message) => {
          if (cut === undefined || message.kind !== "call" || message.method !== upload)
            return message;
          const args = partValue(message.args);
          if (typeof args !== "object" || args === null || !("offset" in args) || args.offset === 0)
            return message;
          queueMicrotask(cut);
          cut = undefined;
          return undefined;
        },
      },
      back.promise,
    );
    try {
      const root = client.root(await client.currentRoot());
      const notices: string[] = [];
      const stopNotices = client.onReport((message) => notices.push(message));
      const bytes = new Uint8Array(UPLOAD_CHUNK_BYTES + 1000).map((_, index) => index % 251);
      const stored = (attachment: { id: string }) =>
        readFile(join(core.backend.home, "attachments", attachment.id));

      // Picked while the connection is down: the upload waits for it instead of failing.
      links[0]?.close();
      await waitFor(() => notices.includes("connection to Monchu lost · reconnecting"));
      const waiting = root.attach("picked.bin", bytes);
      back.resolve();
      await waitFor(() => notices.includes("reconnected to Monchu"));
      const first = await waiting;
      expect(first).toMatchObject({ name: "picked.bin", size: bytes.length });
      expect((await stored(first)).equals(bytes)).toBe(true);

      // Dropped between chunks: the chunk goes again once the core is back.
      notices.length = 0;
      cut = () => links.at(-1)?.close();
      const second = root.attach("cut.bin", bytes);
      expect(await second).toMatchObject({ name: "cut.bin", size: bytes.length });
      expect((await stored(await second)).equals(bytes)).toBe(true);
      stopNotices();
    } finally {
      await close();
      await core.close();
    }
  });

  it("answers a slow client's calls while its state waits, and catches it up once it reads", async () => {
    const core = await openCore();
    // The client's acknowledgements of what it got stall, as one's behind a stalled tunnel do, and go on, in order,
    // with what it sends next once the tunnel is back.
    let stalled = false;
    const held: Message[] = [];
    const { client, close } = await attach(core.host, person("a"), {
      send: (message) => {
        if (stalled && message.kind === "ack") {
          held.push(message);
          return undefined;
        }
        return held.splice(0).concat(message);
      },
    });
    try {
      const root = await front(client);
      const view = await root.viewState();
      stalled = true;
      // Enough streamed text to fill the window many times over.
      const long = "x".repeat(400_000);
      await root.submit(long, "slow:1", "followUp");
      const local = await (await front(core.backend)).viewState();
      await waitFor(() => !presentation(local.value).busy && local.value.entries.length > 1);
      // The state it hasn't read waits for it.
      expect(JSON.stringify(view.value).length).toBeLessThan(JSON.stringify(local.value).length);
      // Calls never wait behind state: an answer comes with the state the call saw.
      expect(await root.workers()).toEqual([]);
      stalled = false;
      await root.submit("again", "slow:2", "followUp");
      await waitFor(() => JSON.stringify(view.value) === JSON.stringify(local.value), 20_000);
      local.dispose();
      view.dispose();
    } finally {
      await close();
      await core.close();
    }
  }, 30_000);

  it("keeps each connection's logins its own, and a service login can't update", async () => {
    const core = await openCore();
    const owner = await attach(core.host, person("owner"));
    let rewrite: (message: Message) => Message = (message) => message;
    const stranger = await attach(core.host, person("stranger"), {
      send: (message) => rewrite(message),
    });
    const service = await attach(core.host, {
      kind: "client",
      connection: "service",
      person: false,
    });
    try {
      const prompted = Promise.withResolvers<string>();
      const answer = Promise.withResolvers<string>();
      const login = owner.client.login("faux", "api_key", {
        prompt: (prompt) => {
          prompted.resolve(prompt.type);
          return answer.promise;
        },
        notify: () => {},
      });
      expect(await prompted.promise).toBe("secret");
      // Another connection can't answer it: the login is the owner's connection's alone.
      rewrite = calling(methodIndex(Session, "loginAnswer"), {
        login: "1",
        prompt: 1,
        value: "stolen",
      });
      await expect(stranger.client.jobs()).rejects.toThrow("No login 1 on this connection");
      rewrite = (message) => message;
      answer.resolve("owner-key");
      await login;

      await expect(service.client.update("edge")).rejects.toThrow(
        "Only a person's login can update Monchu, not a service token",
      );
    } finally {
      await owner.close();
      await stranger.close();
      await service.close();
      await core.close();
    }
  });

  it("keeps a login through a dropped connection, for the client's next one to finish", async () => {
    const core = await openCore();
    const back = Promise.withResolvers<void>();
    let dials = 0;
    // Every socket is a new connection, as the server stamps them.
    const { client, close, links } = await attach(
      core.host,
      () => person(`phone-${dials++}`),
      {},
      back.promise,
    );
    try {
      const notices: string[] = [];
      const stopNotices = client.onReport((message) => notices.push(message));
      const prompted = Promise.withResolvers<void>();
      const answer = Promise.withResolvers<string>();
      const login = client.login("faux", "api_key", {
        prompt: () => {
          prompted.resolve();
          return answer.promise;
        },
        notify: () => {},
      });
      await prompted.promise;
      // The page goes away to fetch the key, and its socket with it.
      links[0]?.close();
      await waitFor(() => notices.includes("connection to Monchu lost · reconnecting"));
      back.resolve();
      await waitFor(() => notices.includes("reconnected to Monchu"));
      answer.resolve("fetched-key");
      await login;
      expect(dials).toBeGreaterThan(1);
      const auth: unknown = JSON.parse(
        await readFile(join(core.backend.home, "auth.json"), "utf8"),
      );
      expect(auth).toEqual({ faux: { type: "api_key", key: "fetched-key" } });

      // Declining a prompt cancels the login rather than failing it.
      await expect(
        client.login("faux", "api_key", {
          prompt: () => Promise.reject(new Error("closed")),
          notify: () => {},
        }),
      ).rejects.toThrow("Login cancelled");
      stopNotices();
    } finally {
      await close();
      await core.close();
    }
  });

  it("never lets a service login reach update or the secret methods, even sent by hand", async () => {
    const core = await openCore();
    let rewrite: (message: Message) => Message = (message) => message;
    const service = await attach(
      core.host,
      { kind: "client", connection: "service", person: false },
      { send: (message) => rewrite(message) },
    );
    const owner = ["setSecret", "deleteSecret", "declineSecret", "update"];
    try {
      // The core granted it the session without `owner`: its reference has none of them.
      const session = await service.client.host.get(Session, {}, context);
      expect(session.granted.has("owner")).toBe(false);
      expect(
        owner.filter((name) => name in session && Reflect.get(session, name) !== undefined),
      ).toEqual([]);
      session.release();
      // Sent by hand at the indexes a person's session has them, each lands on another of its own methods, or on none.
      const sent = {
        setSecret: { input: { name: "STOLEN", kind: "value", value: "stolen-value" } },
        deleteSecret: { name: "STOLEN" },
        declineSecret: { name: "STOLEN" },
        update: { release: "edge" },
      };
      for (const [name, args] of Object.entries(sent)) {
        await waitFor(() => service.client.connected);
        rewrite = calling(methodIndex(Session, name), args);
        await expect(service.client.jobs()).rejects.toThrow();
        rewrite = (message) => message;
      }
      const names: string[] = [];
      const stop = await core.backend.watchSecrets((state) =>
        names.push(...state.secrets.map((secret) => secret.name)),
      );
      stop();
      expect(names).not.toContain("STOLEN");
      expect(core.backend.release.updating).toBeNull();
    } finally {
      await service.close();
      await core.close();
    }
  });

  it("takes a secret from a person only, never echoing its value", async () => {
    const core = await openCore();
    const owner = await attach(core.host, person("owner"));
    let rewrite: (message: Message) => Message = (message) => message;
    const ownerByHand = await attach(core.host, person("by-hand"), {
      send: (message) => rewrite(message),
    });
    const service = await attach(core.host, {
      kind: "client",
      connection: "service",
      person: false,
    });
    const value = "wire-secret-value-123";
    try {
      const states: string[] = [];
      const stop = await owner.client.watchSecrets((state) => states.push(JSON.stringify(state)));
      await expect(
        owner.client.setSecret({ name: "WIRE_TOKEN", kind: "value", value }),
      ).resolves.toBeUndefined();
      await waitFor(() => states.some((state) => state.includes("WIRE_TOKEN")));
      expect(states.join("\n")).not.toContain(value);
      stop();

      await expect(
        service.client.setSecret({ name: "STOLEN", kind: "value", value }),
      ).rejects.toThrow("Only a person's login can change secrets, not a service token");
      // A malformed entry is refused without quoting the value back.
      rewrite = calling(methodIndex(Session, "setSecret"), {
        input: { name: "BAD", kind: "other", value },
      });
      const refused = await ownerByHand.client.restart().then(
        () => "",
        (error: unknown) => JSON.stringify(error) + String(error),
      );
      expect(refused).toMatch(/invalid/);
      expect(refused).not.toContain(value);
    } finally {
      await owner.close();
      await ownerByHand.close();
      await service.close();
      await core.close();
    }
  });
});
