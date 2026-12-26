import {
  createHost,
  type Facet,
  type Host,
  type HostError,
  type PluginFacet,
} from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type Models, type MutableModels } from "@earendil-works/pi-ai";
import type { Skill } from "./skills/index.ts";
import {
  createRegistry,
  defineDoc,
  defineExtension,
  defineTool,
  section,
  type Extension,
  type Harness,
  type Registry,
} from "@earendil-works/pi-durable";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CoreHost, type Principal, type Revocation } from "../api/contract.ts";
import { HOST_OPTIONS } from "./host-options.ts";
import type { Build, BuildInputs } from "./build.ts";
import { freshImport } from "./loader.ts";
import { FffFinders } from "./tools/fff.ts";
import type { ClaudeTools } from "./tools/tool-search.ts";
import { HomeCheck } from "./home-check.ts";
import { autoCompactCommand } from "./context-cap.ts";
import { describeContextCap } from "./config.ts";
import { Vault } from "./secrets/vault.ts";
import type { McpSignInPrompt } from "./mcp/auth.ts";
import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import type { JobControl } from "./job-records.ts";
import type { McpServerReport } from "../api/reports.ts";
import { mcpLogin, mcpLogout, mcpReports, mcpSetEnabled } from "./mcp/manage.ts";
import { McpClients } from "./mcp/index.ts";
import {
  formatPluginStatus,
  Plugins,
  saveDeviceSettings,
  type PluginBuild,
  type PluginCommandEntry,
  type PluginStatus,
} from "./plugins.ts";
import type { BudgetLevel } from "./identity.ts";
import {
  loadConfig,
  savePluginSettings,
  saveRole,
  type ModelRole,
  type MonchuConfig,
  type Settings,
} from "./config.ts";
import { configuredRoles } from "./models/index.ts";
import type { JsonValue } from "@earendil-works/chord/json";
import { Type } from "typebox";

/** Validate the entire replacement against the installed registry, then publish it in one synchronous step. */
function validateExtensions(registry: Registry, extensions: readonly Extension[]): void {
  const names = new Set(extensions.map((extension) => extension.name));
  if (names.size !== extensions.length) throw new Error("Duplicate extension names");
  const validation = createRegistry();
  // Validate the same publication order: old task names must not collide with an earlier replacement.
  for (const extension of registry.snapshot().installed()) validation.install(extension);
  for (const extension of extensions) validation.install(extension);
}

export function installExtensions(registry: Registry, extensions: readonly Extension[]): void {
  validateExtensions(registry, extensions);
  // install is synchronous; no scheduler phase can run between these publications.
  for (const extension of extensions) registry.install(extension);
}

const context = BACKGROUND_CONTEXT;

/** The module whose `build` makes every extension, imported anew at each reload. */
const EXTENSIONS = new URL(
  `./extensions.${import.meta.url.endsWith(".ts") ? "ts" : "js"}`,
  import.meta.url,
);

/** What `extensions.ts` exports: a build of every extension from that copy of the code. */
type BuildModule = { build(inputs: BuildInputs): Promise<Build> };

function isBuildModule(value: unknown): value is BuildModule {
  return (
    typeof value === "object" &&
    value !== null &&
    "build" in value &&
    typeof value.build === "function"
  );
}

function isFacet(value: unknown): value is Facet<Principal> {
  return (
    typeof value === "object" &&
    value !== null &&
    "setup" in value &&
    typeof value.setup === "function"
  );
}

/** A loaded copy of `extensions.ts`, or why it is not one. */
function buildModule(module: unknown): BuildModule {
  if (!isBuildModule(module)) throw new Error(`${EXTENSIONS.href} must export build()`);
  return module;
}

/** A loaded copy of a facet module, named by its file: its default export. */
function facetOf(url: URL, module: unknown): PluginFacet<Principal> {
  const facet =
    typeof module === "object" && module !== null && "default" in module
      ? module.default
      : undefined;
  if (!isFacet(facet))
    throw new TypeError(`${url.href}: default export must be a facet (defineFacet)`);
  return { name: `monchu.${basename(fileURLToPath(url)).replace(/\.[^.]+$/, "")}`, facet };
}

/**
 * The core's Chord host and the extension registry of its last build. `/reload` builds every extension again from a
 * fresh copy of `extensions.ts` and what it imports from `src/core/`, and reloads the facets the host loaded (the wire's)
 * from fresh copies of theirs (`loader.ts`). The backend, this module and what it imports need /restart. Config is
 * re-read on each reload.
 */
export class Extensions {
  readonly registry: Registry;
  /** The core's host: it serves the facets `loadFacets` loads, which `/reload` swaps. */
  readonly host: Host<Principal, Revocation>;
  private readonly models: Models;
  private readonly home: string;
  private readonly finders: FffFinders;
  private readonly clients: McpClients;
  private readonly plugins: Plugins;
  private readonly report: (warning: string) => void;
  private readonly inputs: BuildInputs;
  /**
   * The host's base facet, which never reloads, the facet modules `/reload` imports anew, the facets loaded from them
   * last, and the check that a reload's new code serves.
   */
  private facets:
    | {
        base: PluginFacet<Principal>;
        modules: readonly URL[];
        loaded: readonly PluginFacet<Principal>[];
        probe: () => Promise<void>;
      }
    | undefined;
  /** The home's last check; see `home-check.ts`. */
  readonly homeCheck: HomeCheck;
  private current: Build;
  /** The warnings of the last load or reload. */
  private warned: readonly string[] = [];
  /** Reloads and home checks, one at a time: both run the plugins. */
  private turn: Promise<unknown> = Promise.resolve();
  /** The config a running reload read, which its build applies. */
  private pending: MonchuConfig | undefined;
  private readonly stopping = new AbortController();
  private hostClosed: Promise<void> | undefined;
  private reloading: Promise<readonly string[]> | undefined;
  private saving: Promise<unknown> | undefined;

  private constructor(
    models: Models,
    home: string,
    report: (warning: string) => void,
    current: Build,
    finders: FffFinders,
    clients: McpClients,
    plugins: Plugins,
    registry: Registry,
    host: Host<Principal, Revocation>,
    inputs: BuildInputs,
    homeCheck: HomeCheck,
  ) {
    this.homeCheck = homeCheck;
    this.plugins = plugins;
    this.registry = registry;
    this.host = host;
    this.inputs = inputs;
    this.clients = clients;
    this.models = models;
    this.home = home;
    this.finders = finders;
    this.report = report;
    this.current = current;
  }

  /**
   * Open the core's host and build and install every extension. `report` receives configuration warnings now and after
   * each reload; `onError` the host's background failures.
   */
  static async load(
    models: MutableModels,
    config: MonchuConfig,
    home: string,
    report: (warning: string) => void,
    options: {
      observeBudget?: (levels: BudgetLevel[]) => void;
      onError?: (error: HostError) => void;
      /** The home's secrets; by default `<home>/secrets`, with values in the store a plugin keeps. */
      vault?: Vault;
      /** The home check's problems for the front (none: they are gone), and the agent that left them. */
      tellHome?: (problems: readonly string[], from?: ConversationId) => void;
      /** A system notice for the front, such as a plugin's fault. */
      tellFront?: (summary: string, text: string) => void;
      /** Safe mode: no home plugin runs. */
      safe?: boolean;
    } = {},
  ): Promise<Extensions> {
    const skippedFiles = new Set<string>();
    const reportSkipped = (warning: string) => {
      if (skippedFiles.has(warning)) return;
      skippedFiles.add(warning);
      report(warning);
    };
    const finders = new FffFinders(home, report);
    // A server with `auth.provider` sends that /login provider's token, read at every connect.
    const clients = new McpClients(
      home,
      process.env,
      report,
      async (provider) => (await models.getAuth(provider))?.auth.apiKey,
    );
    const vault = options.vault ?? new Vault(join(home, "secrets"));
    // Until construction, builds apply the startup config.
    let extensions: Extensions | undefined;
    const plugins = new Plugins({
      home,
      report,
      vault,
      models,
      saveSettings: (name, value, where) => {
        if (extensions === undefined) throw new Error("Monchu is still starting");
        return extensions.savePluginSettings(name, value, where);
      },
      onFault: (summary, text) => options.tellFront?.(summary, text),
      safe: options.safe ?? false,
    });
    const registry = createRegistry();
    const host = createHost<Principal, Revocation>({
      ...HOST_OPTIONS,
      address: CoreHost(),
      principal: { kind: "core" },
      onError: options.onError ?? (() => {}),
    });
    const homeCheck = new HomeCheck({
      home,
      models,
      plugins,
      finders,
      vault,
      running: () => {
        if (extensions === undefined) throw new Error("Monchu is still opening");
        return extensions.current;
      },
      exclusive: (work) => (extensions === undefined ? work() : extensions.exclusive(work)),
      tell: (problems, from) => options.tellHome?.(problems, from),
    });
    const inputs: BuildInputs = {
      models,
      home,
      config: () => extensions?.building ?? config,
      workerRole: () => extensions?.config.worker ?? config.worker,
      reportSkipped,
      observeBudget: (levels) => options.observeBudget?.(levels),
      finders,
      clients,
      vault,
      plugins,
      homeCheck,
      startup: () => extensions === undefined,
      validate: (list) => validateExtensions(registry, list),
    };
    let build: Build;
    try {
      const [module] = await freshImport([EXTENSIONS]);
      build = await buildModule(module).build(inputs);
      installExtensions(registry, build.extensions);
      // The first build runs: its plugins' providers join the home's models.
      plugins.settle(build.plugins);
    } catch (error) {
      await host.close(context);
      plugins.close();
      await finders.close();
      await clients.close();
      throw error;
    }
    extensions = new Extensions(
      models,
      home,
      report,
      build,
      finders,
      clients,
      plugins,
      registry,
      host,
      inputs,
      homeCheck,
    );
    extensions.warned = build.warnings;
    for (const warning of build.warnings) report(warning);
    return extensions;
  }

  /** Give plugins' `ctx.ui` the home's store, once it is open. */
  bind(harness: Harness): void {
    this.plugins.bind(harness);
  }

  /**
   * Load the host's facets, once: `base` as it is, and fresh copies of the facet modules `modules` (file URLs), which
   * every later reload imports anew. A facet that fails to load fails it.
   */
  async loadFacets(
    base: PluginFacet<Principal>,
    modules: readonly URL[],
    probe: () => Promise<void> = async () => {},
  ): Promise<void> {
    if (this.facets !== undefined) throw new Error("The core's facets are loaded already");
    const imported = await freshImport(modules);
    const loaded = modules.map((url, index) => facetOf(url, imported[index]));
    const report = await this.host.load([base, ...loaded], context);
    const failed = report.failed[0];
    if (failed !== undefined) throw failedFacet(failed.plugin, failed.error);
    this.facets = { base, modules, loaded, probe };
  }

  /** Run `work` once no reload or home check runs, and hold them off until it ends. */
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    if (this.stopping.signal.aborted) return Promise.reject(new Error("Monchu is closing"));
    const run = this.turn.then(work);
    this.turn = run.catch(() => {});
    return run;
  }

  /** The warnings of the last load or successful reload, as it reported them. */
  get warnings(): readonly string[] {
    return this.warned;
  }

  /** A reload's build: install it; the build validated it. */
  private publish(build: Build): void {
    // A plugin that is gone or turned off leaves now; Monchu's own extensions stay installed until a restart.
    const owned = new Set(build.owned);
    for (const name of this.current.owned) {
      const extension = owned.has(name) ? undefined : this.registry.snapshot().extension(name);
      if (extension !== undefined) this.registry.uninstall(extension);
    }
    for (const extension of build.extensions) this.registry.install(extension);
    this.current = build;
    this.plugins.settle(build.plugins);
  }

  get config(): MonchuConfig {
    return this.current.config;
  }

  /** The config a build applies: the one a running reload read, else the current one. */
  get building(): MonchuConfig {
    return this.pending ?? this.config;
  }

  /**
   * Save a role default to `config.json` (see `saveRole`); new workers use it without a reload. Saves and reloads never
   * overlap, so a reload that read the old file cannot replace the saved role.
   */
  async saveRole(
    role: "front" | "worker",
    change: Partial<ModelRole>,
    check: (saved: ModelRole) => void,
  ): Promise<ModelRole> {
    while (this.reloading !== undefined || this.saving !== undefined)
      await Promise.allSettled([this.reloading, this.saving]);
    const saving = saveRole(this.home, role, change, check, this.current.config[role]);
    this.saving = saving;
    try {
      const saved = await saving;
      const config = this.current.config;
      this.current = {
        ...this.current,
        config: { ...config, [role]: saved, chosen: { ...config.chosen, [role]: true } },
      };
      return saved;
    } finally {
      this.saving = undefined;
    }
  }

  /**
   * Save a plugin's settings to `config.json` (see `savePluginSettings`); the next reload runs the plugin with them.
   * Waits for a running reload, so a plugin never calls it while it loads.
   */
  async savePluginSettings(
    name: string,
    value: JsonValue | undefined,
    where: "home" | "device",
  ): Promise<void> {
    while (this.reloading !== undefined || this.saving !== undefined)
      await Promise.allSettled([this.reloading, this.saving]);
    const saving =
      where === "device"
        ? saveDeviceSettings(this.home, name, value)
        : savePluginSettings(this.home, name, value);
    this.saving = saving;
    try {
      await saving;
      if (where === "device") return;
      const config = this.current.config;
      const plugins = { ...config.plugins };
      if (value === undefined) delete plugins[name];
      else plugins[name] = value;
      this.current = { ...this.current, config: { ...config, plugins } };
    } finally {
      this.saving = undefined;
    }
  }

  /** A client's pause, resume or run now of a job, by the jobs of the running build. */
  controlJob(tx: Tx, name: string, action: JobControl): Promise<string> {
    return this.current.controlJob(tx, name, action);
  }

  /** Start a runner again for each active scheduled job whose runner ended without it; their names. */
  reviveJobs(tx: Tx): Promise<string[]> {
    return this.current.reviveJobs(tx);
  }

  /** The loaded run settings. */
  get settings(): Settings {
    return this.current.settings;
  }

  /** The skills of the last successful build. */
  get skills(): readonly Skill[] {
    return this.current.skills;
  }

  /** Group extension names that conversations on the Claude Code bridge load from the start. */
  get preload(): readonly string[] {
    return this.current.preload;
  }

  /** How the Claude Code bridge declares the tools of the last successful build. */
  get claude(): ClaudeTools {
    return this.current.claude;
  }

  /** Left out of the host default selection and added to the root; workers inherit them, since Durable copies the root's agent into each conversation it owns. */
  get root(): readonly Extension[] {
    return this.current.root;
  }

  /** Home plugins' extensions, which every conversation selects by appending them. */
  get attached(): readonly Extension[] {
    return this.current.plugins.attached;
  }

  /** Monchu's own slash commands, then the plugins' as of the last build. */
  get commands(): readonly PluginCommandEntry[] {
    return [
      autoCompactCommand(
        () => this.current.settings.autoCompact,
        () => describeContextCap(this.current.settings),
      ),
      ...this.current.plugins.commands,
    ];
  }

  /** What the last build's plugins add to the front, `/login` and the clients. */
  get plugin(): Pick<PluginBuild, "logins" | "wants" | "front" | "pages"> {
    return this.current.plugins;
  }

  /** What the last build loaded of each plugin. */
  get pluginStatus(): readonly PluginStatus[] {
    return this.current.plugins.status;
  }

  /** Deferred tool groups, loaded per conversation by `tool_search` or preloading. */
  get groups(): readonly Extension[] {
    return this.current.groups;
  }

  /** Every installed extension except the ones added to each conversation: the root's, groups and home plugins. */
  defaults(): readonly Extension[] {
    const names = new Set(this.current.extensions.map((extension) => extension.name));
    for (const extension of [...this.current.root, ...this.current.groups, ...this.attached])
      names.delete(extension.name);
    names.add("monchu.reload");
    return this.registry
      .snapshot()
      .installed()
      .filter((extension) => names.has(extension.name));
  }

  /**
   * Concurrent requests share one reload, which resolves to the facets it swapped. A failed build, import, validation or
   * prepare leaves the running code, installed definitions and settings unchanged.
   */
  reload(applyConfig?: (config: MonchuConfig) => Promise<void>): Promise<readonly string[]> {
    this.reloading ??= this.exclusive(async () => {
      await this.saving?.catch(() => {});
      if (this.stopping.signal.aborted) throw new Error("Monchu is closing");
      await buildForReload();
      // A bad role keeps the one running, with a warning, as startup falls back to the defaults.
      const roles = await configuredRoles(this.models, await loadConfig(this.home), this.config);
      const config = roles.config;
      if (
        config.claude.executable !== this.current.config.claude.executable ||
        config.claude.plan !== this.current.config.claude.plan ||
        config.claude.longContextExtraUsage !== this.current.config.claude.longContextExtraUsage
      )
        throw new Error("Claude Code host settings changed; use /restart to apply them");
      this.pending = config;
      try {
        const facets = this.facets;
        const [module, ...wire] = await freshImport([EXTENSIONS, ...(facets?.modules ?? [])]);
        const build = await buildModule(module).build(this.inputs);
        if (facets !== undefined) {
          const loaded = facets.modules.map((url, index) => facetOf(url, wire[index]));
          const reloaded = await this.host.reload([facets.base, ...loaded], context);
          const failed = reloaded.failed[0];
          // A facet whose new code failed keeps its old code: so does everything else.
          if (failed !== undefined) throw failedFacet(failed.plugin, failed.error);
          // New code that sets up but can't serve (its objects fail as they open) goes back to the old code.
          try {
            await facets.probe();
          } catch (error) {
            await this.host.reload([facets.base, ...facets.loaded], context);
            throw new Error(
              `The reloaded code fails to serve, so the old code runs again: ${error instanceof Error ? error.message : String(error)}`,
              { cause: error },
            );
          }
          this.facets = { ...facets, loaded };
        }
        this.publish(build);
      } finally {
        this.pending = undefined;
        // Plugin instances a failed reload started never run.
        this.plugins.settle(this.current.plugins);
      }
      await applyConfig?.(config);
      this.warned = [...roles.warnings, ...this.current.warnings];
      for (const warning of this.warned) this.report(warning);
      return [
        "extensions",
        ...(this.facets?.modules ?? []).map((url) =>
          basename(fileURLToPath(url)).replace(/\.[^.]+$/, ""),
        ),
      ];
    }).finally(() => {
      this.reloading = undefined;
    });
    return this.reloading;
  }

  /** Every configured MCP server's state and tools, connecting now; for `/mcp`. */
  mcpServers(): Promise<{ servers: McpServerReport[]; errors: string[] }> {
    return mcpReports(this.home, this.clients);
  }

  /** Sign in to an OAuth MCP server and cache its tools; a reload then installs them. */
  mcpLogin(name: string, prompt: McpSignInPrompt, signal: AbortSignal): Promise<string> {
    return mcpLogin(this.home, this.clients, name, prompt, signal);
  }

  mcpLogout(name: string): Promise<string> {
    return mcpLogout(this.home, this.clients, name);
  }

  mcpSetEnabled(name: string, enabled: boolean): Promise<string> {
    return mcpSetEnabled(this.home, name, enabled);
  }

  /** Stop reloading and close the core's host, before the store closes: what clients opened goes first. */
  closeHost(): Promise<void> {
    this.hostClosed ??= (async () => {
      this.stopping.abort(new Error("Monchu is closing"));
      await this.settled();
      await this.host.close(context);
    })();
    return this.hostClosed;
  }

  /** Close the host, then release search indexes and MCP servers after Durable stops its calls. */
  async close(): Promise<void> {
    await this.closeHost();
    this.plugins.close();
    await this.finders.close();
    await this.clients.close();
  }

  /** Resolves once no reload, home check or role save is running, whether or not it succeeded. */
  async settled(): Promise<void> {
    while (this.reloading !== undefined || this.saving !== undefined)
      await Promise.allSettled([this.reloading, this.saving]);
    await this.turn;
  }
}

/** A facet that failed to load or reload, as the error that says so. */
function failedFacet(plugin: string, error: unknown): Error {
  return new Error(`${plugin}: ${error instanceof Error ? error.message : String(error)}`, {
    cause: error,
  });
}

/** Whether any source is newer than the build; every build rewrites `dist/main.js`. */
async function buildIsStale(): Promise<boolean> {
  const built = await stat(new URL("../main.js", import.meta.url)).catch(() => undefined);
  if (built === undefined) return true;
  const src = fileURLToPath(new URL("../../src/", import.meta.url));
  for (const entry of await readdir(src, { recursive: true, withFileTypes: true }))
    if (entry.isFile() && (await stat(join(entry.parentPath, entry.name))).mtimeMs > built.mtimeMs)
      return true;
  return false;
}

/**
 * A checkout's compiled mode (including one `npm link`ed as the global command) needs fresh JS, so reload builds it
 * when a source is newer; a build made beforehand, such as one the phone runs by hand, is reused. Source mode uses
 * Node's native type stripping, and an installed package ships no sources, so reload re-reads its fixed build.
 */
async function buildForReload(): Promise<void> {
  if (import.meta.url.endsWith(".ts")) return;
  if (!existsSync(fileURLToPath(new URL("../../tsconfig.build.json", import.meta.url)))) return;
  if (!(await buildIsStale())) return;
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(new URL("../../node_modules/typescript/bin/tsc", import.meta.url)),
        "-p",
        "tsconfig.build.json",
      ],
      {
        cwd: fileURLToPath(new URL("../../", import.meta.url)),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let output = "";
    child.stdout.on("data", (data: Buffer) => {
      output = (output + data.toString()).slice(-8000);
    });
    child.stderr.on("data", (data: Buffer) => {
      output = (output + data.toString()).slice(-8000);
    });
    child.once("error", reject);
    child.once("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`Reload build failed (${code}):\n${output}`)),
    );
  });
}

/** One per home, so every root's front sees it; requesting a restart never executes one. */
export const RestartRequest = defineDoc<{
  request: { reason: string; requestedAt: number } | null;
}>({
  kind: "monchu.restart",
  version: 1,
  scope: "session",
  initial: () => ({ request: null }),
  checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 31,
});

export function createReloadControls(
  reload: () => Promise<readonly string[]>,
  plugins: () => readonly PluginStatus[] = () => [],
  warnings: () => readonly string[] = () => [],
) {
  return defineExtension({
    name: "monchu.reload",
    sections: [
      // Never undefined: a section that appears later re-sends every section after it, see AGENTS.md (prompt cache).
      section("restart_request", async (input, context) => {
        const request = (await input.read.snapshot(RestartRequest, context))?.request;
        return request === undefined || request === null
          ? "No restart requested."
          : `Restart requested: ${request.reason}. Only the user can approve it with /restart.`;
      }),
    ],
    tools: [
      defineTool({
        name: "reload_extensions",
        description:
          "Reload Monchu config, extensions and home/bundled skills in process. Model roles and run settings apply to subsequent requests; running calls finish on old code. Home files are read on every request. Host code changes require request_restart and the user's /restart.",
        parameters: Type.Object({}),
        replay: "unsafe",
        execute: async () => {
          const reloaded = await reload();
          const warned = warnings();
          return {
            output: [
              {
                type: "text",
                text: [
                  `Reloaded: ${reloaded.join(", ")}`,
                  formatPluginStatus(plugins()),
                  ...(warned.length
                    ? [
                        `${warned.length === 1 ? "1 warning" : `${warned.length} warnings`}; fix them now:`,
                        ...warned.map((warning) => `- ${warning}`),
                      ]
                    : []),
                ]
                  .filter(Boolean)
                  .join("\n"),
              },
            ],
          };
        },
      }),
      defineTool({
        name: "request_restart",
        description:
          "Record a reason to ask the user for /restart. This never restarts Monchu or approves its own request.",
        parameters: Type.Object(
          { reason: Type.String({ pattern: "\\S", maxLength: 2000 }) },
          { additionalProperties: false },
        ),
        replay: "safe",
        execute: async ({ reason }, api, context) => {
          await api.commit(async (tx) => {
            (await tx.doc(RestartRequest)).request = {
              reason: reason.trim(),
              requestedAt: Date.now(),
            };
          }, context);
          return {
            output: [
              {
                type: "text",
                text: "Restart requested. The user must use /restart; nothing was restarted.",
              },
            ],
          };
        },
      }),
    ],
  });
}
