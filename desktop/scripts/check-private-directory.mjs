import { readdir, readFile } from "node:fs/promises";
import { join, basename, extname } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";

// Inspect first-party inputs before the public Electron ASAR and Squirrel archives are created.
export async function assertNoPublicHandbook(referencePath, roots) {
  const reference = JSON.parse(await readFile(referencePath, "utf8"));
  if (!Array.isArray(reference.entries) || reference.entries.length !== 1 ||
      reference.entries[0].id !== "hb-0000000000") {
    throw new Error("Expected only the synthetic directory in a generic build");
  }
  async function scan(path) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const file = join(path, entry.name);
      if (entry.isDirectory()) { await scan(file); continue; }
      if (!entry.isFile()) throw new Error("Unexpected packaged directory entry");
      if (/^handbook-(?:directory|capability-matrix)\.json(?:\.(?:br|gz))?$/iu.test(basename(file))) {
        throw new Error("Member handbook present in desktop package");
      }
      let bytes = await readFile(file);
      if (bytes[0] === 0x1f && bytes[1] === 0x8b) bytes = gunzipSync(bytes);
      else if (extname(file) === ".br") bytes = brotliDecompressSync(bytes);
      if (/hb-[0-9a-f]{10}/iu.test(bytes.toString("latin1"))) {
        throw new Error("Member directory ID present in package");
      }
    }
  }
  for (const root of roots) await scan(root);
}
