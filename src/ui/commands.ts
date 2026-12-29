import { parseRelease } from "../api/release.ts";

type Input =
  | { command: "message"; text: string }
  | {
      command:
        | "/quit"
        | "/help"
        | "/goals"
        | "/jobs"
        | "/queue"
        | "/reload"
        | "/restart"
        | "/login"
        | "/thinking";
    }
  | {
      command:
        | "/new"
        | "/compact"
        | "/cd"
        | "/stop"
        | "/close"
        | "/agents"
        | "/roots"
        | "/model"
        | "/mcp"
        | "/logs"
        | "/update"
        | "/attach"
        | "/pins";
      text: string;
    }
  | { command: "/reply"; id: string; text: string }
  | { command: "/pin"; id: string }
  | { command: "skill"; name: string; text: string }
  | { command: "plugin"; name: string; text: string };

/**
 * Every command once, in help order; parsing, help, and the editor's typeahead all read this table. `help` is short
 * enough to show beside the command on a phone. A `terminal` one is left out of the web's help and typeahead.
 */
export const commands: Record<
  Exclude<Input["command"], "message" | "skill" | "plugin">,
  { usage: string; help: string; terminal?: true }
> = {
  "/agents": {
    usage: "[name|root]",
    help: "show the root or a worker; messages go to the one shown",
  },
  "/roots": {
    usage: "[id|new|rename|archive]",
    help: "roots: switch, start, rename, archive; each has its own crew",
  },
  "/goals": { usage: "", help: "ongoing projects and commitments" },
  "/reply": {
    usage: "<id> <text>",
    help: "reply to one of Monchu's messages by its id (tap the id); it reaches the front quoted",
  },
  "/pin": {
    usage: "<id>",
    help: "pin a message by its id, to find it again later in /pins",
  },
  "/pins": {
    usage: "[search]",
    help: "pinned messages from every root, kept through /new; open, search, unpin",
  },
  "/jobs": {
    usage: "",
    help: "every job (agent, command, bg) and recent job events",
  },
  "/logs": {
    usage: "[severity|scope]",
    help: "recent log records: warnings, timings, model replies, connections",
  },
  "/model": { usage: "[search]", help: "pick a model, for a conversation or a role default" },
  "/thinking": { usage: "", help: "pick a thinking level, for a conversation or a role default" },
  "/queue": { usage: "", help: "edit, steer or delete queued messages (Alt+Q)" },
  "/stop": {
    usage: "[name]",
    help: "stop the shown conversation, or the named worker; others keep going",
  },
  "/close": {
    usage: "<name>",
    help: "retire an idle worker from the roster; its history stays",
  },
  "/attach": {
    usage: "[path|clear]",
    help: "attach a file or image to your next message (Ctrl+V pastes one); clear drops them",
  },
  "/new": { usage: "[handoff]", help: "fresh root context, optionally carrying a handoff" },
  "/compact": { usage: "[instructions]", help: "summarize the root's context now" },
  "/cd": { usage: "<path>", help: "change the shown conversation's directory (while idle)" },
  "/login": {
    usage: "",
    help: "sign in to a model provider: Codex, Claude Code, Cloudflare, OpenCode, OpenRouter, xAI, plugins'",
  },
  "/mcp": {
    usage: "[login|logout|enable|disable|reconnect] [server]",
    help: "MCP servers and their tools; sign in, sign out, turn on or off on this device, reconnect",
  },
  "/reload": {
    usage: "",
    help: "apply config, skill and extension edits now; running work keeps going",
  },
  "/restart": {
    usage: "",
    help: "restart Monchu for its own code changes; running steps rerun after",
  },
  "/update": {
    usage: "[edge|version]",
    help: "install a release (edge: main's newest) and restart on it",
  },
  "/help": { usage: "", help: "commands and keys" },
  "/quit": { usage: "", help: "save and close", terminal: true },
};

/** The logins /login offers, in menu order, in every client: a provider that takes two has an entry for each. */
export const LOGIN_PROVIDERS: readonly { id: string; label: string; auth: "oauth" | "api_key" }[] =
  [
    { id: "openai-codex", label: "OpenAI Codex (ChatGPT subscription)", auth: "oauth" },
    { id: "claude-code", label: "Claude Code (Pro/Max, via claude setup-token)", auth: "oauth" },
    { id: "cloudflare-workers-ai", label: "Cloudflare Workers AI (API key)", auth: "api_key" },
    {
      id: "cloudflare-ai-gateway",
      label: "Cloudflare AI Gateway: Claude, GPT, Gemini (API key)",
      auth: "api_key",
    },
    { id: "opencode-go", label: "OpenCode Go (API key)", auth: "api_key" },
    { id: "opencode", label: "OpenCode Zen (API key)", auth: "api_key" },
    { id: "openrouter", label: "OpenRouter (API key)", auth: "api_key" },
    { id: "xai", label: "xAI (Grok or X subscription)", auth: "oauth" },
    { id: "xai", label: "xAI (API key)", auth: "api_key" },
  ];

/** A login's id in the menu, where a provider's id can stand twice. */
export const loginKey = (entry: { id: string; auth: "oauth" | "api_key" }): string =>
  `${entry.auth}:${entry.id}`;

/** What /login offers: Monchu's providers, then those plugins added. */
export function loginProviders(
  plugins: readonly { id: string; label: string; auth: "oauth" | "api_key" }[],
): { id: string; label: string; auth: "oauth" | "api_key" }[] {
  return [
    ...LOGIN_PROVIDERS,
    ...plugins.filter((entry) => !LOGIN_PROVIDERS.some((own) => own.id === entry.id)),
  ];
}

/** Plugins' commands that a built-in command doesn't shadow, as `/name`. */
const pluginCommands = (
  list: readonly { name: string; usage: string; help: string }[],
): [string, { usage: string; help: string }][] =>
  list.filter(({ name }) => !(`/${name}` in commands)).map((entry) => [`/${entry.name}`, entry]);

/** The built-in commands a client offers, then plugins': the web leaves out terminal-only ones. */
export const clientCommands = (
  client: "terminal" | "web",
  plugins: readonly { name: string; usage: string; help: string }[],
): [string, { usage: string; help: string }][] => [
  ...Object.entries(commands).filter(([, entry]) => client === "terminal" || !entry.terminal),
  ...pluginCommands(plugins),
];

/** `/help`: every command, plugins' after the built-ins, and the keys. */
export const helpText = (
  client: "terminal" | "web",
  plugins: readonly { name: string; usage: string; help: string }[],
) =>
  [
    "Commands:",
    ...clientCommands(client, plugins).map(([command, { usage, help }]) =>
      `${`${command} ${usage}`.padEnd(21)} ${help}`.trimEnd(),
    ),
    `${"/skill:<name> [text]".padEnd(21)} send a skill's instructions with your text`,
    ...(client === "web"
      ? [
          "Esc interrupts a running front and puts your queued messages back in the editor. Shift-Enter inserts a newline.",
          "/keys lists the keys, /palette every action and command, /search finds a message in the feed on screen. The key bar expands every card and switches steer and follow-up.",
          "Scroll up to stop and read: your place holds while more arrives, and ↓ goes back to the end.",
          "What workers and jobs queue waits folded over the editor, after your own messages; a tap lists it.",
          "Attach with the attach button, paste or drop.",
        ]
      : [
          "Esc interrupts a running front and puts your queued messages back in the editor. Ctrl-C clears the editor; twice quickly exits. Ctrl-D exits with an empty editor.",
          "Ctrl-O expands tools and worker messages; click one to toggle it. Shift-Enter or backslash-Enter inserts a newline.",
          "Ctrl+V (Alt+V on Windows) attaches a copied image or file, and a pasted image path attaches that image.",
          "Alt+S toggles whether a message to a busy conversation steers its reply or follows up after it.",
        ]),
    "Plain messages and /model, /thinking, /stop and /cd go to the conversation shown; /new and /compact always target the shown root. Footer dots are roots at work (●) or done unseen; /roots has them.",
  ].join("\n");

/** Parse once at the input boundary; directory/message tails may contain spaces and newlines. */
export function parseInput(raw: string): Input | undefined {
  const line = raw.trim();
  if (!line) return undefined;
  if (!line.startsWith("/")) return { command: "message", text: line };
  const command = line.split(/\s+/, 1)[0] ?? "";
  const rest = line.slice(command.length).trim();
  if (command.startsWith("/skill:") && command.length > "/skill:".length)
    return { command: "skill", name: command.slice("/skill:".length), text: rest };
  switch (command) {
    case "/quit":
    case "/help":
    case "/goals":
    case "/jobs":
    case "/queue":
    case "/login":
    case "/thinking":
    case "/reload":
    case "/restart":
      if (rest) throw new Error(`Usage: ${command}`);
      return { command };
    case "/new":
    case "/compact":
    case "/agents":
    case "/roots":
    case "/model":
    case "/mcp":
    case "/stop":
    case "/logs":
    case "/attach":
    case "/pins":
      return { command, text: rest };
    case "/close":
      if (!rest) throw new Error(`Usage: ${command} ${commands[command].usage}`);
      return { command, text: rest };
    case "/pin":
      if (!/^#?[k-z]+$/i.test(rest))
        throw new Error(`Usage: ${command} ${commands[command].usage}`);
      return { command, id: rest.replace(/^#/, "") };
    case "/update": {
      const release = parseRelease(rest || "edge");
      if (release === undefined) throw new Error(`Usage: ${command} ${commands[command].usage}`);
      return { command, text: release };
    }
    case "/cd":
      if (!rest) throw new Error(`Usage: ${command} ${commands[command].usage}`);
      return { command, text: rest };
    case "/reply": {
      const id = rest.split(/\s+/, 1)[0] ?? "";
      const text = rest.slice(id.length).trim();
      if (!id || !text) throw new Error(`Usage: ${command} ${commands[command].usage}`);
      return { command, id, text };
    }
    default:
      // A plugin's command, which the core runs; it answers an unknown one.
      if (/^\/[a-z][a-z0-9-]*$/.test(command))
        return { command: "plugin", name: command.slice(1), text: rest };
      throw new Error("Unknown command. /help lists commands.");
  }
}
