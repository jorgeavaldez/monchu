import { REDACTION } from "./secrets/tool.ts";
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
import { join } from "node:path";
import type { Build, BuildInputs } from "./build.ts";
import { build as buildExtensions } from "./extensions.ts";
import { FffFinders } from "./tools/fff.ts";
import { IMAGES } from "./tools/images.ts";
import type { ClaudeTools } from "./tools/tool-search.ts";
import { HomeCheck } from "./home-check.ts";
import { autoCompactCommand } from "./context-cap.ts";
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
  saveCompactAt,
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

/**
 * The extension registry of the last build. `/reload` reads the config, skills, plugins and MCP listings again, builds
 * every extension from them and installs the build; Monchu's own code changes with `/restart`.
 */
export class Extensions {
  readonly registry: Registry;
  private readonly models: Models;
  private readonly home: string;
  private readonly finders: FffFinders;
  private readonly clients: McpClients;
  private readonly plugins: Plugins;
  private readonly report: (warning: string) => void;
  private readonly inputs: BuildInputs;
  private readonly reloadHost: () => Promise<unknown>;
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
    inputs: BuildInputs,
    homeCheck: HomeCheck,
    reloadHost: () => Promise<unknown>,
  ) {
    this.homeCheck = homeCheck;
    this.reloadHost = reloadHost;
    this.plugins = plugins;
    this.registry = registry;
    this.inputs = inputs;
    this.clients = clients;
    this.models = models;
    this.home = home;
    this.finders = finders;
    this.report = report;
    this.current = current;
  }

  /**
   * Build and install every extension. `report` receives configuration warnings now and after each reload.
   */
  static async load(
    models: MutableModels,
    config: MonchuConfig,
    home: string,
    report: (warning: string) => void,
    options: {
      observeBudget?: (levels: BudgetLevel[]) => void;
      /** The home's secrets; by default `<home>/secrets`, with values in the store a plugin keeps. */
      vault?: Vault;
      /** The home check's problems for the front (none: they are gone), and the agent that left them. */
      tellHome?: (problems: readonly string[], from?: ConversationId) => void;
      /** A system notice for the front, such as a plugin's fault. */
      tellFront?: (summary: string, text: string) => void;
      /** Safe mode: no home plugin runs. */
      safe?: boolean;
      /** The backend's reload, for a command that changes the config. */
      reload?: () => Promise<unknown>;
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
      build = await buildExtensions(inputs);
      installExtensions(registry, build.extensions);
      // The first build runs: its plugins' providers join the home's models.
      plugins.settle(build.plugins);
    } catch (error) {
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
      inputs,
      homeCheck,
      options.reload ?? (() => Promise.reject(new Error("Nothing reloads this config"))),
    );
    extensions.warned = build.warnings;
    for (const warning of build.warnings) report(warning);
    return extensions;
  }

  /** Give plugins' `ctx.ui` the home's store, once it is open. */
  bind(harness: Harness): void {
    this.plugins.bind(harness);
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
    // An install replaces an extension in its place and adds a new one last: what a result goes through after the
    // plugins must stay behind one that is new in this build.
    for (const name of [IMAGES, REDACTION]) {
      const last = this.registry.snapshot().extension(name);
      if (last !== undefined) this.registry.uninstall(last);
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
    return this.save(async () => {
      const saved = await saveRole(this.home, role, change, check, this.current.config[role]);
      const config = this.current.config;
      this.current = {
        ...this.current,
        config: { ...config, [role]: saved, chosen: { ...config.chosen, [role]: true } },
      };
      return saved;
    });
  }

  /** Run `write`, a change to `config.json`, once no reload or other save runs, and hold them off until it ends. */
  private async save<T>(write: () => Promise<T>): Promise<T> {
    while (this.reloading !== undefined || this.saving !== undefined)
      await Promise.allSettled([this.reloading, this.saving]);
    const saving = write();
    this.saving = saving;
    try {
      return await saving;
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
    await this.save(async () => {
      if (where === "device") return saveDeviceSettings(this.home, name, value);
      await savePluginSettings(this.home, name, value);
      const config = this.current.config;
      const plugins = { ...config.plugins };
      if (value === undefined) delete plugins[name];
      else plugins[name] = value;
      this.current = { ...this.current, config: { ...config, plugins } };
    });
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

  /** The deferred tools conversations on the Claude Code bridge load from the start. */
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

  /** Monchu's own slash commands, then the plugins' as of the last build. */
  get commands(): readonly PluginCommandEntry[] {
    return [
      autoCompactCommand({
        settings: () => this.settings,
        models: this.models,
        save: async (model, at) => {
          await this.save(() => saveCompactAt(this.home, model, at));
          await this.reloadHost();
          // A reload that ran already may have read the config before this save.
          if (this.settings.compactAt[model] !== at) await this.reloadHost();
        },
      }),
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

  /** Every installed extension except the ones added to each root. */
  defaults(): readonly Extension[] {
    const names = new Set(this.current.extensions.map((extension) => extension.name));
    for (const extension of this.current.root) names.delete(extension.name);
    names.add("monchu.reload");
    return this.registry
      .snapshot()
      .installed()
      .filter((extension) => names.has(extension.name));
  }

  /**
   * Concurrent requests share one reload, which resolves to what it reloaded. A failed build leaves the installed
   * definitions and settings unchanged.
   */
  reload(applyConfig?: (config: MonchuConfig) => Promise<void>): Promise<readonly string[]> {
    this.reloading ??= this.exclusive(async () => {
      await this.saving?.catch(() => {});
      if (this.stopping.signal.aborted) throw new Error("Monchu is closing");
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
        const build = await buildExtensions(this.inputs);
        this.publish(build);
      } finally {
        this.pending = undefined;
        // Plugin instances a failed reload started never run.
        this.plugins.settle(this.current.plugins);
      }
      await applyConfig?.(config);
      this.warned = [...roles.warnings, ...this.current.warnings];
      for (const warning of this.warned) this.report(warning);
      return ["config", "skills", "plugins", "mcp"];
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

  /** Stop reloading, before the store closes. */
  async stop(): Promise<void> {
    this.stopping.abort(new Error("Monchu is closing"));
    await this.settled();
  }

  /** Release search indexes and MCP servers, after Durable stopped its calls. */
  async close(): Promise<void> {
    await this.stop();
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
          "Reload Monchu's config, home plugins, skills and MCP tools in process. Model roles and run settings apply to subsequent requests; running calls finish on old code. Home files are read on every request. Changes to Monchu's own code require request_restart and the user's /restart.",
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
