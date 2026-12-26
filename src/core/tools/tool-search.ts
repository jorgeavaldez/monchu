/**
 * Groups of tools kept out of the prompt until a conversation needs them, on Durable's own deferral: a deferred tool is
 * offered once `tool_search` loads it and stays, while codemode scripts call it any time. Monchu adds the group's guide,
 * and loading everything up front on the Claude Code bridge.
 */
import {
  AgentDoc,
  defineExtension,
  section,
  wrapTool,
  type ConversationId,
  type Extension,
  type ToolExecutionApi,
  type ToolRegistration,
  type Tx,
} from "@earendil-works/pi-durable";
import {
  createToolSearchTool,
  TOOL_SEARCH_TOOL_NAME,
} from "@earendil-works/pi-durable/tool-search";
import type { Context } from "@earendil-works/chord/context";
import { isPark } from "./park.ts";

export type ToolGroup = {
  /** The namespace scripts and the `codemode` section know it by, such as `browser` or `mcp__docs`. */
  readonly name: string;
  /** One line in the `codemode` section, so the model knows what to search for. */
  readonly summary: string;
  readonly tools: readonly ToolRegistration[];
  /**
   * Declared up front on the Claude Code bridge. Every group is loaded from the start there, and Claude Code's own tool
   * search defers the tools of the others: loading one keeps the prompt cache, where a changed tool list misses it.
   * Codex loads tools in place without a cache miss, so its conversations still search for every group.
   */
  readonly preload?: boolean;
  /** Reached only from codemode scripts, never declared to the model. */
  readonly codemode?: boolean;
  /** Guide returned once when the first of the group's tools loads, instead of sitting in every prompt. */
  details?(api: ToolExecutionApi, context: Context): Promise<string | undefined>;
};

/** The extension a group installs as. */
export function groupExtensionName(group: Pick<ToolGroup, "name" | "codemode">): string {
  return `monchu.${group.codemode === true ? "codemode" : "group"}.${group.name}`;
}

/**
 * How the Claude Code bridge declares a conversation's tools. Claude Code defers the `deferred` ones behind its own tool
 * search, and `hidden` ones are not declared: `tool_search` has nothing left to load there.
 */
export type ClaudeTools = {
  readonly deferred: ReadonlySet<string>;
  readonly hidden: ReadonlySet<string>;
};

/** The provider whose conversations load every deferred tool from the start. */
const PRELOAD_PROVIDER = "claude-code";

/**
 * Load every deferred tool into a conversation on the Claude Code bridge (see `ClaudeTools`). Tools are only ever added:
 * removing one would cost the prompt cache.
 */
export async function preloadTools(
  tx: Tx,
  conversationId: ConversationId,
  preload: readonly string[],
): Promise<void> {
  const agent = await tx.doc(AgentDoc, conversationId);
  // Nothing hides a conversation's tools any more; an earlier release hid those a search didn't match.
  if (agent.tools !== undefined && !Array.isArray(agent.tools)) delete agent.tools;
  if (preload.length === 0 || agent.model?.provider !== PRELOAD_PROVIDER) return;
  const selected = agent.modelTools;
  // An exact selection is the conversation's own choice.
  if (Array.isArray(selected)) return;
  agent.modelTools = { ...selected, add: [...new Set([...(selected?.add ?? []), ...preload])] };
}

const PROMPT =
  "Deferred tools: the tools of the namespaces your codemode instructions list are not in your tools until you load them (on some models a few are loaded from the start). Call tool_search with what you need; it loads the matching tools, with their guide, from your next call on. Without tool_search, your own tool search loads them. Codemode scripts can call them without loading them.";

/** One extension per group, Durable's `tool_search` with their guides, and what the Claude Code bridge does with them. */
export function createToolSearch(groups: readonly ToolGroup[]) {
  const deferred = groups.filter((group) => group.codemode !== true);
  const names = deferred.flatMap((group) => group.tools.map((tool) => tool.name));
  const extensions = groups.map(({ name, summary, tools, codemode }) =>
    defineExtension({
      name: groupExtensionName({ name, ...(codemode === undefined ? {} : { codemode }) }),
      namespace: { name, description: summary },
      tools: tools.map((tool) =>
        codemode === true
          ? { ...tool, callers: ["tools" as const] }
          : { ...tool, deferred: true as const },
      ),
    }),
  );
  /** The guides of the groups `loaded` tools are the first of, for a conversation that had `offered`. */
  const guides = async (
    loaded: readonly string[],
    offered: ReadonlySet<string>,
    api: ToolExecutionApi,
    context: Context,
  ): Promise<string> => {
    const parts: string[] = [];
    for (const group of deferred) {
      if (group.tools.some((tool) => offered.has(tool.name))) continue;
      if (!group.tools.some((tool) => loaded.includes(tool.name))) continue;
      let guide: string | undefined;
      try {
        guide = (await group.details?.(api, context))?.trim();
      } catch (error) {
        guide = `Its guide failed to load: ${error instanceof Error ? error.message : String(error)}`;
      }
      if (guide) parts.push(`\n\n<${group.name}_guide>\n${guide}\n</${group.name}_guide>`);
    }
    return parts.join("");
  };
  const search = createToolSearchTool();
  return {
    extension: defineExtension({
      name: "monchu.tool-search",
      tools: deferred.length ? [search] : [],
      wraps: deferred.length
        ? [
            wrapTool(search, (tool) => ({
              ...tool,
              execute: async (args, api, context) => {
                const offered = new Set((await api.agent(context)).tools.map((each) => each.name));
                const result = await tool.execute(args, api, context);
                if (isPark(result)) return result;
                const text = await guides(result.control?.addTools ?? [], offered, api, context);
                return text === ""
                  ? result
                  : { ...result, output: [...(result.output ?? []), { type: "text", text }] };
              },
            })),
          ]
        : [],
      sections: [
        section("deferred_tools", () => (deferred.length ? PROMPT : undefined), { tag: false }),
      ],
    }),
    groups: extensions satisfies Extension[],
    /** The tools conversations on the Claude Code bridge load from the start: every deferred one. */
    preload: names,
    claude: {
      deferred: new Set(
        deferred.flatMap((group) =>
          group.preload === true ? [] : group.tools.map((tool) => tool.name),
        ),
      ),
      hidden: new Set(deferred.length ? [TOOL_SEARCH_TOOL_NAME] : []),
    } satisfies ClaudeTools,
  };
}
