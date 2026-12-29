import type { ImageContent, Message } from "@earendil-works/pi-ai";
import {
  AgentDoc,
  defineExtension,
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
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { imageMimeType } from "../../api/attachments.ts";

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

/**
 * Where the original of a fitted image is kept: beside the user's attachments, named after the image that is stored in
 * its place, so whoever holds that one finds it.
 */
const originalFolder = (home: string, stored: string) =>
  join(home, "attachments", `original-${createHash("sha256").update(stored).digest("hex")}`);

/** Keeps `original` for the image `stored` replaces it with; what to tell the model about it. */
async function keepOriginal(home: string, stored: string, original: ImageContent) {
  try {
    const type = /^image\/([a-z0-9]+)/.exec(original.mimeType)?.[1] ?? "bin";
    const folder = originalFolder(home, stored);
    await mkdir(folder, { recursive: true });
    const path = join(folder, `original.${type}`);
    await writeFile(path, Buffer.from(original.data, "base64"));
    return `The original is saved at ${path}.`;
  } catch (error) {
    return `The original could not be saved: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** The original of a stored image that was fitted; the stored one itself when it wasn't, or the original is gone. */
export async function originalOf(home: string, stored: ImageContent): Promise<ImageContent> {
  const folder = originalFolder(home, stored.data);
  const [name] = await readdir(folder).catch(() => []);
  if (name === undefined) return stored;
  const bytes = await readFile(join(folder, name)).catch(() => undefined);
  const mimeType = bytes === undefined ? undefined : imageMimeType(bytes);
  return bytes === undefined || mimeType === undefined
    ? stored
    : { type: "image", data: bytes.toString("base64"), mimeType };
}

/** A tool result with each image as the model takes it, or undefined when they all are already. */
async function fitResult(
  home: string,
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
    const stored = fitted.content.find((each) => each.type === "image") ?? part;
    notes.push(...fitted.notes, await keepOriginal(home, stored.data, part));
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
function fitToolImages(home: string): HookRegistration {
  return hook(ToolTask, {
    afterTool: async (call, result, api, context) => {
      // A nested call's images go to the script that made it, not the model.
      if (call.parent !== undefined || !result.output?.some((part) => part.type === "image"))
        return undefined;
      const ref = (await api.snapshot(AgentDoc, api.conversationId, context))?.model;
      const model = ref === undefined ? undefined : api.models.getModel(ref.provider, ref.modelId);
      return fitResult(home, result, imageLimits(model));
    },
  });
}

/** The extension that fits and counts images (see `createImages`). */
export const IMAGES = "monchu.images";

/**
 * What a tool result's images go through before they are stored: fitted, then counted. After the plugins, so an image a
 * `tool_result` handler takes out leaves no original behind and one it adds is fitted too.
 */
export const createImages = (home: string) =>
  defineExtension({ name: IMAGES, hooks: [fitToolImages(home), ...imageBudget()] });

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
