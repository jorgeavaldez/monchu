import {
  validateMcpServerConfig,
  type McpHttpServerConfig,
  type McpStdioServerConfig,
} from "@earendil-works/pi-mcp";
import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * - `codemode` (default): callable from codemode scripts, which find them with `api()`; never declared to the model.
 *   `codemode-deferred` is accepted as an alias.
 * - `deferred`: declared once `tool_search` loads the server's group.
 * - `direct`: declared in every request.
 * - `hidden`: not offered at all.
 */
export type McpExposure = "codemode" | "deferred" | "direct" | "hidden";

const EXPOSURES: readonly McpExposure[] = ["codemode", "deferred", "direct", "hidden"];
const ALIASES: Readonly<Record<string, McpExposure>> = { "codemode-deferred": "codemode" };

/** Monchu's fields on a server entry, besides the ones MCP clients share (pi-mcp's). */
type McpExposureFields = {
  /** Default: `codemode`. */
  exposure?: McpExposure;
  /** Exposure of single tools by the server's tool name, or a pattern where `*` matches anything. */
  toolExposure?: Record<string, McpExposure>;
  /**
   * Monchu only: load the server's deferred tools from the start in Claude Code conversations, whose prompt cache a
   * later load would miss. Codex loads them in place, so it still searches.
   */
  preload?: boolean;
};

/** `env` values may reference environment variables (`${NAME}`) or commands (`!cmd`). */
type McpStdioServer = McpStdioServerConfig & McpExposureFields;

/** `headers` values and `oauth.clientSecret` may reference environment variables (`${NAME}`) or commands (`!cmd`). */
export type McpHttpServer = McpHttpServerConfig &
  McpExposureFields & {
    /** Send the token of a Monchu `/login` provider instead of using OAuth. */
    auth?: { provider: string };
  };

export type McpServerConfig = McpStdioServer | McpHttpServer;

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isExposure(value: unknown): value is McpExposure {
  return EXPOSURES.some((exposure) => exposure === value);
}

/** HTTP servers sign in with OAuth unless they send a provider token or their own `Authorization` header. */
export function usesOAuth(config: McpServerConfig): config is McpHttpServer {
  if (!("url" in config) || config.auth !== undefined) return false;
  return !Object.keys(config.headers ?? {}).some(
    (header) => header.toLowerCase() === "authorization",
  );
}

function toolPattern(pattern: string): RegExp {
  const source = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${source}$`);
}

/** Exposure of one tool: its exact `toolExposure` entry, else the first matching pattern, else the server's. */
export function toolExposure(config: McpServerConfig, tool: string): McpExposure {
  const overrides = config.toolExposure ?? {};
  const exact = overrides[tool];
  if (exact !== undefined) return exact;
  for (const [pattern, exposure] of Object.entries(overrides))
    if (pattern.includes("*") && toolPattern(pattern).test(tool)) return exposure;
  return config.exposure ?? "codemode";
}

/** Validate one `mcpServers` entry: pi-mcp's shape and Monchu's own fields. Returns the config or an error message. */
export function validateMcpServer(name: string, raw: unknown): McpServerConfig | string {
  const checked = validateMcpServerConfig(name, raw);
  if (checked.kind === "invalid") return checked.error;
  const { config } = checked;
  const fail = (message: string) => `server "${name}": ${message}`;
  const exposures = EXPOSURES.map((value) => `"${value}"`).join(", ");
  const alias = (value: unknown) => (typeof value === "string" ? (ALIASES[value] ?? value) : value);
  const own: McpExposureFields = {};
  if (config.exposure !== undefined) {
    const exposure = alias(config.exposure);
    if (!isExposure(exposure)) return fail(`exposure must be one of ${exposures}`);
    own.exposure = exposure;
  }
  if (config.toolExposure !== undefined) {
    if (!isRecord(config.toolExposure))
      return fail("toolExposure must map tool names to exposures");
    const overrides: Record<string, McpExposure> = {};
    for (const [tool, value] of Object.entries(config.toolExposure)) {
      const exposure = alias(value);
      if (!isExposure(exposure)) return fail(`toolExposure "${tool}" must be one of ${exposures}`);
      overrides[tool] = exposure;
    }
    own.toolExposure = overrides;
  }
  if (config.preload !== undefined) {
    if (typeof config.preload !== "boolean") return fail("preload must be a boolean");
    own.preload = config.preload;
  }
  if (checked.kind === "stdio") return { ...checked.config, ...own };
  const { auth, ...server } = checked.config;
  if (auth === undefined) return { ...server, ...own };
  if (!isRecord(auth) || typeof auth.provider !== "string" || !auth.provider)
    return fail("auth.provider must be a provider name");
  const url = new URL(server.url);
  if (url.protocol !== "https:" && !LOOPBACK_HOSTS.includes(url.hostname))
    return fail("auth requires an https URL, or http on localhost, 127.0.0.1, or [::1]");
  return { ...server, ...own, auth: { provider: auth.provider } };
}

/** The servers of `<home>/mcp.json` (with `mcp.local.json` over it) and the entries that failed validation, left out. */
export type McpConfig = { servers: Record<string, McpServerConfig>; errors: string[] };

function mcpPath(home: string): string {
  return join(home, "mcp.json");
}

/** This device's MCP file, gitignored: the same `mcpServers` shape, each entry's fields over the synced one's. */
function localMcpPath(home: string): string {
  return join(home, "mcp.local.json");
}

function serverEntries(
  path: string,
  value: Record<string, unknown> | undefined,
): Record<string, unknown> | string {
  const entries = value?.mcpServers;
  if (entries === undefined) return {};
  return isRecord(entries) ? entries : `${path}: mcpServers must be an object`;
}

async function readMcpFile(path: string): Promise<Record<string, unknown> | undefined> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(value)) throw new Error(`Invalid ${path}: expected a JSON object`);
  return value;
}

/**
 * `<home>/mcp.json`, in the `mcpServers` shape Pi and other MCP clients use, so their entries copy over unchanged. Like
 * Pi, an invalid entry is reported and left out; the other servers still load. A file that is not JSON fails.
 * `<home>/mcp.local.json` holds this device's changes: an entry there replaces the fields it names of the synced
 * entry (`{ "enabled": false }` turns a server off on this device only), or adds a server of its own.
 */
export async function loadMcpConfig(home: string): Promise<McpConfig> {
  const path = mcpPath(home);
  const localPath = localMcpPath(home);
  const shared = serverEntries(path, await readMcpFile(path));
  const local = serverEntries(localPath, await readMcpFile(localPath));
  const servers: Record<string, McpServerConfig> = {};
  const errors = [shared, local].filter((entries) => typeof entries === "string");
  const sharedEntries = typeof shared === "string" ? {} : shared;
  const localEntries = typeof local === "string" ? {} : local;
  for (const name of new Set([...Object.keys(sharedEntries), ...Object.keys(localEntries)])) {
    const base = sharedEntries[name];
    const over = localEntries[name];
    const raw = isRecord(base) && isRecord(over) ? { ...base, ...over } : (over ?? base);
    const validated = validateMcpServer(name, raw);
    const source =
      name in sharedEntries && name in localEntries
        ? `${path} with ${localPath}`
        : name in localEntries
          ? localPath
          : path;
    if (typeof validated === "string") errors.push(`${source}: ${validated}`);
    else servers[name] = validated;
  }
  return { servers, errors };
}

/** Rewrite `<home>/mcp.json` (or this device's `mcp.local.json`) with one server changed, keeping every other key. */
async function changeMcpFile(
  home: string,
  change: (servers: Record<string, unknown>) => boolean,
  path = mcpPath(home),
): Promise<boolean> {
  const value = (await readMcpFile(path)) ?? {};
  const servers = isRecord(value.mcpServers) ? { ...value.mcpServers } : {};
  if (!change(servers)) return false;
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify({ ...value, mcpServers: servers }, null, 2)}\n`, {
    flag: "wx",
  });
  try {
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  return true;
}

/** Add or replace a server in `<home>/mcp.json`. Resolves whether one was replaced. */
export async function addMcpServer(
  home: string,
  name: string,
  config: McpServerConfig,
): Promise<boolean> {
  let replaced = false;
  await changeMcpFile(home, (servers) => {
    replaced = name in servers;
    servers[name] = config;
    return true;
  });
  return replaced;
}

/**
 * Turn a server on or off on this device only, in `<home>/mcp.local.json`: off is `"enabled": false` there; on drops
 * that override, or overrides a synced `false`. An entry left empty is removed.
 */
export async function setMcpServerEnabled(
  home: string,
  name: string,
  enabled: boolean,
): Promise<void> {
  const shared = serverEntries(mcpPath(home), await readMcpFile(mcpPath(home)));
  const base = typeof shared === "string" ? undefined : shared[name];
  const sharedEnabled = !isRecord(base) || base.enabled !== false;
  await changeMcpFile(
    home,
    (servers) => {
      const entry = isRecord(servers[name]) ? { ...servers[name] } : {};
      if (enabled === sharedEnabled) delete entry.enabled;
      else entry.enabled = enabled;
      if (Object.keys(entry).length) servers[name] = entry;
      else delete servers[name];
      return true;
    },
    localMcpPath(home),
  );
}

/** Remove a server from `<home>/mcp.json`. Resolves whether it was there. */
export function removeMcpServer(home: string, name: string): Promise<boolean> {
  return changeMcpFile(home, (servers) => {
    if (!(name in servers)) return false;
    delete servers[name];
    return true;
  });
}
