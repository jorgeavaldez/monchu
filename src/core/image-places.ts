/**
 * Conversation views without their images' bytes, for clients that ask for the images they show: a transcript's images
 * are most of its bytes, and a phone shows few of them. Each image keeps its type and says where it is stored
 * (`ImagePlace`), which `RootClient.image` turns back into a thumbnail or the whole image.
 */
import type { ImageContent, Message, TextContent } from "@earendil-works/pi-ai";
import type { ConversationView, EntryRecord } from "@earendil-works/pi-durable";
import type { PlacedImage } from "../api/attachments.ts";
import { images } from "./tools/images.ts";

/**
 * A thumbnail's bounds: sharp at the size a transcript shows it (12 lines high, as wide as a phone) on a dense screen,
 * and about what a few replies weigh.
 */
const THUMBNAIL = { maxWidth: 1200, maxHeight: 600, maxBytes: 100_000 };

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

/** `placeImages` over a view: entries that did not change stay the same objects, and so does a list of them. */
export function placeViewImages(view: ConversationView): ConversationView {
  let entries = lists.get(view.entries);
  if (entries === undefined) {
    entries = view.entries.map(placeImages);
    lists.set(view.entries, entries);
  }
  return { ...view, entries };
}

/** An entry's image at `index`, whole or as a thumbnail; one no thumbnail can be made of comes whole. */
export async function storedImage(
  entry: EntryRecord | undefined,
  index: number,
  thumbnail: boolean,
): Promise<ImageContent> {
  const image = entry === undefined ? undefined : imagesOf(entry)[index];
  if (image === undefined) throw new Error("No such image");
  if (!thumbnail) return image;
  const small = await images.prepare(Buffer.from(image.data, "base64"), image.mimeType, THUMBNAIL);
  return small === undefined
    ? image
    : { type: "image", data: small.data, mimeType: small.mimeType };
}
