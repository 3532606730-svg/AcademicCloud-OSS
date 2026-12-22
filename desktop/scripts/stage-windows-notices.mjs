import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

// Only declared notices belong in the distributable, never a recursive copy of legal/.
export async function stageWindowsNotices(root, destination) {
  const files = new Set([
    "LICENSE", "legal/THIRD-PARTY-NOTICES.md", "legal/SOURCE-ASSET-NOTICES.md",
    "legal/WINDOWS-NATIVE-NOTICES.md", "legal/DEPENDENCY-NOTICES.txt", "legal/sources.json",
    "legal/licenses/MIT.txt", "legal/licenses/AGPL-3.0-only.txt", "legal/licenses/Electron-45.5.0.txt",
    "legal/licenses/electron-winstaller-5.4.4.txt", "legal/licenses/electron-packager-20.3.1.txt",
    "legal/licenses/Squirrel-2.0.1-COPYING.txt", "desktop/licenses/node-v24.16.0.txt",
    "legal/licenses/CPL-1.0.txt", "legal/licenses/WTL-9.0-header.txt",
    "legal/licenses/Setup-zlib-header.txt", "legal/licenses/StubExecutable-semver-MIT.txt",
    "frontend/public/prototype-fonts/inter-OFL.txt", "frontend/public/prototype-fonts/source-OFL.txt",
    "compute-contracts/LICENSE.OpenCC.txt",
  ]);
  const read = async name => {
    const path = join(root, name);
    const info = await lstat(path);
    if (!info.isFile() || !info.size) throw new Error("Invalid notice: " + name);
    return readFile(path);
  };
  const { entries } = JSON.parse(await read("legal/sources.json"));
  if (!Array.isArray(entries) || !entries.length) throw new Error("Missing third-party sources");
  const notices = (await read("legal/DEPENDENCY-NOTICES.txt")).toString();
  for (const entry of entries) {
    for (const { id } of entry.notices) {
      if (!notices.includes("===== " + id + " ")) throw new Error("Missing notice: " + id);
    }
    for (const name of entry.extra) {
      if (!/^licenses\/[\w@.-]+\.txt$/.test(name)) throw new Error("Invalid license path: " + name);
      files.add("legal/" + name);
    }
  }
  if (!(await read("LICENSE")).equals(await read("legal/licenses/AGPL-3.0-only.txt"))) {
    throw new Error("Project license mismatch");
  }
  await mkdir(destination);
  for (const name of files) {
    const output = join(destination, name);
    await mkdir(dirname(output), {recursive:true});
    await writeFile(output, await read(name), {flag:"wx"});
  }
}
