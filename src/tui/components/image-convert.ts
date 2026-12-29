/*
Adapted from Pi packages/coding-agent/src/utils/image-convert.ts.

MIT License

Copyright (c) 2025 Mario Zechner

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
import { compileImages, openImageJob, type ImageJob } from "@earendil-works/pi-images";
import { getCapabilities, type ImageTranscoder, setImageTranscoder } from "@earendil-works/pi-tui";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

/** The longest side the decoder takes: images convert at their own size. */
const MAX_SIDE = 65_535;

/**
 * Load Pi's image library and return a synchronous PNG transcoder for pi-tui's Kitty image rendering.
 * Returns undefined if the library cannot be loaded.
 */
async function loadPngTranscoder(): Promise<ImageTranscoder | undefined> {
  const wasm = createRequire(import.meta.url).resolve("@earendil-works/pi-images/pi-images.wasm");
  try {
    const module = await compileImages(new Uint8Array(await readFile(wasm)));
    let job: ImageJob | undefined = await openImageJob(module);
    return (base64Data) => {
      try {
        // Stored images are upright already, so there is no orientation to apply.
        const fitted = job?.fit(Buffer.from(base64Data, "base64"), MAX_SIDE, MAX_SIDE, 1);
        const png = fitted === undefined ? undefined : job?.png();
        return png === undefined ? null : Buffer.from(png).toString("base64");
      } catch {
        // An image the library traps on (out of memory) closes the job: this one shows as text, the next needs another.
        job = undefined;
        void openImageJob(module).then((opened) => {
          job = opened;
        });
        return null;
      }
    };
  } catch {
    return undefined;
  }
}

let pngTranscoderLoad: Promise<boolean> | undefined;
let pngTranscoderRegistered = false;

/**
 * On Kitty-protocol terminals, register Pi's image library as pi-tui's image transcoder so non-PNG images render.
 * Loads it once. `onRegistered` runs after registration so callers can re-render images that
 * showed text fallbacks; it is not called if the transcoder was already registered or cannot load.
 */
export function ensurePngTranscoder(onRegistered: () => void): void {
  if (pngTranscoderRegistered || getCapabilities().images !== "kitty") return;
  pngTranscoderLoad ??= loadPngTranscoder().then((transcoder) => {
    if (!transcoder) return false;
    setImageTranscoder(transcoder);
    pngTranscoderRegistered = true;
    return true;
  });
  void pngTranscoderLoad.then((registered) => {
    if (registered) onRegistered();
  });
}
