import { cleanupSessionResources } from "@earendil-works/pi-ai";
import {
  CompactionTask,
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
import { resolveSettings, type RunSettings, type Settings } from "./config.ts";
import { CAP_COMPACTION } from "./context-cap.ts";
import { formatSkillsForPrompt, loadSkills, type ResourceDiagnostic } from "./skills/index.ts";

/** Durable's run policy, resolving the latest loaded settings and default extensions on every read. */
export function harnessSettings(current: {
  readonly settings: Settings;
  defaults(): readonly Extension[];
}): HarnessSettings {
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
      return current.settings.compaction;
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
    // Worker deliveries and plugins' tasks wait inside a phase for as long as a run takes, and a task cut off that
    // many times in a row would end: no crash count ends one. The server's supervisor bounds a core that keeps crashing.
    restartLimit: Number.POSITIVE_INFINITY,
  };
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
