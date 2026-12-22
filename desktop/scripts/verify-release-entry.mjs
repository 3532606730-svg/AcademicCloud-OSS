import { open } from "node:fs/promises";
import { installerLimit, latestSquirrelRelease, manifestLimit } from "../src/windows-release.mjs";

// Apply the same size and version selection rules as the desktop updater.
// Distribution builds additionally require exactly one matching full entry.
const [path, expected, setupBytes, packageBytes] = process.argv.slice(2);
const validSize = size => Number.isSafeInteger(size) && size > 0 && size <= installerLimit;
if (!validSize(Number(setupBytes)) || !validSize(Number(packageBytes))) process.exitCode = 1;
else {
  const file = await open(path, "r");
  try {
    if ((await file.stat()).size > manifestLimit) throw new Error("oversized manifest");
    const release = latestSquirrelRelease(await file.readFile("utf8"), expected);
    if (release.version !== expected || release.packageBytes !== Number(packageBytes)) throw new Error("unexpected full release");
    console.log(release.hash);
  } catch {
    process.exitCode = 1;
  } finally {
    await file.close();
  }
}
