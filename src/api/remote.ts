/**
 * `Client` for a core in another process, over Chord references to the contracts in `contract.ts`. Browser-safe: the
 * terminal attached over the local socket and the web page both use it. State keeps its last value through a reconnect
 * and picks up again from a fresh snapshot.
 */
import {
  isChordError,
  PluginError,
  type Contract,
  type HoldOptions,
  type Host,
  type ParamsOf,
  type Reference,
  type Watchable,
} from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Api, AuthInteraction, AuthType, Model } from "@earendil-works/pi-ai";
import type { ConversationView, ModelRef } from "@earendil-works/pi-durable";
import { activeView } from "./active-view.ts";
import {
  ATTACHMENT_MAX_BYTES,
  formatBytes,
  toBase64,
  UPLOAD_CHUNK_BYTES,
  type Attachment,
  type ImagePlace,
} from "./attachments.ts";
import { randomId } from "./ids.ts";
import type { Client, JobControl, LoginEntry, RootClient, RootSummary, Watched } from "./client.ts";
import {
  Conversation,
  Root,
  Session,
  type Hello,
  type LoginState,
  type Principal,
} from "./contract.ts";
import { afterAwake } from "./awake.ts";
import { Lasting, UPDATE_REGAIN_FOR_MS } from "./lasting.ts";
import type { OnAbort } from "./notices.ts";
import type { Release } from "./release.ts";

const context = BACKGROUND_CONTEXT;

/** A failure as a client shows it: the core's own message, without Chord's code for an ordinary error. */
function plain(error: unknown): Error {
  if (error instanceof PluginError) return new Error(error.message, { cause: error });
  return error instanceof Error ? error : new Error(String(error));
}

/** `watched` with each value as `map` makes it. */
function mapped<T, U>(watched: Watched<T>, map: (value: T) => U): Watched<U> {
  return {
    get value() {
      return map(watched.value);
    },
    subscribe: (listener) => watched.subscribe((value) => listener(map(value))),
    dispose: () => watched.dispose(),
  };
}

/** Attachments as a call carries them: left out when there are none. */
const sent = (attachments: readonly Attachment[] | undefined) =>
  attachments?.length ? { attachments: [...attachments] } : {};

/** One root of a remote core. */
class RemoteRoot implements RootClient {
  readonly id: string;
  private readonly client: RemoteClient;
  constructor(client: RemoteClient, id: string) {
    this.client = client;
    this.id = id;
  }

  private run<T>(call: (root: Reference<typeof Root>) => Promise<T>): Promise<T> {
    return this.client.run(async () => call(await this.client.rootRef(this.id)));
  }

  /** `run`, for a call that answers nothing. */
  private async act(call: (root: Reference<typeof Root>) => Promise<unknown>): Promise<void> {
    await this.run(call);
  }

  async viewState(workerName?: string): Promise<Watched<ConversationView>> {
    const lasting = await this.client.hold(Conversation, {
      root: this.id,
      worker: workerName ?? "",
      placedImages: this.client.placedImages,
    });
    // The core sends the window that holds the active context; clients show the active context.
    return mapped(
      lasting.state((ref) => ref.view, true),
      activeView,
    );
  }
  /**
   * Sends the file in chunks under the socket's message limit. A chunk waits through a dropped connection, such as a
   * phone's file picker suspending the page, and goes again once the core is back: a retried chunk writes the same bytes.
   */
  async attach(name: string, data: Uint8Array) {
    if (data.length > ATTACHMENT_MAX_BYTES)
      throw new Error(
        `${name} is larger than the ${formatBytes(ATTACHMENT_MAX_BYTES)} attachment limit`,
      );
    const upload = randomId();
    for (let offset = 0; ; offset += UPLOAD_CHUNK_BYTES) {
      const done = offset + UPLOAD_CHUNK_BYTES >= data.length;
      const chunk = toBase64(data.subarray(offset, offset + UPLOAD_CHUNK_BYTES));
      const stored = await this.client.outlast(async () =>
        (await this.client.rootRef(this.id)).upload(
          { upload, name, offset, data: chunk, done },
          context,
        ),
      );
      if (done) {
        if (stored === null) throw new Error(`Upload of ${name} did not finish`);
        return stored;
      }
    }
  }
  submit(
    message: string,
    requestId: string,
    whenBusy: "steer" | "followUp",
    attachments?: readonly Attachment[],
    onAbort?: OnAbort,
  ) {
    return this.act((root) =>
      root.submit(
        { message, requestId, whenBusy, ...sent(attachments), ...(onAbort ? { onAbort } : {}) },
        context,
      ),
    );
  }
  messageWorker(
    name: string,
    message: string,
    requestId: string,
    whenBusy: "steer" | "followUp",
    attachments?: readonly Attachment[],
  ) {
    return this.act((root) =>
      root.messageWorker(
        { worker: name, message, requestId, whenBusy, ...sent(attachments) },
        context,
      ),
    );
  }
  editQueued(
    workerName: string | undefined,
    id: number,
    change: Parameters<RootClient["editQueued"]>[2],
  ) {
    return this.run((root) =>
      root.editQueued(
        { id, change, ...(workerName === undefined ? {} : { worker: workerName }) },
        context,
      ),
    );
  }
  abort() {
    return this.run((root) => root.abort(context));
  }
  stopWorker(name: string) {
    return this.act((root) => root.stopWorker({ worker: name }, context));
  }
  closeWorker(name: string) {
    return this.act((root) => root.closeWorker({ worker: name }, context));
  }
  reset(handoff: string | undefined) {
    return this.act((root) => root.reset(handoff === undefined ? {} : { handoff }, context));
  }
  compact(instructions: string | undefined) {
    return this.act((root) =>
      root.compact(instructions === undefined ? {} : { instructions }, context),
    );
  }
  changeDirectory(path: string, workerName?: string) {
    return this.run((root) =>
      root.changeDirectory(
        { path, ...(workerName === undefined ? {} : { worker: workerName }) },
        context,
      ),
    );
  }
  workers() {
    return this.run((root) => root.workers(context));
  }
  handOff(workerName: string, toRoot: string) {
    return this.act((root) => root.handOff({ worker: workerName, toRoot }, context));
  }
  goals() {
    return this.run((root) => root.goals(context));
  }
  seeGoal(id: string, updatedAt: number) {
    return this.act((root) => root.seeGoal({ id, updatedAt }, context));
  }
  async watchNotices(listener: Parameters<RootClient["watchNotices"]>[0]) {
    const state = (await this.client.hold(Root, { root: this.id })).state(
      (ref) => ref.notices,
      true,
    );
    const stop = state.subscribe(listener);
    return () => {
      stop();
      state.dispose();
    };
  }
  statusLines() {
    return this.run((root) => root.statusLines(context));
  }
  async watchInbox(listener: Parameters<RootClient["watchInbox"]>[0]) {
    const state = (await this.client.hold(Root, { root: this.id })).state((ref) => ref.inbox, true);
    const stop = state.subscribe(listener);
    return () => {
      stop();
      state.dispose();
    };
  }
  reply(
    id: string,
    message: string,
    requestId: string,
    whenBusy: "steer" | "followUp",
    attachments?: readonly Attachment[],
    onAbort?: OnAbort,
  ) {
    return this.act((root) =>
      root.reply(
        { id, message, requestId, whenBusy, ...sent(attachments), ...(onAbort ? { onAbort } : {}) },
        context,
      ),
    );
  }
  /** A read, so it waits through a drop instead of failing at once. */
  async history(before: number, workerName?: string) {
    return this.client.outlast(async () =>
      (await this.client.rootRef(this.id)).history(
        {
          before,
          placedImages: this.client.placedImages,
          ...(workerName === undefined ? {} : { worker: workerName }),
        },
        context,
      ),
    );
  }
  /** A read too. */
  async image(place: ImagePlace, thumbnail: boolean, workerName?: string) {
    return this.client.outlast(async () =>
      (await this.client.rootRef(this.id)).image(
        { place, thumbnail, ...(workerName === undefined ? {} : { worker: workerName }) },
        context,
      ),
    );
  }
  pinMessage(id: string, workerName?: string) {
    return this.run((root) =>
      root.pinMessage({ id, ...(workerName === undefined ? {} : { worker: workerName }) }, context),
    );
  }
  command(name: string, text: string, workerName?: string) {
    return this.run((root) =>
      root.command(
        { name, text, ...(workerName === undefined ? {} : { worker: workerName }) },
        context,
      ),
    );
  }
  modelChoice(workerName?: string) {
    return this.run((root) =>
      root.modelChoice(workerName === undefined ? {} : { worker: workerName }, context),
    );
  }
  pickModel(
    pick: Parameters<RootClient["pickModel"]>[0],
    saveDefault: boolean,
    workerName?: string,
  ) {
    return this.act((root) =>
      root.pickModel(
        {
          pick,
          saveDefault,
          ...(workerName === undefined ? {} : { worker: workerName }),
        },
        context,
      ),
    );
  }
}

/** Whether the core answers: live, out of reach and redialled (`updating` while it installs a release), or gone. */
export type Connection = "live" | "lost" | "updating" | "gone";

export class RemoteClient implements Client {
  readonly restartsProcess = false;
  /** The client host whose upstream is the core. */
  readonly host: Host<Principal>;
  /** Whether views and history leave images' bytes out, for `RootClient.image` to fetch. */
  readonly placedImages: boolean;
  private readonly localReports = new Set<(message: string) => void>();
  private readonly reconnects = new Set<(ms: number) => void>();
  private readonly connections = new Set<(state: Connection) => void>();
  private readonly session: Lasting<typeof Session>;
  private readonly helloState: Watched<Hello>;
  private readonly releaseState: Watched<Release>;
  /** Method-only references to the roots this client called, kept until it closes. */
  private readonly roots = new Map<string, Promise<Lasting<typeof Root>>>();
  private lostAt: number | undefined;
  /** Set when the link to the core drops, until the session answers again. */
  private down = false;
  /** Says `gone` if the session is still out of reach once its patience is over, whatever kept it from answering. */
  private watchdog: () => void = () => {};
  private ended = false;

  private readonly outdated: () => void;

  private constructor(
    host: Host<Principal>,
    session: Lasting<typeof Session>,
    outdated: () => void,
    placedImages: boolean,
  ) {
    this.host = host;
    this.placedImages = placedImages;
    this.session = session;
    this.outdated = outdated;
    session.onOutdated = outdated;
    session.linkDown = () => this.down;
    this.helloState = session.state((ref) => ref.hello);
    this.releaseState = session.state((ref) => ref.releaseState);
    session.patience = () => this.patience();
    session.onReach((reach) => {
      if (reach === "lost") return this.disconnected();
      if (reach === "gone") return this.gone();
      this.down = false;
      this.watchdog();
      this.ended = false;
      const lost = this.lostAt;
      this.lostAt = undefined;
      if (lost === undefined) return;
      this.notice("reconnected to Monchu");
      this.tell("live");
      for (const listener of this.reconnects) listener(Date.now() - lost);
    });
  }

  /**
   * Start on a client host connected to the core: the values every client shows from its first screen. `outdated` hears
   * a core that came back with contracts newer than this client's.
   */
  static async open(
    host: Host<Principal>,
    outdated: () => void,
    placedImages: boolean,
  ): Promise<RemoteClient> {
    return new RemoteClient(host, await Lasting.open(host, Session, {}), outdated, placedImages);
  }

  /** How long a lost core is waited for: longer while it installs an update. */
  patience(): number {
    return this.release.updating === null ? 30_000 : UPDATE_REGAIN_FOR_MS;
  }

  /** A lasting reference of this client, as patient as its session. */
  async hold<C extends Contract>(
    type: C,
    input: ParamsOf<C>,
    options: HoldOptions<C> = {},
  ): Promise<Lasting<C>> {
    const lasting = await this.run(() => Lasting.open(this.host, type, input, options)).catch(
      (error: unknown) => {
        // The first reference of its kind since the core was updated: nothing held before could tell.
        if (isChordError(error, "contract_mismatch")) this.outdated();
        throw error;
      },
    );
    lasting.patience = () => this.patience();
    lasting.onOutdated = this.outdated;
    lasting.linkDown = () => this.down;
    // A view or root that can't be had again leaves this client showing stale values: it is as gone as the session.
    lasting.onReach((reach) => {
      if (reach === "gone") this.gone();
    });
    return lasting;
  }

  /** The link to the core dropped: what it held is lost at once, not after a reload's moment of grace. */
  linkDropped(): void {
    this.down = true;
  }

  /** Whether the core answers: false while a reconnect or a new core gets the session again. */
  get connected(): boolean {
    return this.session.reach === "live";
  }

  /** Resolves once the session is live again. */
  live(): Promise<void> {
    return this.session.live();
  }

  /** Hears each reconnect, with how long the core was out of reach; returns an unsubscribe function. */
  onReconnect(listener: (ms: number) => void): () => void {
    this.reconnects.add(listener);
    return () => this.reconnects.delete(listener);
  }

  /** Runs a call while connected: calls fail at once while the core is out of reach, as the client's notices say. */
  async run<T>(call: () => Promise<T>): Promise<T> {
    if (!this.connected) throw new Error("Not connected to Monchu");
    try {
      return await call();
    } catch (error) {
      throw plain(error);
    }
  }

  /** `run`, for a call that answers nothing. */
  async act(call: () => Promise<unknown>): Promise<void> {
    await this.run(call);
  }

  /** Runs a call that is safe to repeat, waiting while the core is out of reach and again after a drop cut it off. */
  async outlast<T>(call: () => Promise<T>): Promise<T> {
    for (;;) {
      await this.live();
      try {
        return await call();
      } catch (error) {
        // The link closed under the call; anything else is the core's answer. A drop reaches the reference's state
        // with the call's rejection: look once it settled.
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (this.session.answering) throw plain(error);
      }
    }
  }

  async rootRef(id: string): Promise<Reference<typeof Root>> {
    let lasting = this.roots.get(id);
    if (lasting === undefined) {
      lasting = this.hold(Root, { root: id });
      this.roots.set(id, lasting);
      // An unknown root is asked again next time.
      lasting.catch(() => this.roots.delete(id));
    }
    return (await lasting).ref;
  }

  /** The core is out of reach: calls fail until it is back; values stay as they were. */
  private disconnected(): void {
    if (this.lostAt !== undefined) return;
    this.lostAt = Date.now();
    this.watchdog();
    this.watchdog = afterAwake(this.patience() + 5000, () => this.gone());
    const updating = this.release.updating;
    this.notice(
      updating === null
        ? "connection to Monchu lost · reconnecting"
        : `Monchu is installing ${updating} · reconnecting`,
    );
    this.tell(updating === null ? "lost" : "updating");
  }

  /** The redials gave up: the core stays out of reach until it is started again. */
  gone(): void {
    this.watchdog();
    if (this.ended) return;
    this.ended = true;
    this.notice("Monchu is gone; start it again, then reload");
    this.tell("gone");
  }

  /** Hears each change of the connection; returns an unsubscribe function. */
  onConnection(listener: (state: Connection) => void): () => void {
    this.connections.add(listener);
    return () => this.connections.delete(listener);
  }

  private tell(state: Connection): void {
    for (const listener of this.connections) listener(state);
  }

  /** Tell this client's report listeners something about the connection itself. */
  private notice(message: string): void {
    for (const listener of this.localReports) listener(message);
  }

  close(): void {
    this.watchdog();
    this.session.release();
    for (const lasting of this.roots.values())
      void lasting.then(
        (root) => root.release(),
        () => {},
      );
    this.roots.clear();
  }

  private get hello(): Hello {
    return this.helloState.value;
  }

  get home(): string {
    return this.hello.home;
  }

  get notes(): readonly string[] {
    return this.hello.notes;
  }

  get settings(): Hello["settings"] {
    return this.hello.settings;
  }

  skills(): readonly { name: string; description: string }[] {
    return this.hello.skills;
  }

  commands(): readonly { name: string; usage: string; help: string }[] {
    return this.hello.commands;
  }

  logins(): readonly LoginEntry[] {
    return this.hello.logins;
  }

  pages(): readonly { plugin: string; url: string }[] {
    return this.hello.pages;
  }

  model(ref: ModelRef): Model<Api> | undefined {
    return this.hello.models.find(
      (model) => model.provider === ref.provider && model.id === ref.modelId,
    );
  }

  /** Follows one of the session's state members, its current value first, until the returned function runs. */
  private followState<T>(
    pick: (ref: Reference<typeof Session>) => Watchable<T>,
    listener: (value: T) => void,
  ) {
    const state = this.session.state(pick);
    const stop = state.subscribe(listener);
    return () => {
      stop();
      state.dispose();
    };
  }

  root(id: string): RootClient {
    return new RemoteRoot(this, id);
  }
  async watchRoots(listener: (roots: readonly RootSummary[]) => void) {
    return this.followState((ref) => ref.roots, listener);
  }
  findRoot(prefix: string) {
    return this.run(() => this.session.ref.findRoot({ prefix }, context));
  }
  currentRoot() {
    return this.run(() => this.session.ref.currentRoot(context));
  }
  createRoot(requestId: string) {
    return this.run(() => this.session.ref.createRoot({ requestId }, context));
  }
  renameRoot(id: string, label: string) {
    return this.act(() => this.session.ref.renameRoot({ root: id, label }, context));
  }
  archiveRoot(id: string, archived: boolean) {
    return this.act(() => this.session.ref.archiveRoot({ root: id, archived }, context));
  }

  skillInput(name: string, text: string) {
    return this.run(() => this.session.ref.skillInput({ name, text }, context));
  }
  jobs() {
    return this.run(() => this.session.ref.jobs(context));
  }
  controlJob(name: string, action: JobControl) {
    return this.run(() => this.session.ref.controlJob({ name, action }, context));
  }
  async watchJobs(listener: Parameters<Client["watchJobs"]>[0]) {
    return this.followState((ref) => ref.jobsState, listener);
  }
  async watchJobEvents(after: number, listener: Parameters<Client["watchJobEvents"]>[1]) {
    let seen = after;
    return this.followState(
      (ref) => ref.jobsState,
      (value) => {
        const fresh = value.events.filter((event) => event.id > seen);
        const last = fresh.at(-1);
        if (last === undefined) return;
        seen = last.id;
        listener(fresh);
      },
    );
  }
  async watchSecrets(listener: Parameters<Client["watchSecrets"]>[0]) {
    return this.followState((ref) => ref.secrets, listener);
  }
  async watchDrafts(listener: Parameters<Client["watchDrafts"]>[0]) {
    return this.followState((ref) => ref.drafts, listener);
  }
  saveDraft(text: string) {
    return this.act(() => this.session.ref.saveDraft({ text }, context));
  }
  takeDraft(id: number) {
    return this.run(() => this.session.ref.takeDraft({ id }, context));
  }
  async watchPins(listener: Parameters<Client["watchPins"]>[0]) {
    return this.followState((ref) => ref.pins, listener);
  }
  unpinMessage(code: string) {
    return this.act(() => this.session.ref.unpinMessage({ code }, context));
  }
  /** The owner's own method, or a refusal for a service login, which is not granted it. */
  private owned<T>(method: T | undefined, what: string): T {
    if (method === undefined)
      throw new Error(`Only a person's login can ${what}, not a service token`);
    return method;
  }
  setSecret(input: Parameters<Client["setSecret"]>[0]) {
    return this.act(() =>
      this.owned(this.session.ref.setSecret, "change secrets")({ input }, context),
    );
  }
  deleteSecret(name: string) {
    return this.act(() =>
      this.owned(this.session.ref.deleteSecret, "change secrets")({ name }, context),
    );
  }
  declineSecret(name: string) {
    return this.act(() =>
      this.owned(this.session.ref.declineSecret, "change secrets")({ name }, context),
    );
  }
  pushKey() {
    return this.run(() => this.session.ref.pushKey(context));
  }
  pushSubscribe(subscription: Parameters<Client["pushSubscribe"]>[0]) {
    return this.act(() => this.session.ref.pushSubscribe({ subscription }, context));
  }
  pushKinds(endpoint: string) {
    return this.run(() => this.session.ref.pushKinds({ endpoint }, context));
  }
  roleChoice(role: "front" | "worker") {
    return this.run(() => this.session.ref.roleChoice({ role }, context));
  }
  saveDefault(role: "front" | "worker", pick: Parameters<Client["saveDefault"]>[1]) {
    return this.act(() => this.session.ref.saveDefault({ role, pick }, context));
  }
  async loginNeeds() {
    return this.run(() => this.session.ref.loginNeeds(context));
  }
  mcpServers() {
    return this.run(() => this.session.ref.mcpServers(context));
  }
  mcpLogout(name: string) {
    return this.run(() => this.session.ref.mcpLogout({ name }, context));
  }
  mcpSetEnabled(name: string, enabled: boolean) {
    return this.run(() => this.session.ref.mcpSetEnabled({ name, enabled }, context));
  }
  mcpReconnect() {
    return this.run(() => this.session.ref.mcpReconnect(context));
  }
  reload() {
    return this.run(() => this.session.ref.reload(context));
  }
  logs(query: Parameters<Client["logs"]>[0]) {
    return this.run(() => this.session.ref.logs({ query }, context));
  }
  record(scope: "tui" | "web", body: string, attributes?: Parameters<Client["record"]>[2]): void {
    // Telemetry is best effort: a lost record never fails the client.
    void this.run(() =>
      this.session.ref.record(
        { scope, body, ...(attributes === undefined ? {} : { attributes }) },
        context,
      ),
    ).catch(() => {});
  }
  restart() {
    return this.act(() => this.session.ref.restart(context));
  }
  onRestartRequest(): () => void {
    return () => {};
  }
  get release(): Release {
    return this.releaseState.value;
  }
  onRelease(listener: (release: Release) => void): () => void {
    return this.releaseState.subscribe(listener);
  }
  async update(release: string) {
    const update = this.owned(this.session.ref.update, "update Monchu");
    await this.run(() => update({ release }, context));
  }

  onReload(listener: () => void): () => void {
    let hydrated = false;
    return this.helloState.subscribe(() => {
      if (hydrated) listener();
      hydrated = true;
    });
  }

  onReport(
    listener: (message: string) => void,
    options: { connection?: boolean } = {},
  ): () => void {
    let seen = 0;
    const stop = this.followState(
      (ref) => ref.reports,
      (value) => {
        const newest = value.recent.at(-1)?.id ?? 0;
        // A restarted core, or a new connection, numbers its reports from 1 again.
        if (newest < seen) seen = 0;
        for (const report of value.recent) if (report.id > seen) listener(report.message);
        seen = Math.max(seen, newest);
      },
    );
    if (options.connection !== false) this.localReports.add(listener);
    return () => {
      stop();
      this.localReports.delete(listener);
    };
  }

  /**
   * Follow one of this connection's logins: answer its prompts here, pass its events on, settle with its outcome. A
   * phone drops the link whenever the page goes away, as it does to fetch the key being asked for: the core keeps the
   * login meanwhile, and the next connection resumes it, so only a session that is gone ends it.
   */
  private follow(
    id: string,
    signal: AbortSignal | undefined,
    onEvent: (event: LoginState["events"][number]) => void,
    answer: (request: NonNullable<LoginState["prompt"]>["request"]) => Promise<string | null>,
  ): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      let events = 0;
      let prompted = 0;
      let started = false;
      // Each drop starts a generation; calls wait until its connection has the login back.
      let generation = 0;
      let resumed = Promise.resolve();
      let settle = () => {};
      const cancel = () =>
        void this.run(() => this.session.ref.loginCancel({ login: id }, context)).catch(() => {});
      signal?.addEventListener("abort", cancel, { once: true });
      const finish = () => {
        queueMicrotask(() => stop());
        stopStatus();
        signal?.removeEventListener("abort", cancel);
      };
      const end = (error: Error) => {
        finish();
        reject(error);
      };
      const stopStatus = this.session.onReach((reach) => {
        if (reach === "gone") return end(new Error("Login ended: connection lost"));
        if (reach === "lost") {
          if (!started) return;
          started = false;
          generation++;
          const next = Promise.withResolvers<void>();
          resumed = next.promise;
          settle = next.resolve;
          return;
        }
        if (started) return;
        this.run(() => this.session.ref.loginResume({ login: id }, context)).then(
          () => settle(),
          // Dropped again under it: the next connection tries again.
          () => {
            if (this.connected) end(new Error("Login ended: closed"));
          },
        );
      });
      const send = async (prompt: number, value: string | null) => {
        for (;;) {
          await this.live();
          await resumed;
          const at = generation;
          try {
            return await this.run(() =>
              this.session.ref.loginAnswer({ login: id, prompt, value }, context),
            );
          } catch (error) {
            if (generation === at && this.connected) throw error;
          }
        }
      };
      const stop = this.followState(
        (ref) => ref.logins,
        (logins) => {
          const state = logins[id];
          if (state === undefined) {
            if (!started) return;
            return end(new Error("Login ended: closed"));
          }
          started = true;
          for (const event of state.events.slice(events)) onEvent(event);
          events = state.events.length;
          const prompt = state.prompt;
          if (prompt !== null && prompt.id > prompted) {
            prompted = prompt.id;
            void answer(prompt.request)
              .catch(() => null)
              .then((value) => send(prompt.id, value))
              .catch(() => {});
          }
          if (state.done === null) return;
          finish();
          if (state.done.ok) resolve(state.done.message);
          else reject(new Error(`Login ${state.done.message}`));
        },
      );
    });
  }

  async login(providerId: string, type: AuthType, interaction: AuthInteraction): Promise<void> {
    const id = await this.run(() =>
      this.session.ref.login(
        {
          provider: providerId,
          auth: type === "api_key" ? "api_key" : "oauth",
        },
        context,
      ),
    );
    await this.follow(
      id,
      interaction.signal,
      (event) => interaction.notify(event),
      (request) =>
        interaction.prompt(
          interaction.signal === undefined ? request : { ...request, signal: interaction.signal },
        ),
    );
  }

  async mcpLogin(
    name: string,
    prompt: Parameters<Client["mcpLogin"]>[1],
    signal: AbortSignal,
  ): Promise<string> {
    const id = await this.run(() =>
      this.session.ref.mcpLogin(
        {
          server: name,
          ...(prompt.redirectUrl === undefined ? {} : { redirect: prompt.redirectUrl }),
        },
        context,
      ),
    );
    return this.follow(
      id,
      signal,
      (event) => {
        if (event.type === "auth_url") prompt.showAuthorizationUrl(event.url);
      },
      async () => (await prompt.promptForRedirectUrl?.(signal)) ?? null,
    );
  }
}
