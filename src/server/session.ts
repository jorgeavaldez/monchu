/**
 * The core's half of the wire, as a Chord facet: the factories of the contracts in `src/api/contract.ts`. Objects are
 * per connection (`principalKey`), so the views a client opens and the logins it starts are their own. Values the
 * backend keeps current reach state members through followed sources.
 */
import {
  allow,
  constant,
  defineFacet,
  type Facet,
  type Self,
  type Watchable,
} from "@earendil-works/chord";
import type { Context } from "@earendil-works/chord/context";
import { diffRevisions } from "@earendil-works/chord/delta";
import { copyJson, type JsonValue } from "@earendil-works/chord/json";
import type { AuthPrompt } from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import type { ConversationView, Observation, Observer } from "@earendil-works/pi-durable";
import type { ClientNotice, InboxItem, RootSummary } from "../api/client.ts";
import { Type, type TUnsafe } from "typebox";
import { Check } from "typebox/value";
import {
  Conversation,
  CoreLink,
  Root,
  Session,
  type Hello,
  type LoginPrompt,
  type LoginState,
  type Principal,
  type Reports,
} from "../api/contract.ts";
import type { Monchu } from "../core/backend.ts";
import { placeViewImages } from "../core/image-places.ts";
import type { JobsState } from "../core/job-records.ts";
import type { SecretsState } from "../core/secrets/requests.ts";
import type { DraftsState } from "../core/drafts.ts";
import type { PinsState } from "../core/pins.ts";

/** A value of the core's, typed and not checked. */
const any = <T>(): TUnsafe<T> => Type.Unsafe<T>(Type.Unknown());

/** A JSON copy state members own: core values stay the core's, and undefined properties drop as in JSON. */
function json<T>(value: T): T & JsonValue {
  const copy = copyJson(value, { omitUndefinedProperties: true });
  // The core's own values: the check only types the copy.
  if (!Check(any<T>(), copy)) throw new Error("Not a JSON value");
  return copy;
}

/**
 * A value kept outside Chord (a backend subscription, logins in progress) as an event source: a listener hears the
 * current value at once, then each new one.
 */
class Latest<T> {
  private readonly listeners = new Set<(value: T) => void>();
  private current: T;
  stop: () => void = () => {};
  constructor(value: T) {
    this.current = value;
  }
  get value(): T {
    return this.current;
  }
  set(value: T): void {
    this.current = value;
    for (const listener of this.listeners) listener(value);
  }
  subscribe(listener: (value: T) => void): () => void {
    this.listeners.add(listener);
    listener(this.current);
    return () => this.listeners.delete(listener);
  }
}

/**
 * A state member fed by a backend subscription: `follow` gets a setter and returns its stop function. Each new value
 * goes out as the changes from the last one, as a replacement would send it whole.
 */
function fed<T>(
  self: Self<Principal>,
  initial: () => Promise<T>,
  follow: (set: (value: T) => void, first: T) => Promise<() => void> | (() => void),
): Watchable<T> {
  return self.follow<T>(async (observer, context) => {
    const first = json(await initial());
    let last: JsonValue = first;
    const stop = await follow((value) => {
      const next = json(value);
      const ops = diffRevisions(last, next);
      last = next;
      if (ops.length > 0)
        observer.advance({ kind: "value", value: next, ops, retired: false }, context);
    }, first);
    return { value: first, detach: () => stop() };
  });
}

/** A followed source of `latest`: its value now, then each new one, until the object ends. */
function latestOf<T>(self: Self<Principal>, latest: () => Latest<T>): Watchable<T> {
  return self.follow<T>(async (observer, context) => {
    const source = latest();
    const first = json(source.value);
    let last: JsonValue = first;
    let started = false;
    const stop = source.subscribe((value) => {
      // `subscribe` hears the current value at once: it is the first value.
      if (!started) return;
      const next = json(value);
      const ops = diffRevisions(last, next);
      last = next;
      if (ops.length > 0)
        observer.advance({ kind: "value", value: next, ops, retired: false }, context);
    });
    started = true;
    return { value: first, detach: () => stop() };
  });
}

/** A value of the core's as the JSON it is: the same object, so a diff skips what did not change. */
function wire(value: ConversationView | undefined): JsonValue {
  const known: unknown = value ?? null;
  if (!Check(any<JsonValue>(), known)) throw new Error("Not a JSON value");
  return known;
}

type ObserveView = (
  observer: Observer<ConversationView>,
  context: Context,
) => Promise<Observation<ConversationView>>;

/**
 * `observe`, its views' images as their places. A change that touches no images, as a streaming reply does, goes on as
 * it came; one to the entries or the queue goes as the changes between the views without images, whose unchanged entries are
 * the same objects.
 */
function withPlacedImages(observe: ObserveView): ObserveView {
  return async (observer, context) => {
    let last: ConversationView | undefined;
    const observation = await observe(
      {
        advance: (call, at) => {
          if (call.kind === "failed") return observer.advance(call, at);
          const value = placeViewImages(call.value);
          const whole = last === undefined || call.ops.some(([kind]) => kind === "r");
          // Images are in the entries and in the queue.
          const images = call.ops.some(
            ([, path]) =>
              Array.isArray(path) &&
              (path[0] === "entries" ||
                (path[0] === "docs" && (path.length < 2 || path[1] === "pi.inbox"))),
          );
          const ops = whole
            ? [["r", wire(value)] as const]
            : images
              ? diffRevisions(wire(last), wire(value))
              : call.ops;
          last = value;
          observer.advance({ ...call, value, ops }, at);
        },
        end: (end) => observer.end(end),
      },
      context,
    );
    last ??= placeViewImages(observation.value);
    return { value: last, detach: () => observation.detach() };
  };
}

/** A method's answer when it has none to give. */
async function done(work: unknown): Promise<null> {
  await work;
  return null;
}

function hello(backend: Monchu): Hello {
  return {
    home: backend.home,
    settings: backend.settings,
    skills: [...backend.skills()],
    commands: [...backend.commands()],
    logins: [...backend.logins()],
    pages: [...backend.pages()],
    models: [...backend.catalog()],
    notes: [...backend.notes],
  };
}

/** A client's own OAuth callback: an http(s) URL with no fragment, or the sign-in refuses to start. */
function httpUrl(value: string): string {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (url === undefined || !/^https?:$/.test(url.protocol) || url.hash !== "")
    throw new Error("The sign-in callback must be an http(s) URL");
  return url.href;
}

function wirePrompt(prompt: AuthPrompt): LoginPrompt {
  switch (prompt.type) {
    case "select":
      return {
        type: "select",
        message: prompt.message,
        options: prompt.options.map((option) => ({ ...option })),
      };
    case "manual_code":
      return { type: "manual_code", message: prompt.message };
    default:
      return {
        type: prompt.type,
        message: prompt.message,
        ...(prompt.placeholder === undefined ? {} : { placeholder: prompt.placeholder }),
      };
  }
}

type LoginRun = (
  update: (change: (state: LoginState) => LoginState) => void,
  ask: (request: LoginPrompt, signal?: AbortSignal) => Promise<string>,
  signal: AbortSignal,
) => Promise<string>;

/** How long a dropped connection's logins wait for the client to come back and resume them. */
const PARKED_MS = 10 * 60_000;
/** How long a finished login stays in its connection's state, for the client to read the outcome. */
const DONE_MS = 30_000;

/** One login in progress: owned by the connection that started or resumed it, else parked until one resumes it. */
type Run = {
  id: string;
  person: boolean;
  owner: Logins | undefined;
  state: LoginState;
  controller: AbortController;
  answer(prompt: number, value: string | null): void;
  timer: ReturnType<typeof setTimeout> | undefined;
};

/** One connection's logins: their prompts and events reach only its `logins` state. */
class Logins extends Latest<Record<string, LoginState>> {
  private readonly runs = new Map<string, Run>();
  private readonly person: boolean;
  /** Logins whose connection dropped, by id, until their client resumes them or they expire; every connection shares them. */
  private readonly parked: Map<string, Run>;

  constructor(person: boolean, parked: Map<string, Run>) {
    super({});
    this.person = person;
    this.parked = parked;
  }

  show(run: Run): void {
    this.set({ ...this.value, [run.id]: run.state });
  }

  private take(run: Run): void {
    run.owner = this;
    this.runs.set(run.id, run);
    this.show(run);
    if (run.state.done !== null) this.expire(run);
  }

  /** A finished login goes once its client had time to read the outcome. */
  expire(run: Run): void {
    clearTimeout(run.timer);
    run.timer = setTimeout(() => {
      this.runs.delete(run.id);
      const { [run.id]: _gone, ...rest } = this.value;
      this.set(rest);
    }, DONE_MS);
    run.timer.unref();
  }

  start(work: LoginRun): string {
    const controller = new AbortController();
    const id = randomUUID();
    let nextPrompt = 1;
    const answers = new Map<number, (value: string | null) => void>();
    const run: Run = {
      id,
      person: this.person,
      owner: undefined,
      state: { id, prompt: null, events: [], done: null },
      controller,
      answer: (prompt, value) => answers.get(prompt)?.(value),
      timer: undefined,
    };
    const update = (change: (state: LoginState) => LoginState) => {
      run.state = json(change(run.state));
      run.owner?.show(run);
    };
    const ask = (request: LoginPrompt, signal?: AbortSignal) =>
      new Promise<string>((resolve, reject) => {
        const promptId = nextPrompt++;
        const abort = () => {
          answers.delete(promptId);
          reject(new Error("Login cancelled"));
        };
        if (controller.signal.aborted || signal?.aborted) return abort();
        controller.signal.addEventListener("abort", abort, { once: true });
        signal?.addEventListener("abort", abort, { once: true });
        answers.set(promptId, (value) => {
          answers.delete(promptId);
          controller.signal.removeEventListener("abort", abort);
          signal?.removeEventListener("abort", abort);
          update((current) => ({ ...current, prompt: null }));
          if (value !== null) return resolve(value);
          // Declining a prompt cancels the login: it ends as cancelled, not failed.
          controller.abort();
          reject(new Error("Login cancelled"));
        });
        update((current) => ({ ...current, prompt: { id: promptId, request } }));
      });
    this.take(run);
    void work(update, ask, controller.signal)
      .then(
        (message) => ({ ok: true as const, message }),
        // Provider failures can carry entered credentials; only the cancellation is named.
        () => ({ ok: false as const, message: controller.signal.aborted ? "cancelled" : "failed" }),
      )
      .then((done) => {
        update((current) => ({ ...current, prompt: null, done }));
        // A parked login keeps its outcome until it is resumed or expires.
        run.owner?.expire(run);
      });
    return id;
  }

  private run(id: string): Run {
    const run = this.runs.get(id);
    if (run === undefined) throw new Error(`No login ${id} on this connection`);
    return run;
  }

  answer(id: string, prompt: number, value: string | null): void {
    this.run(id).answer(prompt, value);
  }

  cancel(id: string): void {
    this.run(id).controller.abort();
  }

  resume(id: string): void {
    if (this.runs.has(id)) return;
    const run = this.parked.get(id);
    if (run === undefined || run.person !== this.person)
      throw new Error(`No login ${id} to resume`);
    this.parked.delete(id);
    clearTimeout(run.timer);
    run.timer = undefined;
    this.take(run);
  }

  /** The connection is gone: finished logins go with it, the others wait for the client to resume them. */
  close(): void {
    for (const run of this.runs.values()) {
      clearTimeout(run.timer);
      run.owner = undefined;
      if (run.state.done !== null) continue;
      this.parked.set(run.id, run);
      run.timer = setTimeout(() => {
        this.parked.delete(run.id);
        run.controller.abort();
      }, PARKED_MS);
      run.timer.unref();
    }
    this.runs.clear();
  }
}

/** Whether a principal is a person, or the core's and the server's own code: only a service login is not. */
const isPerson = (principal: Principal) => principal.kind !== "client" || principal.person;

/** The facet that serves `monchu` to clients. */
export const sessionFacet = (monchu: Monchu): Facet<Principal> =>
  defineFacet<Principal>((api) => {
    /** Logins whose connection dropped, by id: a client back on a new connection resumes them. */
    const parked = new Map<string, Run>();
    api.serve(CoreLink, () => ({}));
    api.serve(
      Session,
      (_params, principal, _admitted, self) => {
        const helloState = fed(
          self,
          async () => hello(monchu),
          (set) => monchu.onReload(() => set(hello(monchu))),
        );
        const releaseState = fed(
          self,
          async () => monchu.release,
          (set) => monchu.onRelease(set),
        );
        const reports = fed<Reports>(
          self,
          async () => ({ recent: [] }),
          (set, first) => {
            let current = first;
            let next = 1;
            return monchu.onReport((message) => {
              current = { recent: [...current.recent, { id: next++, message }].slice(-20) };
              set(current);
            });
          },
        );
        const roots = fed<RootSummary[]>(
          self,
          async () => [],
          (set) => monchu.watchRoots((items) => set([...items])),
        );
        const jobState = ({ jobs, events, nextEvent }: JobsState): JobsState => ({
          jobs,
          events,
          nextEvent,
        });
        // Every change, not only events: a run whose output didn't change moves only the counts.
        const jobsState = fed(
          self,
          async () => jobState(await monchu.jobs()),
          (set) => monchu.watchJobs((next) => set(jobState(next))),
        );
        const secrets = fed<SecretsState>(
          self,
          async () => ({ secrets: [], requests: [] }),
          (set) => monchu.watchSecrets(set),
        );
        const drafts = fed<DraftsState>(
          self,
          async () => ({ drafts: [], next: 1 }),
          (set) => monchu.watchDrafts(set),
        );
        const pins = fed<PinsState>(
          self,
          async () => ({ items: [] }),
          (set) => monchu.watchPins(set),
        );
        // A leaked service token must never enter, read back or remove a secret, nor swap the code that runs: its
        // reference has none of these methods, and they check it again.
        const person = (what: string) => {
          if (!isPerson(principal))
            throw new Error(`Only a person's login can ${what}, not a service token`);
        };
        const runs = self.open(
          async () => new Logins(isPerson(principal), parked),
          (logins) => logins.close(),
        );
        const logins = latestOf(self, () => runs.value);
        const start = (run: LoginRun) => runs.value.start(run);
        return {
          hello: helloState,
          releaseState,
          reports,
          roots,
          jobsState,
          logins,
          secrets,
          drafts,
          pins,
          setSecret: async ({ input }) => {
            person("change secrets");
            return done(monchu.setSecret(input));
          },
          deleteSecret: async ({ name }) => {
            person("change secrets");
            return done(monchu.deleteSecret(name));
          },
          declineSecret: async ({ name }) => {
            person("change secrets");
            return done(monchu.declineSecret(name));
          },
          update: async ({ release }) => {
            person("update Monchu");
            return done(monchu.update(release));
          },
          saveDraft: ({ text }) => done(monchu.saveDraft(text)),
          takeDraft: ({ id }) => monchu.takeDraft(id),
          unpinMessage: ({ code }) => done(monchu.unpinMessage(code)),
          skillInput: ({ name, text }) => monchu.skillInput(name, text),
          pushKey: () => monchu.pushKey(),
          pushSubscribe: ({ subscription }) => done(monchu.pushSubscribe(subscription)),
          pushKinds: ({ endpoint }) => monchu.pushKinds(endpoint),
          findRoot: ({ prefix }) => monchu.findRoot(prefix),
          currentRoot: () => monchu.currentRoot(),
          createRoot: ({ requestId }) => monchu.createRoot(requestId),
          renameRoot: ({ root, label }) => done(monchu.renameRoot(root, label)),
          archiveRoot: ({ root, archived }) => done(monchu.archiveRoot(root, archived)),
          jobs: () => monchu.jobs(),
          controlJob: ({ name, action }) => monchu.controlJob(name, action),
          roleChoice: ({ role }) => monchu.roleChoice(role),
          saveDefault: ({ role, pick }) => done(monchu.saveDefault(role, pick)),
          loginNeeds: () => monchu.loginNeeds(),
          mcpServers: () => monchu.mcpServers(),
          mcpLogout: ({ name }) => monchu.mcpLogout(name),
          mcpSetEnabled: ({ name, enabled }) => monchu.mcpSetEnabled(name, enabled),
          mcpReconnect: () => monchu.mcpReconnect(),
          reload: async () => [...(await monchu.reload())],
          logs: ({ query }) => monchu.logs(query),
          record: ({ scope, body, attributes }) => done(monchu.record(scope, body, attributes)),
          restart: () => done(monchu.requestRestart()),
          login: async ({ provider, auth }) =>
            start(async (update, ask, signal) => {
              await monchu.login(provider, auth, {
                signal,
                prompt: (prompt) => ask(wirePrompt(prompt), prompt.signal),
                notify: (event) =>
                  update((state) => ({ ...state, events: [...state.events, event] })),
              });
              return `logged in · ${provider}`;
            }),
          mcpLogin: async ({ server, redirect }) =>
            start((update, ask, signal) =>
              monchu.mcpLogin(
                server,
                {
                  ...(redirect === undefined ? {} : { redirectUrl: httpUrl(redirect) }),
                  showAuthorizationUrl: (url) =>
                    update((state) => ({
                      ...state,
                      events: [...state.events, { type: "auth_url", url }],
                    })),
                  promptForRedirectUrl: (redirectSignal) =>
                    ask(
                      {
                        type: "text",
                        message:
                          "If the browser cannot reach this machine, paste the URL it was redirected to:",
                      },
                      redirectSignal,
                    ).catch(() => undefined),
                },
                signal,
              ),
            ),
          loginResume: async ({ login }) => done(runs.value.resume(login)),
          loginAnswer: async ({ login, prompt, value }) =>
            done(runs.value.answer(login, prompt, value)),
          loginCancel: async ({ login }) => done(runs.value.cancel(login)),
        };
      },
      {
        admit: (_params, principal) =>
          constant(allow(isPerson(principal) ? { granted: ["owner"] } : {})),
      },
    );

    api.serve(Root, ({ root }, principal, self) => {
      const front = () => monchu.root(root);
      const notices = fed<ClientNotice[]>(
        self,
        async () => [],
        (set) => front().watchNotices((items) => set([...items])),
      );
      const inbox = fed<InboxItem[]>(
        self,
        async () => [],
        (set) => front().watchInbox((items) => set([...items])),
      );
      return {
        notices,
        inbox,
        reply: ({ id, message, requestId, whenBusy, attachments, onAbort }) =>
          done(front().reply(id, message, requestId, whenBusy, attachments, onAbort)),
        submit: ({ message, requestId, whenBusy, attachments, onAbort }) =>
          done(front().submit(message, requestId, whenBusy, attachments, onAbort)),
        messageWorker: ({ worker, message, requestId, whenBusy, attachments }) =>
          done(front().messageWorker(worker, message, requestId, whenBusy, attachments)),
        upload: (chunk) => front().upload(chunk),
        editQueued: ({ worker, id, change }) => front().editQueued(worker, id, change),
        abort: async () => [...(await front().abort())],
        stopWorker: ({ worker }) => done(front().stopWorker(worker)),
        closeWorker: ({ worker }) => done(front().closeWorker(worker)),
        reset: ({ handoff }) => done(front().reset(handoff)),
        compact: ({ instructions }) => done(front().compact(instructions)),
        changeDirectory: ({ path, worker }) => front().changeDirectory(path, worker),
        workers: async () => [...(await front().workers())],
        handOff: ({ worker, toRoot }) => done(front().handOff(worker, toRoot)),
        goals: async () => [...(await front().goals())],
        seeGoal: ({ id, updatedAt }) => done(front().seeGoal(id, updatedAt)),
        statusLines: () => front().statusLines(),
        history: ({ before, worker, placedImages }) =>
          front().history(before, worker, placedImages),
        image: ({ place, thumbnail, worker }) => front().image(place, thumbnail, worker),
        pinMessage: ({ id, worker }) => front().pinMessage(id, worker),
        command: ({ name, text, worker }) =>
          front().command(name, text, worker, isPerson(principal) ? "person" : "service"),
        modelChoice: ({ worker }) => front().modelChoice(worker),
        pickModel: ({ pick, saveDefault, worker }) =>
          done(front().pickModel(pick, saveDefault, worker)),
      };
    });

    // The window of the conversation's active context, as Durable commits it; clients show it with `activeView`.
    api.serve(Conversation, ({ root, worker, placedImages }, _principal, self) => {
      const observe = (observer: Observer<ConversationView>, context: Context) =>
        monchu.root(root).observeView(worker === "" ? undefined : worker, observer, context);
      const view = self.follow<ConversationView>(
        placedImages ? withPlacedImages(observe) : observe,
      );
      return { view };
    });
  });
