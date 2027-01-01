/**
 * The web client's feedback loop. Builds it, runs a throwaway core with faux models behind a loopback OpenID provider
 * that signs anyone in, drives scripted journeys in a real browser through agent-browser, and writes what it saw to an
 * out dir: `report.json`, `summary.md`, and per screen an accessibility snapshot and a screenshot. Hard gates fail the
 * run; with `--baseline <dir>` (an earlier run's out dir) it also compares metrics, snapshots and pixels.
 *
 *   node scripts/web-check.ts [--out web-check] [--baseline <dir>] [--viewport 412x915] [--runs 1] [--only <journey>]
 *
 * `--runs` repeats every journey on a fresh core and reports each metric's median; a gate fails if any run failed it.
 * `--only` runs the load journey and the ones whose name starts with it, for working on one.
 *
 * Needs `agent-browser` on PATH with a browser it can launch. Nothing here touches a real home or a model provider.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { cp, readdir, readFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Server as MonchuServer } from "../src/api/contract.ts";
import { noticeText } from "../src/api/notices.ts";
import { attachSocket, socketPath } from "../src/server/socket.ts";
import type { RootClient } from "../src/api/client.ts";
import { shortId } from "../src/api/ids.ts";
import { encodePng } from "./png.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const SESSION = `monchu-web-check-${process.pid}`;
const SUBJECT = "web-check";

const { values: args } = parseArgs({
  options: {
    out: { type: "string", default: "web-check" },
    baseline: { type: "string" },
    viewport: { type: "string", default: "412x915" },
    only: { type: "string" },
    runs: { type: "string", default: "1" },
  },
});
const OUT = resolve(args.out);
const BASELINE = args.baseline === undefined ? undefined : resolve(args.baseline);
const [WIDTH = 0, HEIGHT = 0] = args.viewport.split("x").map(Number);
if (!(WIDTH > 0 && HEIGHT > 0)) throw new Error("--viewport is <width>x<height>, like 412x915");
const RUNS = Number(args.runs);
if (!(Number.isInteger(RUNS) && RUNS >= 1)) throw new Error("--runs is a whole number from 1");
/**
 * WCAG 2.5.8's minimum target: smaller ones pass when a circle this wide on their centre clears every other target. The
 * client is dense on purpose (32 px controls, one-line rows), so a finger-sized 44 px would flag nearly everything.
 */
const TARGET_PX = 24;

type Data = Record<string, unknown>;
const isData = (value: unknown): value is Data =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const number = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

/** One agent-browser command in this run's own session; resolves with its JSON `data`. */
function browser(...command: string[]): Promise<Data> {
  return new Promise((done, fail) => {
    execFile(
      "agent-browser",
      ["--session", SESSION, "--json", ...command],
      { maxBuffer: 64 * 1024 * 1024, timeout: 120_000 },
      (error, stdout) => {
        const what = `agent-browser ${command.join(" ").slice(0, 80)}`;
        let parsed: unknown;
        try {
          parsed = JSON.parse(stdout);
        } catch {
          return fail(new Error(`${what}: ${error?.message ?? "no JSON output"}`));
        }
        if (!isData(parsed) || parsed.success !== true)
          return fail(new Error(`${what}: ${isData(parsed) ? text(parsed.error) : "bad output"}`));
        done(isData(parsed.data) ? parsed.data : {});
      },
    );
  });
}

/** Evaluate an expression in the page and return its value. */
async function page(expression: string): Promise<unknown> {
  return (await browser("eval", expression)).result;
}

/** The browser's DevTools socket, attached to the page: `send` runs one protocol method on it. Close it when done. */
async function devTools(): Promise<{
  socket: WebSocket;
  send: (method: string, params: Data) => Promise<Data>;
  /** A browser-wide method, such as granting a permission. */
  sendBrowser: (method: string, params: Data) => Promise<Data>;
}> {
  const socket = new WebSocket(text((await browser("get", "cdp-url")).cdpUrl));
  let next = 0;
  const waiting = new Map<number, (reply: Data) => void>();
  socket.addEventListener("message", (event) => {
    const reply: unknown = JSON.parse(String(event.data));
    const id = isData(reply) ? number(reply.id) : undefined;
    if (id !== undefined && isData(reply)) waiting.get(id)?.(reply);
  });
  const call = (method: string, params: Data, sessionId?: string) =>
    new Promise<Data>((done, fail) => {
      next += 1;
      waiting.set(next, (reply) =>
        isData(reply.error)
          ? fail(new Error(`${method}: ${text(reply.error.message)}`))
          : done(isData(reply.result) ? reply.result : {}),
      );
      socket.send(
        JSON.stringify({ id: next, method, params, ...(sessionId ? { sessionId } : {}) }),
      );
    });
  await new Promise((done, fail) => {
    socket.addEventListener("open", done, { once: true });
    socket.addEventListener("error", () => fail(new Error("no DevTools socket")), { once: true });
  });
  // The page agent-browser drives, which needn't be the browser's only one.
  const url = text((await browser("get", "url")).url);
  const pages = list((await call("Target.getTargets", {})).targetInfos).filter(
    (item) => isData(item) && item.type === "page",
  );
  const target = pages.find((item) => isData(item) && item.url === url);
  if (!isData(target)) throw new Error(`no page target at ${url} among ${pages.length}`);
  const session = text(
    (await call("Target.attachToTarget", { targetId: target.targetId, flatten: true })).sessionId,
  );
  return {
    socket,
    send: (method, params) => call(method, params, session),
    sendBrowser: (method, params) => call(method, params),
  };
}

/**
 * Puts an image (a PNG of `width` by `height`) or text on the browser's clipboard as a person's copy would: written from
 * the page with a user gesture. The page may read the clipboard while the returned socket stays open; close it after.
 */
async function copyToClipboard(
  what: { width: number; height: number } | string,
): Promise<WebSocket> {
  const { socket, send, sendBrowser } = await devTools();
  try {
    // The page's own browser context, which needn't be the default one.
    const contexts = new Set(
      list((await sendBrowser("Target.getTargets", {})).targetInfos).flatMap((item) =>
        isData(item) && typeof item.browserContextId === "string" ? [item.browserContextId] : [],
      ),
    );
    for (const browserContextId of contexts)
      await sendBrowser("Browser.grantPermissions", {
        browserContextId,
        origin: text(await page("location.origin")),
        permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
      });
    const item =
      typeof what === "string"
        ? `{ "text/plain": new Blob([${JSON.stringify(what)}], { type: "text/plain" }) }`
        : `{ "image/png": await new Promise((done) => {
            const canvas = document.createElement("canvas");
            canvas.width = ${what.width};
            canvas.height = ${what.height};
            const context = canvas.getContext("2d");
            context.fillStyle = "#c33";
            context.fillRect(0, 0, canvas.width, canvas.height);
            canvas.toBlob(done, "image/png");
          }) }`;
    const written = await send("Runtime.evaluate", {
      expression: `(async () => { await navigator.clipboard.write([new ClipboardItem(${item})]); return "ok"; })()`,
      userGesture: true,
      awaitPromise: true,
      returnByValue: true,
    });
    const value = isData(written.result) ? written.result.value : undefined;
    if (value !== "ok") throw new Error(`clipboard write: ${JSON.stringify(written)}`);
    return socket;
  } catch (error) {
    socket.close();
    throw error;
  }
}

/**
 * Makes the page a touch screen (a coarse pointer, touch points) through the browser's DevTools socket, which
 * agent-browser's device presets don't. The emulation lasts while the returned socket stays open; close it to end it.
 */
async function touchScreen(): Promise<WebSocket> {
  const { socket, send } = await devTools();
  await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  await send("Emulation.setEmulatedMedia", {
    features: [
      { name: "pointer", value: "coarse" },
      { name: "any-pointer", value: "coarse" },
    ],
  });
  return socket;
}

/**
 * A real mouse wheel over a point of the page; agent-browser's own wheel always lands at the top-left corner. Resolves
 * once the scroll it starts has landed: the browser applies a wheel after the dispatch returns, later on a slower one.
 */
async function wheel(x: number, y: number, deltaY: number): Promise<void> {
  await page(`window.wheelLanded = new Promise((landed) => {
    const listening = new AbortController();
    const done = (value) => (listening.abort(), landed(value));
    let last = 0;
    const settle = () => (performance.now() - last > 100 ? done(true) : requestAnimationFrame(settle));
    addEventListener("scroll", () => (last || requestAnimationFrame(settle), (last = performance.now())), {
      capture: true,
      passive: true,
      signal: listening.signal,
    });
    setTimeout(() => done(false), 5000);
  }), true`);
  const { socket, send } = await devTools();
  try {
    await send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: 0, deltaY });
  } finally {
    socket.close();
  }
  check((await page("window.wheelLanded")) === true, "the wheel scrolled nothing");
}

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

function freePort(): Promise<number> {
  return new Promise((done) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => done(isData(address) ? (number(address.port) ?? 0) : 0));
    });
  });
}

/**
 * An OpenID provider on loopback that approves every authorization at once: discovery, keys, and a token endpoint that
 * checks the PKCE verifier and signs an ID token for one fixed subject. The server's real login path runs unchanged.
 * It is also an MCP server at `/mcp` that takes its own tokens, with no tools, for `/mcp login` to sign in to.
 */
async function identityProvider(): Promise<{ issuer: string; server: Server }> {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "web-check", alg: "RS256", use: "sig" };
  const issuer = `http://127.0.0.1:${await freePort()}`;
  const codes = new Map<string, { challenge: string; nonce: string; client: string }>();
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", issuer);
    const json = (value: unknown) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(value));
    };
    if (url.pathname === "/.well-known/openid-configuration")
      return json({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
      });
    if (url.pathname === "/jwks") return json({ keys: [jwk] });
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource"))
      return json({ resource: `${issuer}/mcp`, authorization_servers: [issuer] });
    if (url.pathname === "/.well-known/oauth-authorization-server")
      return json({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        registration_endpoint: `${issuer}/register`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
      });
    if (url.pathname === "/register" || url.pathname === "/mcp") {
      let body = "";
      request.on("data", (chunk: Buffer) => (body += chunk.toString()));
      request.on("end", () => {
        const message: unknown = body ? JSON.parse(body) : undefined;
        if (url.pathname === "/register")
          return json({ ...(isData(message) ? message : {}), client_id: "web-check-mcp" });
        if (request.headers.authorization !== "Bearer -") {
          response.writeHead(401, {
            "www-authenticate": `Bearer resource_metadata="${issuer}/.well-known/oauth-protected-resource/mcp"`,
          });
          return response.end();
        }
        if (request.method !== "POST" || !isData(message) || message.id === undefined) {
          response.writeHead(request.method === "POST" ? 202 : 405);
          return response.end();
        }
        const params = isData(message.params) ? message.params : {};
        json({
          jsonrpc: "2.0",
          id: message.id,
          result:
            message.method === "initialize"
              ? {
                  protocolVersion: params.protocolVersion,
                  capabilities: { tools: {} },
                  serverInfo: { name: "web-check", version: "1" },
                }
              : { tools: [] },
        });
      });
      return;
    }
    if (url.pathname === "/authorize") {
      const code = randomBytes(16).toString("base64url");
      const query = url.searchParams;
      codes.set(code, {
        challenge: query.get("code_challenge") ?? "",
        nonce: query.get("nonce") ?? "",
        client: query.get("client_id") ?? "",
      });
      const back = new URL(query.get("redirect_uri") ?? "");
      back.searchParams.set("code", code);
      back.searchParams.set("state", query.get("state") ?? "");
      response.writeHead(302, { location: back.toString() });
      return response.end();
    }
    if (url.pathname === "/token") {
      let body = "";
      request.on("data", (chunk: Buffer) => (body += chunk.toString()));
      request.on("end", () => {
        const form = new URLSearchParams(body);
        const code = codes.get(form.get("code") ?? "");
        codes.delete(form.get("code") ?? "");
        const verifier = createHash("sha256")
          .update(form.get("code_verifier") ?? "")
          .digest("base64url");
        if (code === undefined || code.challenge !== verifier) {
          response.writeHead(400);
          return response.end();
        }
        void new SignJWT({ nonce: code.nonce })
          .setProtectedHeader({ alg: "RS256", kid: jwk.kid })
          .setIssuer(issuer)
          .setSubject(SUBJECT)
          .setAudience(code.client)
          .setIssuedAt()
          .setExpirationTime("1h")
          .sign(privateKey)
          .then((idToken) => json({ id_token: idToken, token_type: "Bearer", access_token: "-" }));
      });
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((done) => server.listen(Number(new URL(issuer).port), "127.0.0.1", done));
  return { issuer, server };
}

/** `monchu serve --web` from source on a fresh smoke home with faux models; resolves once it serves. */
async function startCore(
  home: string,
  port: number,
  issuer: string,
  root: string = ROOT,
): Promise<ChildProcess> {
  await writeFile(
    join(home, "web.json"),
    JSON.stringify({ port, oidc: { issuer, clientId: "web-check" }, allow: [`sub:${SUBJECT}`] }),
  );
  // An MCP server that needs a sign-in, for `/mcp login`.
  await writeFile(
    join(home, "mcp.json"),
    JSON.stringify({ mcpServers: { check: { url: `${issuer}/mcp` } } }),
  );
  // Compaction keeps only the newest reply, so `/compact` has something to summarize on a short transcript.
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({ settings: { compaction: { keepRecentTokens: 1 } } }),
  );
  const core = spawn(process.execPath, [join(root, "src", "main.ts"), "serve", "--web"], {
    // None of the Monchu this runs under: an update's outcome or a home it names would show in the page.
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !key.startsWith("MONCHU_")),
      ),
      MONCHU_DEV_FAUX: "1",
      MONCHU_DEV_HOME: home,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  await new Promise<void>((done, fail) => {
    const timer = setTimeout(() => fail(new Error(`the core didn't start:\n${output}`)), 60_000);
    const read = (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes(`web · http://127.0.0.1:${port}/`)) {
        clearTimeout(timer);
        done();
      }
    };
    core.stdout.on("data", read);
    core.stderr.on("data", read);
    core.once("exit", (code) => {
      clearTimeout(timer);
      fail(new Error(`the core exited (${code}):\n${output}`));
    });
  });
  return core;
}

async function stopCore(core: ChildProcess): Promise<void> {
  if (core.exitCode !== null) return;
  const exited = new Promise((done) => core.once("exit", done));
  core.kill("SIGTERM");
  const timer = setTimeout(() => core.kill("SIGKILL"), 10_000);
  await exited;
  clearTimeout(timer);
}

type Violation = { id: string; impact: string; nodes: number; targets: string[] };
/** What the layout probe found on one screen: each a few words naming the element, the first few kept. */
type Layout = { smallTargets: string[]; overlaps: string[] };
type Screen = {
  violations: Violation[];
  layout?: Layout;
  mismatchPct?: number;
  added?: string[];
  removed?: string[];
};
type Report = {
  version: 1;
  viewport: string;
  runs: number;
  gates: { name: string; ok: boolean; detail: string }[];
  metrics: Record<string, number>;
  screens: Record<string, Screen>;
};

const report: Report = {
  version: 1,
  viewport: `${WIDTH}x${HEIGHT}`,
  runs: RUNS,
  gates: [],
  metrics: {},
  screens: {},
};

function gate(name: string, ok: boolean, detail: string): void {
  report.gates.push({ name, ok, detail });
}

async function readBaseline(): Promise<Report | undefined> {
  if (BASELINE === undefined) return undefined;
  const written = await readFile(join(BASELINE, "report.json"), "utf8").catch(() => undefined);
  if (written === undefined) return undefined;
  const parsed: unknown = JSON.parse(written);
  if (!isData(parsed) || parsed.version !== 1 || !isData(parsed.metrics) || !isData(parsed.screens))
    throw new Error(`${BASELINE}/report.json is not a web-check report`);
  const metrics: Record<string, number> = {};
  for (const [key, value] of Object.entries(parsed.metrics)) {
    const found = number(value);
    if (found !== undefined) metrics[key] = found;
  }
  const screens: Record<string, Screen> = {};
  for (const [key, value] of Object.entries(parsed.screens))
    screens[key] = {
      violations: list(isData(value) ? value.violations : undefined).flatMap((item) =>
        isData(item) && typeof item.id === "string"
          ? [
              {
                id: item.id,
                impact: text(item.impact),
                nodes: number(item.nodes) ?? 0,
                targets: list(item.targets).map(text),
              },
            ]
          : [],
      ),
    };
  return {
    version: 1,
    viewport: text(parsed.viewport),
    runs: number(parsed.runs) ?? 1,
    gates: [],
    metrics,
    screens,
  };
}

/** Lines in one text and not the other, counted as multisets, so moved lines don't count. */
function lineChanges(before: string, after: string): { added: string[]; removed: string[] } {
  const count = new Map<string, number>();
  for (const line of before.split("\n")) count.set(line, (count.get(line) ?? 0) + 1);
  const added: string[] = [];
  for (const line of after.split("\n")) {
    const left = count.get(line) ?? 0;
    if (left > 0) count.set(line, left - 1);
    else added.push(line);
  }
  const removed = [...count].flatMap(([line, left]) => Array<string>(left).fill(line));
  return { added, removed };
}

/**
 * Freeze what differs between runs: clock times in the page's time and stamp elements read `hh:mm`, ages (`12m`) `n`, and the temp home
 * and port are spelled as placeholders. Short ids stay, since a fresh store gives the same ones every run.
 */
function normalize(home: string, origin: string): Promise<unknown> {
  return page(`(() => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      let value = node.nodeValue.split(${JSON.stringify(home)}).join("<home>")
        .split(${JSON.stringify(origin)}).join("127.0.0.1:<port>");
      if (node.parentElement?.closest(".time, .stamp")) value = value.replace(/\\d{1,2}:\\d{2}/g, "hh:mm");
      if (node.parentElement?.closest(".age")) value = value.replace(/\\b\\d+[smhd]\\b/g, "n");
      if (value !== node.nodeValue) node.nodeValue = value;
    }
    return true;
  })()`);
}

/**
 * Layout faults axe doesn't see, on what is visible now (each box clipped to the scrolling boxes around it and the
 * viewport): targets under `TARGET_PX` that also crowd another target (WCAG 2.5.8 with its spacing exception; links
 * inside text are exempt), and controls whose visible boxes cover each other's.
 */
async function layoutProbe(): Promise<Layout> {
  const found = await page(`(() => {
    const name = (item) => item.tagName.toLowerCase() + (item.className && typeof item.className === "string" ? "." + item.className.trim().split(/\\s+/).join(".") : "") + (item.getAttribute("aria-label") ? "[" + item.getAttribute("aria-label") + "]" : item.textContent.trim() ? " " + JSON.stringify(item.textContent.trim().slice(0, 20)) : "");
    const visible = (item) => {
      const box = item.getBoundingClientRect();
      let [left, top, right, bottom] = [Math.max(box.left, 0), Math.max(box.top, 0), Math.min(box.right, innerWidth), Math.min(box.bottom, innerHeight)];
      for (let up = item.parentElement; up; up = up.parentElement) {
        if (getComputedStyle(up).overflow === "visible") continue;
        const clip = up.getBoundingClientRect();
        [left, top, right, bottom] = [Math.max(left, clip.left), Math.max(top, clip.top), Math.min(right, clip.right), Math.min(bottom, clip.bottom)];
      }
      return right - left > 1 && bottom - top > 1 ? { left, top, right, bottom, width: box.width, height: box.height } : undefined;
    };
    const controls = [...document.querySelectorAll("button, a[href], input:not([type=hidden]), select, textarea, [role=button], [role=option], [tabindex]:not([tabindex='-1'])")]
      .filter((item) => getComputedStyle(item).visibility !== "hidden" && !item.closest("[inert], [aria-hidden=true]"))
      .filter((item) => !(item.matches("a") && item.closest(".md, .body, .help, p")) && !item.matches(".pick, .transcript, [role=listbox]"))
      .flatMap((item) => { const box = visible(item); return box ? [{ item, box }] : []; });
    const small = (box) => Math.min(box.width, box.height) < ${TARGET_PX} - 0.5;
    const centre = (box) => [(box.left + box.right) / 2, (box.top + box.bottom) / 2];
    const gap = ([x, y], box) => Math.hypot(Math.max(box.left - x, 0, x - box.right), Math.max(box.top - y, 0, y - box.bottom));
    const related = (one, two) => one.item.contains(two.item) || two.item.contains(one.item);
    const smallTargets = controls.filter((one) => small(one.box) && controls.some((two) => two !== one && !related(one, two) && (gap(centre(one.box), two.box) < ${TARGET_PX} / 2 - 0.5 || (small(two.box) && Math.hypot(centre(one.box)[0] - centre(two.box)[0], centre(one.box)[1] - centre(two.box)[1]) < ${TARGET_PX} - 0.5)))).map((one) => name(one.item));
    const overlaps = [];
    for (let at = 0; at < controls.length; at++)
      for (let next = at + 1; next < controls.length; next++) {
        const one = controls[at], two = controls[next];
        if (related(one, two)) continue;
        const a = one.box, b = two.box;
        if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1) overlaps.push(name(one.item) + " × " + name(two.item));
      }
    return { smallTargets, overlaps };
  })()`);
  const strings = (value: unknown) => list(value).map(text);
  return {
    smallTargets: strings(isData(found) ? found.smallTargets : undefined),
    overlaps: strings(isData(found) ? found.overlaps : undefined),
  };
}

/** Snapshot, screenshot, accessibility audit and layout check of what the page shows now. */
async function capture(name: string, home: string, origin: string): Promise<void> {
  await normalize(home, origin);
  const snapshot = text((await browser("snapshot", "-c")).snapshot).replace(
    / \[ref=e\d+\]|, ref=e\d+/g,
    "",
  );
  await writeFile(join(OUT, `${name}.snapshot.txt`), snapshot);
  await browser("screenshot", join(OUT, `${name}.png`));
  const audit = await browser("a11y");
  const screen: Screen = {
    violations: list(audit.violations).flatMap((item) =>
      isData(item) && typeof item.id === "string"
        ? [
            {
              id: item.id,
              impact: text(item.impact),
              nodes: number(item.nodeCount) ?? 0,
              // Where, for whoever fixes it: the first few elements' selectors.
              targets: list(item.nodes)
                .slice(0, 3)
                .map((node) => (isData(node) ? list(node.target).join(" ") : "")),
            },
          ]
        : [],
    ),
  };
  screen.layout = await layoutProbe();
  report.screens[name] = screen;
  const overflow = number(await page("document.documentElement.scrollWidth - innerWidth")) ?? 0;
  gate(`${name}: no horizontal overflow`, overflow <= 0, `${overflow} px wider than the viewport`);
  if (BASELINE === undefined) return;
  const before = await readFile(join(BASELINE, `${name}.snapshot.txt`), "utf8").catch(
    () => undefined,
  );
  if (before !== undefined) Object.assign(screen, lineChanges(before, snapshot));
  const image = join(BASELINE, `${name}.png`);
  if (
    await readFile(image).then(
      () => true,
      () => false,
    )
  ) {
    const diff = await browser(
      "diff",
      "screenshot",
      "--baseline",
      image,
      "--output",
      join(OUT, `${name}.diff.png`),
    ).catch(() => undefined);
    const mismatch = number(diff?.mismatchPercentage);
    if (mismatch !== undefined) screen.mismatchPct = Math.round(mismatch * 100) / 100;
  }
}

/** Run one journey as a gate: its assertions, or the error that stopped it. */
async function journey(name: string, steps: () => Promise<string>): Promise<void> {
  if (args.only !== undefined && !name.startsWith("load:") && !name.startsWith(args.only)) return;
  try {
    gate(`journey ${name}`, true, await steps());
  } catch (error) {
    gate(`journey ${name}`, false, error instanceof Error ? error.message : String(error));
    await frontView();
    await browser("reload");
    await readyEditor();
  }
}

/** Public menu surfaces, shared by the sheet journeys. No component state or CSS hooks. */
const menuList = (kind: string) => `ul[role=listbox][aria-label=${JSON.stringify(kind)}]`;
const menuRows = (kind: string) => `${menuList(kind)} li[role=option]`;
const viewBar = "[role=toolbar][aria-label=view]";
const lineButton = (name: string) => `.editor .line button[aria-label=${JSON.stringify(name)}]`;
const namedRow = (kind: string, name: string) =>
  `[...document.querySelectorAll(${JSON.stringify(menuRows(kind))})].find((row) => row.textContent.includes(${JSON.stringify(name)}))`;

async function tap(expression: string): Promise<void> {
  check((await page(`!!(${expression})`)) === true, `nothing to tap: ${expression}`);
  await page(`(${expression}).click()`);
}

async function selectRow(kind: string, name: string): Promise<void> {
  const row = namedRow(kind, name);
  if ((await page(`(${row})?.getAttribute('aria-selected')`)) !== "true") await tap(row);
}

async function menuCommand(command: string, kind: string): Promise<void> {
  await browser("fill", "textarea", command);
  await browser("press", "Enter");
  if ((await page(`!!document.querySelector(${JSON.stringify(menuList(kind))})`)) !== true)
    await browser("press", "Enter");
  await browser("wait", "--fn", `!!document.querySelector(${JSON.stringify(menuList(kind))})`);
}

async function pickCommand(command: string): Promise<void> {
  await browser("fill", "textarea", command);
  await browser("press", "Enter");
  await browser("wait", lineButton("cancel"));
  await browser("wait", "--fn", `!!document.querySelector('[role=listbox]')`);
}

async function leaveMenu(): Promise<void> {
  // Core picks survive reconnects. Cancel before reloading, or a failed pick contaminates later journeys.
  for (let at = 0; at < 3; at++) {
    await browser("press", "Escape");
    if (
      (await page(
        `!!document.querySelector('ul[role=listbox], .editor .line [aria-label=back], .editor .line [aria-label=cancel]')`,
      )) !== true
    )
      break;
  }
  for (const name of ["back", "cancel"]) {
    const button = lineButton(name);
    if ((await page(`!!document.querySelector(${JSON.stringify(button)})`)) === true)
      await browser("click", button);
  }
}

async function readyEditor(): Promise<void> {
  await browser("wait", "textarea");
  await browser("wait", ".link[data-state=live]");
  await browser("wait", "nav[aria-label=conversations] button[aria-expanded]");
}

/** A plain faux front turn; tool calls use the correlated result watcher below. */
async function menuSend(message: string): Promise<void> {
  const replies = `document.querySelectorAll(".assistant:not(.live)").length`;
  const before = Number(await page(replies));
  await browser("fill", "textarea", message);
  await browser("press", "Enter");
  await browser(
    "wait",
    "--fn",
    `${replies} > ${before} && !document.querySelector(".live, .tool.running")`,
  );
}

/** The core process as the home's server reports it. */
async function coreStatus(home: string) {
  const attached = await attachSocket(socketPath(home), (error) => console.error(error.message));
  if (attached === undefined) throw new Error("no server answers");
  try {
    const server = await attached.client.host.get(MonchuServer, {}, BACKGROUND_CONTEXT);
    const { core } = server.status.value;
    server.release();
    return core;
  } finally {
    await attached.close();
  }
}

/** Has the reader leave the end of the transcript, once the key's own smooth scroll is over. */
async function readBack(): Promise<void> {
  await browser("focus", ".transcript");
  await browser("press", "PageUp");
  await browser("wait", "500");
}

/**
 * Takes a reader who left the end to the top of the transcript at once, and waits for the page that loads there. The
 * first line with `word`, in its text or class, stays where it is.
 */
async function loadAtTop(word: string): Promise<void> {
  await page(`(() => {
    const main = document.querySelector(".transcript");
    const line = [...main.children].find((item) => (item.className + item.textContent).includes(${JSON.stringify(word)}));
    main.scrollTop = 0;
    window.moved = undefined;
    let count = main.children.length;
    let top = line.getBoundingClientRect().top;
    const frame = () => {
      const now = line.getBoundingClientRect().top;
      if (main.children.length > count + 5) return (window.moved = Math.abs(now - top));
      count = main.children.length;
      top = now;
      requestAnimationFrame(frame);
    };
    frame();
  })()`);
  await browser("wait", "--fn", "window.moved !== undefined").catch(async () => {
    const state = await page(`(() => {
      const main = document.querySelector(".transcript");
      const more = main.querySelector(".earlier");
      return JSON.stringify([main.scrollTop, main.scrollHeight, more?.getBoundingClientRect().top, more?.getAttribute("aria-busy"), document.querySelector(".link")?.dataset.state]);
    })()`);
    throw new Error(
      `nothing loaded at the top (scroll, height, earlier, busy, link): ${text(state)}`,
    );
  });
  const moved = Number(await page("window.moved"));
  check(moved <= 2, `the reader's line moved ${moved} px as history loaded above it`);
}

/**
 * Another client of the root the page shows, saying things while the page is away: `say` resolves with the short id of
 * the front's reply once its turn is over.
 */
async function elsewhere(
  home: string,
  talk: (say: (message: string) => Promise<string>, root: RootClient) => Promise<void>,
): Promise<void> {
  const id = text(await page(`new URLSearchParams(location.search).get("root")`));
  const attached = await attachSocket(socketPath(home), (error) => console.error(error.message));
  if (attached === undefined) throw new Error("the client that goes on couldn't connect");
  try {
    const root = attached.client.root(await attached.client.findRoot(id));
    const view = await root.viewState();
    await talk(async (message) => {
      const before = view.value.entries.at(-1)?.id ?? 0;
      await root.submit(message, randomBytes(8).toString("hex"), "followUp");
      const deadline = Date.now() + 20_000;
      for (;;) {
        const { docs, entries } = view.value;
        const last = entries.at(-1);
        if (
          last !== undefined &&
          last.id > before &&
          last.kind === "pi.assistant" &&
          docs["pi.live"]?.run === undefined
        )
          return shortId(last.id);
        if (Date.now() > deadline) throw new Error(`"${message.slice(0, 40)}" never finished`);
        await new Promise((next) => setTimeout(next, 50));
      }
    }, root);
    view.dispose();
  } finally {
    await attached.close();
  }
}

/** Observe each browser-submitted call through the public client, even when a stream filter hides its tool row. */
function menuToolCalls(home: string): (name: string, params: Data) => Promise<void> {
  return async (name, params) => {
    const attached = await attachSocket(socketPath(home), (error) => console.error(error.message));
    if (attached === undefined) throw new Error("the tool-result observer couldn't connect");
    try {
      const id = text(await page(`new URLSearchParams(location.search).get("root")`));
      check(id !== "", "the tool call's browser has no root");
      const root = attached.client.root(await attached.client.findRoot(id));
      const view = await root.viewState();
      const known = new Set(
        view.value.entries
          .flatMap((entry) => entry.model ?? [])
          .flatMap((message) =>
            message.role === "assistant"
              ? message.content.flatMap((part) => (part.type === "toolCall" ? [part.id] : []))
              : [],
          ),
      );
      const args = JSON.stringify(params);
      const result = Promise.withResolvers<void>();
      const timer = setTimeout(
        () => result.reject(new Error(`no result for ${name} ${args}`)),
        // The faux model streams a long call's arguments for about 25 seconds.
        60_000,
      );
      const stop = view.subscribe((state) => {
        const messages = state.entries.flatMap((entry) => entry.model ?? []);
        const call = messages
          .flatMap((message) => (message.role === "assistant" ? message.content : []))
          .find(
            (part) =>
              part.type === "toolCall" &&
              !known.has(part.id) &&
              part.name === name &&
              JSON.stringify(part.arguments) === args,
          );
        if (call?.type !== "toolCall") return;
        const returned = messages.findIndex(
          (message) => message.role === "toolResult" && message.toolCallId === call.id,
        );
        // Finish this faux turn too, so its trailing reply cannot satisfy the next plain-message wait.
        if (
          returned >= 0 &&
          messages
            .slice(returned + 1)
            .some(
              (message) =>
                message.role === "assistant" &&
                message.content.some(
                  (part) => part.type === "text" && part.text.startsWith("Faux tool finished."),
                ),
            )
        )
          result.resolve();
      });
      try {
        await Promise.all([
          result.promise,
          (async () => {
            await browser("fill", "textarea", `call ${name} ${args}`);
            await browser("press", "Enter");
          })(),
        ]);
      } finally {
        clearTimeout(timer);
        stop();
        view.dispose();
      }
    } finally {
      await attached.close();
    }
  };
}

async function frontView(): Promise<void> {
  await leaveMenu();
  await browser("fill", "textarea", "/agents root");
  await browser("press", "Enter");
  await browser(
    "wait",
    "--fn",
    `document.querySelector('nav[aria-label=conversations] button')?.getAttribute('aria-label')?.startsWith('root,')`,
  );
}

async function rowTexts(kind: string): Promise<string[]> {
  return list(
    await page(
      `[...document.querySelectorAll(${JSON.stringify(menuRows(kind))})].map((row) => row.textContent)`,
    ),
  ).map(text);
}

/** Geometry promised by the menus: rows, bordered input, view; square controls, no go cell. */
async function menuLayout(kind: string, hasView: boolean, actions: string[]): Promise<void> {
  const faults = await page(`(() => {
    const faults = [];
    const line = document.querySelector(".editor .line"), box = line.querySelector("textarea");
    const rows = document.querySelector(${JSON.stringify(menuList(kind))});
    const view = document.querySelector(${JSON.stringify(viewBar)});
    const rect = (item) => item.getBoundingClientRect();
    if (box.placeholder !== ${JSON.stringify(kind)} || box.getAttribute("aria-label") !== ${JSON.stringify(`filter: ${kind}`)}) faults.push("filter name/placeholder");
    if (getComputedStyle(line).borderTopWidth !== "1px" || getComputedStyle(line).borderTopStyle === "none") faults.push("input's 1px top border");
    if (rect(rows).bottom > rect(line).top + 1) faults.push("rows not above input");
    if (!!view !== ${hasView}) faults.push("wrong view bar presence");
    if (document.querySelector('[role=toolbar][aria-label=keys]')) faults.push("key bar wasn't replaced");
    if (view && rect(view).top < rect(line).bottom - 1) faults.push("view bar not below input");
    const back = line.querySelector('[aria-label="back"]');
    if (!back || rect(back).right > rect(box).left + 1) faults.push("back not left of input");
    for (const name of ${JSON.stringify(actions)}) {
      const action = line.querySelector('button[aria-label="' + name + '"]');
      if (!action || rect(action).left < rect(box).right - 1) faults.push(name + " not right of input");
      if (view?.querySelector('button[aria-label="' + name + '"]')) faults.push(name + " in view bar");
    }
    const cells = [...line.querySelectorAll("button"), ...(view?.querySelectorAll("button") ?? [])];
    for (const cell of cells) {
      const r = rect(cell);
      if (Math.abs(r.width - r.height) >= 1) faults.push((cell.getAttribute("aria-label") ?? cell.textContent) + " not square");
      if (!cell.getAttribute("aria-label") || /[a-z]/i.test(cell.textContent)) faults.push("cell not a named icon");
    }
    if ([...document.querySelectorAll("button")].some((cell) => cell.textContent.trim() === "›" && cell.getClientRects().length)) faults.push("go cell remains");
    if (view) {
      const segment = view.querySelector('button[aria-pressed]:not([aria-label="details"]):not([aria-label="whole text"])');
      if (segment && Math.abs(rect(segment).left - rect(view).left) > 1) faults.push("spacer before segments");
      const sort = view.querySelector('button[aria-label^="sort: "]');
      if (!sort || Math.abs(rect(sort).right - rect(view).right) > 1) faults.push("sort not at right edge");
    }
    return faults;
  })()`);
  check(list(faults).length === 0, `${kind}: ${JSON.stringify(faults)}`);
}

async function segments(expected: [string, number, boolean][]): Promise<void> {
  for (const [word, count, pressed] of expected)
    check(
      (await page(
        `document.querySelector('${viewBar} button[aria-label="${word}: ${count}"]')?.getAttribute("aria-pressed")`,
      )) === String(pressed),
      `${word}: ${count} isn't ${pressed ? "on" : "off"}`,
    );
}

async function segment(word: string): Promise<void> {
  await tap(`document.querySelector('${viewBar} button[aria-label^="${word}: "]')`);
}

async function sortMenu(order: string, orders: string[]): Promise<void> {
  const sort = `document.querySelector('${viewBar} button[aria-label^="sort: "]')`;
  const before = text(await page(`${sort}.getAttribute("aria-label")`)).slice(6);
  await tap(sort);
  await browser("wait", "[role=listbox][aria-label=sort]");
  check((await page(`${sort}.getAttribute("aria-expanded")`)) === "true", "sort isn't expanded");
  const rows = "[role=listbox][aria-label=sort] [role=option]";
  const found = list(
    await page(`[...document.querySelectorAll('${rows}')].map((row) => row.textContent.trim())`),
  ).map(text);
  check(
    found.length === orders.length &&
      orders.every((word, at) => found[at]?.endsWith(word) && found[at] !== word),
    `wrong sort choices: ${found.join(", ")}`,
  );
  check(
    (await page(
      `document.querySelector('${rows}[aria-selected=true]')?.textContent.trim().endsWith(${JSON.stringify(before)})`,
    )) === true,
    "current sort isn't selected",
  );
  check(
    (await page(
      `(() => { const list = document.querySelector('[role=listbox][aria-label=sort]').getBoundingClientRect(), bar = document.querySelector('${viewBar}').getBoundingClientRect(); return list.bottom <= bar.top + 1 && Math.abs(list.right - bar.right) < 2; })()`,
    )) === true,
    "sort choices aren't above the bar's right end",
  );
  await tap(
    `[...document.querySelectorAll('${rows}')].find((row) => row.textContent.trim().endsWith(${JSON.stringify(order)}))`,
  );
  await browser("wait", "--fn", `!document.querySelector('[role=listbox][aria-label=sort]')`);
  check(
    (await page(`${sort}.getAttribute("aria-label")`)) === `sort: ${order}` &&
      (await page(`${sort}.getAttribute("aria-expanded")`)) === "false",
    "choosing sort didn't close and apply it",
  );
}

async function pickLayout(word: string, alternate?: string): Promise<void> {
  const faults = await page(`(() => {
    const faults = [], line = document.querySelector(".editor .line"), box = line.querySelector("textarea");
    const list = document.querySelector('[role=listbox]');
    if (!list || !box.placeholder.toLowerCase().includes(${JSON.stringify(word)}) || list.getAttribute("aria-label") !== box.placeholder) faults.push("title not shared by box and listbox");
    if (list?.querySelector("header") || list?.parentElement.querySelector("header")) faults.push("pick header remains");
    if (document.querySelector('${viewBar}, [role=toolbar][aria-label=keys]')) faults.push("pick has a bar under the line");
    if (getComputedStyle(line).borderTopWidth !== "1px" || getComputedStyle(line).borderTopStyle === "none") faults.push("pick lacks top border");
    const cancel = line.querySelector('[aria-label="cancel"]'), choose = line.querySelector('[aria-label="choose"]');
    if (!cancel || !choose || cancel.textContent.trim() !== "✕" || choose.textContent.trim() !== "✓") faults.push("cancel/choose missing");
    else if (cancel.getBoundingClientRect().right > box.getBoundingClientRect().left + 1 || choose.getBoundingClientRect().left < box.getBoundingClientRect().right - 1) faults.push("cancel/choose not beside input");
    for (const cell of line.querySelectorAll("button")) { const r = cell.getBoundingClientRect(); if (Math.abs(r.width - r.height) >= 1) faults.push("non-square pick cell"); }
    return faults;
  })()`);
  check(list(faults).length === 0, `${word}: ${JSON.stringify(faults)}`);
  if (alternate !== undefined) {
    const button = `document.querySelector(${JSON.stringify(lineButton(alternate))})`;
    check((await page(`${button}?.textContent.trim()`)) === "⌂", "role default toggle lacks ⌂");
    check(
      (await page(
        `(() => { const toggle = ${button}.getBoundingClientRect(), box = document.querySelector('.editor .line textarea').getBoundingClientRect(), choose = document.querySelector('${lineButton("choose")}').getBoundingClientRect(); return toggle.left >= box.right - 1 && toggle.right <= choose.left + 1; })()`,
      )) === true,
      "alternate isn't between box and choose",
    );
    check(
      (await page(`${button}?.getAttribute("aria-pressed")`)) === "false",
      "default toggle starts pressed",
    );
    // What a person sees of the toggle: its colors, and what the box says a pick will do.
    const drawn = `(() => { const { backgroundColor, color } = getComputedStyle(${button}); return [backgroundColor, color, document.querySelector(".editor .line textarea").placeholder].join("|"); })()`;
    const off = text(await page(drawn));
    await tap(button);
    check(
      (await page(`${button}.getAttribute("aria-pressed")`)) === "true",
      "default toggle didn't press",
    );
    const on = text(await page(drawn));
    const [offBack, offInk] = off.split("|");
    const [onBack, onInk, says] = on.split("|");
    check(
      onBack !== offBack && onInk !== offInk && says === alternate,
      `a pressed default toggle doesn't show it: ${off} then ${on}`,
    );
    await tap(button);
    check(
      (await page(`${button}.getAttribute("aria-pressed")`)) === "false" &&
        text(await page(drawn)) === off,
      "default toggle didn't release",
    );
  }
}

const ms = (since: number) => Math.round(performance.now() - since);

/** The core log's records of `scope` saying `body`, in order. */
async function logRecords(home: string, scope: string, body: string): Promise<Data[]> {
  const logs = join(home, "logs");
  const records: Data[] = [];
  for (const file of (await readdir(logs).catch(() => [])).toSorted((a, b) => a.localeCompare(b)))
    for (const line of (await readFile(join(logs, file), "utf8")).split("\n")) {
      if (!line) continue;
      const record: unknown = JSON.parse(line);
      if (isData(record) && record.scope === scope && record.body === body) records.push(record);
    }
  return records;
}

/** The page's own `ready` records in the core's log, in order. */
async function readyTimes(home: string): Promise<number[]> {
  return (await logRecords(home, "web", "ready")).flatMap((record) => {
    const value = number(isData(record.attributes) ? record.attributes.ms : undefined);
    return value === undefined ? [] : [value];
  });
}

async function bundle(): Promise<void> {
  const built = await new Promise<string>((done, fail) =>
    execFile(process.execPath, [join(ROOT, "scripts", "build-web.ts")], (error, stdout, stderr) =>
      error ? fail(new Error(`${error.message}\n${stderr}`)) : done(stdout),
    ),
  );
  gate("web build within its budget", true, built.trim());
  const dist = join(ROOT, "dist", "web");
  for (const file of await readdir(dist)) {
    const kind = /^app\..+\.js$/.test(file) ? "js" : /^style\..+\.css$/.test(file) ? "css" : "";
    if (kind)
      report.metrics[`bundle.${kind}.gzipBytes`] = gzipSync(
        await readFile(join(dist, file)),
      ).length;
  }
}

/** A PNG of `width` by `height` with a gradient, for the attach journey. */
function gradientPng(width: number, height: number): Uint8Array {
  const pixels = new Uint8Array(width * height * 4).map((_, index) => {
    const pixel = Math.floor(index / 4);
    const channel = index % 4;
    if (channel === 3) return 255;
    return channel === 0
      ? (pixel % width) % 256
      : channel === 1
        ? Math.floor(pixel / width) % 256
        : 160;
  });
  return encodePng(pixels, width, height);
}

/** A PNG of `width` by `height` of random pixels, which barely compresses: an upload that takes a while. */
function noisePng(width: number, height: number): Uint8Array {
  const pixels = randomBytes(width * height * 4).map((value, index) =>
    index % 4 === 3 ? 255 : value,
  );
  return encodePng(pixels, width, height);
}

/**
 * What typing may cost with the CPU slowed down as on a mid-range phone, on a transcript of a few hundred items: each
 * key from its event to the task after the next frame, at the median (p95 is tracked, too noisy to gate), and the
 * virtual nodes a keystroke renders: an editor's worth, never the transcript's. The same while a reply streams in,
 * which re-renders the transcript.
 */
const TYPING = {
  cpuSlowdown: 4,
  keys: 32,
  gapMs: 90,
  idleP50Ms: 50,
  streamingP50Ms: 60,
  vnodesPerKey: 60,
};

/** In the page: each keystroke's latency and the vnodes it rendered (`monchuPerf`, from telemetry.ts). */
const PROBE = `(() => {
  const probe = { latency: [], vnodes: [], longTasks: 0 };
  addEventListener("keydown", (event) => {
    const at = event.timeStamp;
    const before = monchuPerf.vnodes;
    requestAnimationFrame(() => {
      const after = new MessageChannel();
      after.port1.onmessage = () => {
        probe.latency.push(performance.now() - at);
        probe.vnodes.push(monchuPerf.vnodes - before);
      };
      after.port2.postMessage(0);
    });
  }, true);
  new PerformanceObserver((list) => { probe.longTasks += list.getEntries().length; }).observe({ type: "longtask" });
  window.typingProbe = probe;
  return true;
})()`;

/** The value at `share` of the way up `values`, rounded. */
function percentile(values: number[], share: number): number {
  const sorted = values.toSorted((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] ?? 0);
}

/** Real keystrokes into the focused editor, `gapMs` apart, as the probe measured them. */
async function typeKeys(
  send: (method: string, params: Data) => Promise<Data>,
): Promise<{ latency: number[]; vnodes: number[]; longTasks: number }> {
  await page(
    `Object.assign(window.typingProbe, { latency: [], vnodes: [], longTasks: 0 }) && true`,
  );
  for (let at = 0; at < TYPING.keys; at++) {
    const key = String.fromCharCode(97 + (at % 26));
    const code = `Key${key.toUpperCase()}`;
    await send("Input.dispatchKeyEvent", { type: "keyDown", key, code, text: key });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key, code });
    await new Promise((done) => setTimeout(done, TYPING.gapMs));
  }
  await browser("wait", "--fn", `window.typingProbe.latency.length >= ${TYPING.keys}`);
  const probe = await page("window.typingProbe");
  if (!isData(probe)) throw new Error("no typing probe in the page");
  const numbers = (value: unknown) =>
    list(value).flatMap((item) => (typeof item === "number" ? [item] : []));
  return {
    latency: numbers(probe.latency),
    vnodes: numbers(probe.vnodes),
    longTasks: number(probe.longTasks) ?? 0,
  };
}

/** Seeds a long transcript, then types on it, idle and while a reply streams, with the CPU slowed down. */
async function typing(): Promise<string> {
  const finished = `[...document.querySelectorAll(".assistant:not(.live)")].filter((item) => item.textContent.includes("Faux tool finished")).length`;
  const before = Number(await page(finished));
  for (let round = 1; round <= 3; round++) {
    await browser("fill", "textarea", "tools 40");
    await browser("press", "Enter");
    await browser(
      "wait",
      "--fn",
      `${finished} >= ${before + round} && !document.querySelector(".status")`,
    );
  }
  await browser("fill", "textarea", "");
  const nodes = number(await page(`document.querySelectorAll("*").length`)) ?? 0;
  check((await page(PROBE)) === true, "the typing probe didn't install");
  const { socket, send } = await devTools();
  try {
    await send("Emulation.setCPUThrottlingRate", { rate: TYPING.cpuSlowdown });
    await browser("focus", "textarea");
    const idle = await typeKeys(send);
    // The faux model echoes a message back, so a long one streams for several seconds; Esc stops it after the keys.
    await browser("fill", "textarea", `stream ${"z ".repeat(3000)}`);
    await browser("press", "Enter");
    await browser("wait", "--fn", `!!document.querySelector(".live")`);
    await browser("fill", "textarea", "");
    const streaming = await typeKeys(send);
    const streamed = (await page(`!!document.querySelector(".live")`)) === true;
    await send("Emulation.setCPUThrottlingRate", { rate: 1 });
    // With the keys plugin, Esc leaves the prompt and X stops the run.
    await browser("press", "Escape");
    await browser("press", "X");
    await browser("wait", "--fn", `!document.querySelector(".live")`);
    await browser("fill", "textarea", "");
    const metrics = {
      "typing.idleP50Ms": percentile(idle.latency, 0.5),
      "typing.idleP95Ms": percentile(idle.latency, 0.95),
      "typing.vnodesPerKey": percentile(idle.vnodes, 0.5),
      "typing.streamingP50Ms": percentile(streaming.latency, 0.5),
      "typing.streamingP95Ms": percentile(streaming.latency, 0.95),
      "typing.longTasks": idle.longTasks + streaming.longTasks,
    };
    Object.assign(report.metrics, metrics);
    check(streamed, "the reply was done before the keys were in");
    const over = [
      ["idle p50", metrics["typing.idleP50Ms"], TYPING.idleP50Ms, " ms"],
      ["streaming p50", metrics["typing.streamingP50Ms"], TYPING.streamingP50Ms, " ms"],
      ["vnodes a key", metrics["typing.vnodesPerKey"], TYPING.vnodesPerKey, ""],
    ] as const;
    for (const [what, value, budget, unit] of over)
      check(value <= budget, `${what} ${value}${unit}, over its ${budget}${unit} budget`);
    return `${nodes} DOM nodes at ${TYPING.cpuSlowdown}x CPU: idle p50/p95 ${metrics["typing.idleP50Ms"]}/${metrics["typing.idleP95Ms"]} ms, ${metrics["typing.vnodesPerKey"]} vnodes a key; streaming p50/p95 ${metrics["typing.streamingP50Ms"]}/${metrics["typing.streamingP95Ms"]} ms`;
  } finally {
    await send("Emulation.setCPUThrottlingRate", { rate: 1 }).catch(() => undefined);
    socket.close();
  }
}

/**
 * The glyph cells showing outside the transcript (every .icon: the filter row, a menu's bar, the editor's line) that
 * aren't square (send, the primary, is two wide) or whose glyph sits off their middle, by name and box; empty when
 * every one is right.
 */
const OFF_CENTRE = `[...document.querySelectorAll(".icon")].filter((cell) => cell.offsetParent && !cell.closest(".transcript")).flatMap((cell) => { const box = cell.getBoundingClientRect(); const range = document.createRange(); range.selectNodeContents(cell); const glyph = range.getBoundingClientRect(); const dx = glyph.left + glyph.width / 2 - (box.left + box.width / 2); const dy = glyph.top + glyph.height / 2 - (box.top + box.height / 2); return Math.abs(dx) > 1 || Math.abs(dy) > 1 || (!cell.matches(".send") && Math.abs(box.width - box.height) >= 1) ? [cell.getAttribute("aria-label") + " " + Math.round(box.width) + "x" + Math.round(box.height) + " off " + dx.toFixed(1) + "," + dy.toFixed(1)] : []; })`;

const SETTLED = `[...document.querySelectorAll(".assistant:not(.live)")].some((item) => item.textContent.includes("DONE"))`;

/** The page's server, stopped and started again on the same home and port, as a crash or a restart does. */
type ServerControl = { stop(): Promise<void>; start(root?: string): Promise<void> };

/**
 * The next release, as `/update` would bring it: a copy of this checkout whose session contract is a version newer,
 * with its own web build. A page still holding the old contract is outdated against its core.
 */
async function nextRelease(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "monchu-next-"));
  const skip = new Set(["node_modules", ".jj", ".git", "dist", "web-check"]);
  for (const entry of await readdir(ROOT))
    if (!skip.has(entry)) await cp(join(ROOT, entry), join(root, entry), { recursive: true });
  await symlink(join(ROOT, "node_modules"), join(root, "node_modules"), "junction");
  const contract = join(root, "src", "api", "contract.ts");
  const source = await readFile(contract, "utf8");
  const bumped = source.replace(
    /(remote\("monchu\.session", \{\n  version: )(\d+)/,
    (_, head: string, version: string) => `${head}${Number(version) + 1}`,
  );
  if (bumped === source) throw new Error("no monchu.session version to bump in contract.ts");
  await writeFile(contract, bumped);
  await new Promise<void>((done, fail) =>
    execFile(process.execPath, [join(root, "scripts", "build-web.ts")], (error, _out, stderr) =>
      error ? fail(new Error(`${error.message}\n${stderr}`)) : done(),
    ),
  );
  return root;
}

async function journeys(
  url: string,
  home: string,
  origin: string,
  server: ServerControl,
): Promise<void> {
  const menuTool = menuToolCalls(home);
  await browser("set", "viewport", String(WIDTH), String(HEIGHT));
  await browser("set", "media", "light", "reduced-motion");

  await journey("load: sign in, then reload from the service worker", async () => {
    const cold = performance.now();
    await browser("open", url);
    await browser(
      "wait",
      "--fn",
      `document.querySelector("textarea") && document.querySelector(".transcript")?.textContent.includes("/help")`,
    );
    report.metrics["load.coldMs"] = ms(cold);
    const at = text((await browser("get", "url")).url);
    check(at.split("?")[0] === url, `ended on ${at}, not ${url}`);
    const vitals = await browser("vitals");
    const lcp = isData(vitals.lcp) ? number(vitals.lcp.startTime) : undefined;
    const cls = isData(vitals.cls) ? number(vitals.cls.score) : undefined;
    const measured = {
      "vitals.ttfbMs": number(vitals.ttfb),
      "vitals.fcpMs": number(vitals.fcp),
      "vitals.lcpMs": lcp,
      "vitals.cls": cls,
    };
    for (const [key, value] of Object.entries(measured))
      if (value !== undefined) report.metrics[key] = Math.round(value * 1000) / 1000;
    await capture("load", home, origin);
    const warm = performance.now();
    await browser("reload");
    await browser(
      "wait",
      "--fn",
      `document.querySelector(".transcript")?.textContent.includes("/help")`,
    );
    report.metrics["load.warmMs"] = ms(warm);
    check(
      (await page("navigator.serviceWorker.controller !== null")) === true,
      "the reload wasn't served by the service worker",
    );
    return "signed in through the OpenID login; the reload came from the service worker";
  });

  await journey(
    "client: /client names this device's app, picks a theme, offers the install once",
    async () => {
      const manifestName = () =>
        page(
          `fetch("/manifest.webmanifest").then((response) => response.json()).then((value) => value.name)`,
        );
      // Chromium offers to install the page; the offer shows once, and a dismissal outlives a reload.
      await browser("wait", ".offer");
      await capture("install-offer", home, origin);
      await page(`document.querySelector(".offer [aria-label=close]").click()`);
      await browser("reload");
      await browser(
        "wait",
        "--fn",
        `document.querySelector(".transcript")?.textContent.includes("/help")`,
      );
      check(
        (await page(`document.querySelector(".offer") === null`)) === true,
        "a dismissed install offer came back",
      );
      await browser("fill", "textarea", "/client");
      await browser("press", "Enter");
      await browser("wait", ".clientPanel li");
      check(
        (await page(
          `document.querySelector(".clientPanel li:nth-child(2) .help")?.textContent.length > 0`,
        )) === true,
        "the install row doesn't say where installing stands",
      );
      await browser("fill", "#client-name", "Monchu check");
      await page(`document.querySelector(".clientPanel [aria-label='save the name']").click()`);
      await browser(
        "wait",
        "--fn",
        `document.querySelector(".clientPanel [role=status]")?.textContent.startsWith("named Monchu check")`,
      );
      check((await manifestName()) === "Monchu check", "the manifest doesn't carry the new name");
      check(
        (await page("document.title")) === "Monchu check",
        "the tab title didn't follow the name",
      );
      await page(
        `[...document.querySelectorAll(".clientPanel button")].find((each) => each.textContent === "dark").click()`,
      );
      check(
        (await page("document.documentElement.dataset.theme")) === "dark",
        "the dark theme didn't apply",
      );
      await capture("client", home, origin);
      await browser("reload");
      await browser(
        "wait",
        "--fn",
        `document.title === "Monchu check" && document.documentElement.dataset.theme === "dark"`,
      );
      await browser("fill", "textarea", "/client");
      await browser("press", "Enter");
      await browser("wait", ".clientPanel li");
      await browser("fill", "#client-name", "");
      await page(`document.querySelector(".clientPanel [aria-label='save the name']").click()`);
      await page(
        `[...document.querySelectorAll(".clientPanel button")].find((each) => each.textContent === "system").click()`,
      );
      await browser(
        "wait",
        "--fn",
        `document.title === "Monchu" && !document.documentElement.dataset.theme`,
      );
      check((await manifestName()) === "Monchu", "an empty name didn't go back to Monchu");
      await browser("press", "Escape");
      await browser(
        "wait",
        "--fn",
        `!document.querySelector(".clientPanel") && document.querySelector("textarea")`,
      );
      return "offered the install once, renamed the app (manifest and title, kept over a reload), themed it dark, reset both";
    },
  );

  await journey("send: a message gets its streamed reply", async () => {
    await browser("fill", "textarea", "hello");
    const sent = performance.now();
    await browser("press", "Enter");
    await browser("wait", "--fn", SETTLED);
    report.metrics["send.replyMs"] = ms(sent);
    check(
      (await page(`document.querySelector("textarea").value`)) === "",
      "the editor kept the text",
    );
    check(
      (await page(
        `[...document.querySelectorAll(".user")].some((item) => item.textContent.includes("hello"))`,
      )) === true,
      "the sent message isn't in the transcript",
    );
    await capture("send", home, origin);
    return "reply settled";
  });

  await journey("status: the bar's toggle opens its details above it and closes them", async () => {
    await browser("click", ".footer .more");
    await browser("wait", ".status");
    const terms = text(
      await page(
        `[...document.querySelectorAll(".status dt")].map((term) => term.textContent).join(" ")`,
      ),
    );
    check(terms.startsWith("dir model context tokens"), `details read ${terms}`);
    await capture("status", home, origin);
    await browser("click", ".footer .more");
    check(
      (await page(`document.querySelector(".status") === null`)) === true,
      "details stayed open",
    );
    return terms;
  });

  await journey(
    "markdown: a reply renders as markdown while it streams and once settled, safely",
    async () => {
      const replies = `document.querySelectorAll(".assistant:not(.live)").length`;
      const before = Number(await page(replies));
      await browser("fill", "textarea", "markdown");
      await browser("press", "Enter");
      // Part way through: the blocks streamed so far are already drawn, and nothing overflows.
      await browser("wait", "--fn", `!!document.querySelector(".live .md li")`);
      check(
        (await page(`!!document.querySelector(".live .md .h1 + p strong")`)) === true,
        "the streaming reply isn't drawn as markdown",
      );
      const streamingOverflow =
        number(await page("document.documentElement.scrollWidth - innerWidth")) ?? 0;
      check(streamingOverflow <= 0, `the streaming reply overflows by ${streamingOverflow} px`);
      await browser("wait", "--fn", `${replies} > ${before} && !document.querySelector(".live")`);
      const reply = `[...document.querySelectorAll(".assistant:not(.live)")].at(-1).querySelector(".md")`;
      const has = async (selector: string, what: string) =>
        check(
          (await page(`!!${reply}.querySelector(${JSON.stringify(selector)})`)) === true,
          `no ${what}`,
        );
      await has(".h1", "heading");
      await has("p strong", "bold");
      await has("p em", "italic");
      await has("p s", "strikethrough");
      await has("p code", "inline code");
      await has(
        `a[href="https://example.com/docs"][rel~="noopener"][target="_blank"]`,
        "safe link",
      );
      await has("ul > li > ul > li", "nested list");
      await has("ol > li + li", "ordered list");
      await has("blockquote", "quote");
      await has(".table th + th", "table");
      await has("hr", "rule");
      check(
        (await page(`${reply}.textContent.includes("snake_case_name")`)) === true,
        "underscores inside a word became emphasis",
      );
      check(
        (await page(
          `!${reply}.querySelector("b, a[href^='javascript']") && ${reply}.textContent.includes("<b>raw html</b>") && ${reply}.textContent.includes("unsafe")`,
        )) === true,
        "raw HTML or a javascript: link got through",
      );
      check(
        (await page(
          // Each line of code on one line, and a scrollbar for what is wider than the screen: at any width.
          `((pre) => { const code = pre.querySelector("code") ?? pre, style = getComputedStyle(pre); const lines = code.textContent.replace(/\\n$/, "").split("\\n").length; return code.getBoundingClientRect().height <= lines * parseFloat(style.lineHeight) + 1 && ["auto", "scroll"].includes(style.overflowX); })(${reply}.querySelector("pre.code"))`,
        )) === true,
        "a wide code block wraps instead of scrolling",
      );
      check(
        (await page(
          `(() => { const lh = parseFloat(getComputedStyle(${reply}).lineHeight); return [...${reply}.querySelectorAll("p, li, code, th, td")].every((item) => parseFloat(getComputedStyle(item).fontSize) === 14 && Math.abs(parseFloat(getComputedStyle(item).lineHeight) - lh) < 0.5); })()`,
        )) === true,
        "markdown text strays from the message's size or line height",
      );
      await capture("markdown", home, origin);
      // Typed text stays as written unless a fence says markdown is meant.
      const user = `[...document.querySelectorAll(".user")].at(-1)`;
      for (const [typed, markdown] of [
        ["a *plain* note", false],
        ["a *fenced* note\n```\nfenced\n```", true],
      ] as const) {
        const count = Number(await page(replies));
        await browser("fill", "textarea", typed);
        await browser("press", "Enter");
        await browser("wait", "--fn", `${replies} > ${count} && !document.querySelector(".live")`);
        check(
          (await page(`!!${user}.querySelector("pre.code") && !!${user}.querySelector("em")`)) ===
            markdown,
          markdown ? "a fenced message isn't drawn as markdown" : "a plain message got markdown",
        );
      }
      return "streamed and settled reply drawn as markdown, links safe, raw HTML as text";
    },
  );

  await journey(
    "attach: a picked image uploads, previews in the tray, and goes with the message",
    async () => {
      const file = join(home, "attach-check.png");
      await writeFile(file, gradientPng(240, 140));
      await browser("upload", "input[type=file]", file);
      await browser(
        "wait",
        "--fn",
        `document.querySelector(".attach-tray img")?.naturalWidth > 0 && !document.querySelector(".attach-tray").textContent.includes("uploading")`,
      );
      await capture("attach-tray", home, origin);
      await browser("fill", "textarea", "what is this?");
      const sent = performance.now();
      await browser("press", "Enter");
      await browser(
        "wait",
        "--fn",
        `[...document.querySelectorAll(".assistant:not(.live)")].some((item) => item.textContent.includes("what is this?"))`,
      );
      report.metrics["attach.replyMs"] = ms(sent);
      check(
        (await page(`document.querySelector(".attach-tray") === null`)) === true,
        "the tray kept the sent file",
      );
      await browser(
        "wait",
        "--fn",
        `document.querySelector(".user .attached img")?.naturalWidth > 0`,
      );
      await capture("attach", home, origin);
      return "picked, uploaded, previewed, sent, and shown under the message";
    },
  );

  await journey(
    "attach: sent while it uploads, it waits as a row over the editor; one that fails comes back with its file",
    async () => {
      const file = join(home, "attach-noise.png");
      await writeFile(file, noisePng(1200, 1200));
      // Every sending row the page draws, as it first drew it.
      await page(`(() => {
        window.sendingRows = [];
        new MutationObserver(() => {
          for (const row of document.querySelectorAll(".queue li.sending"))
            if (!window.sendingRows.includes(row.textContent)) window.sendingRows.push(row.textContent);
        }).observe(document.body, { subtree: true, childList: true, characterData: true });
      })()`);
      await browser("upload", "input[type=file]", file);
      await browser("fill", "textarea", "what is this noise?");
      await browser("press", "Enter");
      check(
        (await page(`document.querySelector(".editor textarea").value`)) === "",
        "the editor kept the text of a message on its way",
      );
      await browser(
        "wait",
        "--fn",
        `[...document.querySelectorAll(".assistant:not(.live)")].some((item) => item.textContent.includes("what is this noise?"))`,
      );
      const rows = list(await page("window.sendingRows")).map(text);
      check(
        rows.some((row) => row.startsWith("what is this noise?+") && row.endsWith("↑")),
        `no sending row with its text, file count and ↑: ${JSON.stringify(rows)}`,
      );
      check(
        (await page(`document.querySelector(".queue li.sending, .attach-tray") === null`)) === true,
        "a sending row or the tray outlived the sent message",
      );
      check(
        (await page(
          `[...document.querySelectorAll(".user")].some((item) => item.textContent.includes("what is this noise?") && item.querySelector(".attached img") !== null)`,
        )) === true,
        "the image didn't go with the message",
      );
      // A message the core refuses comes back to the editor with its file.
      await browser("upload", "input[type=file]", file);
      await browser("fill", "textarea", "/reply qqqq about this");
      await browser("press", "Enter");
      await browser(
        "wait",
        "--fn",
        `document.querySelector(".editor textarea").value === "/reply qqqq about this" && document.querySelectorAll(".attach-tray li").length === 1`,
      );
      check(
        (await page(`document.querySelector(".queue li.sending") === null`)) === true,
        "the refused message's row stayed",
      );
      await capture("attach-refused", home, origin);
      await browser("fill", "textarea", "/attach clear");
      await browser("press", "Enter");
      await browser("wait", "--fn", `document.querySelector(".attach-tray") === null`);
      const partial = rows.some((row) => /\+0\/1/.test(row));
      return `cleared at once, drawn as ${JSON.stringify(rows)}${partial ? " (sent before the file was up)" : ""}, sent with the image; a refused one came back with its file`;
    },
  );

  await journey(
    "paste: an image pasted anywhere on the page attaches, the ❐ key pastes images and text",
    async () => {
      (await copyToClipboard({ width: 64, height: 48 })).close();
      // Ctrl+V with the focus off the editor, as in a key plugin's normal mode.
      await page(`document.querySelector(".editor textarea").blur()`);
      await browser("press", "Control+v");
      await browser(
        "wait",
        "--fn",
        `document.querySelectorAll(".attach-tray li").length === 1 && document.querySelector(".attach-tray img")?.naturalWidth === 64`,
      );
      let clipboard = await copyToClipboard({ width: 32, height: 32 });
      await browser("click", "[aria-label=paste]");
      await browser(
        "wait",
        "--fn",
        `[...document.querySelectorAll(".attach-tray img")].map((img) => img.naturalWidth).join() === "64,32"`,
      );
      await capture("paste", home, origin);
      await browser("fill", "textarea", "ab");
      await page(`document.querySelector(".editor textarea").setSelectionRange(1, 1)`);
      clipboard.close();
      clipboard = await copyToClipboard("pasted");
      await browser("click", "[aria-label=paste]");
      await browser(
        "wait",
        "--fn",
        `document.querySelector(".editor textarea").value === "apastedb"`,
      );
      clipboard.close();
      await browser("fill", "textarea", "/attach clear");
      await browser("press", "Enter");
      await browser("wait", "--fn", `document.querySelector(".attach-tray") === null`);
      return "Ctrl+V off the editor and the ❐ key attached images; ❐ put text at the caret";
    },
  );

  await journey(
    "order: notices and messages in the order they happened, the end followed",
    async () => {
      const replies = `document.querySelectorAll(".assistant:not(.live)").length`;
      const before = Number(await page(replies));
      await browser("fill", "textarea", "/help");
      await browser("press", "Enter");
      await browser(
        "wait",
        "--fn",
        `[...document.querySelectorAll(".notice")].some((item) => item.textContent.includes("/model"))`,
      );
      await browser("fill", "textarea", "hello again");
      await browser("press", "Enter");
      await browser("wait", "--fn", `${replies} > ${before} && !document.querySelector(".live")`);
      // Each item's place in the transcript, by the first element matching what it is.
      const order = await page(`(() => {
      const items = [...document.querySelector(".transcript").children];
      const at = (match) => items.findIndex(match);
      const has = (selector, text) => (item) => item.matches(selector) && item.textContent.includes(text);
      return {
        header: at(has(".notice", "· /help ·")),
        hello: at(has(".user", "hello")),
        help: at(has(".notice", "/model")),
        again: at(has(".user", "hello again")),
        last: items.findLastIndex((item) => item.matches(".assistant")),
        notices: items.findLastIndex((item) => item.matches(".notice")),
        gap: (({ scrollHeight, scrollTop, clientHeight }) => scrollHeight - scrollTop - clientHeight)(document.querySelector(".transcript")),
      };
    })()`);
      if (!isData(order)) throw new Error("no order read");
      const index = (key: string) => number(order[key]) ?? -1;
      const sequence = ["header", "hello", "help", "again", "last"];
      check(
        sequence.every(
          (key, at) => index(key) >= 0 && (at === 0 || index(key) > index(sequence[at - 1] ?? "")),
        ),
        `out of order: ${JSON.stringify(order)}`,
      );
      check(index("notices") < index("last"), "a notice sits below the newest reply");
      check(index("gap") <= 2, `the view is ${index("gap")} px above the end`);
      await capture("order", home, origin);
      return "header, message, /help, message, reply in order; the view at the end";
    },
  );

  await journey(
    "scroll: reading back holds the view while a reply streams; the pill returns",
    async () => {
      const replies = `document.querySelectorAll(".assistant:not(.live)").length`;
      const before = Number(await page(replies));
      const position = `(({ scrollHeight, scrollTop, clientHeight }) => ({ top: scrollTop, gap: scrollHeight - scrollTop - clientHeight }))(document.querySelector(".transcript"))`;
      const read = async () => {
        const value = await page(position);
        if (!isData(value)) throw new Error("no scroll position read");
        return { top: number(value.top) ?? 0, gap: number(value.gap) ?? 0 };
      };
      // Reading back needs more transcript than the view holds, whatever this browser's fonts make of the journeys
      // before; /help is answered here at once, with no model.
      const room = `(({ scrollHeight, clientHeight }) => scrollHeight - clientHeight)(document.querySelector(".transcript"))`;
      for (let tries = 0; (number(await page(room)) ?? 0) < 600; tries += 1) {
        check(tries < 5, `the transcript has only ${String(await page(room))} px to scroll back`);
        const notices = Number(await page(`document.querySelectorAll(".notice").length`));
        await browser("fill", "textarea", "/help");
        await browser("press", "Enter");
        await browser("wait", "--fn", `document.querySelectorAll(".notice").length > ${notices}`);
      }
      // The faux model echoes the message, so a long one streams for a few seconds.
      await browser("fill", "textarea", `read back ${"y".repeat(400)}`);
      await browser("press", "Enter");
      await browser("wait", ".live");
      await wheel(200, 300, -400);
      const held = await read();
      check(held.gap > 100, `the wheel left the view ${held.gap} px above the end`);
      await browser("fill", "textarea", "drafting while reading");
      await browser("wait", "--fn", `${replies} > ${before} && !document.querySelector(".live")`);
      const after = await read();
      check(Math.abs(after.top - held.top) <= 1, `the view moved from ${held.top} to ${after.top}`);
      check(
        (await page(
          `/^↓ \\d+ new$/.test(document.querySelector(".unread")?.textContent ?? "")`,
        )) === true,
        "no new-output pill",
      );
      await capture("unread", home, origin);
      await browser("click", ".unread");
      await browser("wait", "--fn", `!document.querySelector(".unread")`);
      const end = await read();
      check(end.gap <= 2, `the pill left the view ${end.gap} px above the end`);
      await browser("fill", "textarea", "");
      return `held at ${held.top} px through the reply and typing; the pill went back to the end`;
    },
  );

  await journey(
    "scroll: a key that scrolls back just as the page follows its end isn't undone",
    async () => {
      await menuSend("markdown");
      // The transcript gets shorter, so the page scrolls to its end; the key comes before that scroll's own event.
      const kept = await page(`new Promise((done) => {
        const main = document.querySelector(".transcript");
        // Short enough that any transcript scrolls.
        main.style.maxHeight = "300px";
        main.scrollTop = main.scrollHeight;
        requestAnimationFrame(() => requestAnimationFrame(() => {
          const height = main.clientHeight;
          const sized = new ResizeObserver(() => {
            if (main.clientHeight === height) return;
            sized.disconnect();
            main.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp", bubbles: true }));
            const end = main.scrollTop;
            requestAnimationFrame(() => {
              main.scrollTop = end - 200;
              setTimeout(() => {
                const moved = end - main.scrollTop;
                main.style.maxHeight = "";
                done(moved);
              }, 300);
            });
          });
          sized.observe(main);
          main.style.maxHeight = "260px";
        }));
      })`);
      check(Number(kept) >= 150, `the reader is ${text(String(kept))} px above the end, not 200`);
      await browser("focus", ".transcript");
      await browser("press", "End");
      return "the view stayed where the key took it";
    },
  );

  await journey("skill: its instructions fold under its name, the typed text shows", async () => {
    const replies = `document.querySelectorAll(".assistant:not(.live)").length`;
    const before = Number(await page(replies));
    await browser("fill", "textarea", "/skill:onboard check this");
    await browser("press", "Enter");
    await browser("wait", "--fn", `${replies} > ${before} && !document.querySelector(".live")`);
    const card = `[...document.querySelectorAll(".card.skill")].at(-1)`;
    check(
      (await page(`${card}?.querySelector("header").textContent.includes("/skill:onboard")`)) ===
        true,
      "no skill card",
    );
    check((await page(`${card}.querySelector(".body") === null`)) === true, "the skill shows open");
    check(
      (await page(
        `${card}.nextElementSibling?.matches(".user") && ${card}.nextElementSibling.textContent === "check this"`,
      )) === true,
      "the typed text isn't shown after the skill",
    );
    check(
      (await page(
        `[...document.querySelectorAll(".user")].some((item) => item.textContent.includes("<skill"))`,
      )) === false,
      "a message shows the raw skill block",
    );
    await capture("skill", home, origin);
    await page(`${card}.querySelector("header").click()`);
    check(
      (await page(`${card}.querySelector(".body .md") !== null`)) === true,
      "a tap doesn't open it",
    );
    await page(`${card}.querySelector("header").click()`);
    return "folded under /skill:onboard, the typed text below it, a tap opens it";
  });

  await journey("editor: grows with its text up to a cap, then scrolls", async () => {
    const box = `(({ clientHeight, scrollHeight }) => ({ height: clientHeight, scroll: scrollHeight, pad: parseFloat(getComputedStyle(document.querySelector("textarea")).paddingTop) }))(document.querySelector("textarea"))`;
    const measure = async () => {
      const value = await page(box);
      if (!isData(value)) throw new Error("no editor size read");
      return {
        height: number(value.height) ?? 0,
        scroll: number(value.scroll) ?? 0,
        pad: number(value.pad) ?? 0,
      };
    };
    await browser("fill", "textarea", "one line");
    const one = await measure();
    await browser("fill", "textarea", "one\ntwo\nthree");
    const three = await measure();
    await browser(
      "fill",
      "textarea",
      Array.from({ length: 40 }, (_, at) => `line ${at}`).join("\n"),
    );
    const many = await measure();
    await browser("fill", "textarea", "");
    const empty = await measure();
    check(one.pad >= 8, `${one.pad} px top padding`);
    check(three.height > one.height, `three lines are ${three.height} px, one is ${one.height} px`);
    check(
      many.height > three.height && many.height < HEIGHT / 2 + 1,
      `forty lines are ${many.height} px`,
    );
    check(many.scroll > many.height, "forty lines don't scroll inside the box");
    check(empty.height === one.height, `emptied it is ${empty.height} px, not ${one.height} px`);
    return `${one.height} px, ${three.height} px for three lines, capped at ${many.height} px`;
  });

  await journey(
    "tool: a call folds to one line at the text's rhythm, a tap opens it, a returned image shows and opens whole",
    async () => {
      await browser("fill", "textarea", "read");
      await browser("press", "Enter");
      await browser(
        "wait",
        "--fn",
        `[...document.querySelectorAll(".assistant:not(.live)")].some((item) => item.textContent.includes("Faux tool finished"))`,
      );
      const tool = `document.querySelector(".transcript .tool")`;
      check(
        (await page(
          `${tool}.querySelector(".row").getBoundingClientRect().height <= parseFloat(getComputedStyle(${tool}).lineHeight) + 1 && !${tool}.querySelector("pre")`,
        )) === true,
        "the tool call isn't folded to one line",
      );
      check(
        (await page(
          `(() => { const left = (item) => item.getBoundingClientRect().left + parseFloat(getComputedStyle(item).borderLeftWidth) + parseFloat(getComputedStyle(item).paddingLeft); return left(${tool}) === left(document.querySelector(".transcript .user")); })()`,
        )) === true,
        "the tool row's text doesn't line up with a message's",
      );
      await capture("tool", home, origin);
      await page(`${tool}.querySelector(".row").click()`);
      check((await page(`!!${tool}.querySelector("pre")`)) === true, "a tap doesn't open the call");
      await page(`${tool}.querySelector(".row").click()`);
      check((await page(`!${tool}.querySelector("pre")`)) === true, "a second tap doesn't fold it");
      // Expand all and back folds a call opened by hand too.
      const expandAll = `document.querySelector("[aria-label='expand all']").click()`;
      await page(`${tool}.querySelector(".row").click()`);
      await page(expandAll);
      await page(expandAll);
      check(
        (await page(`!${tool}.querySelector("pre")`)) === true,
        "expand all and back didn't fold the call opened by hand",
      );
      // An image a tool returns, a screenshot say, shows under its folded row.
      const image = join(home, "tool-check.png");
      await writeFile(image, noisePng(900, 500));
      await browser("fill", "textarea", `read ${image}`);
      await browser("press", "Enter");
      const shown = `document.querySelector(".transcript .tool .attached img")`;
      await browser("wait", "--fn", `${shown}?.naturalWidth > 0`);
      const thumbnail = Number(await page(`${shown}.src.length`));
      check(thumbnail < 140_000, `the thumbnail is ${thumbnail} characters`);
      check(
        (await page(`!document.querySelector(".transcript .tool:has(.attached) pre")`)) === true,
        "the image's call isn't folded",
      );
      await capture("tool-image", home, origin);
      const small = Number(await page(`${shown}.getBoundingClientRect().height`));
      await page(`${shown}.click()`);
      await browser(
        "wait",
        "--fn",
        `${shown}.src.length > 1_000_000 && ${shown}.naturalWidth === 900`,
      );
      const large = Number(await page(`${shown}.getBoundingClientRect().height`));
      check(large > small, `opened it is ${large} px high, not more than ${small} px`);
      await capture("tool-image-open", home, origin);
      await page(`${shown}.click()`);
      check(
        Number(await page(`${shown}.getBoundingClientRect().height`)) === small,
        "a second tap doesn't close the image",
      );
      return "folded to one line, aligned with the messages, opened and folded by tap and by expand all; a returned image shows as a thumbnail under its row, whole on a tap";
    },
  );

  await journey("model: typeahead, then the /model picker opens and Esc closes it", async () => {
    await browser("fill", "textarea", "/mod");
    await browser("wait", "[role=listbox]");
    check(
      (await page(
        `document.querySelector("[role=option][aria-selected=true]")?.textContent.startsWith("/model")`,
      )) === true,
      "/model isn't the selected suggestion",
    );
    await capture("typeahead", home, origin);
    await browser("press", "Enter");
    check(
      (await page(`document.querySelector("textarea").value`)) === "/model ",
      "Enter didn't take the suggestion",
    );
    const opened = performance.now();
    await browser("press", "Enter");
    await browser("wait", ".pick li");
    report.metrics["model.pickerMs"] = ms(opened);
    await pickLayout("model", "save as front default");
    check(
      (await page(
        `[...document.querySelectorAll('ul[role=listbox] [role=option]')].some((row) => row.textContent.includes("●"))`,
      )) === true,
      "current model has no ● mark",
    );
    await capture("model", home, origin);
    // The editor's box filters the pick in place, and the draft waits under it.
    const rows = `document.querySelectorAll(".pick [role=option]").length`;
    const all = Number(await page(rows));
    await browser("fill", "textarea", "zzzz");
    await browser("wait", ".pick .empty");
    await browser("fill", "textarea", "");
    check(Number(await page(rows)) === all, "clearing the filter didn't bring every model back");
    await browser("press", "Escape");
    await browser("wait", "--fn", `!document.querySelector(".pick")`);
    check(
      (await page(`document.querySelector("textarea").value`)) === "",
      "the draft didn't come back after the picker",
    );
    // A pick with the toggle on is the front's default from then on; the last one puts the scripted front back.
    for (const model of ["faux/worker", "faux/front"]) {
      await pickCommand("/model");
      await tap(`document.querySelector(${JSON.stringify(lineButton("save as front default"))})`);
      if (model === "faux/worker") await capture("model-default", home, origin);
      await tap(
        `[...document.querySelectorAll(".pick [role=option]")].find((row) => row.textContent.includes(${JSON.stringify(model)}))`,
      );
      await browser(
        "wait",
        "--fn",
        `[...document.querySelectorAll(".notice")].some((item) => item.textContent.includes(${JSON.stringify(`${model} · saved as front default`)}))`,
      );
    }
    return "picker opened without a key bar, filtered, and closed; its toggle shows when it is on and saves the default";
  });

  await journey(
    "picks: thinking, mcp and palette share the headerless line; choose is a tap",
    async () => {
      try {
        await pickCommand("/thinking");
        await pickLayout("thinking", "save as front default");
        check(
          (await page(
            `[...document.querySelectorAll('ul[role=listbox] [role=option]')].some((row) => row.textContent.includes('●'))`,
          )) === true,
          "current thinking level has no mark",
        );
        await browser("click", lineButton("choose"));
        await browser("wait", "--fn", `!document.querySelector('ul[role=listbox]')`);
        await pickCommand("/mcp login");
        await pickLayout("mcp");
        await leaveMenu();
        await pickCommand("/palette");
        await pickLayout("palette");
        await leaveMenu();
        return "thinking has current mark and role-default toggle; choose takes it; mcp and palette have no headers or view bars";
      } finally {
        await leaveMenu();
      }
    },
  );

  await journey(
    "commands: an argument completes, /search jumps to a message, /palette runs an action",
    async () => {
      await browser("fill", "textarea", "/agents ");
      await browser("wait", "[role=listbox]");
      check(
        (await page(
          `document.querySelector("[role=option][aria-selected=true]")?.textContent.startsWith("root")`,
        )) === true,
        "/agents didn't offer root as its argument",
      );
      // A message of its own to find, so the journey runs alone too.
      await browser("fill", "textarea", "find the needle");
      await browser("press", "Enter");
      await browser("wait", "--fn", SETTLED);
      await browser("fill", "textarea", "/search needle");
      const searched = performance.now();
      await browser("press", "Enter");
      await browser("wait", ".search [role=option]");
      report.metrics["search.openMs"] = ms(searched);
      await pickLayout("search");
      const first = text(
        await page(
          `document.querySelector(".search [role=option][aria-selected=true]").textContent`,
        ),
      );
      check(first.includes("find the needle"), `search's first row is ${first}`);
      await capture("search", home, origin);
      await browser("press", "Enter");
      await browser("wait", ".stamp.found");
      // What it matched is highlighted: brighter in the message it went to, and wherever else the feed shows it.
      const marked = (name: string) =>
        `[...(CSS.highlights.get(${JSON.stringify(name)}) ?? [])].map((range) => range.toString()).join(",")`;
      check(
        (await page(marked("search-current"))) === "needle" &&
          text(await page(marked("search")))
            .split(",")
            .every((word) => word === "needle"),
        `search highlighted ${String(await page(marked("search-current")))}`,
      );
      await capture("search-found", home, origin);
      await page(`document.querySelector("textarea").blur()`);
      await browser("press", "Escape");
      check((await page(marked("search"))) === "", "Esc on the page left the search highlighted");
      await browser("fill", "textarea", "/palette");
      await browser("press", "Enter");
      await browser("wait", ".pick [role=option]");
      await pickLayout("palette");
      await browser("fill", "textarea", "expand all");
      await browser("press", "Enter");
      const expand = `document.querySelector("[aria-label='expand all']").getAttribute("aria-pressed")`;
      check((await page(expand)) === "true", "the palette's expand all didn't run");
      await browser("click", "[aria-label='expand all']");
      check((await page(expand)) === "false", "expand all didn't switch back");
      return "argument offered, search jumped to the message and highlighted its match, palette expanded every card";
    },
  );

  await journey(
    "keys: Esc leaves the prompt, ? lists the keys, the leader works while typing, k holds a streaming feed, X stops it",
    async () => {
      // A headless browser has no pointer at all, which isn't a finger: the keys plugin is on.
      check((await page(`matchMedia("(pointer: coarse)").matches`)) === false, "a coarse pointer");
      const focused = `document.activeElement === document.querySelector("textarea")`;
      await page(`document.querySelector("textarea").focus()`);
      await browser("press", "Escape");
      check((await page(focused)) === false, "Esc didn't leave the prompt");
      await browser("press", "?");
      await browser("wait", ".pick [role=option]");
      await pickLayout("keys");
      const keys = text(await page(`document.querySelector(".pick").textContent`));
      check(
        keys.includes("spc spc") && keys.includes("Ctrl+/"),
        `/keys lacks the plugin's keys: ${keys.slice(0, 200)}`,
      );
      await browser("press", "Escape");
      await browser("wait", "--fn", `!document.querySelector(".pick")`);
      // Leaving the pick goes back to the page it was opened from, not into its typeahead.
      check(
        (await page(focused)) === false,
        "Esc in a pick from the page left focus in the prompt",
      );
      // `:` from the page, then Esc: the draft comes back and so does the page.
      await browser("fill", "textarea", "kept");
      await page(`document.querySelector("textarea").blur()`);
      await browser("press", ":");
      await browser("wait", "--fn", `document.querySelector("textarea").value === "/"`);
      await browser("press", "Escape");
      check(
        (await page(`document.querySelector("textarea").value`)) === "kept" &&
          (await page(focused)) === false,
        "Esc after : didn't give back the draft and the page",
      );
      // The leader while typing: the panel opens and nothing lands in the draft.
      await browser("fill", "textarea", "half typed");
      // The leader's hint shows while it waits; Esc ends both and stays in the prompt.
      await browser("press", "Control+/");
      await browser("wait", ".pagehint");
      await browser("press", "Escape");
      check(
        (await page(`!document.querySelector(".pagehint")`)) === true &&
          (await page(focused)) === true,
        "Esc after the leader didn't just close its hint",
      );
      await browser("press", "Control+/");
      await browser("press", "r");
      await browser("wait", ".rootsMenu");
      check(
        (await page(`document.querySelector("textarea").value`)) === "",
        "the leader's keys landed in the roots filter",
      );
      // Esc to normal mode, Esc clears the selection, Esc closes; the draft and the prompt come back.
      await browser("press", "Escape");
      await browser("press", "Escape");
      await browser("press", "Escape");
      await browser("wait", "--fn", `!document.querySelector(".rootsMenu")`);
      check(
        (await page(`document.querySelector("textarea").value`)) === "half typed" &&
          (await page(focused)) === true,
        "closing the roots menu opened from the prompt lost the draft or the prompt",
      );
      // Ctrl pressed again for the second slash, as people do.
      await browser("press", "Control+/");
      await browser("press", "Control+/");
      await browser(
        "wait",
        "--fn",
        `document.querySelector("ul[role=listbox]")?.getAttribute("aria-label") === document.querySelector("textarea")?.placeholder && document.querySelector("textarea")?.placeholder.toLowerCase().includes("palette")`,
      );
      await browser("press", "Escape");
      await browser("wait", "--fn", `!document.querySelector(".pick")`);
      await browser("fill", "textarea", "");
      // Reading back while a reply streams stays where the reader went.
      await browser("fill", "textarea", `stream ${"z ".repeat(3000)}`);
      await browser("press", "Enter");
      await browser("wait", "--fn", `!!document.querySelector(".live")`);
      await page(`document.querySelector("textarea").blur()`);
      for (let index = 0; index < 6; index++) await browser("press", "k");
      const gap = `(() => { const m = document.querySelector(".transcript"); return m.scrollHeight - m.scrollTop - m.clientHeight; })()`;
      await browser("wait", "800");
      check(Number(await page(gap)) > 100, "k while streaming snapped back to the end");
      await browser("press", "G");
      await browser("wait", "--fn", `${gap} <= 48`);
      await browser("press", "X");
      await browser("wait", "--fn", `!document.querySelector(".live")`);
      return "Esc left the prompt, ? listed the keys and Esc went back to the page, : Esc gave back the draft, Ctrl+/ r opened roots mid-draft and Esc Esc Esc came back to it, k held the feed, G followed, X stopped";
    },
  );

  await journey(
    "roots: the menu from the bottom; start one, the dots follow it, tap to select then take, keys archive and filter",
    async () => {
      const shownRoot = async () =>
        new URL(text((await browser("get", "url")).url)).searchParams.get("root") ?? "";
      const rows = `document.querySelectorAll('ul[role=listbox] li[role=option]')`;
      const first = await shownRoot();
      check(first !== "", "the address doesn't name the shown root");
      await browser("fill", "textarea", "/roots");
      await browser("press", "Enter");
      await browser("wait", ".rootsMenu li[role=option]");
      await capture("roots-one", home, origin);
      check(
        (await page(`document.querySelector(".rootsMenu li").matches(".here.selected")`)) === true,
        "the shown root isn't first and selected",
      );
      await page(`document.querySelector(".editor .line [aria-label='new root']").click()`);
      await browser(
        "wait",
        "--fn",
        `!new URLSearchParams(location.search).get("root")?.startsWith(${JSON.stringify(first)})`,
      );
      const second = await shownRoot();
      await browser(
        "wait",
        "--fn",
        `!document.querySelector(".rootsMenu") && document.querySelector("textarea")`,
      );
      // A long message streams for a few seconds, long enough to leave the root while it works.
      await browser("fill", "textarea", `second root ${"x".repeat(240)}`);
      await browser("press", "Enter");
      await browser("wait", ".agents .roots .dot.working");
      await page("history.back()");
      await browser(
        "wait",
        "--fn",
        `new URLSearchParams(location.search).get("root") === ${JSON.stringify(first)}`,
      );
      await browser("wait", ".agents .roots .dot.done");
      await capture("roots-dots", home, origin);
      // A draft waits while the menu filters in the editor's box.
      await browser("fill", "textarea", "kept");
      await page(`document.querySelector(".agents .roots").click()`);
      await browser("wait", ".rootsMenu li[role=option]");
      check((await page(`${rows}.length`)) === 2, "the menu doesn't list both roots");
      check(
        (await page(`document.querySelector("textarea").value`)) === "",
        "the menu's filter didn't start empty",
      );
      await capture("roots", home, origin);
      // The first tap selects, the second goes.
      const other = `[...document.querySelectorAll('ul[role=listbox] li[role=option]')].find((row) => !row.title.startsWith(${JSON.stringify(first)}))`;
      await page(`${other}.click()`);
      check(
        (await page(
          `[...document.querySelectorAll('ul[role=listbox] li[role=option]')].find((row) => !row.title.startsWith(${JSON.stringify(first)})).getAttribute("aria-selected") === "true"`,
        )) === true && (await shownRoot()) === first,
        "a tap on a row didn't just select it",
      );
      await page(`${other}.click()`);
      await browser(
        "wait",
        "--fn",
        `new URLSearchParams(location.search).get("root") === ${JSON.stringify(second)}`,
      );
      await browser("wait", "--fn", `!document.querySelector(".agents .roots .dot.done")`);
      await browser("reload");
      await browser(
        "wait",
        "--fn",
        `document.querySelector(".transcript")?.textContent.includes("second root")`,
      );
      check((await shownRoot()) === second, "the reload didn't come back to the same root");
      await menuCommand("/roots", "roots");
      await menuLayout("roots", true, ["archive", "rename", "new root"]);
      await segments([
        ["working", 0, true],
        ["done", 0, true],
        ["idle", 2, true],
        ["archived", 0, false],
      ]);
      const orders = ["newest", "oldest", "name", "status"];
      for (const order of orders) await sortMenu(order, orders);
      await sortMenu("newest", orders);
      check(
        (await page(
          `[...${rows}].every((row) => row.getBoundingClientRect().height <= parseFloat(getComputedStyle(row).lineHeight) + 10)`,
        )) === true,
        "a root's row takes more than one line",
      );
      await leaveMenu();
      // Keys: Esc to normal mode, j to the other root, Space then a archives it.
      await browser("fill", "textarea", "/roots");
      await browser("press", "Enter");
      await browser("wait", ".rootsMenu li[role=option]");
      await browser("press", "Escape");
      await browser("wait", ".rootsMenu.normal");
      await browser("press", "j");
      await browser("press", " ");
      await browser("wait", ".rootsMenu .whichkey");
      await capture("roots-keys", home, origin);
      await browser("press", "a");
      await browser("wait", "--fn", `${rows}.length === 1 && !document.querySelector(".whichkey")`);
      await capture("roots-archived", home, origin);
      // Space f . shows the archived ones, the archive cell now unarchives.
      await browser("press", " ");
      await browser("press", "f");
      await browser("press", ".");
      await browser(
        "wait",
        "--fn",
        `${rows}.length === 1 && document.querySelector(".rootsMenu li[role=option]").title.startsWith(${JSON.stringify(first)})`,
      );
      check(
        (await page(`!!document.querySelector('.editor .line [aria-label=unarchive]')`)) === true,
        "the archived root can't be unarchived from the input line",
      );
      // Esc clears the selection, Esc again closes and the draft comes back.
      await browser("press", "Escape");
      await browser(
        "wait",
        "--fn",
        `!document.querySelector('${menuRows("roots")}[aria-selected=true]')`,
      );
      await browser("press", "Escape");
      await browser("wait", "--fn", `!document.querySelector(".rootsMenu")`);
      return "started a root from +, saw it working then done, a tap selected and a second switched, reloaded into it, archived the other by keys and found it under archived";
    },
  );

  await journey(
    "root views: renamed rows, working archive guard, persistent status and order",
    async () => {
      await menuCommand("/roots", "roots");
      for (const word of ["working", "done", "idle", "archived"]) {
        const button = `document.querySelector('${viewBar} [aria-label^="${word}: "]')`;
        if ((await page(`${button}.getAttribute('aria-pressed')`)) === "false") await tap(button);
      }
      if (
        (await page(
          `document.querySelector('${menuRows("roots")}[aria-current=true]').getAttribute('aria-selected')`,
        )) !== "true"
      )
        await tap(`document.querySelector('${menuRows("roots")}[aria-current=true]')`);
      await menuLayout("roots", true, ["archive", "rename", "new root"]);
      await browser("click", lineButton("rename"));
      await browser("wait", "form input");
      await browser("fill", "form input", "second root renamed");
      await browser("press", "Enter");
      await browser("wait", "--fn", `!!(${namedRow("roots", "second root renamed")})`);
      await sortMenu("oldest", ["newest", "oldest", "name", "status"]);
      await segment("archived");
      const settings = await page(
        `[...document.querySelectorAll('${viewBar} button')].map((button) => [button.getAttribute('aria-label'), button.getAttribute('aria-pressed')])`,
      );
      await leaveMenu();
      await browser("reload");
      await readyEditor();
      await menuCommand("/roots", "roots");
      check(
        JSON.stringify(
          await page(
            `[...document.querySelectorAll('${viewBar} button')].map((button) => [button.getAttribute('aria-label'), button.getAttribute('aria-pressed')])`,
          ),
        ) === JSON.stringify(settings),
        "root view didn't persist",
      );
      await leaveMenu();
      await browser("fill", "textarea", "stream " + "z ".repeat(3000));
      await browser("press", "Enter");
      await browser("wait", "--fn", `!!document.querySelector('.live')`);
      try {
        await menuCommand("/roots", "roots");
        if (
          (await page(
            `document.querySelector('${menuRows("roots")}[aria-current=true]').getAttribute('aria-selected')`,
          )) !== "true"
        )
          await tap(`document.querySelector('${menuRows("roots")}[aria-current=true]')`);
        check(
          (await page(`document.querySelector('${lineButton("archive")}').disabled`)) === true,
          "working root can be archived",
        );
      } finally {
        await leaveMenu();
        await browser("press", "Escape");
        await browser("press", "X");
        await browser("wait", "--fn", `!document.querySelector('.live')`);
        await browser("fill", "textarea", "");
      }
      return "rename changes row, root status and order survive reload, archive disabled while working";
    },
  );

  await journey(
    "drafts: a sheet saves, filters, deletes and restores without losing typed text",
    async () => {
      const value = () => page(`document.querySelector("textarea").value`);
      const open = async () => {
        await browser("click", "button[aria-label=drafts]");
        await browser("wait", "--fn", `!!document.querySelector('${menuList("drafts")}')`);
      };
      const saved = "finish the plan\nfor   the drafts";
      await browser("fill", "textarea", saved);
      await open();
      await menuLayout("drafts", false, ["save", "delete", "restore"]);
      check(
        (await page(`document.querySelector('${lineButton("save")}').disabled`)) === false,
        "save disabled with text waiting",
      );
      await browser("click", lineButton("save"));
      await browser(
        "wait",
        "--fn",
        `document.querySelector('textarea').value === "" && !!(${namedRow("drafts", "finish the plan")})`,
      );
      check(
        (await page(`document.querySelector('${lineButton("save")}').disabled`)) === true,
        "empty text can be saved",
      );
      check(
        (await page(
          `(${namedRow("drafts", "finish the plan")}).getBoundingClientRect().height <= parseFloat(getComputedStyle((${namedRow("drafts", "finish the plan")})).lineHeight) + 10`,
        )) === true,
        "draft wraps into multiple lines",
      );
      await leaveMenu();
      await browser("reload");
      await readyEditor();
      await browser("fill", "textarea", "typed now");
      await open();
      await browser("fill", "textarea", "plan finish");
      check(
        (await rowTexts("drafts")).length === 1,
        "every typed word didn't filter the saved draft",
      );
      await capture("drafts", home, origin);
      for (
        let at = 0;
        at < 3 && (await page(`!!document.querySelector('${menuList("drafts")}')`)) === true;
        at++
      )
        await browser("press", "Escape");
      check(
        (await page(`!document.querySelector('${menuList("drafts")}')`)) === true,
        "Esc didn't close drafts",
      );
      check((await value()) === "typed now", "Esc lost the waiting text");
      await open();
      await selectRow("drafts", "finish the plan");
      await browser("click", lineButton("restore"));
      await browser(
        "wait",
        "--fn",
        `document.querySelector('textarea').value === ${JSON.stringify(saved)} && !document.querySelector('${menuList("drafts")}')`,
      );
      await browser("fill", "textarea", "");
      await open();
      let left = await rowTexts("drafts");
      check(
        left.some((row) => row.includes("typed now")) &&
          !left.some((row) => row.includes("finish the plan")),
        `restoring didn't exchange the drafts: ${left.join("|")}`,
      );
      await selectRow("drafts", "typed now");
      await browser("click", lineButton("delete"));
      await browser("wait", "--fn", `!(${namedRow("drafts", "typed now")})`);
      check((await value()) === "", "deleting restored the draft");
      await leaveMenu();
      await browser("fill", "textarea", "new saved draft");
      await open();
      await browser("click", lineButton("save"));
      await browser("wait", "--fn", `!!(${namedRow("drafts", "new saved draft")})`);
      await leaveMenu();
      await browser("fill", "textarea", "newer draft");
      await open();
      await browser("click", lineButton("save"));
      await browser("wait", "--fn", `!!(${namedRow("drafts", "newer draft")})`);
      left = await rowTexts("drafts");
      check(left[0]?.includes("newer draft") === true, "drafts aren't newest first");
      await selectRow("drafts", "new saved draft");
      check((await value()) === "", "first tap took an unselected draft");
      await tap(namedRow("drafts", "new saved draft"));
      await browser(
        "wait",
        "--fn",
        `document.querySelector('textarea').value === "new saved draft"`,
      );
      await browser("fill", "textarea", "");
      await pickCommand("/palette");
      await browser("fill", "textarea", "drafts");
      await browser("press", "Enter");
      await browser("wait", "--fn", `!!document.querySelector('${menuList("drafts")}')`);
      await leaveMenu();
      return "one sheet; save clears input, word filter, Esc keeps text, restore exchanges, delete removes, newest first; palette opens it too";
    },
  );

  await journey(
    "pins: the star pins a reply, a reload keeps it, the top bar and /pins open them, filter, open, unpin",
    async () => {
      const command = async (text: string, done: string) => {
        await browser("fill", "textarea", text);
        await browser("press", "Enter");
        // The first Enter may take the typeahead's suggestion.
        if ((await page(`!!(${done})`)) !== true) await browser("press", "Enter");
        await browser("wait", "--fn", `!!(${done})`);
      };
      const before = await page(`document.querySelectorAll(".assistant:not(.live)").length`);
      await browser("fill", "textarea", "pin me: the outreach schedule");
      await browser("press", "Enter");
      await browser(
        "wait",
        "--fn",
        `document.querySelectorAll(".assistant:not(.live)").length > ${String(before)}`,
      );
      await browser("wait", "--fn", SETTLED);
      const star = `[...document.querySelectorAll(".meta .stamp .pin")].at(-1)`;
      check((await page(`${star}.textContent`)) === "☆", "a reply has no hollow star");
      await page(`${star}.click()`);
      await browser("wait", "--fn", `${star}.getAttribute("aria-pressed") === "true"`);
      check((await page(`${star}.textContent`)) === "★", "a pinned reply's star isn't filled");
      // The pin is the core's: a new connection shows the star filled. (`/new` is the core tests': here it would rename
      // the root later journeys look for.)
      await browser("reload");
      await browser("wait", "--fn", `${star}?.getAttribute("aria-pressed") === "true"`);
      const pins = `document.querySelector(".pinsMenu")`;
      // The filter bar's star opens them without knowing `/pins`, and closes them again.
      const tab = `document.querySelector(".filters .pins")`;
      check((await page(`${tab}?.textContent`)) === "★", "the filter bar has no star for the pins");
      // The filter row's glyphs sit in the middle of square cells, with or without a count, as every other's do.
      const off = text(await page(`JSON.stringify(${OFF_CENTRE})`));
      check(off === "[]", `glyph cells off square or centre: ${off}`);
      await page(`${tab}.click()`);
      await browser("wait", "--fn", `${pins}?.querySelector("li[role=option]")`);
      const rows = () => page(`${pins}.querySelectorAll("li[role=option]").length`);
      check((await rows()) === 1, `the star doesn't list the pin: ${String(await rows())}`);
      // The selection follows its row: a pin made meanwhile lists above the one selected on opening, which stays so.
      // By headline: the row's age ticks each second it re-renders.
      const chosen = `${pins}.querySelector("li.selected .name")?.textContent`;
      const first = await page(chosen);
      const other = `[...document.querySelectorAll(".meta .stamp .pin")].at(-2)`;
      await page(`${other}.click()`);
      await browser("wait", "--fn", `${pins}.querySelectorAll("li[role=option]").length === 2`);
      check(
        (await page(`${pins}.querySelector("li[role=option] .name").textContent`)) !== first,
        "a new pin doesn't list first",
      );
      check((await page(chosen)) === first, "the selection didn't follow its pin");
      await sortMenu("oldest", ["newest", "oldest"]);
      check(
        (await page(`${pins}.querySelector('li[role=option] .name').textContent`)) === first,
        "oldest pin isn't first",
      );
      await sortMenu("newest", ["newest", "oldest"]);
      check((await page(chosen)) === first, "sort lost the selected pin");
      await page(`${other}.click()`);
      await browser("wait", "--fn", `${pins}.querySelectorAll("li[role=option]").length === 1`);
      check(
        (await page(`${tab}.getAttribute("aria-pressed")`)) === "true",
        "the star isn't pressed while the pins are open",
      );
      await page(`${tab}.click()`);
      await browser("wait", "--fn", `!${pins}`);
      await command("/pins", `${pins}?.querySelector("li[role=option]")`);
      check((await rows()) === 1, `/pins doesn't list the pin: ${String(await rows())}`);
      await browser("fill", "textarea", "nothing like it");
      await browser("wait", "--fn", `${pins}.textContent.includes("nothing matches")`);
      // The empty notice sits outside the list, which holds only options.
      const faults = list((await browser("a11y")).violations).flatMap((item) =>
        isData(item) && typeof item.id === "string" ? [item.id] : [],
      );
      check(
        !faults.includes("aria-required-children") && !faults.includes("listitem"),
        `an empty menu's list holds more than options: ${faults.join(", ")}`,
      );
      await page(`document.querySelector(".editor [aria-label=back]").click()`);
      await browser("wait", "--fn", `!${pins}`);
      // `/pins <words>` opens it with the filter filled.
      await command("/pins outreach", `${pins}?.querySelectorAll("li[role=option]").length === 1`);
      check(
        (await page(`document.querySelector(".editor textarea").value`)) === "outreach",
        "/pins <words> doesn't fill the filter",
      );
      await browser("click", `${viewBar} button[aria-label="whole text"]`);
      await browser("wait", ".pinsMenu .whole .md");
      await capture("pins", home, origin);
      await menuLayout("pins", true, ["unpin"]);
      await sortMenu("oldest", ["newest", "oldest"]);
      await leaveMenu();
      await browser("reload");
      await readyEditor();
      await command("/pins", `${pins}?.querySelector("li[role=option]")`);
      check(
        (await page(
          `document.querySelector('${viewBar} [aria-label="sort: oldest"]') !== null`,
        )) === true,
        "pins sort wasn't kept",
      );
      check(
        (await page(
          `document.querySelector('${viewBar} [aria-label="whole text"]').getAttribute("aria-pressed")`,
        )) === "true",
        "whole text wasn't kept",
      );
      // Enter takes the selected pin to its message, marked as a search finds it.
      await browser("press", "Enter");
      await browser("wait", "--fn", `!${pins} && !!document.querySelector(".stamp.found")`);
      await page(`${tab}.click()`);
      await browser("wait", "--fn", `${pins}?.querySelector("li[role=option]")`);
      await browser("click", lineButton("unpin"));
      await browser("wait", "--fn", `${pins}.textContent.includes("nothing pinned yet")`);
      await page(`document.querySelector(".editor [aria-label=back]").click()`);
      await browser("wait", "--fn", `!${pins}`);
      check(
        (await page(`${tab}?.getAttribute("aria-pressed")`)) === "false",
        "the star stays pressed once the pins close",
      );
      return "pinned with the star, kept through a reload, filtered, opened in full, gone to, unpinned";
    },
  );

  await journey(
    "secrets: agents ask, one is provided through the masked form and one declined, /secrets lists it by name only",
    async () => {
      const value = "smoke-secret-value-42";
      const inPage = () =>
        page(`document.documentElement.outerHTML.includes(${JSON.stringify(value)})`);
      const row = (name: string) =>
        `[...document.querySelectorAll(".secretRequest")].find((line) => line.textContent.includes("${name}"))`;
      await browser("fill", "textarea", "secret SMOKE_TOKEN");
      await browser("press", "Enter");
      await browser(
        "wait",
        "--fn",
        `document.querySelector(".filters .yellow")?.getAttribute("aria-label") === "asks: 1 open"`,
      );
      // A second request, to decline.
      await browser("fill", "textarea", "secret SMOKE_DECLINE");
      await browser("press", "Enter");
      // It is an ask: counted on the asks lens, and nothing over the editor in the whole stream.
      await browser(
        "wait",
        "--fn",
        `document.querySelector(".filters .yellow")?.getAttribute("aria-label") === "asks: 2 open"`,
      );
      check(
        (await page(`!document.querySelector(".secretRequest")`)) === true,
        "a secret request sits over the editor outside the asks",
      );
      await browser("click", ".filters button:nth-child(2)");
      await browser("wait", ".secretAsks .secretRequest");
      check(
        (await page(
          `(() => { const line = document.querySelector(".secretRequest .line"); return line.textContent.includes("SMOKE_TOKEN") && line.scrollHeight <= line.clientHeight + 1 && line.getClientRects().length === 1; })()`,
        )) === true,
        "the request isn't one line naming the secret",
      );
      await capture("secret-request", home, origin);
      await page(`${row("SMOKE_TOKEN")}.click()`);
      await browser("wait", ".secretDetail");
      check(
        (await page(
          `(() => { const sheet = document.querySelector(".secretDetail"); return sheet.textContent.includes("SMOKE_TOKEN") && sheet.textContent.includes("the smoke check needs a token") && [...sheet.querySelectorAll("button")].every((button) => /^[^a-z]+$/i.test(button.textContent.trim())); })()`,
        )) === true,
        "the opened request lacks its name or why, or a button has words",
      );
      await capture("secret-detail", home, origin);
      await page(`document.querySelector(".secretDetail .provide").click()`);
      await browser("wait", ".secretForm input[type=password]");
      check(
        (await page(`document.activeElement?.type === "password"`)) === true,
        "the form didn't focus its masked field",
      );
      await browser("fill", ".secretForm input[type=password]", value);
      await capture("secret-form", home, origin);
      // The form says it is saving until the core has stored it.
      await page(
        `(() => { window.sawSaving = false; new MutationObserver(() => { if (document.querySelector(".secretForm .saving")?.textContent.includes("SMOKE_TOKEN")) window.sawSaving = true; }).observe(document.body, { childList: true, subtree: true, characterData: true }); return true; })()`,
      );
      await browser("press", "Enter");
      await browser(
        "wait",
        "--fn",
        `!document.querySelector(".secretForm") && !${row("SMOKE_TOKEN")}`,
      );
      // Declined from its opened line: gone from the asks and their count, and the agent that asked is told.
      await page(`${row("SMOKE_DECLINE")}.click()`);
      await browser("wait", ".secretDetail [aria-label=decline]");
      await page(`document.querySelector(".secretDetail [aria-label=decline]").click()`);
      await browser(
        "wait",
        "--fn",
        `!document.querySelector(".secretDetail") && !document.querySelector(".secretRequest") && !document.querySelector(".filters .yellow")`,
      );
      await browser("click", ".filters button:first-child");
      check((await inPage()) === false, "the value stayed in the page after saving");
      check((await page("window.sawSaving")) === true, "the form never said it was saving");
      // The agent that asked hears it is set, by name.
      await browser(
        "wait",
        "--fn",
        `document.querySelector(".transcript")?.textContent.includes("SMOKE_TOKEN is set") && document.querySelector(".transcript")?.textContent.includes("declined the secret SMOKE_DECLINE")`,
      );
      // The core holds no request any more: a fresh page has none to show.
      await browser("reload");
      await browser(
        "wait",
        "--fn",
        `document.querySelector(".transcript")?.textContent.includes("declined the secret SMOKE_DECLINE")`,
      );
      check(
        (await page(`!document.querySelector(".filters .yellow")`)) === true,
        "a declined or provided request is still counted after a reload",
      );
      await browser("fill", "textarea", "/secrets");
      await browser("press", "Enter");
      if ((await page(`!!document.querySelector(".secretsPanel")`)) !== true)
        await browser("press", "Enter");
      await browser("wait", ".secretsPanel li");
      check(
        (await page(
          `document.querySelector(".secretsPanel ul").textContent.includes("SMOKE_TOKEN")`,
        )) === true,
        "/secrets doesn't list the secret",
      );
      await capture("secrets-panel", home, origin);
      check((await inPage()) === false, "the value is in the page");
      await page(`document.querySelector(".secretsPanel header [aria-label=close]").click()`);
      await browser("wait", "--fn", `!document.querySelector(".secretsPanel")`);
      return "request lines under the asks, one provided and one declined, the notices to the asker, and /secrets by name; the value never stays in the page";
    },
  );

  await journey(
    "goals: status counts, sorts, details and seen state persist; taking opens the goal thread",
    async () => {
      const goalAskIds: string[] = [];
      try {
        const fixtures = [
          ["menu-zeta", "Zeta launch", "active"],
          ["menu-beta", "Beta review", "waiting"],
          ["menu-alpha", "Alpha plan", "active"],
          ["menu-delta", "Delta shipped", "done"],
          ["menu-gamma", "Gamma stopped", "dropped"],
        ];
        for (const [id, title, status] of fixtures)
          await menuTool("update_goal", {
            id,
            title,
            status,
            kind: "endeavor",
            workstream: "checking the menu",
            next: "read the thread",
            vault: "projects/menu",
            workers: [],
          });
        await menuTool("update_goal", { id: "menu-zeta", workstream: "latest menu change" });
        // Give the oldest active goal two open asks, not just the newest goal.
        for (let at = 0; at < 2; at++) {
          await menuSend("menu ask " + at);
          const id = text(
            await page(`[...document.querySelectorAll('[id^="m-"]')].at(-1)?.id.slice(2)`),
          );
          check(id.length > 0, "front reply has no id to label");
          goalAskIds.push(id);
          await menuTool("inbox", { id, kind: "ask", goal: "menu-alpha" });
        }
        await menuCommand("/goals", "goals");
        await menuLayout("goals", true, []);
        check(
          (await page(`document.querySelectorAll('.editor .line button').length`)) === 1,
          "goals has line actions beyond back",
        );
        await segments([
          ["active", 2, true],
          ["waiting", 1, true],
          ["done", 1, false],
          ["dropped", 1, false],
        ]);
        check(
          (await rowTexts("goals"))
            .map(
              (row) =>
                fixtures.find(([, title]) => title !== undefined && row.includes(title))?.[0],
            )
            .join(",") === "menu-zeta,menu-alpha,menu-beta",
          "default goal order isn't newest change, or inactive goals leaked in",
        );
        check(
          (await page(`(${namedRow("goals", "Alpha plan")}).textContent.includes("?2")`)) === true,
          "goal lacks its two open asks",
        );
        check(
          (await page(`(${namedRow("goals", "Zeta launch")}).textContent.includes("?0")`)) ===
            false,
          "zero asks aren't omitted",
        );
        check(
          (await page(
            `(${namedRow("goals", "Zeta launch")}).textContent.includes("•") && /\\d+[smhd]/.test((${namedRow("goals", "Zeta launch")}).textContent)`,
          )) === true,
          "unseen goal lacks changed age",
        );
        check(
          (await page(
            `(() => { const row = (${namedRow("goals", "Alpha plan")}); const age = [...row.querySelectorAll('*')].find((item) => /^•\\d+[smhd]$/.test(item.textContent.trim())); return age && Number(getComputedStyle(age).fontWeight) >= 600 && getComputedStyle(age).color !== getComputedStyle(row).color; })()`,
          )) === true,
          "changed age isn't bold accent",
        );
        await browser("fill", "textarea", "plan alpha");
        check(
          (await rowTexts("goals")).length === 1 &&
            (await rowTexts("goals"))[0]?.includes("Alpha plan") === true,
          "goals don't match every typed word",
        );
        await segments([
          ["active", 2, true],
          ["waiting", 1, true],
          ["done", 1, false],
          ["dropped", 1, false],
        ]);
        await browser("fill", "textarea", "");
        const orders = ["newest change", "oldest change", "most asks", "title", "status"];
        const expected = ["Zeta launch", "Beta review", "Alpha plan", "Alpha plan"];
        for (const [at, order] of orders.entries()) {
          await sortMenu(order, orders);
          if (at < expected.length)
            check(
              (await rowTexts("goals"))[0]?.includes(expected[at] ?? "") === true,
              `wrong first goal for ${order}`,
            );
          else {
            const glyphs = (await rowTexts("goals")).map((row) => row.trim()[0]);
            check(
              new Set(glyphs).size ===
                glyphs.filter((glyph, at) => glyph !== glyphs[at - 1]).length,
              "status sort splits a group",
            );
          }
        }
        await segment("done");
        await segment("dropped");
        for (const [title, glyph] of [
          ["Zeta launch", "●"],
          ["Beta review", "◐"],
          ["Delta shipped", "✓"],
          ["Gamma stopped", "✗"],
        ])
          check(
            (await page(
              `(${namedRow("goals", title ?? "")}).textContent.trim().startsWith(${JSON.stringify(glyph)})`,
            )) === true,
            `${title} has wrong status glyph`,
          );
        await selectRow("goals", "Alpha plan");
        await browser("click", `${viewBar} [aria-label=details]`);
        await browser("wait", `${menuList("goals")} li.open`);
        check(
          (await page(
            `document.querySelector('${menuList("goals")} li.open').textContent.includes("↻") && document.querySelector('${menuList("goals")} li.open').textContent.includes("checking the menu") && document.querySelector('${menuList("goals")} li.open').textContent.includes("→") && document.querySelector('${menuList("goals")} li.open').textContent.includes("read the thread") && document.querySelector('${menuList("goals")} li.open').textContent.includes("▤") && document.querySelector('${menuList("goals")} li.open').textContent.includes("projects/menu")`,
          )) === true,
          "goal details omit fields or their symbols",
        );
        await sortMenu("title", orders);
        await segment("waiting");
        await capture("goals", home, origin);
        await leaveMenu();
        await browser("reload");
        await readyEditor();
        await menuCommand("/goals", "goals");
        await segments([
          ["active", 2, true],
          ["waiting", 1, false],
          ["done", 1, true],
          ["dropped", 1, true],
        ]);
        check(
          (await page(
            `document.querySelector('${viewBar} [aria-label="sort: title"]') !== null && document.querySelector('${viewBar} [aria-label=details]').getAttribute('aria-pressed') === 'true'`,
          )) === true,
          "goal view wasn't kept over reload",
        );
        await selectRow("goals", "Zeta launch");
        check(
          (await page(`(${namedRow("goals", "Zeta launch")}).getAttribute('aria-selected')`)) ===
            "true",
          "tap doesn't select a goal",
        );
        await browser("press", "Enter");
        await browser("wait", 'section.brief[aria-label="goal: Zeta launch"]');
        check(
          (await page(
            `document.querySelector('button[aria-label="goal: menu-zeta"]').textContent.includes('●')`,
          )) === true,
          "picked goal button doesn't show glyph and id",
        );
        await browser("click", 'button[aria-label="goal: menu-zeta"]');
        await browser("wait", "--fn", `!!document.querySelector('${menuList("goals")}')`);
        check(
          (await page(`(${namedRow("goals", "Zeta launch")}).getAttribute('aria-current')`)) ===
            "true",
          "shown goal isn't current",
        );
        check(
          (await page(`(${namedRow("goals", "Zeta launch")}).textContent.includes('•')`)) === false,
          "taking didn't mark the goal seen",
        );
        await leaveMenu();
        await tap(
          `[...document.querySelectorAll('button')].find((button) => button.getAttribute('aria-label') === 'all' || ['∗', '*'].includes(button.textContent.trim()))`,
        );
        check(
          (await page(
            `!document.querySelector('section.brief') && !!document.querySelector('button[aria-label="goal…"]')`,
          )) === true,
          "all didn't clear goal and kind filters",
        );
        await browser("fill", "textarea", "");
        await browser("press", "Control+/");
        await browser("press", "g");
        await browser("wait", "--fn", `!!document.querySelector('${menuList("goals")}')`);
        await leaveMenu();
        return "goal rows, every status, count-before-filter, all sorts, details and persistent per-kind view, goal taken and marked seen, all and leader";
      } finally {
        await leaveMenu();
        await tap(
          `[...document.querySelectorAll('button')].find((button) => button.getAttribute('aria-label') === 'all' || ['∗', '*'].includes(button.textContent.trim()))`,
        );
        // Relabelling removes the ask; combining it with an ask-only state change rejects the whole update.
        for (const id of goalAskIds) await menuTool("inbox", { id, kind: "reply", goal: "" });
        for (const id of ["menu-zeta", "menu-beta", "menu-alpha", "menu-delta", "menu-gamma"])
          await menuTool("update_goal", { id, status: "done" });
      }
    },
  );

  await journey(
    "jobs: states, scheduling actions, details, sorts and worker navigation in one sheet",
    async () => {
      await menuSend("work menu-jobs inspect the scheduled work");
      const command = "node -e \"console.log('menu job')\"";
      await menuTool("job", {
        action: "create",
        type: "command",
        name: "menu-scheduled",
        schedule: "@monthly",
        command,
        worker: "menu-jobs",
      });
      await menuTool("job", {
        action: "create",
        type: "agent",
        name: "menu-paused",
        schedule: "@monthly",
        prompt: "menu prompt",
        worker: "menu-jobs",
      });
      await menuTool("job", { action: "pause", name: "menu-paused" });
      await menuTool("job", {
        action: "create",
        type: "bg",
        name: "menu-ok",
        command: 'node -e "process.exit(0)"',
        worker: "menu-jobs",
      });
      await menuTool("job", {
        action: "create",
        type: "bg",
        name: "menu-failed",
        command: 'node -e "process.exit(1)"',
        worker: "menu-jobs",
      });
      await menuTool("job", {
        action: "create",
        type: "bg",
        name: "menu-running",
        command: 'node -e "setTimeout(() => {}, 300000)"',
        worker: "menu-jobs",
      });
      try {
        await menuCommand("/jobs", "jobs");
        await selectRow("jobs", "menu-scheduled");
        await menuLayout("jobs", true, ["pause", "run now"]);
        await segments([
          ["running", 1, true],
          ["scheduled", 1, true],
          ["paused", 1, true],
          ["ended ok", 1, false],
          ["failed", 1, true],
        ]);
        const scheduled = namedRow("jobs", "menu-scheduled");
        check(
          (await page(
            `(${scheduled}).textContent.includes('○') && (${scheduled}).textContent.includes('→') && (${scheduled}).textContent.includes('menu-jobs') && /▸\\d+[smhd]/.test((${scheduled}).textContent)`,
          )) === true,
          "scheduled row lacks worker or next-run time",
        );
        await segment("ended ok");
        for (const [name, glyph] of [
          ["menu-running", "●"],
          ["menu-paused", "‖"],
          ["menu-ok", "✓"],
          ["menu-failed", "✗"],
        ])
          check(
            (await page(
              `(${namedRow("jobs", name ?? "")}).textContent.trim().startsWith(${JSON.stringify(glyph)})`,
            )) === true,
            `${name} has wrong state glyph`,
          );
        const orders = ["next run", "last ran", "name"];
        for (const order of orders) await sortMenu(order, orders);
        check(
          (await rowTexts("jobs")).map((row) => /menu-[a-z]+/.exec(row)?.[0]).join(",") ===
            "menu-failed,menu-ok,menu-paused,menu-running,menu-scheduled",
          "jobs aren't sorted by name",
        );
        await selectRow("jobs", "menu-scheduled");
        await browser("click", `${viewBar} [aria-label=details]`);
        await browser("wait", `${menuList("jobs")} li.open`);
        check(
          (await page(
            `(() => { const details = document.querySelector('${menuList("jobs")} li.open').textContent; return details.includes('◷') && (/@monthly|month|0 0 1 [*]/i.test(details)) && details.includes('next') && details.includes('last') && details.includes('runs') && details.includes('$') && details.includes(${JSON.stringify(command)}); })()`,
          )) === true,
          "job details lack schedule, clocks, runs or command",
        );
        await browser("click", lineButton("pause"));
        await browser("wait", lineButton("resume"));
        check(
          (await page(`document.querySelector('${lineButton("run now")}').disabled`)) === true,
          "paused job can run now",
        );
        await browser("click", lineButton("resume"));
        await browser("wait", lineButton("pause"));
        check(
          (await page(`document.querySelector('${lineButton("run now")}').disabled`)) === false,
          "active scheduled job can't run now",
        );
        const runs = `(() => { const body = document.querySelector('${menuList("jobs")} li.open').textContent; const count = /(\\d+)\\s+runs?\\b|\\bruns?\\s*[:·]?\\s*(\\d+)/i.exec(body); return count ? Number(count[1] ?? count[2]) : -1; })()`;
        const ran = Number(await page(runs));
        check(ran >= 1, "job details lack a run count after the command baseline");
        await browser("click", lineButton("run now"));
        await browser("wait", "--fn", `${runs} > ${ran}`);
        await selectRow("jobs", "menu-paused");
        check(
          (await page(
            `document.querySelector('${menuList("jobs")} li.open').textContent.includes('menu prompt')`,
          )) === true,
          "agent job doesn't show its prompt",
        );
        await selectRow("jobs", "menu-running");
        check(
          (await page(
            `!document.querySelector('${lineButton("pause")}') && !document.querySelector('${lineButton("resume")}') && !document.querySelector('${lineButton("run now")}')`,
          )) === true,
          "background job has scheduling actions",
        );
        await capture("jobs", home, origin);
        await leaveMenu();
        await browser("reload");
        await readyEditor();
        await menuCommand("/jobs", "jobs");
        await segments([
          ["running", 1, true],
          ["scheduled", 1, true],
          ["paused", 1, true],
          ["ended ok", 1, true],
          ["failed", 1, true],
        ]);
        check(
          (await page(
            `!!document.querySelector('${viewBar} [aria-label="sort: name"]') && document.querySelector('${viewBar} [aria-label=details]').getAttribute('aria-pressed') === 'true'`,
          )) === true,
          "job view wasn't persisted independently",
        );
        await selectRow("jobs", "menu-scheduled");
        await browser("press", "Enter");
        await browser(
          "wait",
          "--fn",
          `!document.querySelector('${menuList("jobs")}') && document.querySelector('textarea')`,
        );
        check(
          (await page(`document.body.textContent.includes('inspect the scheduled work')`)) === true,
          "taking job didn't show its worker conversation",
        );
      } finally {
        await leaveMenu();
        await browser("fill", "textarea", "/agents root");
        await browser("press", "Enter");
        await browser(
          "wait",
          "--fn",
          `document.querySelector('nav[aria-label=conversations] button')?.getAttribute('aria-label')?.startsWith('root,')`,
        );
        await menuTool("job", { action: "kill", name: "menu-running" });
        for (const name of [
          "menu-scheduled",
          "menu-paused",
          "menu-ok",
          "menu-failed",
          "menu-running",
        ])
          await menuTool("job", { action: "delete", name });
        await menuTool("close_workers", { names: ["menu-jobs"] });
      }
      return "five states, next-run and elapsed time, filters and sort, persisted details, pause/resume/run now, worker conversation";
    },
  );

  await journey("job events: a command's events fold in the transcript", async () => {
    await menuSend("job");
    const box = `[...document.querySelectorAll(".transcript .job")].find((item) => item.textContent.includes("smoke-job"))`;
    await browser("wait", "--fn", `!!(${box})`);
    check(
      (await page(
        `!${box}.querySelector('pre') && ${box}.textContent.includes('smoke-job') && ${box}.textContent.includes('▸')`,
      )) === true,
      "job event isn't folded",
    );
    await tap(`${box}.querySelector('.row')`);
    check((await page(`!!${box}.querySelector('pre')`)) === true, "tap doesn't open job event");
    await capture("job-events", home, origin);
    await tap(`${box}.querySelector('.row')`);
    return "job events still fold and open in the transcript";
  });

  await journey(
    "touch: a phone with no Esc, Alt or Ctrl reaches every key by tapping",
    async () => {
      const touch = await touchScreen();
      try {
        await browser("reload");
        // Connected, so the roots are in: the key bar shows before them.
        await browser("wait", ".keys");
        await browser("wait", ".link[data-state=live]");
        check(
          (await page(`matchMedia("(pointer: coarse)").matches`)) === true,
          `no coarse pointer (${String(await page("navigator.maxTouchPoints"))} touch points)`,
        );
        // The keys plugin is desktop only: a phone's keyboard never triggers it.
        await page(`document.querySelector("textarea").blur()`);
        await browser("press", "?");
        await browser("wait", "300");
        check(
          (await page(`document.querySelector(".pick") === null`)) === true,
          "a key binding fired on a touch screen",
        );
        // A phone is offered push once; a dismissal outlives the page.
        await browser("wait", ".offer");
        check(
          (await page(
            `document.querySelector(".offer").textContent.includes("notify this phone")`,
          )) === true,
          "a phone isn't offered push",
        );
        await page(`document.querySelector(".offer [aria-label=close]").click()`);
        check(
          (await page(
            `document.querySelector(".offer") === null && localStorage.getItem("monchu.push")`,
          )) === "offered",
          "a dismissed push offer stayed",
        );

        const value = () => page(`document.querySelector("textarea").value`);
        const key = (label: string) =>
          `[...document.querySelectorAll(".keys button")].find((item) => item.getAttribute("aria-label") === ${JSON.stringify(label)})`;
        const tap = async (expression: string) => {
          check((await page(`!!(${expression})`)) === true, `nothing to tap at ${expression}`);
          await page(`(${expression}).click()`);
        };
        check(
          (await page(
            `(() => { const nav = document.querySelector(".agents"), tab = nav.lastElementChild; return tab.matches(".roots") && Math.abs(tab.getBoundingClientRect().right - nav.getBoundingClientRect().right) < 2 && tab.title.startsWith("second root") && tab.textContent.length < 12; })()`,
          )) === true,
          "the root menu isn't an icon on the right named for the root",
        );

        await browser("fill", "textarea", "a");
        await browser("press", "Enter");
        check((await value()) === "a\n", "Enter on a touch screen didn't add a line");
        await browser("fill", "textarea", "");
        await tap(key("commands"));
        check((await value()) === "/", "the / key didn't start a command");
        await browser("fill", "textarea", "/mod");
        await browser("click", "[role=option]");
        check((await value()) === "/model ", "tapping the suggestion didn't take it");
        await tap(key("send"));
        await browser("wait", ".pick li");
        await pickLayout("model", "save as front default");
        await capture("touch-pick", home, origin);
        await tap(`document.querySelector('.editor .line [aria-label="cancel"]')`);
        await browser("wait", "--fn", `!document.querySelector(".pick")`);

        // The mode key shows the mode it's in, and a tap switches it.
        await tap(key("follow-up"));
        check(
          (await page(`!!(${key("steer")})`)) === true &&
            (await page(`document.querySelector("textarea").classList.contains("steer")`)) === true,
          "the mode key didn't switch to steer",
        );
        await tap(key("steer"));
        await tap(key("expand all"));
        check(
          (await page(`${key("expand all")}.getAttribute("aria-pressed")`)) === "true",
          "the expand key didn't expand",
        );
        await tap(key("expand all"));

        // A long reply keeps the root busy while the queue fills.
        await browser("fill", "textarea", `busy ${"x".repeat(1600)}`);
        await tap(key("send"));
        await browser("wait", "--fn", `!!(${key("stop")})`);
        await browser("fill", "textarea", "queued one");
        await tap(key("send"));
        await browser("wait", ".queue li .text");
        await tap(`document.querySelector(".queue li .text")`);
        check((await value()) === "queued one", "tapping the queued message didn't open it");
        check(
          (await page(`!!(${key("leave the edit")}) && !!(${key("save")})`)) === true,
          "no edit keys",
        );
        await capture("touch-edit", home, origin);
        await browser("fill", "textarea", "queued two");
        await tap(key("save"));
        await browser(
          "wait",
          "--fn",
          `document.querySelector(".queue li")?.textContent.includes("queued two")`,
        );
        check((await value()) === "", "saving the edit didn't bring the draft back");
        await tap(`document.querySelector(".queue li button[aria-label*='make it']")`);
        await browser("wait", ".queue li.steer");
        await tap(`document.querySelector(".queue li button[aria-label='delete it']")`);
        await browser("wait", "--fn", `!document.querySelector(".queue")`);
        await browser("fill", "textarea", "queued three");
        await tap(key("send"));
        await browser("wait", ".queue li");
        await tap(key("stop"));
        await browser("wait", "--fn", `!(${key("stop")}) && !document.querySelector(".queue")`);
        check((await value()) === "queued three", "stopping didn't put the queued message back");
        await browser("fill", "textarea", "");
        await capture("touch-keys", home, origin);
        return "Enter adds a line; / starts a command; send, the picker's close, steer, expand, queue edit, mode, delete and stop all by tap";
      } finally {
        touch.close();
      }
    },
  );

  await journey(
    "backlog: however many reports wait, the conversation shows, holds the reader's place, and a message goes first",
    async () => {
      const attached = await attachSocket(socketPath(home), (error) =>
        console.error(error.message),
      );
      if (attached === undefined) throw new Error("no server answers");
      try {
        // A root of its own, so its history isn't in the way of the journeys after it.
        const back = text(await page("location.href"));
        const id = await attached.client.createRoot("web-check-backlog");
        const root = attached.client.root(id);
        await browser("open", `${new URL(back).origin}/?root=${id}`);
        await readyEditor();
        const report = (at: number) =>
          root.submit(
            noticeText({
              name: `crew-${at}`,
              status: "completed",
              text: `Backlog report ${at} is in.\n\n${`Its line ${at} has the details. `.repeat(20)}`,
            }),
            `worker-report:${900_000 + at}`,
            "followUp",
            [],
            "keep",
          );
        await browser("fill", "textarea", `long haul ${"z".repeat(6000)}`);
        await browser("press", "Enter");
        await browser("wait", ".live");
        for (let at = 0; at < 40; at++) await report(at);
        const fold = `document.querySelector(".queue .fold")`;
        await browser("wait", "--fn", `${fold}?.textContent.includes("40 waiting")`);
        const box = async () => {
          const value = await page(
            `(() => { const main = document.querySelector(".transcript"); return { top: main.scrollTop, height: main.clientHeight, page: document.documentElement.scrollHeight - innerHeight, shown: innerHeight }; })()`,
          );
          if (!isData(value)) throw new Error("no layout read");
          return {
            top: number(value.top) ?? 0,
            height: number(value.height) ?? 0,
            page: number(value.page) ?? 0,
            shown: number(value.shown) ?? 0,
          };
        };
        const folded = await box();
        check(
          folded.height > folded.shown / 2 && folded.page <= 0,
          `a backlog left the conversation ${folded.height} of ${folded.shown} px`,
        );
        await capture("backlog", home, origin);

        // Reading back holds while more reports arrive.
        await wheel(200, 300, -400);
        const held = await box();
        for (let at = 40; at < 45; at++) await report(at);
        await browser("wait", "--fn", `${fold}?.textContent.includes("45 waiting")`);
        const after = await box();
        check(
          after.top === held.top && after.height === held.height,
          `reports moved the reader from ${held.top} to ${after.top}`,
        );

        // The list opens under a cap and scrolls; a row opens to its whole text and only then can be deleted.
        await browser("click", ".queue .fold");
        await browser("wait", ".queue .others li");
        const listed = await box();
        const scrolls = await page(
          `(({ scrollHeight, clientHeight }) => scrollHeight > clientHeight + 100)(document.querySelector(".queue .others"))`,
        );
        check(
          listed.height > listed.shown / 5 && listed.page <= 0 && scrolls === true,
          `the open list left the conversation ${listed.height} px, scrolling: ${String(scrolls)}`,
        );
        check(
          (await page(
            `document.querySelector(".queue .others [aria-label='delete it']") === null`,
          )) === true,
          "a report can be deleted before it is read",
        );
        await tap(`document.querySelectorAll(".queue .others li .text")[2]`);
        await browser(
          "wait",
          "--fn",
          `document.querySelector(".queue .others .body")?.textContent.includes("Its line 2 has the details")`,
        );
        await capture("backlog-open", home, origin);
        await tap(`document.querySelector(".queue .others [aria-label='delete it']")`);
        await browser("wait", "--fn", `${fold}?.textContent.includes("44 waiting")`);

        // The person's message is a whole row of its own, the list open or not, and the next turn once this one ends.
        await browser("fill", "textarea", "me first");
        await browser("press", "Enter");
        await browser("wait", ".queue .own li .text");
        const own = number(await page(`document.querySelector(".queue .own").clientHeight`)) ?? 0;
        check(own >= 32, `the open list squeezed the person's message to ${own} px`);
        await browser("click", ".queue .fold");
        check(
          (await page(`${fold}.textContent.includes("after yours")`)) === true,
          "the waiting line doesn't say the person's message goes first",
        );
        await browser("click", "[aria-label=stop]");
        await browser("wait", "--fn", `document.querySelector("textarea").value === "me first"`);
        await browser("focus", "textarea");
        await browser("press", "Enter");
        await browser("wait", "--fn", `!document.querySelector(".queue")`);
        const order = await page(
          `(() => { const all = [...document.querySelectorAll(".transcript .user, .transcript .card.report")].map((each) => each.textContent); return { me: all.findIndex((each) => each.includes("me first")), last: all.findIndex((each) => each.includes("Backlog report 44")), kept: all.filter((each) => each.includes("Backlog report")).length }; })()`,
        );
        check(
          isData(order) &&
            order.kept === 44 &&
            (number(order.me) ?? -1) >= 0 &&
            (number(order.me) ?? 0) < (number(order.last) ?? 0),
          `the person's message came after the backlog, or a report was lost: ${JSON.stringify(order)}`,
        );
        await browser("open", back);
        await readyEditor();
        await attached.client.archiveRoot(id, true);
        return `45 reports left ${folded.height} of ${folded.shown} px to the conversation, held the reader's place, and a message went ahead of them`;
      } finally {
        await attached.close();
      }
    },
  );

  await journey("compact: /compact ends with a line saying the context was compacted", async () => {
    for (const message of ["before compacting", "and once more"]) {
      await browser("fill", "textarea", message);
      await browser("press", "Enter");
      await browser(
        "wait",
        "--fn",
        `[...document.querySelectorAll(".assistant:not(.live)")].some((item) => item.textContent.includes(${JSON.stringify(message)}))`,
      );
    }
    await browser("fill", "textarea", "/compact");
    await browser("press", "Enter");
    await browser(
      "wait",
      "--fn",
      `document.querySelector(".transcript")?.textContent.includes("context compacted")`,
    );
    check(
      (await page(
        `[...document.querySelectorAll(".transcript > *")].at(-1)?.textContent.includes("context compacted")`,
      )) === true,
      "the compaction line isn't the transcript's last",
    );
    await capture("compact", home, origin);
    // What the compaction dropped stays on the page, above the mark; a reload loads it back from the top.
    const before = (text: string) =>
      page(`(() => {
        const mark = [...document.querySelectorAll(".transcript .context")].at(-1);
        const said = [...document.querySelectorAll(".transcript .user")].find((item) => item.textContent.includes(${JSON.stringify(text)}));
        return !!mark && !!said && !!(said.compareDocumentPosition(mark) & Node.DOCUMENT_POSITION_FOLLOWING);
      })()`);
    check((await before("before compacting")) === true, "the page lost what was compacted");
    await browser("reload");
    await browser("wait", ".transcript .context");
    await browser("focus", ".transcript");
    // Each time the reader reaches the top, one more page loads above them.
    for (let pages = 0; pages < 10; pages++) {
      await browser("press", "Home");
      await browser(
        "wait",
        "--fn",
        `!document.querySelector(".transcript .earlier") || document.querySelector(".transcript").scrollTop > 0`,
      );
      if ((await page(`!document.querySelector(".transcript .earlier")`)) === true) break;
    }
    await browser("wait", "--fn", `!document.querySelector(".transcript .earlier")`);
    check(
      (await before("before compacting")) === true,
      "scrolling up didn't load what was compacted",
    );
    await page(`[...document.querySelectorAll(".transcript .context .rule")].at(-1).click()`);
    await browser("wait", ".transcript .context .summary");
    await capture("compact-history", home, origin);
    // A message after it leaves the mark where it was.
    await browser("fill", "textarea", "after compacting");
    await browser("press", "Enter");
    await browser(
      "wait",
      "--fn",
      `[...document.querySelectorAll(".assistant:not(.live)")].some((item) => item.textContent.includes("after compacting"))`,
    );
    check((await before("before compacting")) === true, "the mark went once a message followed");
    return "the root's compaction showed as its last line; after a reload, scrolling up loaded what it dropped above its mark, which stayed through the next message and opens its summary";
  });

  await journey(
    "worker: a delegated worker is counted in the top bar, its report a card, its view from the workers menu",
    async () => {
      await browser("fill", "textarea", "work reader check the docs");
      await browser("press", "Enter");
      const card = `[...document.querySelectorAll(".card.report")].find((item) => item.querySelector("header b")?.textContent === "reader")`;
      await browser("wait", "--fn", `!!(${card}) && !document.querySelector(".live")`);
      check(
        (await page(`${card}.textContent.includes("Faux worker result")`)) === true,
        "the report card doesn't carry the worker's result",
      );
      check(
        (await page(`!!${card}.querySelector("header .stamp .prefix")`)) === true,
        "the report card has no short id",
      );
      // The top bar counts it; a tap on the bar opens the workers menu, whose row shows it.
      const crew = `document.querySelector(".agents .crew")`;
      check(
        (await page(`${crew}?.querySelector(".counts")?.textContent`)) === "○1",
        "the top bar doesn't count the idle worker",
      );
      await capture("worker-report", home, origin);
      const row = (name: string) =>
        `[...document.querySelectorAll(".workersMenu [role=option]")].find((item) => item.querySelector(".name")?.textContent === ${JSON.stringify(name)})`;
      await page(`${crew}.click()`);
      await browser("wait", "--fn", `!!(${row("reader")})`);
      check(
        (await page(`${crew}.getAttribute("aria-expanded")`)) === "true",
        "the top bar doesn't show the workers menu open",
      );
      // Its state, idle time and context.
      const cells = text(await page(`(${row("reader")}).textContent`));
      check(
        /^○reader\d+%\d+[smhd]$/.test(cells),
        `the worker's row lacks state, context or idle time: ${cells}`,
      );
      await capture("agents", home, origin);
      const opened = performance.now();
      // The first tap selects, a second takes it.
      await page(`(${row("reader")}).click()`);
      await page(`(${row("reader")}).click()`);
      await browser(
        "wait",
        "--fn",
        `${crew}.querySelector(".here").textContent.includes("reader") && document.querySelector(".transcript")?.textContent.includes("check the docs")`,
      );
      report.metrics["worker.viewMs"] = ms(opened);
      await capture("worker-view", home, origin);
      // /agents opens the same menu on the root; Enter takes it.
      await browser("fill", "textarea", "/agents");
      await browser("press", "Enter");
      await browser("wait", "--fn", `!!(${row("root")})`);
      check(
        (await page(`(${row("root")}).getAttribute("aria-selected")`)) === "true",
        "the workers menu doesn't open on the root",
      );
      await browser("press", "Enter");
      await browser(
        "wait",
        "--fn",
        `${crew}.querySelector(".here").textContent.includes("root") && !!(${card})`,
      );
      // ⏏ closes the selected idle worker: its row and the bar's count go; the root's own row has no ⏏.
      await page(`${crew}.click()`);
      await browser("wait", "--fn", `!!(${row("reader")})`);
      await menuLayout("workers", true, ["stop", "close"]);
      await segments([
        ["working", 0, true],
        ["idle", 2, true],
      ]);
      check(
        (await page(`document.querySelector('${lineButton("stop")}').disabled`)) === true,
        "idle front can be stopped",
      );
      check(
        (await page(
          `document.querySelector('${menuRows("workers")}[aria-current=true]').textContent.includes('root')`,
        )) === true,
        "front row isn't current",
      );
      const orders = ["recent", "name", "context"];
      for (const order of orders) {
        await sortMenu(order, orders);
        check(
          (await page(
            `document.querySelector('${menuRows("workers")}').textContent.includes("root")`,
          )) === true,
          "front isn't first under " + order,
        );
      }
      await segment("idle");
      check(
        (await rowTexts("workers")).every((row) => row.includes("root")),
        "idle workers survived their status filter",
      );
      await segment("idle");
      const close = `document.querySelector('${lineButton("close")}')`;
      check((await page(`${close}.disabled`)) === true, "⏏ would close the root");
      await page(`(${row("reader")}).click()`);
      await page(`${close}.click()`);
      await browser(
        "wait",
        "--fn",
        `!(${row("reader")}) && !${crew}.querySelector(".counts")?.textContent`,
      );
      await page(`document.querySelector("button[aria-label=back]").click()`);
      await browser("wait", "--fn", `!document.querySelector(".workersMenu")`);
      return "reader counted in the top bar, its report folded into a card with its id, its row in the workers menu idle with its context, its own view and back, then closed by ⏏";
    },
  );

  await journey(
    "login: /login lists the providers and Esc cancels without signing in",
    async () => {
      await browser("fill", "textarea", "/login");
      await browser("press", "Enter");
      if ((await page(`!!document.querySelector(".pick li")`)) !== true)
        await browser("press", "Enter");
      await browser("wait", ".pick li");
      await pickLayout("provider");
      const providers = Number(await page(`document.querySelectorAll(".pick li").length`));
      check(providers > 1, `only ${providers} provider to pick`);
      await capture("login", home, origin);
      await browser("press", "Escape");
      await browser(
        "wait",
        "--fn",
        `!document.querySelector(".pick") && !document.querySelector(".login") && document.querySelector("textarea")`,
      );
      return `${providers} providers offered; Esc left with no sign-in started`;
    },
  );

  await journey(
    "login: /mcp login shows the sign-in page and a paste box; signing in in another tab closes both",
    async () => {
      await browser("fill", "textarea", "/mcp login check");
      await browser("press", "Enter");
      await browser(
        "wait",
        "--fn",
        `!!document.querySelector(".login a") && !!document.querySelector("form.ask input")`,
      );
      await capture("mcp-login", home, origin);
      // The core's paste box holds the editor's place: a menu the person opens (the roots) gives way to it.
      await browser("click", "button.roots");
      await browser("wait", "300");
      check(
        (await page(`!document.querySelector(".rootsMenu")`)) === true &&
          text(await page(`document.querySelector("form.ask label").textContent`)).startsWith(
            "Or paste",
          ),
        "the roots menu replaced the sign-in's paste box",
      );
      // Signing in in a new tab, as a phone does: the redirect lands on this server's own callback page, which hands
      // it to the waiting tab. The sign-in reloads the core's facets, so the next journey's dropped connection resumes
      // its login across a reload.
      const signIn = text(await page(`document.querySelector(".login a").href`));
      check(
        new URL(signIn).searchParams.get("redirect_uri") ===
          `${text(await page("location.origin"))}/mcp/callback`,
        `the sign-in redirects elsewhere: ${signIn}`,
      );
      const app = list((await browser("tab", "list")).tabs).find(
        (tab) => isData(tab) && tab.active === true,
      );
      await browser("tab", "new", signIn);
      await browser("wait", "--fn", `location.pathname === "/mcp/callback"`);
      await browser("tab", "close");
      await browser("tab", isData(app) ? text(app.tabId) : "t1");
      await browser(
        "wait",
        "--fn",
        `!document.querySelector(".login") && !document.querySelector("form.ask")`,
      );
      const notices = text(await page(`document.querySelector(".transcript").textContent`));
      check(/mcp · .*check/.test(notices), `no sign-in notice: ${notices.slice(-200)}`);
      return "the bar and the paste box showed together, a rename gave way to them; signing in on another tab closed both";
    },
  );

  await journey(
    "login: an API key typed in the masked box signs in and is saved, through a dropped connection",
    async () => {
      await browser("fill", "textarea", "/login");
      await browser("press", "Enter");
      if ((await page(`!!document.querySelector(".pick li")`)) !== true)
        await browser("press", "Enter");
      await browser("wait", ".pick li");
      const at = Number(
        await page(
          `[...document.querySelectorAll(".pick li")].findIndex((item) => item.textContent.includes("OpenCode Go")) + 1`,
        ),
      );
      check(at > 0, "OpenCode Go isn't offered");
      await browser("click", `.pick li:nth-child(${at}) .enter`);
      await browser("wait", "form.ask input[type=password]");
      await capture("login-key", home, origin);
      const key = `sk-web-check-${randomBytes(12).toString("hex")}`;
      await browser("type", "form.ask input", key);
      await capture("login-key-typed", home, origin);
      // A phone drops the page's socket when it leaves to fetch the key; the login waits for it to come back.
      await page(
        `(() => { const send = WebSocket.prototype.send; WebSocket.prototype.send = function (data) { window.dropMe = this; return send.call(this, data); }; return true; })()`,
      );
      await browser("wait", "--fn", "!!window.dropMe");
      const reconnects = async () => (await logRecords(home, "web", "reconnected")).length;
      const before = await reconnects();
      await page(`window.dropMe.close()`);
      for (let waited = 0; (await reconnects()) === before; waited += 100) {
        check(waited < 15_000, "the page didn't reconnect");
        await browser("wait", "100");
      }
      check(
        (await page(`!!document.querySelector("form.ask input[type=password]")`)) === true,
        "the key prompt closed with the connection",
      );
      await browser("focus", "form.ask input");
      await browser("press", "Enter");
      await browser(
        "wait",
        "--fn",
        `!document.querySelector("form.ask") && !document.querySelector(".login")`,
      );
      // The notice follows the login's end over the socket, a moment after the prompt closes.
      await browser(
        "wait",
        "--fn",
        `document.querySelector(".transcript").textContent.includes("logged in · opencode-go")`,
      );
      const saved: unknown = JSON.parse(await readFile(join(home, "auth.json"), "utf8"));
      const entry = isData(saved) ? saved["opencode-go"] : undefined;
      check(isData(entry) && entry.key === key, "auth.json doesn't hold the typed key");
      return "the connection dropped under the prompt; OpenCode Go took the key after it and auth.json holds it";
    },
  );

  await journey(
    "inbox: an ask is boxed, filters by kind and goal with its briefer, a tapped id starts a reply, and #id links to it",
    async () => {
      const replies = `document.querySelectorAll(".assistant:not(.live)").length`;
      const send = async (text: string) => {
        const before = Number(await page(replies));
        await browser("fill", "textarea", text);
        await browser("press", "Enter");
        await browser("wait", "--fn", `${replies} > ${before} && !document.querySelector(".live")`);
      };
      await send("goal");
      await send("ship the smoke check now");
      // The newest stamp is the reply's, below the message it answers.
      const id = text(
        await page(`[...document.querySelectorAll(".meta .stamp[id]")].at(-1)?.id.slice(2)`),
      );
      check(/^[k-z]{4,8}$/.test(id), `no message id: ${id}`);
      await send(`label ${id} ask smoke`);
      await browser("wait", "--fn", `!!document.querySelector(".askCard .reply")`);
      check(
        (await page(`document.querySelector(".filters .yellow")?.getAttribute("aria-label")`)) ===
          "asks: 1 open",
        "the filter bar doesn't count the open ask",
      );
      await capture("inbox-ask", home, origin);
      await browser("click", ".filters button:nth-child(2)");
      check(
        (await page(`document.querySelectorAll(".transcript .user").length`)) === 0 &&
          (await page(`document.querySelectorAll(".transcript .assistant").length`)) === 1,
        "the asks filter shows more than the ask",
      );
      // A filtered message's id is a tap away from a reply, as in every filter.
      await page(`document.activeElement?.blur()`);
      await browser("click", ".askCard .stamp .code");
      check(
        (await page(`document.querySelector("textarea").value`)) === `/reply ${id} `,
        "tapping the id didn't draft /reply with it",
      );
      check(
        (await page(
          `(() => { const area = document.querySelector("textarea"); return document.activeElement === area && area.selectionStart === area.value.length; })()`,
        )) === true,
        "tapping the id didn't put the caret in the editor after the draft",
      );
      await browser("fill", "textarea", "");
      // A kind with nothing in it says so, and never shows the front's live status.
      await browser("click", ".filters button:nth-child(3)");
      check(
        (await page(
          `document.querySelector(".transcript .status")?.textContent.includes("nothing here yet")`,
        )) === true,
        "an empty filter doesn't say it is empty",
      );
      await browser("click", ".filters button:nth-child(3)");
      await browser("click", ".filters .goal");
      await browser("wait", "--fn", `!!document.querySelector('${menuList("goals")}')`);
      await selectRow("goals", "Smoke goal");
      await browser("press", "Enter");
      await browser("wait", 'section.brief[aria-label="goal: Smoke goal"]');
      check(
        (await page(`document.querySelector(".brief").textContent.includes("Smoke goal")`)) ===
          true,
        "the goal briefer is missing",
      );
      await capture("inbox-goal", home, origin);
      await browser("click", ".filters button:first-child");
      await browser("click", ".askCard .reply");
      check(
        (await page(`document.querySelector("textarea").value`)) === `/reply ${id} `,
        "reply didn't draft /reply with the id",
      );
      await browser("fill", "textarea", `/reply ${id} yes, ship it`);
      await browser("press", "Enter");
      await browser("wait", "--fn", `!!document.querySelector(".askCard.answered")`);
      check(
        (await page(
          `document.getElementById('m-${id}').parentElement.querySelector('[aria-label=ask]')?.title`,
        )) === "replied",
        "answered ask lacks replied title",
      );
      check(
        (await page(
          `!document.getElementById('m-${id}').parentElement.querySelector('button[aria-label=reply]')`,
        )) === true,
        "answered ask still has reply action",
      );
      await send(`see #${id}`);
      await browser("wait", "--fn", `!!document.querySelector(".assistant a.ref")`);
      await browser("click", ".assistant a.ref");
      await capture("inbox-replied", home, origin);
      return `ask ${id} boxed, filtered, replied to by its id and linked`;
    },
  );

  await journey(
    "replies: ⇄ keeps the front's replies under the messages they answer, not its updates",
    async () => {
      const replies = `document.querySelectorAll(".assistant:not(.live)").length`;
      const send = async (text: string) => {
        const before = Number(await page(replies));
        await browser("fill", "textarea", text);
        await browser("press", "Enter");
        await browser("wait", "--fn", `${replies} > ${before} && !document.querySelector(".live")`);
      };
      const newest = async () =>
        text(await page(`[...document.querySelectorAll(".meta .stamp[id]")].at(-1)?.id.slice(2)`));
      await send("which port does it use");
      const answer = await newest();
      await send(`label ${answer} reply`);
      await send("keep going on the check");
      const progress = await newest();
      await send(`label ${progress} update`);
      await browser("click", ".filters [aria-label=replies]");
      await browser("wait", "--fn", `!document.getElementById('m-${progress}')`);
      check(
        (await page(
          `document.querySelector(".filters [aria-label=replies]").getAttribute("aria-pressed")`,
        )) === "true",
        "the replies filter isn't shown as on",
      );
      check(
        (await page(`!!document.getElementById('m-${answer}')`)) === true,
        "the replies filter hides the front's reply",
      );
      check(
        (await page(
          `[...document.querySelectorAll(".transcript .user")].some((node) => node.textContent.includes("which port does it use"))`,
        )) === true,
        "the replies filter hides the question the reply answers",
      );
      check(
        (await page(
          `[...document.querySelectorAll(".transcript .user")].some((node) => node.textContent.includes("keep going on the check"))`,
        )) === false,
        "the replies filter shows a message the front answered with an update",
      );
      await capture("inbox-replies", home, origin);
      await browser("click", ".filters [aria-label=all]");
      await browser("wait", `#m-${progress}`);
      return `reply ${answer} under its question, update ${progress} left out`;
    },
  );

  await journey(
    "labels: glyphs, goal ids and reply controls; a goal thread has counted, folding details",
    async () => {
      const ids: string[] = [];
      try {
        await menuSend("work menu-idle inspect the labels");
        await menuCommand("/agents", "workers");
        await selectRow("workers", "menu-idle");
        await browser("press", "Enter");
        await pickCommand("/model");
        await pickLayout("model", "save as worker default");
        await browser("click", lineButton("choose"));
        await browser("wait", "--fn", `!document.querySelector('ul[role=listbox]')`);
        await pickCommand("/thinking");
        await pickLayout("thinking", "save as worker default");
        await leaveMenu();
        await frontView();
        await menuTool("start_worker", {
          name: "menu-busy",
          model: "faux/front",
          task: "stream " + "z ".repeat(4000),
        });
        await menuCommand("/agents", "workers");
        await menuLayout("workers", true, ["stop", "close"]);
        await selectRow("workers", "menu-busy");
        check(
          (await page(`document.querySelector('${lineButton("stop")}').disabled`)) === false,
          "busy worker can't be stopped",
        );
        check(
          (await page(`document.querySelector('${lineButton("close")}').disabled`)) === true,
          "busy worker can be closed",
        );
        await segment("working");
        check(
          (await page(`!(${namedRow("workers", "menu-busy")})`)) === true,
          "working filter didn't hide busy worker",
        );
        await segment("working");
        await sortMenu("name", ["recent", "name", "context"]);
        await leaveMenu();
        await browser("reload");
        await readyEditor();
        await menuCommand("/agents", "workers");
        check(
          (await page(`!!document.querySelector('${viewBar} [aria-label="sort: name"]')`)) === true,
          "workers sort wasn't kept over reload",
        );
        await leaveMenu();
        await menuTool("update_goal", {
          id: "menu-thread",
          title: "Menu thread",
          kind: "endeavor",
          workstream: "read the labels",
          next: "answer the question",
          vault: "projects/menu-thread",
          workers: ["menu-busy", "menu-idle"],
        });
        for (const [kind, message] of [
          ["ask", "thread question"],
          ["milestone", "thread delivered"],
          ["update", "thread progress"],
          ["reply", "thread plain reply"],
        ]) {
          await menuSend(message ?? "");
          const id = text(
            await page(`[...document.querySelectorAll('[id^="m-"]')].at(-1)?.id.slice(2)`),
          );
          ids.push(id);
          await menuTool("inbox", { id, kind, goal: "menu-thread" });
        }
        // A stamp is the public link target for a message, independent of the transcript's wrapper markup.
        const stamp = (id: string | undefined) =>
          `document.getElementById(${JSON.stringify("m-" + id)})`;
        const meta = (id: string | undefined) => `${stamp(id)}.parentElement`;
        for (const [at, word, glyph] of [
          [0, "ask", "?"],
          [1, "done", "✓"],
          [2, "update", "…"],
        ] as const) {
          check(
            (await page(
              `${meta(ids[at])}.querySelector('[aria-label="${word}"]')?.textContent.trim()`,
            )) === glyph,
            `${word} isn't its named glyph`,
          );
          check(
            (await page(
              `${meta(ids[at])}.querySelector('.label')?.textContent.includes('menu-thread')`,
            )) === true,
            "unfiltered stamp lacks goal id",
          );
        }
        check(
          (await page(
            `${meta(ids[3])}.querySelector('[aria-label=ask], [aria-label=done], [aria-label=update]') === null`,
          )) === true,
          "plain reply got a kind glyph",
        );
        check(
          (await page(
            `${meta(ids[0])}.querySelector('button[aria-label=reply]')?.textContent.trim()`,
          )) === "↩",
          "open ask lacks icon reply",
        );
        // Yellow ask, green done, muted update: meanings must not be color-identical.
        const colors = list(
          await page(
            `[${meta(ids[0])}.querySelector('[aria-label=ask]'), ${meta(ids[1])}.querySelector('[aria-label=done]'), ${meta(ids[2])}.querySelector('[aria-label=update]')].map((item) => getComputedStyle(item).color)`,
          ),
        ).map(text);
        check(new Set(colors).size === 3, "ask, done and update share a color");
        check(
          (await page(
            `(() => { const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d'); const rgb = (color) => { ctx.clearRect(0,0,1,1); ctx.fillStyle = color; ctx.fillRect(0,0,1,1); return ctx.getImageData(0,0,1,1).data; }; const [ask, done] = ${JSON.stringify(colors)}.map(rgb); return ask[0] > ask[2] + 30 && ask[1] > ask[2] + 30 && done[1] > done[0] + 10 && done[1] > done[2] + 10; })()`,
          )) === true,
          "ask isn't yellow or done isn't green",
        );
        await tap(`${meta(ids[0])}.querySelector('button[aria-label=reply]')`);
        check(
          (await page(`document.querySelector('textarea').value`)) === `/reply ${ids[0]} `,
          "reply icon didn't address the ask",
        );
        await browser("fill", "textarea", "");
        await menuCommand("/goals", "goals");
        await selectRow("goals", "Menu thread");
        const toggle = `document.querySelector('${viewBar} [aria-label=details]')`;
        if ((await page(`${toggle}.getAttribute('aria-pressed')`)) === "false") await tap(toggle);
        check(
          (await page(
            `(() => { const details = document.querySelector('${menuList("goals")} li.open').textContent.replace(/\\s/g, ''); return details.includes('⚒') && details.includes('●menu-busy') && details.includes('○menu-idle'); })()`,
          )) === true,
          "goal details omit busy/idle workers",
        );
        await browser("press", "Enter");
        const brief = `document.querySelector('section.brief[aria-label="goal: Menu thread"]')`;
        await browser("wait", 'section.brief[aria-label="goal: Menu thread"]');
        check(
          (await page(`${brief}.parentElement.firstElementChild === ${brief}`)) === true,
          "goal thread card isn't first",
        );
        const header = `${brief}.querySelector('button[aria-expanded]')`;
        check(
          (await page(
            `${brief}.textContent.replace(/\\s/g, '').includes('⚒') && ${brief}.textContent.replace(/\\s/g, '').includes('●menu-busy') && ${brief}.textContent.replace(/\\s/g, '').includes('○menu-idle')`,
          )) === true,
          "thread omits workers and busy/idle glyphs",
        );
        check(
          (await page(`${header}.getAttribute('aria-expanded')`)) === "false",
          "goal thread starts unfolded",
        );
        check(
          (await page(
            `${header}.textContent.includes('●') && ${header}.textContent.includes('Menu thread') && ${header}.textContent.includes('▸') && /\\d+[smhd]/.test(${header}.textContent)`,
          )) === true,
          "thread header lacks status, title, age or fold glyph",
        );
        check(
          (await page(
            `${brief}.textContent.includes('?1') && ${brief}.textContent.includes('✓1') && ${brief}.textContent.includes('…1')`,
          )) === true,
          "thread counts don't match labeled messages",
        );
        check(
          (await page(
            `[...document.querySelectorAll('.label')].filter((item) => item.getClientRects().length).every((item) => !item.textContent.includes('menu-thread'))`,
          )) === true,
          "goal id repeats while filtered to it",
        );
        check(
          (await page(`!${brief}.textContent.includes('read the labels')`)) === true,
          "folded thread exposes details",
        );
        await tap(header);
        check(
          (await page(
            `${header}.getAttribute('aria-expanded') === 'true' && ${header}.textContent.includes('▾') && ${brief}.textContent.includes('↻') && ${brief}.textContent.includes('read the labels') && ${brief}.textContent.includes('→') && ${brief}.textContent.includes('answer the question') && ${brief}.textContent.includes('▤') && ${brief}.textContent.includes('projects/menu-thread')`,
          )) === true,
          "expanded thread omits its details",
        );
        await capture("goal-thread", home, origin);
        await tap(header);
        check(
          (await page(
            `${header}.getAttribute('aria-expanded') === 'false' && !${brief}.textContent.includes('read the labels')`,
          )) === true,
          "thread didn't fold again",
        );
        await menuTool("inbox", { id: ids[0], state: "closed" });
        check(
          (await page(`${meta(ids[0])}.querySelector('[aria-label=ask]')?.title`)) === "closed",
          "closed ask lacks title",
        );
        check(
          (await page(
            `getComputedStyle(${meta(ids[0])}.querySelector('[aria-label=ask]')).color === getComputedStyle(${meta(ids[2])}.querySelector('[aria-label=update]')).color`,
          )) === true,
          "closed ask glyph isn't muted",
        );
        check(
          (await page(`!${meta(ids[0])}.querySelector('button[aria-label=reply]')`)) === true,
          "closed ask still offers reply",
        );
        check(
          (await page(`${brief}.textContent.includes('?0')`)) === false,
          "zero open asks isn't omitted",
        );
        await menuCommand("/agents", "workers");
        await selectRow("workers", "menu-busy");
        await browser("click", lineButton("stop"));
        await browser(
          "wait",
          "--fn",
          `document.querySelector('${lineButton("stop")}').disabled && !document.querySelector('${lineButton("close")}').disabled`,
        );
        await browser("click", lineButton("close"));
        await browser("wait", "--fn", `!(${namedRow("workers", "menu-busy")})`);
        await leaveMenu();
      } finally {
        await frontView();
        await tap(
          `[...document.querySelectorAll('button')].find((button) => button.getAttribute('aria-label') === 'all' || ['∗', '*'].includes(button.textContent.trim()))`,
        );
        if (ids[0] !== undefined) await menuTool("inbox", { id: ids[0], state: "closed" });
        await menuTool("stop_worker", { name: "menu-busy" });
        await menuTool("close_workers", { names: ["menu-busy", "menu-idle"] });
        await menuTool("update_goal", { id: "menu-thread", status: "done" });
      }
      return "named kind glyphs, omitted plain reply, goal id only outside its stream, reply tap; first folding thread card and exact goal counts";
    },
  );

  await journey(
    "history: an ask from before a compaction, far up the history, shows under the asks filter",
    async () => {
      const replies = `document.querySelectorAll(".assistant:not(.live)").length`;
      const send = async (text: string) => {
        const before = Number(await page(replies));
        await browser("fill", "textarea", text);
        await browser("press", "Enter");
        await browser(
          "wait",
          "--fn",
          `${replies} > ${before} && !document.querySelector(".live, .transcript .status")`,
        );
      };
      await send("may the budget grow");
      const id = text(
        await page(`[...document.querySelectorAll(".meta .stamp[id]")].at(-1)?.id.slice(2)`),
      );
      await send(`label ${id} ask`);
      await browser("wait", `.askCard #m-${id}`);
      // Rounds of tool calls stand between the ask and the compaction, taller than what the top loads by itself.
      const finished = `[...document.querySelectorAll(".assistant:not(.live)")].filter((item) => item.textContent.includes("Faux tool finished")).length`;
      const before = Number(await page(finished));
      for (let round = 1; round <= 4; round++) {
        await browser("fill", "textarea", "tools 40");
        await browser("press", "Enter");
        await browser(
          "wait",
          "--fn",
          `${finished} >= ${before + round} && !document.querySelector(".transcript .status")`,
        );
      }
      await browser("fill", "textarea", "/compact");
      await browser("press", "Enter");
      await browser(
        "wait",
        "--fn",
        `document.querySelector(".transcript")?.textContent.includes("context compacted")`,
      );
      await browser("reload");
      await browser("wait", ".transcript .context");
      check(
        (await page(`!document.getElementById("m-${id}")`)) === true,
        "the ask was on the page before the reader went for it",
      );
      await browser("click", ".filters button:nth-child(2)");
      await browser("wait", `.askCard #m-${id}`);
      await capture("history-ask", home, origin);
      await browser("click", ".filters button:first-child");
      await browser("fill", "textarea", `/reply ${id} yes`);
      await browser("press", "Enter");
      await browser("wait", "--fn", `!!document.querySelector(".askCard.answered")`);

      return `after a reload past a compaction, the asks filter loaded ask ${id} back from history`;
    },
  );

  await journey(
    "long history: a reload shows only the newest entries, and scrolling back loads the rest above the reader's line",
    async () => {
      const rows = `document.querySelectorAll(".transcript .tool").length`;
      await browser("reload");
      await browser("wait", ".transcript .earlier");
      const opened = Number(await page(rows));
      // The journeys before this one ran more tool calls than a window of the conversation holds.
      check(opened > 0 && opened <= 100, `the page opened with ${opened} tool rows`);
      await readBack();
      for (let pages = 0; pages < 3; pages++) await loadAtTop("tool");
      const shown = Number(await page(rows));
      check(shown > opened, `scrolling back loaded no tool rows past the ${opened} there`);
      await capture("long-history", home, origin);
      await browser("press", "End");
      return `a reload opened on ${opened} tool rows; scrolling back loaded ${shown}, the reader's line staying put`;
    },
  );

  await journey(
    "history: a notice among what isn't loaded goes to its place as that loads, the reader's line staying put",
    async () => {
      await menuSend("work history-notice look into it");
      const spoke = `document.querySelector(".transcript")?.textContent`;
      await elsewhere(home, async (_say, root) => {
        const view = await root.viewState("history-notice");
        const tell = async (from: number, to: number) => {
          for (let at = from; at < to; at++) {
            await root.messageWorker("history-notice", `errand ${at}.`, `errand-${at}`, "followUp");
            const deadline = Date.now() + 20_000;
            while (
              !JSON.stringify(view.value.entries.slice(-6)).includes(`errand ${at}.`) ||
              view.value.docs["pi.live"]?.run !== undefined
            ) {
              if (Date.now() > deadline) throw new Error(`errand ${at} never finished`);
              await new Promise((next) => setTimeout(next, 20));
            }
          }
        };
        await tell(0, 10);
        await browser("fill", "textarea", "/nosuchcommand");
        await browser("press", "Enter");
        await browser("wait", "--fn", `${spoke}.includes("Unknown command")`);
        // More than a window of the worker's conversation, which the page hasn't opened yet.
        await tell(10, 40);
        view.dispose();
      });
      await browser("fill", "textarea", "/agents history-notice");
      await browser("press", "Enter");
      await browser("wait", "--fn", `${spoke}?.includes("errand 39.")`);
      const errands = `[...document.querySelectorAll(".transcript > *")].flatMap((item) => /errand \\d+\\.|Unknown command/.exec(item.textContent)?.[0] ?? [])`;
      const opened = list(await page(errands)).map(text);
      check(
        opened[0] === "Unknown command" && !opened.includes("errand 10."),
        `the worker opened on ${opened.slice(0, 3).join()}`,
      );
      // At the very top the notice is the reader's first line, over messages that stay where they are.
      await readBack();
      await loadAtTop("errand");
      for (let at = 0; at < 10 && !list(await page(errands)).includes("errand 0."); at++) {
        await browser("press", "Home");
        await browser("wait", "300");
      }
      const all = list(await page(errands)).map(text);
      const at = all.indexOf("Unknown command");
      check(
        all[at - 1] === "errand 9." && all[at + 1] === "errand 10.",
        `the notice is between ${all[at - 1]} and ${all[at + 1]}`,
      );
      await frontView();
      return "a notice posted before what the page had loaded went between the messages it was posted between, and the reader's line didn't move";
    },
  );

  await journey(
    "history: under the replies filter a root's first reply shows its question, however long the work between them",
    async () => {
      const root = `new URLSearchParams(location.search).get("root")`;
      const first = text(await page(root));
      await menuCommand("/roots", "roots");
      await browser("click", lineButton("new root"));
      await browser("wait", "--fn", `${root} !== ${JSON.stringify(first)}`);
      await readyEditor();
      await elsewhere(home, async (say) => {
        await say(`label ${await say("tools 120")} reply`);
        for (let round = 0; round < 2; round++) await say("tools 40");
      });
      await browser("reload");
      await readyEditor();
      const question = `[...document.querySelectorAll(".user")].some((item) => item.textContent.includes("tools 120"))`;
      check((await page(question)) === false, "the question was loaded before the filter was on");
      await browser("click", ".filters [aria-label=replies]");
      await browser("wait", "--fn", question);
      await browser("click", ".filters button:first-child");
      await browser("open", `${url}?root=${first}`);
      await readyEditor();
      return "120 tool calls stand between them; the filter loaded back to the question";
    },
  );

  await journey(
    "restart: /restart brings the page back connected on the same transcript",
    async () => {
      const replies = `document.querySelectorAll(".assistant:not(.live)").length`;
      const sent = Number(await page(replies));
      await browser("fill", "textarea", "before restart");
      await browser("press", "Enter");
      await browser("wait", "--fn", `${replies} > ${sent} && !document.querySelector(".live")`);
      const running = await coreStatus(home);
      const asked = performance.now();
      await browser("fill", "textarea", "/restart");
      await browser("press", "Enter");
      if ((await page(`document.querySelector("textarea").value`)) !== "")
        await browser("press", "Enter");
      // A restart quicker than a second never shows as a lost link: the server says the core is a new one.
      for (;;) {
        const { state, pid } = await coreStatus(home);
        if (state === "running" && pid !== running.pid) break;
        check(performance.now() - asked < 25_000, "/restart brought no new core");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await browser("wait", "--fn", `document.querySelector(".link")?.dataset.state === "live"`);
      report.metrics["restart.backMs"] = ms(asked);
      check(
        (await page(
          `document.querySelector(".transcript").textContent.includes("before restart")`,
        )) === true,
        "the transcript before the restart is gone",
      );
      const before = Number(await page(replies));
      await browser("fill", "textarea", "after restart");
      await browser("press", "Enter");
      await browser("wait", "--fn", `${replies} > ${before} && !document.querySelector(".live")`);
      await capture("restart", home, origin);
      return `back and answering in ${report.metrics["restart.backMs"]} ms`;
    },
  );

  await journey(
    "typing: keystrokes keep up on a long transcript, also while a reply streams",
    typing,
  );

  const errors = list((await browser("errors")).errors);
  const logged = list((await browser("console")).messages).filter(
    (item) => isData(item) && item.type === "error",
  );
  gate(
    "no page or console errors",
    errors.length + logged.length === 0,
    [...errors, ...logged]
      .map((item) => (isData(item) ? text(item.text).split("\n")[0] : ""))
      .join("; ") || "none",
  );
  const ready = await readyTimes(home);
  if (ready[0] !== undefined) report.metrics["page.readyColdMs"] = ready[0];
  if (ready[1] !== undefined) report.metrics["page.readyWarmMs"] = ready[1];

  // Last, since a server that goes away fills the console with failed connections.
  await journey(
    "missed: what was said while the page was away longer than a window of it comes in where it belongs",
    async () => {
      const live = `document.querySelector('.link[data-state="live"]') !== null`;
      await browser("wait", "--fn", live);
      await browser("fill", "textarea", "before going away");
      await browser("press", "Enter");
      await browser(
        "wait",
        "--fn",
        `[...document.querySelectorAll(".assistant:not(.live)")].some((item) => item.textContent.includes("before going away"))`,
      );
      // The page's dials go nowhere until it may come back; what it shows last marks where it left off.
      await page(`(() => {
        window.webCheckMark = 1;
        window.away = true;
        window.WebSocket = new Proxy(window.WebSocket, {
          construct: (target, [url, ...rest]) => new target(window.away ? "ws://127.0.0.1:9/" : url, ...rest),
        });
        window.kept = [...document.querySelectorAll(".transcript .assistant")].at(-1);
      })()`);
      await server.stop();
      await server.start();
      await elsewhere(home, async (say) => {
        for (let round = 0; round < 3; round++) await say("tools 40");
      });
      await page("window.away = false");
      await browser("wait", "--fn", live);
      // More than a window holds: the start of it is read from history once the reader is near, on a wide screen only
      // after scrolling up.
      const rows = `[...document.querySelectorAll(".transcript .tool")].filter((item) => window.kept.compareDocumentPosition(item) & Node.DOCUMENT_POSITION_FOLLOWING).length`;
      await browser("focus", ".transcript");
      await browser("press", "PageUp");
      await browser("wait", "--fn", `${rows} >= 120`);
      check(Number(await page(rows)) === 120, "a tool call shows twice");
      check(
        (await page(`document.querySelector('[aria-label="missed messages"]') === null`)) === true,
        "something still shows as missed",
      );
      check((await page("window.webCheckMark")) === 1, "the page reloaded");
      await capture("missed", home, origin);
      await browser("press", "End");
      return "120 tool calls ran while it was away; all came in after where it left off, in the same page";
    },
  );

  await journey(
    "missed, filtered: asks said in three drops show under the asks filter, the second drop cutting the first's loading short",
    async () => {
      const live = `document.querySelector('.link[data-state="live"]') !== null`;
      await browser("wait", "--fn", live);
      // Every socket from here on can be cut, and none opens while the page is away.
      await page(`(() => {
        window.webCheckMark = 2;
        window.sockets = [];
        window.away = false;
        window.WebSocket = new Proxy(window.WebSocket, {
          construct: (target, [url, ...rest]) => {
            const socket = new target(window.away ? "ws://127.0.0.1:9/" : url, ...rest);
            window.sockets.push(socket);
            return socket;
          },
        });
        window.cut = () => {
          window.away = true;
          for (const socket of window.sockets.splice(0)) socket.close();
        };
      })()`);
      await server.stop();
      await server.start();
      await browser("wait", "--fn", `window.sockets.length > 0 && ${live}`);
      // An ask is there already, so the oldest message the filter wants stays the same through both drops.
      await elsewhere(home, async (say) => {
        await say(`label ${await say("which way at first")} ask`);
      });
      await browser("wait", "--fn", `document.querySelector(".askCard") !== null`);
      await browser("click", ".filters button:nth-child(2)");
      const asks: string[] = [];
      // An ask, then more than a window of the conversation after it.
      const missAsk = () =>
        elsewhere(home, async (say) => {
          const id = await say(`which way after ${asks.length} drops`);
          await say(`label ${id} ask`);
          for (let round = 0; round < 3; round++) await say("tools 40");
          asks.push(id);
        });
      await page("window.cut()");
      await missAsk();
      // The moment the page is back it asks for what it missed; the link goes again before that can come.
      await page(`(() => {
        const send = WebSocket.prototype.send;
        window.cutShort = 0;
        WebSocket.prototype.send = function (data) {
          const sent = send.call(this, data);
          const words = typeof data === "string" ? data : new TextDecoder().decode(data);
          if (words.includes('EntryId"')) {
            WebSocket.prototype.send = send;
            window.cutShort++;
            window.cut();
          }
          return sent;
        };
        window.away = false;
      })()`);
      await browser("wait", "--fn", "window.cutShort === 1");
      check(
        (await page(`!document.getElementById("m-${asks[0]}")`)) === true,
        "the first ask came in before the link went again",
      );
      const shown = `[...document.querySelectorAll(".askCard .stamp[id]")].map((item) => item.id.slice(2))`;
      const back = async () => {
        await missAsk();
        await page("window.away = false");
        await browser("wait", "--fn", live);
        await browser(
          "wait",
          "--fn",
          `(() => { const ids = ${shown}; return ${JSON.stringify(asks)}.every((id) => ids.includes(id)); })()`,
        );
      };
      await back();
      // Once more, with everything before it loaded.
      await page("window.cut()");
      await back();
      const ids = list(await page(shown)).map(text);
      check(
        JSON.stringify(ids.slice(-3)) === JSON.stringify(asks) && new Set(ids).size === ids.length,
        `the asks filter shows ${ids.join()}, not ${asks.join()} last, each once`,
      );
      await capture("missed-asks", home, origin);
      await browser("click", ".filters button:first-child");
      const between = `(() => {
        const asks = ${JSON.stringify(asks)}.map((id) => document.getElementById("m-" + id));
        return asks.slice(1).map((to, at) => [...document.querySelectorAll(".transcript .tool")].filter((item) =>
          asks[at].compareDocumentPosition(item) & Node.DOCUMENT_POSITION_FOLLOWING &&
          to.compareDocumentPosition(item) & Node.DOCUMENT_POSITION_PRECEDING).length);
      })()`;
      check(
        (await page(`document.querySelector('[aria-label="missed messages"]') === null`)) === true,
        "something still shows as missed",
      );
      // The label is a call too.
      const tools = list(await page(between)).join();
      check(tools === "121,121", `${tools} tool calls between the asks, not 121 each`);
      check((await page("window.webCheckMark")) === 2, "the page reloaded");
      await browser("press", "End");
      return `asks ${asks.join(", ")}, each before 120 tool calls, show in the same page, nothing missing between them`;
    },
  );

  await journey(
    "link: the server goes away and comes back; the page redials in place, and after it gave up reloads once",
    async () => {
      const dot = (state: string) =>
        `document.querySelector('.link[data-state="${state}"]') !== null`;
      const mark = () => page("window.webCheckMark");
      // Past agent-browser's own 25 s wait: the redial window alone is 30 s.
      const until = async (expression: string, ms: number) => {
        const deadline = performance.now() + ms;
        while ((await page(expression).catch(() => false)) !== true) {
          if (performance.now() > deadline)
            throw new Error(`not within ${ms / 1000} s: ${expression}`);
          await new Promise((done) => setTimeout(done, 1000));
        }
      };
      await page("window.webCheckMark = 1");
      // A short outage: the page redials and carries on, the same page.
      await server.stop();
      await browser("wait", "--fn", `${dot("lost")} || ${dot("gone")}`);
      await new Promise((done) => setTimeout(done, 5000));
      await server.start();
      await browser("wait", "--fn", dot("live"));
      check((await mark()) === 1, "the page reloaded for a short outage");
      await browser("fill", "textarea", "after the outage");
      await browser("press", "Enter");
      await browser(
        "wait",
        "--fn",
        `[...document.querySelectorAll(".assistant:not(.live)")].some((item) => item.textContent.includes("after the outage"))`,
      );
      // A long one: past the redial window the page gives up, says why and waits, never reloading while it's down.
      await server.stop();
      await until(dot("gone"), 90_000);
      await new Promise((done) => setTimeout(done, 15_000));
      check((await mark()) === 1, "the page reloaded while the server was down");
      check(
        text(await page(`document.querySelector(".link")?.textContent`)).includes("disconnected"),
        "the page doesn't say it's disconnected",
      );
      await server.start();
      // Back up: one fresh page, which connects.
      await until(`window.webCheckMark === undefined && ${dot("live")}`, 90_000);
      await browser(
        "wait",
        "--fn",
        `document.querySelector(".transcript")?.textContent.includes("after the outage")`,
      );
      await capture("link", home, origin);
      return "redialled a 5 s outage in place; past the redial window it said so, waited without reloading, and reloaded once the server answered";
    },
  );

  await journey(
    "outdated: a core on newer contracts makes the open page load the new release at once",
    async () => {
      const root = await nextRelease();
      try {
        const script = () => page(`document.querySelector("script[src]")?.getAttribute("src")`);
        const before = text(await script());
        await page("window.webCheckMark = 1");
        await browser(
          "wait",
          "--fn",
          `document.querySelector('.link[data-state="live"]') !== null`,
        );
        await server.stop();
        await server.start(root);
        const back = performance.now();
        // Told upgrade_required, the page reloads into the new bundle; redialling the old contract would take 30 s.
        const deadline = back + 10_000;
        while ((await page("window.webCheckMark").catch(() => 1)) === 1) {
          if (performance.now() > deadline)
            throw new Error("the page didn't reload within 10 s of a newer core answering");
          await new Promise((done) => setTimeout(done, 250));
        }
        const reloadMs = ms(back);
        await browser(
          "wait",
          "--fn",
          `document.querySelector('.link[data-state="live"]') !== null`,
        );
        const after = text(await script());
        check(after !== "" && after !== before, `the page kept its bundle (${before})`);
        await browser("fill", "textarea", "on the new release");
        await browser("press", "Enter");
        await browser(
          "wait",
          "--fn",
          `[...document.querySelectorAll(".assistant:not(.live)")].some((item) => item.textContent.includes("on the new release"))`,
        );
        return `reloaded ${reloadMs} ms after the newer core answered, from ${before} to ${after}, and answers`;
      } finally {
        await server.stop();
        await server.start();
        await rm(root, { recursive: true, force: true });
      }
    },
  );
}

/** Lower is better for every metric; a regression is past noise for its kind. */
function worse(key: string, before: number, after: number): boolean {
  // Keystrokes take tens of milliseconds, so half again as long is past their noise.
  if (key.startsWith("typing.") && key.endsWith("Ms"))
    return after > before * 1.5 && after - before > 10;
  if (key.endsWith("Ms")) return after > before * 1.25 && after - before > 50;
  if (key.endsWith("Bytes")) return after > before * 1.02;
  return after > before + 0.01;
}

function summarize(baseline: Report | undefined, spread: Record<string, string>): string {
  const lines = [
    `# web-check · ${report.viewport}${report.runs > 1 ? ` · median of ${report.runs} runs` : ""}`,
    "",
  ];
  const failed = report.gates.filter((item) => !item.ok);
  lines.push(
    failed.length === 0
      ? `gates: all ${report.gates.length} pass`
      : `gates: ${failed.length} of ${report.gates.length} FAIL`,
  );
  for (const item of report.gates)
    lines.push(`- ${item.ok ? "ok" : "FAIL"} ${item.name}: ${item.detail}`);
  lines.push("", baseline === undefined ? "metrics:" : "metrics (baseline → now):");
  for (const [key, value] of Object.entries(report.metrics)) {
    const before = baseline?.metrics[key];
    const range = spread[key] === undefined ? "" : ` [${spread[key]}]`;
    if (before === undefined) lines.push(`- ${key} ${value}${range}`);
    else {
      const change =
        before === 0
          ? ""
          : ` (${value >= before ? "+" : ""}${Math.round(((value - before) / before) * 100)}%)`;
      lines.push(
        `- ${key} ${before} → ${value}${change}${range}${worse(key, before, value) ? " WORSE" : ""}`,
      );
    }
  }
  lines.push("", "screens:");
  for (const [name, screen] of Object.entries(report.screens)) {
    const violations = screen.violations
      .map(
        (item) =>
          `${item.id} (${item.impact}${item.impact === "moderate" || item.impact === "minor" ? "" : ` at ${item.targets.join(", ")}`})`,
      )
      .join(", ");
    const parts = [`a11y ${screen.violations.length}${violations ? `: ${violations}` : ""}`];
    if (screen.mismatchPct !== undefined) parts.push(`pixels ${screen.mismatchPct}% changed`);
    if (screen.added !== undefined && screen.removed !== undefined)
      parts.push(`snapshot +${screen.added.length} −${screen.removed.length}`);
    const layout = screen.layout;
    if (layout !== undefined) {
      const faults = [
        [layout.smallTargets, `under ${TARGET_PX} px and crowded`],
        [layout.overlaps, "overlapping"],
      ] as const;
      for (const [found, what] of faults)
        if (found.length > 0)
          parts.push(
            `${found.length} ${what}: ${found.slice(0, 4).join(", ")}${found.length > 4 ? ", …" : ""}`,
          );
    }
    lines.push(`- ${name}: ${parts.join(" · ")}`);
    for (const line of (screen.removed ?? []).slice(0, 12)) lines.push(`  - \`− ${line.trim()}\``);
    for (const line of (screen.added ?? []).slice(0, 12)) lines.push(`  - \`+ ${line.trim()}\``);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * The accessibility gate is against the baseline: no violation its same screen didn't have. Existing ones are listed in
 * the summary for whoever fixes them, so the gate holds the line without failing on known debt.
 */
function auditGates(baseline: Report | undefined): void {
  for (const [name, screen] of Object.entries(report.screens)) {
    const known = baseline?.screens[name];
    if (known === undefined) continue;
    const fresh = screen.violations.filter(
      (item) => !known.violations.some((old) => old.id === item.id),
    );
    gate(
      `${name}: no new a11y violations`,
      fresh.length === 0,
      fresh.map((item) => `${item.id} at ${item.targets.join(", ")}`).join("; ") || "none",
    );
  }
}

if (OUT === BASELINE) throw new Error("--out and --baseline must be different directories");
await rm(OUT, { recursive: true, force: true });
await mkdir(OUT, { recursive: true });
const baseline = await readBaseline();
if (BASELINE !== undefined && baseline === undefined)
  console.log(`web-check · no report in ${BASELINE}; running without a baseline`);

/** One pass of every journey on a fresh home and core, adding its gates and metrics to the report. */
async function run(): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), "monchu-smoke-"));
  const idp = await identityProvider();
  let core: ChildProcess | undefined;
  try {
    const port = await freePort();
    core = await startCore(home, port, idp.issuer);
    await journeys(`http://127.0.0.1:${port}/`, home, `127.0.0.1:${port}`, {
      stop: async () => {
        if (core !== undefined) await stopCore(core);
      },
      start: async (root?: string) => {
        core = await startCore(home, port, idp.issuer, root);
      },
    });
  } catch (error) {
    gate("run", false, error instanceof Error ? error.message : String(error));
  } finally {
    await browser("close").catch(() => undefined);
    if (core !== undefined) await stopCore(core);
    idp.server.close();
    await rm(home, { recursive: true, force: true });
  }
}

const median = (values: number[]) => {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[middle] ?? 0)
    : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
};

try {
  await bundle();
} catch (error) {
  gate(
    "web build within its budget",
    false,
    error instanceof Error ? error.message : String(error),
  );
}
// Every run's gates, merged by name: one fails if any run failed it. Screens keep the last run's captures.
const built = { gates: report.gates, metrics: report.metrics };
const gates = new Map(built.gates.map((item) => [item.name, item]));
const samples = new Map<string, number[]>();
if (built.gates.every((item) => item.ok))
  for (let at = 1; at <= RUNS; at++) {
    report.gates = [];
    report.metrics = {};
    await run();
    for (const item of report.gates) {
      const seen = gates.get(item.name);
      const where = RUNS > 1 ? ` (run ${at} of ${RUNS})` : "";
      if (seen === undefined)
        gates.set(item.name, { ...item, detail: item.detail + (item.ok ? "" : where) });
      else if (seen.ok && !item.ok) gates.set(item.name, { ...item, detail: item.detail + where });
    }
    for (const [key, value] of Object.entries(report.metrics))
      samples.set(key, [...(samples.get(key) ?? []), value]);
  }
report.gates = [...gates.values()];
report.metrics = { ...built.metrics };
const spread: Record<string, string> = {};
for (const [key, values] of samples) {
  report.metrics[key] = Math.round(median(values) * 1000) / 1000;
  if (values.length > 1) spread[key] = `${Math.min(...values)}–${Math.max(...values)}`;
}
// Layout faults over every screen, as tracked metrics: deterministic, so any rise counts.
const screens = Object.values(report.screens);
for (const key of ["smallTargets", "overlaps"] as const)
  report.metrics[`layout.${key}`] = screens.reduce(
    (sum, screen) => sum + (screen.layout?.[key].length ?? 0),
    0,
  );
auditGates(baseline);
const summary = summarize(baseline, spread);
await writeFile(join(OUT, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
await writeFile(join(OUT, "summary.md"), summary);
process.stdout.write(summary);
if (report.gates.some((item) => !item.ok)) process.exitCode = 1;
