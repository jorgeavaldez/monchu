import { defineExtension, defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import {
  createMcpToolName,
  isMcpInputSchemaDeclarable,
  mcpNamespace,
  mcpServerSummary,
  normalizeMcpInputSchema,
} from "@earendil-works/pi-mcp";
import { toolExposure, type McpServerConfig } from "./config.ts";
import type { McpClients, McpListing, McpTool } from "./index.ts";
import type { ToolGroup } from "../tools/tool-search.ts";
import { Type } from "typebox";

/**
 * Claude Code declares Monchu's tools as `mcp__monchu__<name>` and the API caps tool names at 64 characters, so a longer
 * name gets pi-mcp's hash suffix within the remaining 51.
 */
const MAX_TOOL_NAME_LENGTH = 51;

function mcpToolName(server: string, tool: string, isTaken: (name: string) => boolean) {
  const name = createMcpToolName(server, tool, isTaken);
  if (name.length <= MAX_TOOL_NAME_LENGTH) return name;
  const suffix = createMcpToolName(server, tool, () => true).slice(-9);
  return `${name.slice(0, MAX_TOOL_NAME_LENGTH - suffix.length)}${suffix}`;
}

function tool(
  name: string,
  server: string,
  config: McpServerConfig,
  listed: McpTool,
  clients: McpClients,
): ToolRegistration {
  return defineTool({
    name,
    description: listed.description ?? `${listed.name} from the ${server} MCP server`,
    // The server validates its own arguments; the declaration is its schema as listed.
    parameters: Type.Unsafe<Record<string, unknown>>(normalizeMcpInputSchema(listed.inputSchema)),
    // Only tools the server marks read-only may run again after a crash.
    replay: listed.readOnly ? "safe" : "unsafe",
    execute: async (args, _api, context) => {
      const result = await clients.call(server, config, listed.name, args, context.abortSignal);
      return {
        output: result.content.length ? result.content : [{ type: "text", text: "(no output)" }],
        isError: result.isError,
      };
    },
  });
}

/**
 * Tools of the MCP servers in `<home>/mcp.json`, from each server's cached listing, exposed as Pi exposes them: `direct`
 * tools in every conversation, `deferred` ones in an `mcp__<server>` group that `tool_search` loads, `codemode` ones (the
 * default) in a group only codemode scripts reach, and `hidden` ones not at all. A server that cannot be listed on this
 * device is left out with a warning.
 */
export async function createMcpTools(
  servers: Readonly<Record<string, McpServerConfig>>,
  clients: McpClients,
) {
  const direct: ToolRegistration[] = [];
  const groups: ToolGroup[] = [];
  const warnings: string[] = [];
  const names = new Set<string>();
  const enabled = Object.entries(servers).filter(([, config]) => config.enabled !== false);
  const listings = await Promise.allSettled(
    enabled.map(([name, config]) => clients.listing(name, config)),
  );
  const namespaces = new Map<string, string>();
  enabled.forEach(([server, config], index) => {
    // Names that differ only in `-` and `_` would share their tools' names.
    const namespace = mcpNamespace(server);
    const other = namespaces.get(namespace);
    if (other !== undefined) {
      warnings.push(`MCP server ${server} is off: its name clashes with ${other}; rename one`);
      return;
    }
    namespaces.set(namespace, server);
    const settled = listings[index];
    if (settled?.status !== "fulfilled") {
      warnings.push(
        settled?.status === "rejected"
          ? settled.reason instanceof Error
            ? settled.reason.message
            : String(settled.reason)
          : `MCP server ${server} was not listed`,
      );
      return;
    }
    const listed: McpListing = settled.value;
    const deferred: ToolRegistration[] = [];
    const scripted: ToolRegistration[] = [];
    for (const item of listed.tools) {
      const wanted = toolExposure(config, item.name);
      // A provider refuses the whole request over a schema it can't take: only scripts get such a tool.
      const exposure =
        wanted === "hidden" || isMcpInputSchemaDeclarable(item.inputSchema) ? wanted : "codemode";
      if (exposure === "hidden") continue;
      const name = mcpToolName(server, item.name, (candidate) => names.has(candidate));
      names.add(name);
      const registration = tool(name, server, config, item, clients);
      if (exposure === "direct") direct.push(registration);
      else if (exposure === "deferred") deferred.push(registration);
      else scripted.push(registration);
    }
    const summary =
      mcpServerSummary(config.description, listed.instructions) ||
      `tools of the ${server} MCP server`;
    const details =
      listed.instructions === undefined ? {} : { details: async () => listed.instructions };
    if (deferred.length)
      groups.push({
        name: namespace,
        summary,
        tools: deferred,
        ...(config.preload === true ? { preload: true } : {}),
        ...details,
      });
    if (scripted.length)
      groups.push({
        name: namespace,
        summary,
        tools: scripted,
        codemode: true,
        ...details,
      });
  });
  return {
    extension: defineExtension({ name: "monchu.mcp-tools", tools: direct }),
    groups,
    warnings,
  };
}
