import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { connectRemote } from "../src/api/connect.ts";
import { CoreLink, Server, Session, type Principal } from "../src/api/contract.ts";
import { Monchu } from "../src/core/backend.ts";
import { openServerHost } from "../src/server/host.ts";
import { runServer } from "../src/server/server.ts";
import { socketPath } from "../src/server/socket.ts";
import { Log } from "../src/telemetry/log.ts";
import { presentation } from "../src/ui/state.ts";
import {
  cleanup,
  context,
  fauxRole,
  front,
  logText,
  memoryCore,
  memoryDial,
  prepareHome,
  reachedAgain,
  route,
  setup,
  smokeHome,
  textOf,
  waitFor,
} from "./support.ts";

afterEach(cleanup);

async function openServer(opened: (backend: Monchu) => Promise<void> = async () => {}) {
  const value = await setup();
  const home = join(value.directory, "home");
  await mkdir(home);
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({ front: fauxRole, worker: fauxRole, plugins: { classifier: null } }),
  );
  prepareHome(home);
  route(value.faux, (request) => fauxAssistantMessage(`echo: ${textOf(request.messages.at(-1))}`));
  const core = memoryCore(async () => {
    const backend = await Monchu.open(home, value.faux.provider);
    await opened(backend);
    return backend;
  });
  const log = new Log(home);
  let stops = 0;
  let url: string | null = null;
  const server = await openServerHost(core, {
    mode: "background",
    log,
    stop: () => stops++,
    update: () => {},
    web: {
      get url() {
        return url;
      },
      start: async () => (url = "http://127.0.0.1:7420/"),
    },
  });
  const attach = async (principal: Principal) => {
    const dialer = memoryDial(server.host, principal);
    const attached = await connectRemote(dialer.dial, { onError: () => {} });
    if (attached === undefined) throw new Error("Nothing answered");
    return { ...attached, links: dialer.links, closed: dialer.closed };
  };
  return {
    core,
    server,
    attach,
    stops: () => stops,
    close: async () => {
      server.retire();
      await core.stop();
      await server.close();
      // Windows can't remove a home whose log is still being written.
      await log.flushed();
    },
  };
}

describe("server", () => {
  it("starts the core for the first client, and keeps every client's socket across a restart", async () => {
    const { core, attach, close } = await openServer();
    try {
      // Nothing starts the core but a client that needs it.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(core.starts).toBe(0);
      const {
        client,
        closed,
        close: detach,
      } = await attach({
        kind: "client",
        connection: "a",
        person: true,
      });
      expect(core.starts).toBe(1);
      const notices: string[] = [];
      client.onReport((message) => notices.push(message));
      // A page that shows the link as a dot hears its states, and none of its notices.
      const states: string[] = [];
      client.onConnection((state) => states.push(state));
      const quiet: string[] = [];
      client.onReport((message) => quiet.push(message), { connection: false });
      const root = await front(client);
      const view = await root.viewState();
      await root.submit("before", "server:1", "followUp");
      const said = (text: string) =>
        view.value.entries.some((entry) =>
          (entry.model ?? []).some((message) => textOf(message) === `echo: ${text}`),
        );
      await waitFor(() => said("before") && !presentation(view.value).busy);

      // `/restart` replaces the core; the client's link to the server stays, and its view carries on. A new core
      // that answers within a moment is no lost connection: nothing says so.
      await client.restart();
      await waitFor(() => core.starts === 2 && core.status.state === "running");
      expect(
        notices.filter((notice) => /Monchu/.test(notice) && !notice.includes("home file")),
      ).toEqual([]);
      expect(states).toEqual([]);
      expect(
        quiet.filter((notice) => notice.includes("connection") || notice.includes("reconnected")),
      ).toEqual([]);
      expect(closed).toEqual([false]);
      expect(said("before")).toBe(true);
      await reachedAgain(client, root);
      await root.submit("after", "server:2", "followUp");
      await waitFor(() => said("after"));
      view.dispose();
      await detach();
    } finally {
      await close();
    }
  }, 30_000);

  it("reloads the core behind the server, keeping clients' sockets and views", async () => {
    const { core, attach, close } = await openServer();
    try {
      const {
        client,
        closed,
        close: detach,
      } = await attach({
        kind: "client",
        connection: "a",
        person: true,
      });
      const notices: string[] = [];
      client.onReport((message) => notices.push(message));
      const root = await front(client);
      const view = await root.viewState();
      const said = (text: string) =>
        view.value.entries.some((entry) =>
          (entry.model ?? []).some((message) => textOf(message) === `echo: ${text}`),
        );
      await root.submit("before", "server:1", "followUp");
      await waitFor(() => said("before") && !presentation(view.value).busy);

      // A reload builds the extensions again; the client's socket and view stay, and nothing says the core went away.
      expect(await client.reload()).toEqual(["config", "skills", "plugins", "mcp"]);
      await root.submit("reloaded", "server:2", "followUp");
      await waitFor(() => said("reloaded") && !presentation(view.value).busy);
      expect(closed).toEqual([false]);
      expect(
        notices.filter((notice) => /Monchu/.test(notice) && !notice.includes("home file")),
      ).toEqual([]);

      // A new core starts behind the server, on the code it was started with.
      await client.restart();
      await waitFor(() => core.starts === 2 && core.status.state === "running");
      await reachedAgain(client, root);
      await root.submit("restarted", "server:3", "followUp");
      await waitFor(() => said("restarted"));
      view.dispose();
      await detach();
    } finally {
      await close();
    }
  }, 30_000);

  it("tells clients the server's state, lets a person start its web and stop it, and a service login only look", async () => {
    const { attach, stops, close } = await openServer();
    try {
      const person = await attach({ kind: "client", connection: "a", person: true });
      const service = await attach({ kind: "client", connection: "b", person: false });
      await person.client.currentRoot();
      const owner = await person.client.host.get(Server, {}, context);
      expect(owner.status.value).toMatchObject({
        mode: "background",
        core: { state: "running" },
        web: null,
      });
      const viewer = await service.client.host.get(Server, {}, context);
      // A service login only looks: it is granted nothing.
      expect([...viewer.granted]).toEqual([]);
      expect(viewer.stop).toBeUndefined();
      // Through the route, the core grants a person the session's owner methods, and a service login none.
      const sessions = [
        await person.client.host.get(Session, {}, context),
        await service.client.host.get(Session, {}, context),
      ];
      expect(sessions.map((session) => session.granted.has("owner"))).toEqual([true, false]);
      expect(sessions.map((session) => session.update !== undefined)).toEqual([true, false]);
      for (const session of sessions) session.release();
      const { web, stop } = owner;
      if (web === undefined || stop === undefined) throw new Error("A person may start and stop");
      // `monchu --web` on a running server: it serves the web client from then on, and every client sees it.
      expect(await web(context)).toBe("http://127.0.0.1:7420/");
      await waitFor(() => viewer.status.value.web === "http://127.0.0.1:7420/");
      await stop(context);
      await waitFor(() => stops() === 1);
      owner.release();
      viewer.release();
      await person.close();
      await service.close();
    } finally {
      await close();
    }
  });
});

describe("server that starts its core itself", () => {
  it("holds the core's link with no client, as a core whose link nobody takes would close itself", async () => {
    const { core, server, close } = await openServer();
    try {
      await server.startCore();
      expect(core.starts).toBe(1);
      // The route took the new core's link: the server's own hold reached it.
      await waitFor(() => core.host?.references(CoreLink).value.length === 1);
    } finally {
      await close();
    }
  }, 30_000);
});

describe("server with a core that can't start", () => {
  it("says why, and starts it again only after a growing wait, however often clients ask", async () => {
    let opens = 0;
    const { attach, close } = await openServer(async (backend) => {
      opens++;
      await backend.close();
      throw new Error("store unreadable");
    });
    const person = { kind: "client" as const, connection: "a", person: true };
    try {
      await expect(attach(person)).rejects.toThrow("store unreadable");
      expect(opens).toBe(1);
      // Asked again at once, as a page and each of its references do: no new core, the reason and when it's next tried.
      await expect(attach(person)).rejects.toThrow(/store unreadable · next try in 2s/);
      expect(opens).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 2100));
      await expect(attach(person)).rejects.toThrow("store unreadable");
      expect(opens).toBe(2);
      await expect(attach(person)).rejects.toThrow(/next try in 4s/);
    } finally {
      await close();
    }
  }, 30_000);
});

describe("server after a lost core link", () => {
  it("replaces a core whose link closed, so a new client still reaches one", async () => {
    const { core, attach, close } = await openServer();
    try {
      const first = await attach({ kind: "client", connection: "a", person: true });
      await first.client.currentRoot();
      await first.close();
      // Android froze both processes past the ping timeout: the link closes, the core process runs on.
      (await core.start()).close();
      const second = await attach({ kind: "client", connection: "b", person: true });
      expect(core.starts).toBe(2);
      const root = await front(second.client);
      const view = await root.viewState();
      await root.submit("after", "server:lost", "followUp");
      await waitFor(() =>
        view.value.entries.some((entry) =>
          (entry.model ?? []).some((message) => textOf(message) === "echo: after"),
        ),
      );
      view.dispose();
      await second.close();
    } finally {
      await close();
    }
  }, 30_000);

  it("starts no core for an ask that waited on the lost one while the server began to stop", async () => {
    const { core, server, attach, close } = await openServer();
    try {
      const { client, close: detach } = await attach({
        kind: "client",
        connection: "a",
        person: true,
      });
      await client.currentRoot();
      (await core.start()).close();
      // The client's references ask for a core again, and wait a moment for this one to end.
      await new Promise((resolve) => setTimeout(resolve, 300));
      server.retire();
      await core.stop();
      await new Promise((resolve) => setTimeout(resolve, 2500));
      expect(core.starts).toBe(1);
      await detach();
    } finally {
      await close();
    }
  }, 30_000);
});

/**
 * A server in this process over real smoke cores. Each core adds a line to `starts` once it is ready, and ends once
 * `end` exists, with that file's exit code.
 */
async function serveCores(ends: number | undefined) {
  const home = await smokeHome();
  const starts = join(home, "starts.txt");
  const end = join(home, "end.txt");
  const entry = join(home, "core.mjs");
  const main = new URL("../src/main.ts", import.meta.url).href;
  await writeFile(
    entry,
    `import { appendFileSync, existsSync, readFileSync } from "node:fs";
for (const key of Object.keys(process.env)) if (key.startsWith("MONCHU_") && key !== "MONCHU_RECOVERY") delete process.env[key];
Object.assign(process.env, { MONCHU_DEV_FAUX: "1", MONCHU_DEV_HOME: ${JSON.stringify(home)}, PI_OFFLINE: "1" });
const send = process.send.bind(process);
process.send = (message, ...rest) => {
  if (message === "monchu:ready") {
    appendFileSync(${JSON.stringify(starts)}, "start\\n");
    // Once its link is up, as a core that fails while it works.
    setTimeout(() => setInterval(() => existsSync(${JSON.stringify(end)}) && process.exit(Number(readFileSync(${JSON.stringify(end)}, "utf8"))), 20), 500);
  }
  return send(message, ...rest);
};
await import(${JSON.stringify(main)});
`,
  );
  if (ends !== undefined) await writeFile(end, String(ends));
  const signal = Promise.withResolvers<string>();
  const said: string[] = [];
  const ended = runServer({
    home,
    mode: "serve",
    web: false,
    core: { entry, args: ["__core"] },
    firstCoreEnv: {},
    env: {},
    signal: signal.promise,
    say: (line) => said.push(line),
  });
  return {
    home,
    said,
    ended,
    signal: signal.resolve,
    endCore: (code: number) => writeFile(end, String(code)),
    starts: async () => (await readFile(starts, "utf8").catch(() => "")).split("\n").length - 1,
  };
}

describe("supervising the core", () => {
  it("waits longer before each start of a core that keeps crashing, and leaves it after five", async () => {
    const began = Date.now();
    const server = await serveCores(1);
    try {
      const crashes = async () =>
        (await logText(server.home)).split("\n").filter((line) => line === "core crashed").length;
      await waitFor(() => server.said.some((line) => line.includes("keeps crashing")), 60_000);
      expect(await crashes()).toBe(6);
      // Its waits alone, one to eight seconds, add up to fifteen.
      expect(Date.now() - began).toBeGreaterThan(15_000);
      await new Promise((resolve) => setTimeout(resolve, 5000));
      expect(await server.starts()).toBe(6);
    } finally {
      server.signal("SIGTERM");
      await server.ended;
    }
  }, 120_000);

  it("starts no core while it stops, when the signal ended the core too and a client no longer answers", async () => {
    const server = await serveCores(undefined);
    await waitFor(() => server.said.some((line) => line.startsWith("core ready")), 30_000);
    await new Promise((resolve) => setTimeout(resolve, 600));
    // A client that never answers a close, like a page on a phone that sleeps.
    const silent = connect(socketPath(server.home));
    silent.on("error", () => {});
    silent.write(
      "GET /api HTTP/1.1\r\nHost: monchu\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\n\r\n",
    );
    await once(silent, "data");
    await server.endCore(0);
    server.signal("SIGTERM");
    await server.ended;
    silent.destroy();
    // A core started meanwhile would be ready by now.
    await new Promise((resolve) => setTimeout(resolve, 5000));
    expect(await server.starts()).toBe(1);
  }, 30_000);
});
