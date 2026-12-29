import type { ImageContent, Message } from "@earendil-works/pi-ai";
import {
  AgentDoc,
  GenerationTask,
  hook,
  ToolTask,
  type ConversationId,
  type HookRegistration,
  type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import { fitImages } from "@earendil-works/pi-durable/images/fit";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import {
  imageLimits,
  type ImageLimits,
  type ImageProcessor,
} from "@earendil-works/pi-durable/tools";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Base64 bytes of images one conversation may hold. Anthropic rejects requests over 32 MB, and Durable keeps tool
 * results for good, so a conversation past that would fail every later request. This leaves room for text.
 */
export const IMAGE_BUDGET_BYTES = 20 * 1024 * 1024;

/**
 * Pi's image processor in a worker thread that exits when idle, for every image a model or a client gets. Host code,
 * loaded once, so reloads share it; the worker starts only with the first image.
 */
let processor: Promise<ImageProcessor> | undefined;
export const images: ImageProcessor = {
  prepare: async (bytes, mimeType, limits) =>
    (await (processor ??= createNodePiImages())).prepare(bytes, mimeType, limits),
};

/** An image as its tool returned it, saved where the agent can read it; what to tell the model about it. */
async function saveOriginal(image: ImageContent): Promise<string> {
  try {
    const type = /^image\/([a-z0-9]+)/.exec(image.mimeType)?.[1] ?? "bin";
    const path = join(await mkdtemp(join(tmpdir(), "monchu-image-")), `original.${type}`);
    await writeFile(path, Buffer.from(image.data, "base64"));
    return `The original is saved at ${path}.`;
  } catch (error) {
    return `The original could not be saved: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** A tool result with each image as the model takes it, or undefined when they all are already. */
async function fitResult(
  tool: string,
  result: ToolExecutionResult,
  limits: ImageLimits,
): Promise<ToolExecutionResult | undefined> {
  const output: NonNullable<ToolExecutionResult["output"]>[number][] = [];
  const notes: string[] = [];
  for (const part of result.output ?? []) {
    const fitted = part.type === "image" ? await fitImages([part], limits, images) : undefined;
    if (part.type !== "image" || fitted?.kind !== "fitted") {
      output.push(part);
      continue;
    }
    output.push(...fitted.content);
    notes.push(...fitted.notes);
    // `codemode` saves the images a script shows and names each file itself.
    if (tool !== "codemode") notes.push(await saveOriginal(part));
  }
  if (notes.length === 0) return undefined;
  return {
    ...result,
    output,
    diagnostics: [
      ...(result.diagnostics ?? []),
      { severity: "info", code: "image", message: notes.join(" ") },
    ],
  };
}

/**
 * Fits the images of every tool's result to the conversation model's limits before they are stored, as `read` does its
 * own: one the provider refuses would fail every later request. An image already within them stays byte for byte; the
 * original of a changed one is kept in a file the result names.
 */
export function fitToolImages(): HookRegistration {
  return hook(ToolTask, {
    afterTool: async (call, result, api, context) => {
      // A nested call's images go to the script that made it, not the model.
      if (call.parent !== undefined || !result.output?.some((part) => part.type === "image"))
        return undefined;
      const ref = (await api.snapshot(AgentDoc, api.conversationId, context))?.model;
      const model = ref === undefined ? undefined : api.models.getModel(ref.provider, ref.modelId);
      return fitResult(call.name, result, imageLimits(model));
    },
  });
}

export function imageBytes(messages: readonly Message[]): number {
  let bytes = 0;
  for (const message of messages) {
    if (typeof message.content === "string") continue;
    for (const part of message.content) if (part.type === "image") bytes += part.data.length;
  }
  return bytes;
}

const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/**
 * Refuses a tool result's images once the conversation's images would pass the budget, keeping its text: a refusal is
 * cache-safe and leaves the conversation working. The count comes from each request's context, so images that
 * compaction dropped no longer count; images in one round of calls add up as they pass.
 */
export function imageBudget(budget = IMAGE_BUDGET_BYTES): HookRegistration[] {
  // Per conversation: image bytes as of its last request, plus images let through since.
  const held = new Map<ConversationId, number>();
  return [
    hook(GenerationTask, {
      beforeRequest: ({ messages }, api) => {
        held.set(api.conversationId, imageBytes(messages));
        return undefined;
      },
    }),
    hook(ToolTask, {
      afterTool: (call, result, api): ToolExecutionResult | undefined => {
        const output = result.output;
        // A nested call's images go to the script that made it, not the model.
        if (output === undefined || call.parent !== undefined) return undefined;
        const adding = output.reduce(
          (sum, part) => sum + (part.type === "image" ? part.data.length : 0),
          0,
        );
        if (adding === 0) return undefined;
        const holding = held.get(api.conversationId) ?? 0;
        if (holding + adding <= budget) {
          held.set(api.conversationId, holding + adding);
          return undefined;
        }
        return {
          ...result,
          isError: true,
          output: [
            ...output.filter((part) => part.type !== "image"),
            {
              type: "text",
              text: `Image refused: this conversation already holds ${megabytes(holding)} of images and this one adds ${megabytes(adding)}, past its ${megabytes(budget)} budget (requests over 32 MB fail for good). Hand image work to a fresh worker, or combine screenshots into one contact sheet.`,
            },
          ],
        };
      },
    }),
  ];
}
