/**
 * Conversation views without their images' bytes, for clients that ask for the images they show: a transcript's images
 * are most of its bytes, and a phone shows few of them. Each image keeps its type and says where it is stored
 * (`ImagePlace`), which `RootClient.image` turns back into a thumbnail or the whole image.
 */
import type { ImageContent, Message, TextContent } from "@earendil-works/pi-ai";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ConversationView, EntryRecord, JsonObject } from "@earendil-works/pi-durable";
import type { PlacedImage } from "../api/attachments.ts";
import { images, originalOf } from "./tools/images.ts";

/**
 * A thumbnail's bounds: sharp at the size a transcript shows it (12 lines high, as wide as a phone) on a dense screen,
 * and about what a few replies weigh.
 */
const THUMBNAIL = { maxWidth: 1200, maxHeight: 600, maxBytes: 100_000 };
/** One with transparency, which JPEG would fill in: small enough that any fits as a PNG. */
const TRANSPARENT = { maxWidth: 600, maxHeight: 300, maxBytes: 1_000_000 };

/** An entry's images in order; an image's place is its index here. */
const imagesOf = (entry: EntryRecord): ImageContent[] =>
  (entry.model ?? []).flatMap((message) =>
    typeof message.content === "string"
      ? []
      : message.content.flatMap((part) => (part.type === "image" ? [part] : [])),
  );

const placed = new WeakMap<EntryRecord, EntryRecord>();

/** An entry with its images' places for their bytes; the same entry gives the same object. */
export function placeImages(entry: EntryRecord): EntryRecord {
  if (imagesOf(entry).length === 0) return entry;
  const known = placed.get(entry);
  if (known !== undefined) return known;
  let index = 0;
  const place = (part: TextContent | ImageContent): TextContent | PlacedImage =>
    part.type === "image"
      ? { ...part, data: "", place: { entry: entry.id, index: index++ } }
      : part;
  const model = (entry.model ?? []).map((message): Message => {
    if (message.role === "user" && typeof message.content !== "string")
      return { ...message, content: message.content.map(place) };
    if (message.role === "toolResult") return { ...message, content: message.content.map(place) };
    return message;
  });
  const light = { ...entry, model };
  placed.set(entry, light);
  return light;
}

const lists = new WeakMap<readonly EntryRecord[], readonly EntryRecord[]>();
const bare = new WeakMap<object, JsonValue>();

/** `value` with no image's bytes in it: queued messages, which clients show as text. The same value gives the same one. */
function withoutImages(value: JsonValue): JsonValue {
  if (typeof value !== "object" || value === null) return value;
  const known = bare.get(value);
  if (known !== undefined) return known;
  const light = Array.isArray(value)
    ? value.map(withoutImages)
    : Object.fromEntries(
        Object.entries(value).map(([key, each]) => [
          key,
          key === "data" && value.type === "image" ? "" : withoutImages(each),
        ]),
      );
  bare.set(value, light);
  return light;
}

/** A view without its images' bytes: what did not change stays the same objects. */
export function placeViewImages(view: ConversationView): ConversationView {
  let entries = lists.get(view.entries);
  if (entries === undefined) {
    entries = view.entries.map(placeImages);
    lists.set(view.entries, entries);
  }
  const queue = withoutImages(view.docs["pi.inbox"] ?? null);
  return {
    ...view,
    entries,
    docs: isObject(queue) ? { ...view.docs, "pi.inbox": queue } : view.docs,
  };
}

const isObject = (value: JsonValue): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether a PNG has only opaque pixel formats: gray or RGB, which Pi's encoder writes when no pixel is transparent. */
const opaquePng = (data: string) =>
  [0, 2].includes(Buffer.from(data.slice(0, 40), "base64")[25] ?? 0);

/** A thumbnail of an image, or the image itself when none can be made. */
async function thumbnailOf(image: ImageContent): Promise<ImageContent> {
  const bytes = Buffer.from(image.data, "base64");
  const as = (made: { data: string; mimeType: string }): ImageContent => ({
    type: "image",
    data: made.data,
    mimeType: made.mimeType,
  });
  const small = await images.prepare(bytes, image.mimeType, THUMBNAIL);
  if (small === undefined) return image;
  if (small.mimeType !== "image/jpeg" || image.mimeType === "image/jpeg") return as(small);
  const clear = await images.prepare(bytes, image.mimeType, TRANSPARENT);
  const opaque = clear === undefined || (clear.mimeType === "image/png" && opaquePng(clear.data));
  return as(opaque ? small : clear);
}

/** An entry's image at `index`: a thumbnail of it, or whole, as its tool returned it. */
export async function storedImage(
  home: string,
  entry: EntryRecord | undefined,
  index: number,
  thumbnail: boolean,
): Promise<ImageContent> {
  const image = entry === undefined ? undefined : imagesOf(entry)[index];
  if (image === undefined) throw new Error("No such image");
  return thumbnail ? thumbnailOf(image) : originalOf(home, image);
}
