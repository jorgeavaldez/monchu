/**
 * Monchu's Durable extensions, built at startup and again by each `/reload`, which the core installs into Durable's
 * registry. Running Durable phases keep the definitions they started with, and a failed build the ones installed.
 */
import { Goals } from "./agents/goals.ts";
import { createMemory } from "./agents/memory.ts";
import { Roots } from "./agents/roots.ts";
import { createWorkerTools } from "./agents/workers.ts";
import { RELOAD_TOOLS, type Build, type BuildInputs } from "./build.ts";
import { cacheWindowMs, contextCap } from "./config.ts";
import { createContext } from "./context.ts";
import { createHomeCheck } from "./home-check.ts";
import { createIdentity } from "./identity.ts";
import { Inbox } from "./inbox.ts";
import { createJobs } from "./jobs.ts";
import { loadMcpConfig } from "./mcp/config.ts";
import { createMcpTools } from "./mcp/tools.ts";
import { createCodemode } from "./tools/codemode.ts";
import { createProviderTools } from "./tools/providers.ts";
import { createImages } from "./tools/images.ts";
import { createPiTools } from "./tools/pi-tools.ts";
import { createRedaction, createSecrets } from "./secrets/tool.ts";
import { createPluginSections, reservedTasks } from "./plugins.ts";
import { createToolSearch, groupExtensionName } from "./tools/tool-search.ts";

/** Build every extension, reading config, skills, plugins and MCP listings anew. */
export async function build(inputs: BuildInputs): Promise<Build> {
  const config = inputs.config();
  const loaded = await inputs.plugins.load(config);
  const context = createContext(inputs.home, config.settings, loaded.skills);
  const tools = createPiTools(context.settings, inputs.finders, inputs.vault);
  const codemode = createCodemode(context.settings.scriptModels);
  const providers = createProviderTools(context.settings.scriptModels);
  const memory = createMemory(inputs.home);
  const identity = createIdentity(inputs.home, inputs.reportSkipped, inputs.observeBudget);
  // An mcp.json or mcp.local.json that isn't JSON must not keep the device from opening: no server loads.
  const mcpConfig = await loadMcpConfig(inputs.home).catch((error: unknown) => {
    if (!inputs.startup()) throw error;
    return {
      servers: {},
      errors: [
        `${error instanceof Error ? error.message : String(error)}. No MCP server loads until it is fixed`,
      ],
    };
  });
  const mcp = await createMcpTools(mcpConfig.servers, inputs.clients);
  const secrets = createSecrets(inputs.vault);
  const workers = (preload: readonly string[]) =>
    createWorkerTools(
      inputs.workerRole,
      config.profiles,
      preload,
      (model) => cacheWindowMs(context.settings, model),
      (model) => contextCap(context.settings, model),
    );
  const jobs = (preload: readonly string[]) =>
    createJobs(inputs.workerRole, inputs.home, inputs.vault, config.profiles, preload);
  // Tool and task names the plugins may not take: every core one, whatever the preload, and the reload controls.
  const core = [
    context.extension,
    tools.extension,
    workers([]),
    jobs([]).extension,
    Roots,
    codemode,
    Goals,
    Inbox,
  ];
  const own = [...core, memory, identity, mcp.extension, secrets];
  const plugins = loaded.use({
    tools: new Set([
      ...own.flatMap((extension) => (extension.tools ?? []).map((tool) => tool.name)),
      ...[providers, ...mcp.groups].flatMap((group) => group.tools.map((tool) => tool.name)),
      ...RELOAD_TOOLS,
      "tool_search",
    ]),
    tasks: reservedTasks(own),
  });
  const search = createToolSearch([providers, ...mcp.groups, ...plugins.groups]);
  const jobsNow = jobs(search.preload);
  const extensions = [
    context.extension,
    tools.extension,
    workers(search.preload),
    jobsNow.extension,
    Roots,
    codemode,
    Goals,
    memory,
    identity,
    createHomeCheck(inputs.homeCheck),
    // Bundled plugins keep the place jj and herdr had before they became plugins, so every conversation's tools stay in
    // order (see BUNDLED_ORDER in plugins.ts).
    ...plugins.bundled,
    mcp.extension,
    search.extension,
    // Last of the defaults: a tool new to a conversation joins the end of its list, not the middle.
    secrets,
    // After the secrets, so the inbox tool joins the end of each root's list.
    Inbox,
    ...search.groups,
    createPluginSections(plugins.sections),
    ...plugins.attached,
    createImages(inputs.home),
    // Last of all: what a home plugin made of a result is redacted too.
    createRedaction(inputs.vault),
  ];
  inputs.validate(extensions);
  return {
    extensions,
    root: [Goals, memory, Roots, Inbox],
    preload: search.preload,
    claude: search.claude,
    settings: context.settings,
    skills: context.skills,
    config,
    plugins,
    controlJob: jobsNow.controlJob,
    reviveJobs: jobsNow.reviveJobs,
    owned: [
      ...[...plugins.bundled, ...plugins.attached].map((extension) => extension.name),
      ...plugins.groups.map(groupExtensionName),
    ],
    warnings: [
      ...context.warnings,
      ...tools.warnings,
      ...mcpConfig.errors,
      ...mcp.warnings,
      ...plugins.warnings,
    ],
  };
}
