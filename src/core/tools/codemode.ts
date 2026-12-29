import type { Models } from "@earendil-works/pi-ai";
import {
  CodemodeSandbox,
  type CodemodeRun,
  type CodemodeRunOptions,
} from "@earendil-works/pi-codemode";
import type { Extension, ToolExecutionApi, ToolRegistration } from "@earendil-works/pi-durable";
import { CODEMODE_TOOL_NAME, createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import type { Context } from "@earendil-works/chord/context";

/** How long a script without its own `timeout_ms` may run, so a hung one can't hold a worker and its messages. */
const SCRIPT_MS = 10 * 60_000;

class BoundedSandbox extends CodemodeSandbox {
  override start(code: string, options: CodemodeRunOptions): CodemodeRun {
    return super.start(code, { timeoutMs: SCRIPT_MS, ...options });
  }
}

const durable = createCodemodeExtension({ sandbox: new BoundedSandbox() });

/** For the model, beside Durable's account of `models.*`. Never the list itself: a description must not change. */
const PERMISSION =
  "`models.classify` and `models.generateImages` can cost the user money, so they run only the models the user allowed: `settings.scriptModels` in the home's config.json, as `provider/model` or `provider/*`. For those two types `models.getAvailableOfType` lists only allowed models. When none fits, ask the user, naming the model and its `cost` (dollars per million tokens; 0 can mean unknown), and add it only on their yes.";

/** Whether `allowed` (`settings.scriptModels`) names the model, by itself or by its provider. */
function allows(allowed: readonly string[], provider: string, id: string): boolean {
  return allowed.includes(`${provider}/${id}`) || allowed.includes(`${provider}/*`);
}

/** The models as a script's catalog calls see them: of the types it can spend on, only those allowed are available. */
function scriptModels(models: Models, allowed: readonly string[]): Models {
  const getAvailableOfType: Models["getAvailableOfType"] = async (type, provider, options) =>
    (await models.getAvailableOfType(type, provider, options)).filter(
      (model) => type === "chat" || allows(allowed, model.provider, model.id),
    );
  return new Proxy(models, {
    get: (target, key) => {
      if (key === "getAvailableOfType") return getAvailableOfType;
      const value: unknown = Reflect.get(target, key, target);
      const bound: unknown = typeof value === "function" ? value.bind(target) : value;
      return bound;
    },
  });
}

/** The code mode tool, whose catalog shows what scripts may use. */
function script(tool: ToolRegistration, allowed: readonly string[]): ToolRegistration {
  // The grammar variant stays off: see `createCodemode`.
  const { constrainedSampling: _grammar, ...rest } = tool;
  return {
    ...rest,
    description: `${tool.description.replace(
      "the input is the raw body of an async function (not JSON, no code fence)",
      "`code` is the body of an async function",
    )}\n${PERMISSION}`,
    execute: (args, api, context) =>
      tool.execute(args, { ...api, models: scriptModels(api.models, allowed) }, context),
  };
}

/** `models.classify()` or `models.generateImages()`: an internal tool that refuses a model the user didn't allow. */
function modelCall(tool: ToolRegistration, allowed: readonly string[]): ToolRegistration {
  const field = (model: unknown, key: string): unknown =>
    typeof model === "object" && model !== null ? Reflect.get(model, key) : undefined;
  return {
    ...tool,
    execute: (args, api: ToolExecutionApi, context: Context) => {
      const model = field(args, "model");
      const provider = field(model, "provider");
      const id = field(model, "id");
      // Without both, Durable refuses the call itself and says what a model looks like.
      if (typeof provider === "string" && typeof id === "string" && !allows(allowed, provider, id))
        throw new Error(
          `The user hasn't allowed scripts to use ${provider}/${id}. Allowed (settings.scriptModels in config.json): ${allowed.join(", ") || "none"}. Use one of those, or ask the user to allow this one`,
        );
      return tool.execute(args, api, context);
    },
  };
}

/**
 * Durable's code mode: scripts survive a restart, and each call they make is a tool call of its own, with the same
 * hooks, cancellation and replay rules as the model's. Their `models.classify()` and `models.generateImages()` can
 * charge the user, so they run only the models in `allowed`, checked where the call is made. That stops mistakes, not an
 * agent set on spending: agents edit the home's files, config.json included, and are told to ask first.
 *
 * Its grammar variant stays off: a conversation that knew `codemode` as a JSON tool keeps calling it as one when it is
 * declared again with a grammar, and pi-ai then refuses every later request over the call it can't replay. So the
 * description, written for the grammar, must not ask for bare source.
 */
export function createCodemode(allowed: readonly string[]): Extension {
  return {
    ...durable,
    tools: (durable.tools ?? []).map((tool) =>
      tool.name === CODEMODE_TOOL_NAME ? script(tool, allowed) : modelCall(tool, allowed),
    ),
  };
}
