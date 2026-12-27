import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFile, cp, lstat, mkdir, readdir, readFile, realpath, rmdir, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { build } from "esbuild";

// Official Node win-x64 executable and the corresponding distribution license.
const nodeVersion = "24.16.0";
const executableHash = "b3094d0b49f9ad602262a9921551737bb97637c05dd357a06ae98188d7290aa3";
const licenseHash = "4573185d56580da2b890ba34a85a409257640f1c5632eade4300137266194d18";
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const within = path => path && !isAbsolute(path) && !path.split(sep).includes("..");

// This distribution runs precompiled JavaScript and Windows x64 native addons.
// Keep runtime data files (PDF maps, fonts, WASM, SQL), package metadata and licenses.
export function runtimeFile(path, dependency) {
  if (/\.(?:d\.[cm]?ts(?:\.map)?|[cm]?js\.map)$/iu.test(path)) return false;
  const entry = path.replaceAll("\\", "/");
  // The PDF text and rendering workers do not ship the optional scripting sandbox.
  if (/(?:^|\/)pdfjs-dist\/wasm\/quickjs-eval\.(?:js|wasm)$/u.test(entry)) return false;
  if (dependency === "better-sqlite3") {
    if (entry.startsWith("prebuilds/") && entry.endsWith(".node")) return entry === "prebuilds/win32-x64.node";
    if (/^(?:src|deps)\/.*\.(?:c|cc|cpp|h|hpp)$/iu.test(entry)) return false;
  }
  if (dependency === "argon2" && entry.startsWith("prebuilds/") && entry.endsWith(".node")) {
    return entry.startsWith("prebuilds/win32-x64/");
  }
  return true;
}

async function stageComputeContracts(repoRoot, target) {
  const pkg = join(target, "node_modules/@academiccloud/compute-contracts");
  for (const name of ["package.json", "LICENSE.OpenCC.txt", "dist"]) {
    await cp(join(repoRoot, "compute-contracts", name), join(pkg, name), { recursive: true, filter: path => runtimeFile(path) });
  }
}

// The Electron workers dynamically open these three modules. Other Compute entry points run on the server.
export async function stageDesktopCompute(repoRoot, target) {
  await build({
    absWorkingDir: repoRoot, outdir: target,
    entryPoints: ["document-text", "member-book-pdf-worker", "local-research"].map(name => `compute/src/${name}.ts`),
    bundle: true, splitting: true, format: "esm", platform: "node", target: "node24", packages: "external",
  });
  // Bundle the local character-trigram model separately. Search and native PDF workers never load it.
  await build({ absWorkingDir: repoRoot, entryPoints: ["franc"], outfile: join(target, "ocr-language.mjs"),
    bundle: true, format: "esm", platform: "node", target: "node24" });
  await copyFile(join(repoRoot, "compute/scripts/member_paddle_offline.py"), join(target, "member_paddle_offline.py"));
  await stageComputeContracts(repoRoot, target);
  await stageLockedDependencies(repoRoot, target, "@academiccloud/compute-contracts");
  const modules = join(target, "node_modules");
  const runtimeCopy = { recursive: true, filter: path => runtimeFile(path) };
  for (const path of ["package.json", "LICENSE", "legacy/build/pdf.mjs", "legacy/build/pdf.worker.mjs", "cmaps", "standard_fonts", "wasm"]) {
    await cp(join(repoRoot, "node_modules/pdfjs-dist", path), join(modules, "pdfjs-dist", path), runtimeCopy);
  }
  for (const name of ["canvas", "canvas-win32-x64-msvc"]) {
    await cp(join(repoRoot, "node_modules/@napi-rs", name), join(modules, "@napi-rs", name), runtimeCopy);
  }
}

// NuGet creates a _._ file for each empty directory left by dependency filtering.
// Walk only our staged copies. Never follow links or remove a directory containing files.
export async function pruneEmptyRuntimeDirectories(directory) {
  let empty = true;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory() && await pruneEmptyRuntimeDirectories(path)) await rmdir(path);
    else empty = false;
  }
  return empty;
}

async function stageLockedDependencies(repoRoot, target, workspace, npmCli) {
  const npm = npmCli ?? process.env.npm_execpath ?? join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
  const listing = execFileSync(process.execPath, [npm, "ls", "--workspace", workspace, "--omit=dev", "--all", "--parseable", "--offline"],
    { cwd: repoRoot, encoding: "utf8", windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
  const locked = JSON.parse(await readFile(join(repoRoot, "package-lock.json"), "utf8")).packages;
  const dependencies = [];
  for (const item of listing.trim().split(/\r?\n/u)) {
    const path = relative(repoRoot, resolve(item));
    if (!path) continue;
    const key = path.split(sep).join("/");
    if (["node_modules/@academiccloud/backend", "node_modules/@academiccloud/compute-contracts"].includes(key)) continue;
    const record = locked[key];
    if (!within(path) || !path.split(sep).includes("node_modules") || record?.link || !record?.integrity
      || !within(relative(repoRoot, await realpath(item)))) throw new Error("Unexpected Core dependency: " + key);
    const pkg = JSON.parse(await readFile(join(item, "package.json"), "utf8"));
    if (pkg.version !== record.version) throw new Error("Installed Core dependency differs from the lockfile: " + key);
    const destination = key.replace(/^compute-contracts\/node_modules\//u, "node_modules/@academiccloud/compute-contracts/node_modules/");
    await cp(item, join(target, destination), { recursive: true, filter: async path => {
      const name = basename(path);
      // npm lists nested dependencies individually. Copy only locked package contents here.
      if (name === "node_modules" || name.startsWith(".") || /\.(?:pem|key|pfx)$/iu.test(name)) return false;
      if (!runtimeFile(relative(item, path), pkg.name)) return false;
      const type = await lstat(path);
      return type.isFile() || type.isDirectory();
    } });
    dependencies.push({ path: destination, version: record.version, integrity: record.integrity });
  }
  await pruneEmptyRuntimeDirectories(join(target, "node_modules"));
  return dependencies;
}

export async function bundleLocalCore(repoRoot, target) {
  // The workstation supplies the account's directory at runtime. Keep the server-only fallback out of the public package.
  const bundled = await build({
    absWorkingDir: repoRoot,
    entryPoints: { "local-runtime/entry": "backend/src/local-runtime/entry.ts",
      "contracts/bibliography-batches": "backend/src/contracts/bibliography-batches.ts" },
    outdir: target,
    bundle: true, splitting: true, format: "esm", platform: "node", target: "node24",
    packages: "external", external: ["*/database-directory.js", "*/capability-matrix.js"],
    chunkNames: "local-runtime/chunks/[name]-[hash]", metafile: true,
  });
  if (Object.keys(bundled.metafile.inputs).some(path => /^(?:handbook-(?:directory|capability-matrix)\.json|(?:database-directory|capability-matrix)\.[jt]s)$/u.test(basename(path)))) {
    throw new Error("The local Core imported the server-only member directory");
  }
}

export async function stageLocalCore(repoRoot, target, options = {}) {
  if (process.platform !== "win32" || process.arch !== "x64") throw new Error("The desktop runtime requires Windows x64.");
  const nodeBinary = options.nodeBinary ?? process.env.AC_DESKTOP_NODE_EXE ?? process.execPath;
  const license = join(repoRoot, "desktop/licenses/node-v" + nodeVersion + ".txt");
  if (sha(await readFile(nodeBinary)) !== executableHash || sha(await readFile(license)) !== licenseHash) {
    throw new Error("Use the official Node.js " + nodeVersion + " win-x64 node.exe (AC_DESKTOP_NODE_EXE) and matching license.");
  }
  await mkdir(target);
  await copyFile(nodeBinary, join(target, "node.exe"));
  await copyFile(license, join(target, "NODE-LICENSE.txt"));
  for (const path of ["backend/package.json", "database/migrations", "database/ruleset-admissions"]) {
    await cp(join(repoRoot, path), join(target, path), { recursive: true });
  }
  await bundleLocalCore(repoRoot, join(target, "backend/dist"));
  await stageComputeContracts(repoRoot, target);
  const dependencies = await stageLockedDependencies(repoRoot, target, "@academiccloud/backend", options.npmCli);
  await writeFile(join(target, "runtime-manifest.json"), JSON.stringify({ nodeVersion, executableHash, dependencies }, null, 2));
}
