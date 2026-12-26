import {
  McpAuthRequiredError,
  McpClient,
  McpSessionExpiredError,
  StdioTransport,
  StreamableHttpTransport,
  toMcpModelContent,
  type LlmContent,
  type McpTransport,
} from "@earendil-works/pi-mcp";
import {
  McpOAuthAuthorizationRequiredError,
  type McpOAuthSettings,
} from "@earendil-works/pi-mcp/oauth";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { McpOAuth, type McpSignInPrompt } from "./auth.ts";
import { usesOAuth, type McpHttpServer, type McpServerConfig } from "./config.ts";
import type { McpState } from "../../api/reports.ts";

/** A tool as a server lists it, kept in the cache file. */
export type McpTool = {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
};

/** A server's `tools/list` and `initialize` instructions. */
export type McpListing = { tools: McpTool[]; instructions?: string };

/** Close a server that has had no call for this long; Android kills Termux when it runs too many processes. */
const IDLE_MS = 5 * 60_000;
/** Pi's default per-request timeout; a server's `timeout` overrides it, and progress notifications restart it. */
const DEFAULT_TIMEOUT_SECONDS = 60;
const CONNECT_TIMEOUT_MS = 20_000;

/** Why a server offers no tools on this device, as `mcp list` and `/mcp` report it. */

/** A listing failure with the server's state. */
class McpUnavailable extends Error {
  readonly state: Exclude<McpState, "connected">;
  constructor(state: Exclude<McpState, "connected">, message: string, options?: ErrorOptions) {
    super(message, options);
    this.state = state;
  }
}

/** `~` and `~/…` name the home directory, like in a shell and in Pi. */
function expandHome(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/") || (process.platform === "win32" && value.startsWith("~\\")))
    return join(homedir(), value.slice(2));
  return value;
}

const commandResults = new Map<string, string>();

/**
 * A configuration value as Pi resolves it: `!command` runs the command in a shell and uses its trimmed output (once
 * per process); otherwise `${NAME}` and `$NAME` expand from the environment, and `$$` and `$!` are a literal `$`/`!`.
 */
function resolveValue(
  value: string,
  env: Readonly<Record<string, string | undefined>>,
  label: string,
): string {
  if (value.startsWith("!")) {
    const command = value.slice(1);
    const cached = commandResults.get(command);
    if (cached !== undefined) return cached;
    const result = spawnSync(command, { shell: true, encoding: "utf8", timeout: 30_000 });
    if (result.status !== 0 || result.error !== undefined)
      throw new Error(`${label}: command failed${result.error ? `: ${result.error.message}` : ""}`);
    const output = result.stdout.trim();
    commandResults.set(command, output);
    return output;
  }
  return value.replace(
    /\$(?:\$|!|\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g,
    (match, braced: string | undefined, bare: string | undefined) => {
      if (match === "$$") return "$";
      if (match === "$!") return "!";
      const name = braced ?? bare ?? "";
      const resolved = env[name];
      if (resolved === undefined || resolved === "")
        throw new Error(`${label} uses unset variable ${name}`);
      return resolved;
    },
  );
}

type Connection = {
  fingerprint: string;
  client: Promise<McpClient>;
  calls: number;
  idle: NodeJS.Timeout | undefined;
  /** The tail of a stdio server's stderr, for error messages. */
  stderr: { text: string };
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Identifies a configuration without storing its values, which may name secrets. */
function fingerprint(config: McpServerConfig): string {
  const { protocol } = config;
  const launch =
    "url" in config
      ? { url: config.url, headers: config.headers, auth: config.auth, oauth: config.oauth }
      : { command: config.command, args: config.args, env: config.env, cwd: config.cwd };
  return createHash("sha256")
    .update(JSON.stringify({ ...launch, protocol }))
    .digest("hex")
    .slice(0, 16);
}

/** Whether a server refused a request until the user signs in to it. */
function needsSignIn(error: unknown, config: McpServerConfig): boolean {
  return (
    error instanceof McpOAuthAuthorizationRequiredError ||
    (usesOAuth(config) && error instanceof McpAuthRequiredError)
  );
}

const signInText = (name: string) =>
  `MCP server ${name} needs sign-in: run /mcp login ${name} or monchu mcp login ${name}`;

/** Server output worth showing with an error: the last few lines. */
function tail(stderr: { text: string }): string {
  return stderr.text.trim().split("\n").slice(-5).join("\n");
}

function listing(value: unknown): McpListing | undefined {
  if (!isObject(value) || !Array.isArray(value.tools)) return undefined;
  const tools: McpTool[] = [];
  for (const tool of value.tools) {
    if (!isObject(tool) || typeof tool.name !== "string" || !isObject(tool.inputSchema))
      return undefined;
    tools.push({
      name: tool.name,
      ...(typeof tool.description === "string" ? { description: tool.description } : {}),
      inputSchema: tool.inputSchema,
      readOnly: tool.readOnly === true,
    });
  }
  return {
    tools,
    ...(typeof value.instructions === "string" ? { instructions: value.instructions } : {}),
  };
}

/**
 * The MCP servers of one Monchu process: one shared connection per server, opened on first use and closed when idle
 * or on shutdown, and a cache of each server's tool list in `<home>/mcp-tools.json`. Host code: connections outlive
 * reloads, and tool definitions are built from the cache so a startup or reload spawns no server it has listed before.
 */
export class McpClients {
  private readonly cachePath: string;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly report: (warning: string) => void;
  private readonly providerToken: (provider: string) => Promise<string | undefined>;
  private readonly oauth: McpOAuth;
  private readonly connections = new Map<string, Connection>();
  /** Servers whose live listing was compared with the cache in this process. */
  private readonly checked = new Set<string>();
  private cache: Promise<Record<string, { fingerprint: string } & McpListing>> | undefined;
  private closed = false;

  constructor(
    home: string,
    env: Readonly<Record<string, string | undefined>>,
    report: (warning: string) => void,
    providerToken: (provider: string) => Promise<string | undefined> = async () => undefined,
  ) {
    this.cachePath = join(home, "mcp-tools.json");
    this.oauth = new McpOAuth(home);
    this.env = env;
    this.report = report;
    this.providerToken = providerToken;
  }

  /** Connect now and list the server's tools, bypassing the cache, for `mcp list` and `/mcp`. */
  async status(
    name: string,
    config: McpServerConfig,
  ): Promise<{ state: McpState; tools: string[]; error?: string }> {
    try {
      const listed = await this.refresh(name, config);
      return { state: "connected", tools: listed.tools.map((tool) => tool.name) };
    } catch (error) {
      return {
        state: error instanceof McpUnavailable ? error.state : "failed",
        tools: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** The cached listing of a server, or a live one, which is then cached. */
  async listing(name: string, config: McpServerConfig): Promise<McpListing> {
    const cached = (await this.readCache())[name];
    if (cached?.fingerprint === fingerprint(config)) return cached;
    return this.refresh(name, config);
  }

  async call(
    name: string,
    config: McpServerConfig,
    tool: string,
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
    retry = true,
  ): Promise<{ content: LlmContent[]; isError: boolean }> {
    const connection = this.connect(name, config);
    connection.calls++;
    if (connection.idle !== undefined) clearTimeout(connection.idle);
    connection.idle = undefined;
    try {
      const client = await connection.client;
      if (!this.checked.has(name)) void this.check(name, config, client);
      const result = await client.callTool(tool, args, {
        ...(signal === undefined ? {} : { signal }),
        timeoutMs: (config.timeout ?? DEFAULT_TIMEOUT_SECONDS) * 1000,
        // Asked for so that a server's progress restarts the timeout.
        onProgress: () => {},
      });
      return { content: await toMcpModelContent(name, result), isError: result.isError === true };
    } catch (error) {
      if (error instanceof McpSessionExpiredError) {
        // The server forgot this connection and ran nothing: the call goes again on a new one, once.
        await this.disconnect(name, connection);
        if (retry) return await this.call(name, config, tool, args, signal, false);
      }
      if (needsSignIn(error, config)) throw new Error(signInText(name), { cause: error });
      const detail = tail(connection.stderr);
      throw new Error(
        `${name}: ${error instanceof Error ? error.message : String(error)}${detail ? `\nServer stderr:\n${detail}` : ""}`,
        { cause: error },
      );
    } finally {
      connection.calls--;
      if (connection.calls === 0 && this.connections.get(name) === connection)
        connection.idle = setTimeout(() => void this.disconnect(name, connection), IDLE_MS).unref();
    }
  }

  /**
   * Sign in to an OAuth server through the browser, then list its tools again. A server that already connects needs
   * no sign-in and is only listed, as in Pi.
   */
  async login(
    name: string,
    config: McpServerConfig,
    prompt: McpSignInPrompt,
    signal: AbortSignal,
  ): Promise<{ signedIn: boolean; listing: McpListing }> {
    if (!usesOAuth(config))
      throw new Error(
        `MCP server ${name} does not use OAuth. Only HTTP servers without an Authorization header or auth.provider do.`,
      );
    try {
      return { signedIn: false, listing: await this.refresh(name, config) };
    } catch (error) {
      if (!(error instanceof McpUnavailable) || error.state !== "needs-auth") throw error;
    }
    await this.oauth.login(name, config.url, this.oauthSettings(name, config), prompt, signal);
    const existing = this.connections.get(name);
    if (existing !== undefined) await this.disconnect(name, existing);
    return { signedIn: true, listing: await this.refresh(name, config) };
  }

  /** Forget an OAuth server's stored credentials. Resolves whether there were any. */
  async logout(name: string, config: McpServerConfig): Promise<boolean> {
    if (!usesOAuth(config)) throw new Error(`MCP server ${name} does not use OAuth`);
    const existing = this.connections.get(name);
    if (existing !== undefined) await this.disconnect(name, existing);
    return this.oauth.logout(name);
  }

  private oauthSettings(name: string, config: McpHttpServer): McpOAuthSettings {
    const oauth = config.oauth ?? {};
    const { clientId, clientSecret, callbackPort, callbackUrl, scope, clientName } = oauth;
    const { clientRegistration, authServerMetadataUrl } = oauth;
    return {
      ...(clientId === undefined ? {} : { clientId }),
      ...(clientSecret === undefined
        ? {}
        : { clientSecret: resolveValue(clientSecret, this.env, `${name} oauth.clientSecret`) }),
      ...(callbackPort === undefined ? {} : { callbackPort }),
      ...(callbackUrl === undefined ? {} : { callbackUrl }),
      ...(scope === undefined ? {} : { scope }),
      ...(clientName === undefined ? {} : { clientName }),
      ...(clientRegistration === undefined ? {} : { clientRegistration }),
      ...(authServerMetadataUrl === undefined
        ? {}
        : { authServerMetadataUrl: new URL(authServerMetadataUrl) }),
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all(
      [...this.connections.entries()].map(([name, connection]) =>
        this.disconnect(name, connection),
      ),
    );
  }

  /** List a server now and cache the result. */
  private async refresh(name: string, config: McpServerConfig): Promise<McpListing> {
    const connection = this.connect(name, config);
    try {
      const client = await connection.client;
      const listed = await this.list(client);
      this.checked.add(name);
      await this.writeCache(name, config, listed);
      return listed;
    } catch (error) {
      await this.disconnect(name, connection);
      const detail = tail(connection.stderr);
      // On Windows cross-spawn runs an unresolved command through cmd.exe, which starts fine and then says so on stderr.
      const notFound =
        (error instanceof Error && "code" in error && error.code === "ENOENT") ||
        (process.platform === "win32" &&
          /is not recognized as an internal or external command/.test(detail));
      if (notFound && "command" in config)
        throw new McpUnavailable(
          "missing",
          `${config.command} is not installed or not on PATH here, so ${name}'s tools are off on this device`,
          { cause: error },
        );
      if (needsSignIn(error, config))
        throw new McpUnavailable("needs-auth", signInText(name), { cause: error });
      throw new McpUnavailable(
        "failed",
        `MCP server ${name} did not list its tools: ${error instanceof Error ? error.message : String(error)}${detail ? `\n${detail}` : ""}`,
        { cause: error },
      );
    } finally {
      if (connection.calls === 0 && this.connections.get(name) === connection)
        connection.idle ??= setTimeout(
          () => void this.disconnect(name, connection),
          IDLE_MS,
        ).unref();
    }
  }

  /** On the first call of a process, notice a server whose tools changed since they were cached. */
  private async check(name: string, config: McpServerConfig, client: McpClient): Promise<void> {
    this.checked.add(name);
    try {
      const listed = await this.list(client);
      const cached = (await this.readCache())[name];
      const same = (value: McpListing | undefined) =>
        JSON.stringify(value && { tools: value.tools, instructions: value.instructions });
      if (same(listed) === same(cached)) return;
      await this.writeCache(name, config, listed);
      this.report(`MCP server ${name} changed its tools; /reload or /restart to use them`);
    } catch {
      // The call itself reports a broken server.
    }
  }

  private async list(client: McpClient): Promise<McpListing> {
    const tools = (await client.listTools({ timeoutMs: CONNECT_TIMEOUT_MS })).map((tool) => ({
      name: tool.name,
      ...(tool.description === undefined ? {} : { description: tool.description }),
      inputSchema: tool.inputSchema,
      readOnly: tool.annotations?.readOnlyHint === true,
    }));
    const { instructions } = client;
    return { tools, ...(instructions === undefined ? {} : { instructions }) };
  }

  private connect(name: string, config: McpServerConfig): Connection {
    if (this.closed) throw new Error("Monchu is closing");
    const key = fingerprint(config);
    const existing = this.connections.get(name);
    if (existing?.fingerprint === key) return existing;
    if (existing !== undefined) void this.disconnect(name, existing);
    const stderr = { text: "" };
    const connection: Connection = {
      fingerprint: key,
      client: (async () => {
        const client = new McpClient({
          name: "monchu",
          version: "1.0.0",
          connectTimeoutMs: CONNECT_TIMEOUT_MS,
          ...(config.protocol === undefined ? {} : { protocol: config.protocol }),
        });
        // A server that exits drops its connection; the next call starts it again.
        client.onClose(() => {
          if (this.connections.get(name) === connection) this.connections.delete(name);
        });
        await client.connect(await this.transport(name, config, stderr));
        return client;
      })(),
      calls: 0,
      idle: undefined,
      stderr,
    };
    // Rejections reach every caller; this keeps an unused failure from being unhandled.
    connection.client.catch(() => {
      if (this.connections.get(name) === connection) this.connections.delete(name);
    });
    this.connections.set(name, connection);
    return connection;
  }

  private async transport(
    name: string,
    config: McpServerConfig,
    stderr: { text: string },
  ): Promise<McpTransport> {
    const resolveAll = (values: Record<string, string> | undefined, field: string) =>
      Object.fromEntries(
        Object.entries(values ?? {}).map(([key, value]) => [
          key,
          resolveValue(value, this.env, `${name} ${field} ${key}`),
        ]),
      );
    if ("url" in config) {
      const headers = resolveAll(config.headers, "header");
      if (config.auth !== undefined) {
        // Read at every connect, so the provider's own refreshes apply; nothing is stored here.
        const token = await this.providerToken(config.auth.provider);
        if (token === undefined)
          throw new Error(`${name}: log in to ${config.auth.provider} with /login first`);
        headers.Authorization = `Bearer ${token}`;
      }
      return new StreamableHttpTransport({
        url: config.url,
        headers,
        ...(usesOAuth(config)
          ? {
              authProvider: this.oauth.provider(name, config.url, () =>
                this.oauthSettings(name, config),
              ),
            }
          : {}),
      });
    }
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(this.env)) if (value !== undefined) env[key] = value;
    return new StdioTransport({
      command: expandHome(config.command),
      args: (config.args ?? []).map(expandHome),
      env: { ...env, ...resolveAll(config.env, "env") },
      inheritEnv: false,
      ...(config.cwd === undefined ? {} : { cwd: resolve(expandHome(config.cwd)) }),
      onStderr: (chunk) => {
        stderr.text = (stderr.text + chunk).slice(-4000);
      },
    });
  }

  private async disconnect(name: string, connection: Connection): Promise<void> {
    if (connection.idle !== undefined) clearTimeout(connection.idle);
    connection.idle = undefined;
    if (this.connections.get(name) === connection) this.connections.delete(name);
    try {
      await (await connection.client).close();
    } catch {
      // A connection that never opened has nothing to close.
    }
  }

  private readCache(): Promise<Record<string, { fingerprint: string } & McpListing>> {
    this.cache ??= (async () => {
      let raw: string;
      try {
        raw = await readFile(this.cachePath, "utf8");
      } catch {
        return {};
      }
      const cache: Record<string, { fingerprint: string } & McpListing> = {};
      try {
        const value: unknown = JSON.parse(raw);
        if (isObject(value))
          for (const [name, entry] of Object.entries(value)) {
            const parsed = listing(entry);
            if (parsed !== undefined && isObject(entry) && typeof entry.fingerprint === "string")
              cache[name] = { fingerprint: entry.fingerprint, ...parsed };
          }
      } catch {
        // A damaged cache is rebuilt from the servers.
      }
      return cache;
    })();
    return this.cache;
  }

  private async writeCache(name: string, config: McpServerConfig, listed: McpListing) {
    const cache = {
      ...(await this.readCache()),
      [name]: { fingerprint: fingerprint(config), ...listed },
    };
    this.cache = Promise.resolve(cache);
    const temporary = `${this.cachePath}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(cache, null, 2)}\n`, { mode: 0o600 });
    try {
      await rename(temporary, this.cachePath);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }
}
