/**
 * Monchu's Chord hosts. The core's host serves the backend through the wire's facet. The server's host is what clients
 * connect to: it relays their references to the core through a route that starts the core when one is needed, and
 * serves `Server`. Connections come in through `socket.ts` and `web.ts`, which stamp each one's principal and hand its
 * socket to an `Ingress`.
 */
import {
  allow,
  constant,
  createHost,
  defineFacet,
  TellingLink,
  webSocketLink,
  type Host,
  type HostError,
  type Link,
  type Watchable,
  type WebSocketLike,
} from "@earendil-works/chord";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import {
  CoreHost,
  CoreLink,
  Root,
  Server,
  Session,
  ServerHost,
  type Principal,
  type Revocation,
  type ServerStatus,
} from "../api/contract.ts";
import type { Monchu } from "../core/backend.ts";
import { HOST_OPTIONS, hostErrorText } from "../core/host-options.ts";
import type { UpdatePlan } from "../core/update.ts";
import type { Log } from "../telemetry/log.ts";
import { coreFacet } from "./core.ts";

export type CoreHost = Host<Principal, Revocation>;

const context = BACKGROUND_CONTEXT;

const failures = (log: Log) => (error: unknown) =>
  log.write("warn", "server.chord", "background failure", {
    reason: error instanceof Error ? error.message : String(error),
  });

const hostFailures = (log: Log) => (error: HostError) =>
  log.write("warn", "server.chord", "background failure", { reason: hostErrorText(error) });

/**
 * Serve a running backend on its core host: the core's own facet and the wire's. The backend closes the host when it
 * closes. `upstream` is the link to the server when the core runs as its child, connected before the facets load.
 */
export async function openCoreHost(backend: Monchu, upstream?: Link): Promise<CoreHost> {
  const host = backend.host;
  if (upstream !== undefined)
    host.connect(upstream, { principal: { kind: "server" }, trusted: true }, context);
  // By URL, so each reload imports a fresh copy: TypeScript from source, JavaScript once built.
  await backend.loadFacets(
    coreFacet(backend),
    [new URL(`./session.${import.meta.url.endsWith(".ts") ? "ts" : "js"}`, import.meta.url)],
    () => probe(host, backend),
  );
  return host;
}

/** How long a reload's new wire code has to serve its first objects. */
const PROBE_MS = 10_000;

/**
 * A reload's check of the wire's new code: what every client opens first (the session, the current root) goes live on
 * it. Objects of the core's own, released at once; the views, which mark a root seen, are left out.
 */
async function probe(host: CoreHost, backend: Monchu): Promise<void> {
  const within = withAbortSignal(AbortSignal.timeout(PROBE_MS), context);
  const options = { readyTimeout: PROBE_MS };
  const root = await backend.currentRoot();
  const session = await host.get(Session, {}, within, options);
  try {
    (await host.get(Root, { root }, within, options)).release();
  } finally {
    session.release();
  }
}

/** Where authenticated client sockets go: the host that serves them, which counts them. */
export type Ingress = {
  /** Serve one socket, every request on it acting as `principal`; resolves when it closes, with which side closed it. */
  accept(socket: WebSocketLike, principal: Principal): Promise<"client" | "server">;
  /** Close a client connection and dispose what it opened, as when its login is revoked. */
  revoke(connection: string): void;
};

/** Accept one client socket on `host`; resolves once it closes, with which side closed it. */
function acceptOn(
  host: CoreHost,
  socket: WebSocketLike,
  principal: Principal,
): Promise<"client" | "server"> {
  const closed = Promise.withResolvers<"client" | "server">();
  const link = new TellingLink(webSocketLink(socket), {
    linkLost: () => closed.resolve("server"),
    linkClosed: () => closed.resolve("client"),
  });
  host.accept(link, { principal }, context);
  return closed.promise;
}

/** Clients straight onto a host: the core's own, in tests and when nothing sits between them. */
export function ingress(host: CoreHost): Ingress {
  return {
    accept: (socket, principal) => acceptOn(host, socket, principal),
    revoke: (connection) => host.revoke({ connection }, context),
  };
}

/** The core process as the server runs it: started on demand, replaced for `/restart`, stopped when idle. */
export type CoreProcess = {
  /** The link to a running core, started first when none runs; one core at a time. */
  start(): Promise<Link>;
  /** Close the core gracefully, then start a new one. */
  replace(): Promise<void>;
  stop(): Promise<void>;
  readonly status: ServerStatus["core"];
  /** Hears each change of `status`. */
  onStatus(listener: () => void): void;
};

export type ServerHost = {
  readonly host: CoreHost;
  /** Start the core now, as `serve` does, rather than when a client first needs it. */
  startCore(): Promise<void>;
  /** Start no core any more, for anyone: the server stops. Call it before stopping the core. */
  retire(): void;
  readonly ingress: Ingress;
  readonly status: ServerStatus;
  /** Hears each change of `status`. */
  onStatus(listener: (status: ServerStatus) => void): () => void;
  close(): Promise<void>;
};

/** How long a core whose link closed has to exit on its own before the server replaces it. */
const LINK_GRACE_MS = 2000;

/** A core's link as the server tracks it: whether it closed, which a new core's link never is. */
type Tracked = { readonly link: Link; closed: boolean };

/**
 * The server's host over a core process. `stop` is what a person's `monchu stop` asks for: the caller stops the core
 * and exits. `web` serves the web client, once, when a person asks for it.
 */
export async function openServerHost(
  core: CoreProcess,
  options: {
    mode: ServerStatus["mode"];
    log: Log;
    stop(): void;
    update(plan: UpdatePlan): void;
    web: { readonly url: string | null; start(): Promise<string> };
  },
): Promise<ServerHost> {
  const host: CoreHost = createHost<Principal, Revocation>({
    ...HOST_OPTIONS,
    address: ServerHost(),
    principal: { kind: "server" },
    onError: hostFailures(options.log),
  });
  /** Each core's link, wrapped once: the route sets its one close listener, and this one says it closed. */
  const tracked = new WeakMap<Link, Tracked>();
  const track = (link: Link): Tracked => {
    let entry = tracked.get(link);
    if (entry === undefined) {
      const created: Tracked = {
        link: new TellingLink(link, {
          linkLost: () => (created.closed = true),
          linkClosed: () => (created.closed = true),
        }),
        closed: false,
      };
      entry = created;
      tracked.set(link, entry);
    }
    return entry;
  };
  let replacing: Promise<void> | undefined;
  /**
   * After a start fails, the next waits: 2 s, doubling to a minute while it keeps failing. Every client asks for the core
   * (a page, each of its references), and a core that can't start must not be forked once per ask.
   */
  let failed: { reason: string; until: number; wait: number } | undefined;
  const start = async () => {
    if (failed !== undefined && Date.now() < failed.until)
      throw new Error(
        `${failed.reason} · next try in ${Math.ceil((failed.until - Date.now()) / 1000)}s`,
      );
    try {
      const link = await core.start();
      failed = undefined;
      return track(link);
    } catch (error) {
      const wait = Math.min((failed?.wait ?? 1000) * 2, 60_000);
      const reason = error instanceof Error ? error.message : String(error);
      failed = { reason, until: Date.now() + wait, wait };
      throw error;
    }
  };
  /** Resolves once the running core's process is gone, or after `ms`: a core's link closes as its process exits. */
  const exited = async (ms: number) => {
    for (const deadline = Date.now() + ms; Date.now() < deadline;)
      if (core.status.state === "running") await new Promise((resolve) => setTimeout(resolve, 50));
      else return;
  };
  let retired = false;
  const reach = async (): Promise<Link> => {
    if (retired) throw new Error("Monchu's server is stopping");
    let current = await start();
    // A core that crashed closes its link first: its exit, which says it crashed, comes a moment later.
    if (current.closed) {
      await exited(LINK_GRACE_MS);
      current = await start();
    }
    if (current.closed) {
      // A closed link never opens again, and a core that outlived it (it closed its end, or froze past the heartbeat)
      // answers no one: only a new core answers clients.
      replacing ??= (async () => {
        options.log.write("warn", "server.process", "core link lost", {
          pid: core.status.pid ?? -1,
        });
        await core.replace();
      })().finally(() => (replacing = undefined));
      await replacing;
      current = await start();
    }
    return current.link;
  };
  // Only what connected through a socket, and the server itself, reach the core: never a forwarded principal.
  const route = host.route(
    CoreHost,
    {
      authorize: (principal) => principal.kind !== "core",
      resolve: async () => ({ link: await reach(), principal: { kind: "core" }, trusted: true }),
    },
    context,
  );
  let clients = 0;
  const listeners = new Set<(status: ServerStatus) => void>();
  const status = (): ServerStatus => ({
    mode: options.mode,
    pid: process.pid,
    core: core.status,
    clients,
    web: options.web.url,
  });
  const changed = () => {
    const now = status();
    for (const listener of listeners) listener(now);
  };
  core.onStatus(changed);
  const later = (work: () => unknown) => void setTimeout(work, 0);
  await host.load(
    [
      {
        name: "monchu.server",
        facet: defineFacet<Principal>((api) => {
          api.serve(
            Server,
            (_params, _principal, _admitted, self) => {
              const current: Watchable<ServerStatus> = self.follow<ServerStatus>(
                async (observer, frame) => {
                  const listener = (value: ServerStatus) =>
                    observer.advance(
                      { kind: "value", value, ops: [["r", value]], retired: false },
                      frame,
                    );
                  listeners.add(listener);
                  return { value: status(), detach: () => listeners.delete(listener) };
                },
              );
              return {
                status: current,
                stop: async () => {
                  later(() => options.stop());
                  return null;
                },
                web: async () => {
                  const url = await options.web.start();
                  changed();
                  return url;
                },
                // Answered first: the core that asks is the one that goes.
                replace: async () => {
                  later(
                    () =>
                      void core
                        .replace()
                        .then(() => route.retry(CoreHost()))
                        .catch(failures(options.log)),
                  );
                  return null;
                },
                update: async ({ plan }) => {
                  later(() => options.update(plan));
                  return null;
                },
              };
            },
            {
              admit: (_params, principal) =>
                constant(
                  allow(
                    principal.kind === "core"
                      ? { granted: ["core"] }
                      : principal.kind === "client" && !principal.person
                        ? {}
                        : { granted: ["person"] },
                  ),
                ),
            },
          );
        }),
      },
    ],
    context,
  );
  /**
   * The server's own hold on the core, made once it starts a core itself rather than for a client: the route takes a
   * core's link only for a hold, and a core whose link nobody takes times out of it.
   */
  let link: { release(): void } | undefined;
  return {
    host,
    retire: () => {
      retired = true;
      link?.release();
      link = undefined;
    },
    startCore: async () => {
      link ??= host.hold(CoreLink, {}, context);
      await reach();
      // Holds that found no core while it was down wait on the route: they try again now.
      route.retry(CoreHost());
    },
    ingress: {
      accept: async (socket, principal) => {
        clients++;
        changed();
        try {
          return await acceptOn(host, socket, principal);
        } finally {
          clients--;
          changed();
        }
      },
      revoke: (connection) => host.revoke({ connection }, context),
    },
    get status() {
      return status();
    },
    onStatus(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close: () => {
      retired = true;
      link?.release();
      return host.close(context);
    },
  };
}
