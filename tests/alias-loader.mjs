import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const srcRoot = path.resolve(import.meta.dirname, "../src");

/**
 * Node's ESM loader does not read tsconfig paths, and this package has no
 * "type": "module" exports map for `next/server`. Rewrite those specifiers
 * so the route handler and the libraries it imports load under node:test.
 */
export async function resolve(specifier, context, nextResolve) {
  if (specifier === "next/server") {
    return nextResolve("next/server.js", context);
  }
  if (specifier.startsWith("@/")) {
    const base = path.join(srcRoot, specifier.slice(2));
    const candidates = [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      `${base}.js`,
      path.join(base, "index.ts"),
    ];
    const hit = candidates.find((candidate) => existsSync(candidate));
    if (!hit) {
      throw new Error(`Cannot resolve ${specifier}`);
    }
    return nextResolve(pathToFileURL(hit).href, context);
  }
  return nextResolve(specifier, context);
}
