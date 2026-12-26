import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { processLock } from "@earendil-works/chord/workers";
import type { AuthProvider } from "@earendil-works/pi-mcp";
import {
  completeMcpSignIn,
  createMcpAuthProvider,
  listenForLoopbackSignIn,
  McpRefreshLockBusyError,
  responseFromRedirectUrl,
  startMcpSignIn,
  waitForLoopbackSignIn,
  type McpOAuthServerStore,
  type McpOAuthSettings,
  type McpOAuthState,
  type OAuthChallenge,
} from "@earendil-works/pi-mcp/oauth";
import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * How a sign-in reaches the user, as in Pi: the authorization URL to show and open, and optionally the URL the browser
 * was redirected to, pasted by the user when the browser cannot reach this machine's loopback callback. A client the
 * browser can reach (the web client) names its own `redirectUrl` instead and hands the redirect back through
 * `promptForRedirectUrl`; a server whose OAuth settings pin a callback keeps the loopback.
 */
export type McpSignInPrompt = {
  showAuthorizationUrl: (url: string) => void;
  promptForRedirectUrl?: (signal: AbortSignal) => Promise<string | undefined>;
  redirectUrl?: string;
};

const CLIENT_NAME = "Monchu";
/** How long to wait for another process that is refreshing the same server's tokens, or saving any. */
const LOCK_MS = 30_000;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A server's stored state, as pi-mcp saved it: it checks what it uses. */
function isState(value: unknown): value is McpOAuthState {
  return isObject(value) && typeof value.serverUrl === "string";
}

/**
 * OAuth credentials of remote MCP servers in `<home>/mcp-auth.json` (mode 0600, never synced), for pi-mcp's OAuth
 * client. Connections send the stored token and refresh it; only `/mcp login` or `monchu mcp login` starts a browser
 * sign-in. The file is read on every use, so a sign-in from another process reaches running connections.
 */
export class McpOAuth {
  private readonly path: string;
  /** What each server last asked for when it refused a request, which its sign-in follows. */
  private readonly challenges = new Map<string, OAuthChallenge>();

  constructor(home: string) {
    this.path = join(home, "mcp-auth.json");
  }

  /** The provider a connection uses: stored credentials only, never a browser flow. */
  provider(name: string, serverUrl: string, settings: () => McpOAuthSettings): AuthProvider {
    return createMcpAuthProvider({
      serverUrl,
      store: this.store(name, serverUrl),
      settings,
      clientName: CLIENT_NAME,
      onChallenge: (challenge) => this.challenges.set(name, challenge),
    });
  }

  /** Forget a server's stored credentials. Resolves whether there were any. */
  async logout(name: string): Promise<boolean> {
    const stored = (await this.read())[name];
    if (stored?.tokens === undefined && stored?.clientInformation === undefined) return false;
    await this.write((data) => {
      delete data[name];
    });
    return true;
  }

  /**
   * Sign in to a server: show the authorization URL, wait for the redirect on a loopback callback (or a pasted redirect
   * URL), and store the tokens. Rejects when `signal` aborts.
   */
  async login(
    name: string,
    serverUrl: string,
    settings: McpOAuthSettings,
    prompt: McpSignInPrompt,
    signal: AbortSignal,
  ): Promise<void> {
    const challenge = this.challenges.get(name);
    const client = {
      serverUrl,
      store: this.store(name, serverUrl),
      settings,
      clientName: CLIENT_NAME,
      signal,
      ...(challenge === undefined ? {} : { challenge }),
    };
    const { promptForRedirectUrl, showAuthorizationUrl } = prompt;
    const pinned = settings.callbackPort !== undefined || settings.callbackUrl !== undefined;
    if (prompt.redirectUrl !== undefined && promptForRedirectUrl !== undefined && !pinned) {
      const options = { ...client, redirectUrl: prompt.redirectUrl };
      const authorization = await startMcpSignIn(options);
      if (authorization.kind === "authorized") return;
      showAuthorizationUrl(authorization.authorizationUrl);
      const landed = (await promptForRedirectUrl(signal)) ?? "";
      const response = responseFromRedirectUrl(landed, authorization);
      return completeMcpSignIn({ ...options, authorization, response });
    }
    const { callback, redirectUrl } = await listenForLoopbackSignIn(client);
    try {
      const options = { ...client, redirectUrl };
      const authorization = await startMcpSignIn(options);
      if (authorization.kind === "authorized") return;
      showAuthorizationUrl(authorization.authorizationUrl);
      const response = await waitForLoopbackSignIn({
        callback,
        authorization,
        signal,
        ...(promptForRedirectUrl === undefined ? {} : { promptForRedirectUrl }),
      });
      await completeMcpSignIn({ ...options, authorization, response });
    } finally {
      await callback.close();
    }
  }

  /** A server's state, bound to its URL: a name pointed elsewhere never sends the old server's token there. */
  private store(name: string, serverUrl: string): McpOAuthServerStore {
    return {
      load: async () => {
        const state = (await this.read())[name];
        return state?.serverUrl === new URL(serverUrl).href ? state : undefined;
      },
      save: (state) =>
        this.write((data) => {
          data[name] = state;
        }),
      withRefreshLock: (refresh) => this.locked(`refresh ${name}`, refresh),
    };
  }

  /** Run `work` while no other process of this home does the same `what`. */
  private async locked<T>(what: string, work: () => Promise<T>): Promise<T> {
    const waiting = withAbortSignal(AbortSignal.timeout(LOCK_MS), BACKGROUND_CONTEXT);
    const name = createHash("sha256").update(`${this.path}\0${what}`).digest("hex").slice(0, 16);
    const held = await processLock(`monchu-mcp-${name}`, waiting).catch((error: unknown) => {
      throw waiting.abortSignal?.aborted === true ? new McpRefreshLockBusyError() : error;
    });
    try {
      return await work();
    } finally {
      await held.release();
    }
  }

  private async read(): Promise<Record<string, McpOAuthState>> {
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return {};
      throw error;
    }
    const value: unknown = JSON.parse(raw);
    if (!isObject(value)) throw new Error(`Invalid ${this.path}: expected an object`);
    const data: Record<string, McpOAuthState> = {};
    for (const [name, entry] of Object.entries(value)) if (isState(entry)) data[name] = entry;
    return data;
  }

  /** One write at a time across processes, atomic on disk. */
  private write(change: (data: Record<string, McpOAuthState>) => void): Promise<void> {
    return this.locked("write", async () => {
      const data = await this.read();
      change(data);
      const temporary = `${this.path}.${randomUUID()}.tmp`;
      await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
      try {
        await rename(temporary, this.path);
      } catch (error) {
        await rm(temporary, { force: true });
        throw error;
      }
    });
  }
}
