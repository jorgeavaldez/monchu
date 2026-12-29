# Setup

Installing is in the [README](../README.md). This page covers the first run, configuration, and running on several devices.

## First run

1. **Home.** Monchu keeps everything in its home, `~/.monchu` by default. Set `MONCHU_HOME` to use another one, for example a scratch home to try things out. A missing home is created with starter files (manuals, an empty memory, a `.gitignore` for runtime state and credentials) and becomes a jj repository when jj is installed. Existing files are never overwritten.
2. **Log in.** Startup says which providers still need a login. Run `/login` and pick one:
   - **OpenAI Codex:** device code. Open the URL on any device and enter the code.
   - **Claude Code:** run `claude setup-token` in another terminal (Anthropic's own sign-in) and paste the token it prints. Monchu runs the official Claude Code CLI with that token and never sees an API key. **Before first use, check your Claude account's [extra usage](https://support.claude.com/en/articles/12429409-manage-usage-credits-for-paid-claude-plans) setting**: Monchu can't stop paid overflow if you have it enabled.
   - **Cloudflare Workers AI:** optional. See routing advice below.
   - **xAI:** sign in with a Grok (SuperGrok) or X Premium subscription by device code, or paste an API key (`XAI_API_KEY` without a login).
   - **OpenCode Go, OpenCode Zen, OpenRouter:** paste an API key (from [OpenCode](https://opencode.ai/auth) or [OpenRouter](https://openrouter.ai/settings/keys)). Without a login they use `OPENCODE_API_KEY` (both OpenCode plans) or `OPENROUTER_API_KEY` from the environment.

   Credentials go in `<home>/auth.json`, and MCP sign-ins in `<home>/mcp-auth.json` (both mode 0600). They stay on that device and are never synced or logged. Monchu never reads other tools' credentials.

3. **Models.** Until you choose models, they follow the provider you logged in to. With Codex, the front uses `gpt-6-luna` and workers use `gpt-6.2-sol`. With Claude Code, the front uses `claude-sonnet-5-6` and workers use `claude-opus-5-6`. To choose your own, use `/model` (Ctrl+S saves the pick to `config.json`) or edit `<home>/config.json`. A bad model name never stops Monchu: startup and `/reload` warn, list the valid names, and keep a working model until you fix it.
4. **Secrets.** Agents use API keys and logins by name and never see them: they ask with the `secret` tool, or import one from a file, and you enter it in the web page (`/secrets`). Monchu keeps names and use; a plugin keeps the values. The bundled `fnox` plugin stores them in [fnox](https://fnox.jdx.dev), which must be on PATH (`mise use -g fnox`, or fnox's installer): it makes its own config and age key in `<home>/secrets/` on first use and never touches your own fnox setup. Without fnox, storing or using a secret fails and says so. To keep values elsewhere (1Password, a keychain), either add a provider to that `fnox.toml` (Monchu stores with the one named `monchu`), or write a plugin that calls `registerSecretStore` and turn `fnox` off in `plugins.local.json` (see [plugins](plugins.md#secrets)).
5. **Get acquainted.** Ask Monchu to use the `onboard` skill. It reads what is already on the machine (Claude Code, Codex, and Pi sessions and instructions, dotfiles, notes), asks before reading, and seeds your memories, device notes, and a proposed soul. The `soul-absorb` skill digests another assistant's persona or memories.

## Configuration

`<home>/config.json` is optional, and every field has a default:

```json
{
  "front": { "provider": "openai-codex", "modelId": "gpt-6-luna", "thinkingLevel": "low" },
  "worker": { "provider": "openai-codex", "modelId": "gpt-6.2-sol", "thinkingLevel": "high" },
  "plugins": {
    "classifier": { "provider": "cloudflare-workers-ai", "modelId": "@cf/cloudflare/clef" }
  },
  "claude": { "plan": "pro", "longContextExtraUsage": false },
  "settings": { "theme": "system" }
}
```

- Providers are `openai-codex`, `claude-code` (with `claude-opus-5-6`, `claude-sonnet-5-6`, or `claude-haiku-5-5`, for example), `opencode-go`, `opencode` (Zen), `openrouter`, `xai`, `cloudflare-workers-ai` (models Cloudflare hosts, and Grok, Kimi, MiniMax, Qwen, Muse and others it resells) and `cloudflare-ai-gateway` (Claude, GPT and Gemini; `/login` also asks for a gateway's ID). What Cloudflare resells is paid with credits bought there in advance. New models appear as Pi lists them, without an update of Monchu, except Claude Code's and the ones Cloudflare resells beyond Pi's list: `/model` shows their chat models once logged in, `/classifier models` the classifiers (OpenCode's and OpenRouter's), and scripts can use those and OpenRouter's image models (below). Set `claude.plan` to `max` on a Max plan. That also offers the Fable models (`claude-fable-5-2`, for example), which a Pro plan bills as extra usage. Leave `longContextExtraUsage` off for subscription-only use.
- **Routing advice** (the bundled `classifier` plugin) is optional. A small classifier reads each message to a front and advises whether it needs a worker and whose; it nudges the front to delegate. By default it uses Cloudflare Workers AI's Clef and turns on once Cloudflare credentials exist (`/login`, or `CLOUDFLARE_API_KEY` and `CLOUDFLARE_ACCOUNT_ID`). Any provider's classifier model works instead, such as OpenCode's Jev (`opencode-go/jev-1.16` on a Go plan, `opencode/jev-1.13-free` on Zen, `openrouter/~typesafe/jev-latest`): `/classifier models` lists those with a login and the providers that would add more, and `/classifier use <provider>/<model>` saves one as `plugins.classifier`. It never falls back to another model. `"plugins": { "classifier": null }` turns it off everywhere, and `"settings": { "classifier": null }` in `plugins.local.json` on one device; `/classifier off` pauses it for one root. `waitMs` (default 2500) bounds how long the front's first request waits for it.
- **Models for scripts.** From their scripts (`codemode`), agents reach every kind of model your providers serve, from each provider's live list: classifiers and images, and also embeddings, reranking, speech, transcription, video and one-off chat. What OpenCode Go serves works from the start, as the plan covers it; past its limits OpenCode refuses calls, unless "Use balance" is on in its console, as it is at first on Go Teams: turn it off there, or set `"scriptModels": []`, to rule out charges. Calls to any other provider can cost money, so a script sees its models but can't run one until you list it: `"settings": { "scriptModels": ["opencode-go/*", "openrouter/openai/gpt-image-2", "openai-codex/gpt-image-2"] }`, or `"openrouter/*"` for all of a provider's, then `/reload`. The last of those makes images on your ChatGPT plan: they count toward its limits, and past them OpenAI can use credits the account has. A listed model can also be sent batches, which cost about half on most providers; on OpenRouter list its `:batch` entry for that. Allowing a model allows only that model: a call that would add a paid service, such as web search or a priority tier, is refused. Your list replaces the default, and its order is your preference. An agent that needs another model is told to ask you before adding it; it can edit `config.json` itself, so set a hard spending limit at the provider.
- **MCP servers** go in `<home>/mcp.json`, in Pi's format, so Pi entries copy over unchanged. Manage them like `pi mcp`: `monchu mcp add <name> --url <url>` or `monchu mcp add <name> -- <command> [args...]`, then `monchu mcp list`, `login`, `logout` and `remove` (`monchu mcp --help` has every option). An HTTP server without an `Authorization` header or `auth.provider` signs in with OAuth when it asks for it: `/mcp login <name>` or `monchu mcp login <name>`. In Monchu, `/mcp` shows each server's state and tools, and `/mcp reconnect` picks up changes. Tools are named `mcp__<server>__<tool>`; `exposure` is `codemode` (the default: scripts only), `deferred` (loaded by `tool_search`), `direct`, or `hidden`. Monchu adds one field: `"preload": true` loads a deferred server's tools from the start in Claude Code conversations, whose prompt cache a later load would miss. `mcp.json` syncs with the home; `<home>/mcp.local.json` (gitignored, same `mcpServers` shape) holds one device's changes: each entry there replaces the fields it names of the synced one, so `{ "mcpServers": { "cloudflare": { "enabled": false } } }` turns that server off on this device only, and a name only it has adds a server just here. `/mcp disable <name>` and `/mcp enable <name>` (or `monchu mcp disable|enable <name>`) write it for you and reload.
- **Context size.** Conversations compact before their model's window fills: at 190k tokens on Codex and 400k on a 1M Claude model. `/autocompact 400k` lets the shown conversation's model hold more, `/autocompact max` all it supports, and `/autocompact default` goes back.
- Every setting is documented in [internals](internals.md#configuration-details).

## Several devices

Each device runs its own Monchu with its own logins and database. To share the home's editable files (manuals, memories, skills, and `config.json`), push the home repository to a **private** remote and clone it as the home on the other devices. The seeded `.gitignore` keeps credentials and runtime state out. Add each device to `DEVICES.md`.

## Updating

The `monchu` command runs either an installed release or a checkout linked with `npm link`; `npm ls -g monchu` shows a link as `monchu@<version> -> <checkout>`.

- **Release.** Type `/update` in Monchu (terminal or web page) for the newest build of `main`, or `/update 1.2.0` for a tagged release. Monchu checks the release exists, closes, installs it aside and starts it there once, then installs it with npm into the prefix it was installed in and restarts on it in the same process, so a service manager needs nothing. If npm fails, or the new release doesn't start, it restarts on the old version and says so. Open pages wait up to two minutes and reload when the version changed; an attached terminal keeps its old code, so start it again. The header shows the version, and an edge build checks daily for a newer edge and says so; it never installs one by itself. `/update` is refused from a service-token login and on Windows, where a running Monchu's files are locked: there, quit and run `monchu update` (or `monchu update 1.2.0`), which refuses while a Monchu has the home open. Rolling back is `/update <older version>`.
- **Your checkout.** In a clone, run `mise run install`, `mise run build`, then `npm link`; `monchu` now runs that checkout's `dist`. To update, pull, then `mise run build` and `/reload` (extensions and skills) or `/restart` (everything else). `/reload` builds first when a source is newer than `dist`, so a build you made yourself is reused. Quit Monchu before `mise run install` or `npm ci` in it, since those replace `node_modules` under it. `monchu update` refuses to replace a link; to go back to releases, run the `npm install -g` command it prints.
- `/restart` starts whatever `monchu` points to now, so after a rebuild it runs the new code. A release installed while Monchu runs is only safe to pick up by quitting first.

## Using it

Type a message. The front answers or starts a worker, and reports and progress show up in the chat as `worker · <name>`.

- `/help` lists the commands. The common ones are `/agents` (view and talk to workers), `/goals`, `/jobs`, `/model`, `/thinking`, `/login`, `/reload`, `/restart` and `/quit`.
- Esc interrupts the front. Alt+S switches between steering and queuing a message. Alt+Q edits the queue.
- The home's Markdown files are Monchu's manual, soul, and memory. Monchu rereads them on every request, so edit them freely.
