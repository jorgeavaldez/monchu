/**
 * What a remote client may ask of the core, as Chord contracts: home-wide methods and state on `Session`, each root's on
 * `Root`, and a front's or worker's view on `Conversation`. Every object lives on the core's host (`CoreHost`), which
 * the server routes clients to. The core checks every argument against these schemas; results and state come from the
 * trusted core and are typed, not checked. Any change of shape bumps a contract's version: Chord binds by version and
 * fingerprint, so a client on another one fails `contract_mismatch` and reloads, unless the core keeps serving it through
 * `accepts`.
 */
import type { Api, AuthEvent, ImageContent, Model } from "@earendil-works/pi-ai";
import type { ConversationView } from "@earendil-works/pi-durable";
import {
  arr,
  bool,
  hostKind,
  int,
  lit,
  map,
  method,
  nul,
  num,
  obj,
  oneOf,
  opt,
  remote,
  str,
  union,
  type Schema,
} from "@earendil-works/chord";
import type { Goal } from "../core/agents/goals.ts";
import type { InboxItem, InboxKind } from "../core/inbox.ts";
import type { Settings } from "../core/config.ts";
import type { JobsState } from "../core/job-records.ts";
import type { SecretsState } from "../core/secrets/requests.ts";
import type { DraftsState } from "../core/drafts.ts";
import type { PinnedMessage, PinsState } from "../core/pins.ts";
import {
  ATTACHMENTS_PER_MESSAGE,
  UPLOAD_CHUNK_BYTES,
  UPLOAD_ID,
  type Attachment,
} from "./attachments.ts";
import type {
  ClientNotice,
  HistoryPage,
  LoginEntry,
  LoginNeeds,
  ModelChoice,
  RootSummary,
  WorkerSummary,
} from "./client.ts";
import type { LogRecord } from "./logs.ts";
import type { Release } from "./release.ts";
import type { McpServerReport } from "./reports.ts";

/**
 * Who asks: the core's or the server's own code, or one client connection. Stamped by the server where the connection
 * comes in, never by what a client sends. `person` is false for a service login, which may never replace Monchu's code.
 */
export type Principal =
  | { kind: "core" }
  | { kind: "server" }
  | { kind: "client"; connection: string; person: boolean };

/** One object per connection: what one client opens and starts stays its own. */
export const principalKey = (principal: Principal): string =>
  principal.kind === "client" ? `client:${principal.connection}` : principal.kind;

/**
 * The server process every client connects to, and the core process it runs. `serve` keeps the core running;
 * `background` was started by a client and exits once no client has been connected for a while, unless it serves the
 * web client, whose pages drop their sockets whenever a phone puts them away.
 */
export type ServerStatus = {
  mode: "serve" | "background";
  pid: number;
  core: {
    state: "stopped" | "starting" | "running" | "stopping";
    pid: number | null;
    since: number | null;
  };
  /** Clients connected now: terminals and web pages. */
  clients: number;
  /** The web client's URL while the server serves it. */
  web: string | null;
};

/** What a client needs before it can render: replaced after each reload. */
export type Hello = {
  home: string;
  settings: Settings;
  skills: { name: string; description: string }[];
  /** Plugins' slash commands. */
  commands: { name: string; usage: string; help: string }[];
  /** Providers plugins added, which `/login` offers after Monchu's own. */
  logins: LoginEntry[];
  /** Page modules of plugins that are on, which the web client loads. */
  pages: { plugin: string; url: string }[];
  /** The chat model catalog, for context windows and reasoning support. */
  models: Model<Api>[];
  notes: string[];
};

/** Recent non-fatal failures, newest last; ids only grow, so a client shows those after the last it saw. */
export type Reports = { recent: { id: number; message: string }[] };

/** A login prompt as it crosses the wire: its abort signal stays behind. */
export type LoginPrompt =
  | { type: "text" | "secret"; message: string; placeholder?: string }
  | {
      type: "select";
      message: string;
      options: { id: string; label: string; description?: string }[];
    }
  | { type: "manual_code"; message: string; placeholder?: string };

/** One login in progress, as the client that started it sees it. Events only grow. */
export type LoginState = {
  /** Unguessable: a client's next connection takes the login back with it after a drop. */
  id: string;
  /** The prompt waiting for this client's answer. */
  prompt: { id: number; request: LoginPrompt } | null;
  /** Provider events; an MCP sign-in sends its authorization URL as `auth_url`. */
  events: AuthEvent[];
  done: { ok: true; message: string } | { ok: false; message: string } | null;
};

type McpReport = { servers: McpServerReport[]; errors: string[] };

/** The core's host, where every object of these contracts lives; the server routes clients there. */
export const CoreHost = hostKind("monchu.core");

/** The server's host, which relays clients to the core and serves `Server`. */
export const ServerHost = hostKind("monchu.server");

/** What revokes a principal: a client connection, whose login was revoked. The same on every host. */
export type Revocation = { connection: string };

export const revokedBy = (principal: Principal): Revocation[] =>
  principal.kind === "client" ? [{ connection: principal.connection }] : [];

/** A value from the trusted core: typed for the client, not checked (an empty schema accepts anything). */
const trusted = <T>(): Schema<T> => ({});

const text = str();
const id = str({ min: 1 });
const count = int({ min: 0 });
const onAbort = opt(oneOf("withdraw", "keep"));
const attachments = opt(
  arr(obj({ id, name: text, size: count }), { max: ATTACHMENTS_PER_MESSAGE }),
);
const whenBusy = oneOf("steer", "followUp");
const role = oneOf("front", "worker");
const pick = union([
  obj({ model: obj({ provider: text, modelId: text }) }),
  obj({ thinkingLevel: oneOf("off", "minimal", "low", "medium", "high", "xhigh", "max") }),
]);
const queueChange = union([
  obj({ kind: lit("text"), text }),
  obj({ kind: lit("mode"), mode: whenBusy }),
  obj({ kind: lit("delete") }),
]);
const logQuery = obj({
  limit: int({ min: 1, max: 1000 }),
  severity: opt(oneOf("debug", "info", "warn", "error")),
  scope: opt(text),
});
const logAttributes = map(union([str(), num(), bool(), nul()]));
/** A worker of the root, or its front when left out. */
const worker = opt(text);
/** Whether a view's images come as their places (`PlacedImage`), for the client to ask for with `Root.image`. */
const placedImages = bool();

const sessionState = {
  hello: trusted<Hello>(),
  releaseState: trusted<Release>(),
  /** Reports since this connection opened. */
  reports: trusted<Reports>(),
  roots: trusted<RootSummary[]>(),
  jobsState: trusted<JobsState>(),
  /** This connection's own logins by id: no other connection sees them, until this one drops and another resumes them. */
  logins: trusted<Record<string, LoginState>>(),
  /** Stored secrets by name and the pending requests: never values. */
  secrets: trusted<SecretsState>(),
  /** The prompt drafts set aside on this device. */
  drafts: trusted<DraftsState>(),
  /** The messages pinned on this device. */
  pins: trusted<PinsState>(),
};

/** A secret as a person enters it. Values are plain strings, so a refusal never quotes one; the core checks the rest. */
const secretInput = union([
  obj({ name: text, site: opt(text), description: opt(text), kind: lit("value"), value: text }),
  obj({
    name: text,
    site: opt(text),
    description: opt(text),
    kind: lit("login"),
    username: text,
    password: text,
  }),
]);

const inboxKind = oneOf("ask", "milestone", "update", "reply");
const inboxKinds: Schema<InboxKind[]> = { ...arr(inboxKind, { max: 4 }), uniqueItems: true };

/**
 * The home: what every client shows from its first screen, and what is not one root's. A person's login is granted
 * `owner`, which gives `update` and the secret methods; a service login is not, and has neither.
 */
export const Session = remote("monchu.session", {
  version: 4,
  params: {},
  hostAddress: () => CoreHost(),
  state: sessionState,
  methods: {
    saveDraft: method(obj({ text })),
    takeDraft: method(obj({ id: count }), trusted<string>()),
    unpinMessage: method(obj({ code: text })),
    pushKey: method(undefined, trusted<string>()),
    pushSubscribe: method(
      obj({
        subscription: obj({
          endpoint: str({ pattern: "^https://", max: 2000 }),
          p256dh: str({ pattern: "^[A-Za-z0-9_-]{80,100}$" }),
          auth: str({ pattern: "^[A-Za-z0-9_-]{16,32}$" }),
          origin: str({ pattern: "^https?://", max: 500 }),
          kinds: inboxKinds,
        }),
      }),
    ),
    pushKinds: method(obj({ endpoint: text }), trusted<InboxKind[] | null>()),
    skillInput: method(obj({ name: text, text }), trusted<string>()),
    findRoot: method(obj({ prefix: text }), trusted<string>()),
    currentRoot: method(undefined, trusted<string>()),
    createRoot: method(obj({ requestId: text }), trusted<string>()),
    renameRoot: method(obj({ root: id, label: text })),
    archiveRoot: method(obj({ root: id, archived: bool() })),
    jobs: method(undefined, trusted<JobsState & { listing: string }>()),
    controlJob: method(
      obj({ name: text, action: oneOf("pause", "resume", "run_now") }),
      trusted<string>(),
    ),
    roleChoice: method(obj({ role }), trusted<ModelChoice>()),
    saveDefault: method(obj({ role, pick })),
    loginNeeds: method(undefined, trusted<LoginNeeds>()),
    mcpServers: method(undefined, trusted<McpReport>()),
    mcpLogout: method(obj({ name: text }), trusted<string>()),
    mcpSetEnabled: method(obj({ name: text, enabled: bool() }), trusted<string>()),
    mcpReconnect: method(undefined, trusted<McpReport>()),
    reload: method(undefined, trusted<string[]>()),
    logs: method(obj({ query: logQuery }), trusted<LogRecord[]>()),
    record: method(obj({ scope: oneOf("tui", "web"), body: text, attributes: opt(logAttributes) })),
    restart: method(),
    /** Starts a provider login for this connection; resolves with its id in `logins`. */
    login: method(obj({ provider: text, auth: oneOf("oauth", "api_key") }), trusted<string>()),
    /**
     * Starts an MCP sign-in for this connection, as for `login`. `redirect` is a callback URL the client receives itself
     * (the web client's own page) and answers the paste prompt with, in place of the core's loopback.
     */
    mcpLogin: method(obj({ server: text, redirect: opt(text) }), trusted<string>()),
    /**
     * Takes a login an earlier connection of this client started into this one's `logins`: a dropped connection's
     * logins wait a while for it, since a phone drops the page's socket whenever it goes away to fetch what is asked.
     */
    loginResume: method(obj({ login: id })),
    /** Answers a login's prompt; `null` declines it. */
    loginAnswer: method(obj({ login: id, prompt: count, value: union([text, nul()]) })),
    loginCancel: method(obj({ login: id })),
    /** The value goes in and nothing comes back. */
    setSecret: method(obj({ input: secretInput })),
    deleteSecret: method(obj({ name: text })),
    declineSecret: method(obj({ name: text })),
    update: method(obj({ release: text })),
  },
  ticks: {
    /** A person's login: it may replace Monchu's code and enter, replace or delete a secret. */
    owner: { gives: ["setSecret", "deleteSecret", "declineSecret", "update"] },
  },
});

/** One root's front and crew; methods with a `worker` act on that worker of the root. */
export const Root = remote("monchu.root", {
  version: 6,
  params: { root: id },
  hostAddress: () => CoreHost(),
  state: { notices: trusted<ClientNotice[]>(), inbox: trusted<InboxItem[]>() },
  methods: {
    submit: method(obj({ message: text, requestId: text, whenBusy, attachments, onAbort })),
    reply: method(obj({ id, message: text, requestId: text, whenBusy, attachments, onAbort })),
    messageWorker: method(
      obj({ worker: text, message: text, requestId: text, whenBusy, attachments }),
    ),
    /** One chunk of a file the user attaches; the last (`done`) resolves with the stored attachment. */
    upload: method(
      obj({
        upload: str({ pattern: UPLOAD_ID.source }),
        name: text,
        offset: count,
        data: str({ max: Math.ceil(UPLOAD_CHUNK_BYTES / 3) * 4 }),
        done: bool(),
      }),
      trusted<Attachment | null>(),
    ),
    editQueued: method(obj({ worker, id: count, change: queueChange }), trusted<boolean>()),
    abort: method(undefined, trusted<string[]>()),
    stopWorker: method(obj({ worker: text })),
    closeWorker: method(obj({ worker: text })),
    reset: method(obj({ handoff: opt(text) })),
    compact: method(obj({ instructions: opt(text) })),
    changeDirectory: method(obj({ path: text, worker }), trusted<string>()),
    workers: method(undefined, trusted<WorkerSummary[]>()),
    handOff: method(obj({ worker: text, toRoot: text })),
    goals: method(undefined, trusted<(Goal & { changed: boolean })[]>()),
    seeGoal: method(obj({ id: text, updatedAt: num() })),
    statusLines: method(undefined, trusted<string[]>()),
    history: method(
      obj({
        query: obj({
          minEntryId: opt(count),
          maxEntryId: opt(count),
          order: opt(oneOf("ascending", "descending")),
        }),
        worker,
        placedImages,
      }),
      trusted<HistoryPage>(),
    ),
    image: method(
      obj({ place: obj({ entry: count, index: count }), thumbnail: bool(), worker }),
      trusted<ImageContent>(),
    ),
    pinMessage: method(
      obj({ id: text, worker }),
      trusted<{ pin: PinnedMessage; existed: boolean }>(),
    ),
    command: method(obj({ name: text, text, worker }), trusted<string>()),
    modelChoice: method(obj({ worker }), trusted<ModelChoice>()),
    pickModel: method(obj({ pick, saveDefault: bool(), worker })),
  },
});

/**
 * The server: its state for every client, `stop` and `web` for a person, and for the core the restart and the update
 * it asks for. Lives in the server process, which outlasts the core it runs.
 */
export const Server = remote("monchu.server", {
  version: 2,
  params: {},
  hostAddress: () => ServerHost(),
  state: { status: trusted<ServerStatus>() },
  methods: {
    stop: method(),
    /** Serve the web client too, as `--web` asks of a running server; answers its URL. */
    web: method(undefined, trusted<string>()),
    /** Close the core and start a new one; the server and its clients' sockets stay. */
    replace: method(),
    /** Close the core, install a release, and run it. */
    update: method(obj({ plan: obj({ release: text, url: text, prefix: text }) })),
  },
  ticks: {
    person: { gives: ["stop", "web"] },
    core: { gives: ["replace", "update"] },
  },
});

/**
 * The committed view of a root's front, or of one of its workers: `worker` names it, empty for the front. Its entries
 * are a window, the newest ones; `Root.history` pages the rest. With `placedImages`, its entries' images come without
 * their bytes.
 */
export const Conversation = remote("monchu.conversation", {
  version: 4,
  params: { root: id, worker: str(), placedImages },
  hostAddress: () => CoreHost(),
  state: { view: trusted<ConversationView>() },
});

/**
 * Held by the server whenever it starts a core itself (`serve`, a crash's restart), not for a client: Chord's route takes
 * a core's link only for a hold, and a core whose link nobody takes closes it, and itself, after the heartbeat.
 */
export const CoreLink = remote("monchu.core-link", {
  version: 1,
  params: {},
  hostAddress: () => CoreHost(),
});
