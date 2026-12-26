/*
Ported from @earendil-works/chord 1.3.0 (src/node/loader.ts):
https://github.com/earendil-works/pi/tree/main/packages/chord
Copyright (c) 2026 Earendil Inc.
MIT License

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
/**
 * Fresh copies of modules, for `/reload`: each load imports the given modules under a new query, and with them the
 * modules they import from their own directories, so an edit anywhere under those directories takes effect without a
 * restart. Modules outside them (packages, shared code) stay single instances. Node can't unload modules, so the old
 * copies stay until the process exits: a `/restart` clears them.
 *
 * Ported from `@earendil-works/chord` 1.3.0's `nodeLoader`, which Chord dropped when it left loading plugins to apps.
 */
import { registerHooks } from "node:module";

const PARAM = "monchu-reload";

/** Directory URLs (trailing slash) of loaded modules; their files are imported anew at each load. */
const roots = new Set<string>();
let hooked = false;
let generation = 0;

/**
 * A query on the entry URL only imports the entry module anew: its relative imports would resolve to cached copies.
 * This hook carries the load's query from a fresh parent to its children inside a loaded module's directory.
 */
function hook(): void {
  if (hooked) return;
  hooked = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const result = nextResolve(specifier, context);
      const version =
        context.parentURL === undefined ? null : new URL(context.parentURL).searchParams.get(PARAM);
      if (version === null || !result.url.startsWith("file:")) return result;
      const url = new URL(result.url);
      if (url.searchParams.has(PARAM) || ![...roots].some((root) => url.href.startsWith(root)))
        return result;
      url.searchParams.set(PARAM, version);
      return { ...result, url: url.href };
    },
  });
}

/**
 * Imports fresh copies of `modules` (file URLs), in order, as one load: a module importing another's directory gets
 * this load's copy, whatever the order. A module that does not parse says where.
 */
export async function freshImport(modules: readonly URL[]): Promise<unknown[]> {
  hook();
  const version = String(++generation);
  const urls = modules.map((module) => {
    const url = new URL(module.href);
    url.search = "";
    return url;
  });
  for (const url of urls) roots.add(new URL(".", url).href);
  const loaded: unknown[] = [];
  for (const url of urls) {
    url.searchParams.set(PARAM, version);
    try {
      loaded.push(await import(url.href));
    } catch (error) {
      // Node keeps where a module failed to parse only in the first line of the stack, which a reload's error drops.
      const where = error instanceof SyntaxError ? error.stack?.split("\n", 1)[0] : undefined;
      if (!(error instanceof SyntaxError) || where === undefined || where.startsWith("SyntaxError"))
        throw error;
      throw new SyntaxError(`${where}: ${error.message}`, { cause: error });
    }
  }
  return loaded;
}
