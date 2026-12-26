import type { Context } from "@earendil-works/chord/context";
import { cleanupSessionResources, type Message, type Models } from "@earendil-works/pi-ai";
import {
  calculateContextTokens,
  estimateMessageTokens,
} from "@earendil-works/pi-ai/utils/estimate";
import {
  CompactionTask,
  DEFAULT_COMPACTION_POLICY,
  defineExtension,
  hook,
  LiveDoc,
  ProviderDoc,
  section,
  type ConversationId,
  type Extension,
  type HarnessSettings,
  type HookApi,
} from "@earendil-works/pi-durable";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { contextCapPercent, resolveSettings, type RunSettings, type Settings } from "./config.ts";
import { AutoCompactDoc, autoCompacts, CAP_COMPACTION } from "./context-cap.ts";
import { formatSkillsForPrompt, loadSkills, type ResourceDiagnostic } from "./skills/index.ts";

/** How far below the end of a model's window a compaction starts whatever turned the cap's off. */
const WINDOW_ROOM = DEFAULT_COMPACTION_POLICY.backgroundTokens;

/**
 * Where Durable compacts each model's conversations in the middle of a run: at the model's cap, beside the run, which
 * goes on. Only near the end of the window does a request wait for the summary, and fail without one. `ContextCap`
 * compacts at the end of an answer, while the prompt is still cached.
 */
function capPolicies(settings: Settings, models: Pick<Models, "getModels">) {
  return Object.fromEntries(
    models.getModels().flatMap(({ provider, id, contextWindow }) => {
      const percent = contextCapPercent(settings, contextWindow);
      if (percent === undefined) return [];
      const backgroundTokens =
        contextWindow -
        settings.compaction.reserveTokens -
        Math.floor((contextWindow * percent) / 100);
      return backgroundTokens <= WINDOW_ROOM ? [] : [[`${provider}/${id}`, { backgroundTokens }]];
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

/**
 * The size of a conversation's next request, as Durable measures it: the newest reply's usage and an estimate of what
 * came after it, or of the whole context while no reply followed its head. `summarized`: what a compaction would replace.
 */
async function requestTokens(
  api: HookApi,
  summarized: readonly Message[],
  context: Context,
): Promise<number> {
  let tokens = 0;
  let cursor: Parameters<HookApi["entries"]>[2];
  do {
    const page = await api.entries({}, 100, cursor, context);
    for (const entry of page.items) {
      if (entry.head !== undefined) break;
      for (const message of (entry.model ?? []).toReversed()) {
        const usage = message.role === "assistant" ? calculateContextTokens(message.usage) : 0;
        if (usage > 0) return tokens + usage;
        tokens += estimateMessageTokens(message);
      }
    }
    cursor = page.items.some((entry) => entry.head !== undefined) ? undefined : page.next;
  } while (cursor !== undefined);
  return tokens + summarized.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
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
  /** The context's size at each conversation's last compaction in the middle of a run. */
  const tried = new Map<ConversationId, number>();
  const skillPrompt = formatSkillsForPrompt(skills).trim();
  return {
    settings,
    skills,
    extension: defineExtension({
      name: "monchu.context",
      hooks: [
        hook(CompactionTask, {
          beforeCompact: async (compaction, api, context) => {
            // Turned off with /autocompact, only a context about to fill the model's window compacts. After a summary
            // that failed, the next waits until the context has grown, rather than fail again at each request.
            const live = await api.snapshot(LiveDoc, api.conversationId, context);
            if (compaction.reason === "threshold") {
              const toggled = await api.snapshot(AutoCompactDoc, context);
              const { model } = await api.agent(context);
              const window =
                model === undefined
                  ? undefined
                  : api.models.getModel(model.provider, model.modelId)?.contextWindow;
              const tokens = await requestTokens(api, compaction.messages, context);
              const last =
                live?.compactionFailure === undefined ? undefined : tried.get(api.conversationId);
              // What a request may still fill before it must wait for a summary.
              const left =
                window === undefined ? 0 : window - settings.compaction.reserveTokens - tokens;
              // One a request waits for already is needed, however this estimate reads.
              const awaited = live?.compactions?.some(
                ({ taskId, blocking }) => blocking && taskId === api.taskId,
              );
              if (
                awaited !== true &&
                ((left > WINDOW_ROOM &&
                  !autoCompacts(toggled, api.conversationId, settings.autoCompact)) ||
                  (last !== undefined && tokens < last + WINDOW_ROOM))
              )
                return { kind: "decline" as const };
              tried.set(api.conversationId, tokens);
            }
            // Never cut a running turn short to compact: it keeps its request, and its provider notices the shorter
            // context once the summary is placed. The cap waits for the run's final answer instead.
            if (live?.run !== undefined)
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
