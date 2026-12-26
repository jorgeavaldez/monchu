import { cleanupSessionResources, type Message, type Models } from "@earendil-works/pi-ai";
import {
  CompactionTask,
  DEFAULT_COMPACTION_POLICY,
  defineExtension,
  hook,
  LiveDoc,
  ProviderDoc,
  section,
  type Extension,
  type HarnessSettings,
} from "@earendil-works/pi-durable";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { contextCapPercent, resolveSettings, type RunSettings, type Settings } from "./config.ts";
import { AutoCompactDoc, autoCompacts, CAP_COMPACTION } from "./context-cap.ts";
import { formatSkillsForPrompt, loadSkills, type ResourceDiagnostic } from "./skills/index.ts";

/** How far past a model's cap a run may get while its compaction runs beside it, before the next request waits. */
const CAP_SLACK = DEFAULT_COMPACTION_POLICY.backgroundTokens;

/**
 * Where Durable compacts each model's conversations in the middle of a run, between two requests: at the model's cap,
 * beside the run, which goes on. `ContextCap` compacts at the end of an answer, while the prompt is still cached.
 */
function capPolicies(settings: Settings, models: Pick<Models, "getModels">) {
  return Object.fromEntries(
    models.getModels().flatMap(({ provider, id, contextWindow }) => {
      const percent = contextCapPercent(settings, contextWindow);
      if (percent === undefined) return [];
      const reserveTokens = Math.floor(contextWindow * (1 - percent / 100)) - CAP_SLACK;
      return reserveTokens <= settings.compaction.reserveTokens
        ? []
        : [[`${provider}/${id}`, { reserveTokens, backgroundTokens: CAP_SLACK }]];
    }),
  );
}

/** Durable's run policy, resolving the latest loaded settings and default extensions on every read. */
export function harnessSettings(
  current: {
    readonly settings: Settings;
    defaults(): readonly Extension[];
  },
  models: Pick<Models, "getModels">,
): HarnessSettings {
  /** The caps of the settings last read: settings change only by a reload. */
  let caps: { of: Settings; policies: ReturnType<typeof capPolicies> } | undefined;
  return {
    get extensions() {
      return current.defaults();
    },
    get stream() {
      const provider = current.settings.providerRetry;
      const idle = current.settings.httpIdleTimeoutMs;
      return {
        // An agent idles between turns for minutes; ask for the longest prompt cache where the provider offers one
        // (Anthropic's 1h TTL). Durable's compaction requests still pass `none`.
        cacheRetention: "long" as const,
        timeoutMs: provider.timeoutMs ?? (idle === 0 ? 2147483647 : idle),
        maxRetryDelayMs: provider.maxRetryDelayMs,
        ...(provider.maxRetries === undefined ? {} : { maxRetries: provider.maxRetries }),
      };
    },
    get compaction() {
      const { settings } = current;
      if (caps?.of !== settings) caps = { of: settings, policies: capPolicies(settings, models) };
      return { ...settings.compaction, modelOverrides: caps.policies };
    },
    get retry() {
      return current.settings.retry;
    },
    get steeringMode() {
      return current.settings.steeringMode;
    },
    get followUpMode() {
      return current.settings.followUpMode;
    },
    // Reports queued behind a run that failed start the next one, rather than wait for someone to write.
    afterFailedRun: "continue",
  };
}

/** The size of the newest request among `messages`, with its reply. */
function requestTokens(messages: readonly Message[]): number {
  const reply = messages.findLast((message) => message.role === "assistant");
  if (reply?.role !== "assistant") return 0;
  const { input, cacheRead, cacheWrite, output } = reply.usage;
  return input + cacheRead + cacheWrite + output;
}

function warning(diagnostic: ResourceDiagnostic): string {
  const locations = [
    diagnostic.path,
    ...(diagnostic.collision
      ? [`winner: ${diagnostic.collision.winnerPath}`, `loser: ${diagnostic.collision.loserPath}`]
      : []),
  ]
    .filter((location) => location !== undefined)
    .join("; ");
  return `${diagnostic.message}${locations ? ` (${locations})` : ""}`;
}

/**
 * Skills are read in place from the home, the plugins' and the bundled directories (the first of a name wins), never
 * from Pi or execution cwd.
 */
export function createContext(
  home: string,
  runSettings: RunSettings,
  pluginSkills: readonly string[] = [],
) {
  home = resolve(home);
  // A home without a skills folder has no skills; that is no problem to report.
  const homeSkills = join(home, "skills");
  const { skills, diagnostics } = loadSkills([
    ...(existsSync(homeSkills) ? [homeSkills] : []),
    ...pluginSkills,
    fileURLToPath(new URL("../../skills/", import.meta.url)),
  ]);
  const settings = resolveSettings(runSettings);
  const skillPrompt = formatSkillsForPrompt(skills).trim();
  return {
    settings,
    skills,
    extension: defineExtension({
      name: "monchu.context",
      hooks: [
        hook(CompactionTask, {
          beforeCompact: async (compaction, api, context) => {
            // Turned off with /autocompact: only a context about to fill the model's window compacts.
            if (compaction.reason === "threshold") {
              const toggled = await api.snapshot(AutoCompactDoc, context);
              const { model } = await api.agent(context);
              const window =
                model === undefined
                  ? undefined
                  : api.models.getModel(model.provider, model.modelId)?.contextWindow;
              const room = settings.compaction.reserveTokens + CAP_SLACK;
              if (
                !autoCompacts(toggled, api.conversationId, settings.autoCompact) &&
                window !== undefined &&
                requestTokens(compaction.messages) < window - room
              )
                return { kind: "decline" as const };
            }
            // Never cut a running turn short to compact: it keeps its request, and its provider notices the shorter
            // context once the summary is placed. The cap waits for the run's final answer instead.
            if ((await api.snapshot(LiveDoc, api.conversationId, context))?.run !== undefined)
              return compaction.instructions?.startsWith(CAP_COMPACTION)
                ? { kind: "decline" as const }
                : undefined;
            const provider = await api.snapshot(ProviderDoc, api.conversationId, context);
            if (provider !== undefined) cleanupSessionResources(provider.sessionId);
          },
        }),
      ],
      sections: [section("skills", () => skillPrompt || undefined, { tag: false })],
    }),
    warnings: diagnostics.map(warning),
  };
}
