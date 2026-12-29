/** Images for Kitty terminals, which draw only PNG: any other is converted by Pi's image library in a worker thread. */
import type { ImageContent } from "@earendil-works/pi-ai";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import { getCapabilities } from "@earendil-works/pi-tui";

type Conversion = { png: ImageContent | undefined; done: Promise<void> };

let images: ReturnType<typeof createNodePiImages> | undefined;
const conversions = new WeakMap<ImageContent, Conversion>();

async function toPng(image: ImageContent): Promise<ImageContent | undefined> {
  const processor = await (images ??= createNodePiImages());
  // Declared as BMP, which no terminal or provider takes: the processor then always makes a PNG, upright, at its size.
  const png = await processor.prepare(Buffer.from(image.data, "base64"), "image/bmp", {
    maxWidth: 65_535,
    maxHeight: 65_535,
    maxBytes: Infinity,
  });
  return png === undefined ? undefined : { type: "image", data: png.data, mimeType: png.mimeType };
}

/**
 * The image as this terminal draws it. One to convert comes back as it is, which shows as text, and `ready` runs once
 * its PNG is there to ask for again; it never runs for one that can't be converted.
 */
export function drawable(image: ImageContent, ready: () => void): ImageContent {
  if (image.mimeType === "image/png" || getCapabilities().images !== "kitty") return image;
  let conversion = conversions.get(image);
  if (conversion === undefined) {
    const started: Conversion = { png: undefined, done: Promise.resolve() };
    started.done = toPng(image).then(
      (png) => {
        started.png = png;
      },
      () => {},
    );
    conversions.set(image, started);
    conversion = started;
  }
  const { png, done } = conversion;
  if (png !== undefined) return png;
  void done.then(() => {
    if (conversion.png !== undefined) ready();
  });
  return image;
}
