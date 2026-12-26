import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { connectRemote } from "../src/api/connect.ts";
import { CoreLink, Server, Session, type Principal } from "../src/api/contract.ts";
import { Monchu } from "../src/core/backend.ts";
import { openServerHost } from "../src/server/host.ts";
import { Log } from "../src/telemetry/log.ts";
import { presentation } from "../src/ui/state.ts";
import {
  cleanup,
  context,
  fauxRole,
  front,
  memoryCore,
  memoryDial,
  prepareHome,
  route,
  setup,
  textOf,
  waitFor,
} from "./support.ts";

afterEach(cleanup);

async function openServer(opened: (backend: Monchu) => void = () => {}) {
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
    opened(backend);
    return backend;
  });
  let stops = 0;
  let url: string | null = null;
  const server = await openServerHost(core, {
    mode: "background",
    log: new Log(home),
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

      // A reload swaps the core's code; the client's socket and view stay, and nothing says the core went away.
      expect(await client.reload()).toEqual(["extensions", "session"]);
      await root.submit("reloaded", "server:2", "followUp");
      await waitFor(() => said("reloaded") && !presentation(view.value).busy);
      expect(closed).toEqual([false]);
      expect(
        notices.filter((notice) => /Monchu/.test(notice) && !notice.includes("home file")),
      ).toEqual([]);

      // A new core starts behind the server, on the code it was started with.
      await client.restart();
      await waitFor(() => core.starts === 2 && core.status.state === "running");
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
    const cores: Monchu[] = [];
    const { core, server, close } = await openServer((backend) => cores.push(backend));
    try {
      await server.startCore();
      expect(core.starts).toBe(1);
      // The route took the new core's link: the server's own hold reached it.
      await waitFor(() => cores[0]?.host.references(CoreLink).value.length === 1);
    } finally {
      await close();
    }
  }, 30_000);
});

describe("server with a core that can't start", () => {
  it("says why, and starts it again only after a growing wait, however often clients ask", async () => {
    let opens = 0;
    const { attach, close } = await openServer((backend) => {
      opens++;
      void backend.close();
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
});
