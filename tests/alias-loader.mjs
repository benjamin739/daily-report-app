import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

// Resolves the app's "@/..." imports, and package subpaths such as
// "next/server" that Node's native ESM resolver does not map to a file.
export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith("@/")) {
    const url = new URL(`../src/${specifier.slice(2)}.ts`, import.meta.url);
    return nextResolve(url.href, context);
  }

  try {
    return await nextResolve(specifier, context);
  } catch (error) {
    if (
      specifier.startsWith(".") ||
      specifier.startsWith("/") ||
      specifier.startsWith("node:") ||
      specifier.startsWith("file:")
    ) {
      throw error;
    }
    const require = createRequire(context.parentURL ?? import.meta.url);
    const resolved = require.resolve(specifier);
    return { url: pathToFileURL(resolved).href, shortCircuit: true };
  }
}
