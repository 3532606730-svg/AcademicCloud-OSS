import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, copyFile, cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { init, parse } from "es-module-lexer";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { buildDistribution } from "./distribution.mjs";
import { writeFile as writeDistribution } from "node:fs/promises";
import { packager } from "@electron/packager";
import { stageDesktopCompute, stageLocalCore } from "./stage-local-core.mjs";
import { checkOfficeImage, installWindowsOffice } from "./stage-windows-office.mjs";
import { stageWindowsNotices } from "./stage-windows-notices.mjs";
import { assertNoPublicHandbook } from "./check-private-directory.mjs";

const desktop = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
const nuget6144Sha256 = "aa972b8fc46f6eb0ca16475abcfedbb0233389f823361fc9e48bf6115396f716";

async function fileSha256(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}
/** PowerShell 7 when it is installed, otherwise the Windows PowerShell every Windows has. */
export function powershell(env = process.env, run = spawnSync) {
  const probe = run("pwsh.exe", ["-NoProfile", "-NonInteractive", "-Command", "exit 0"], { env, stdio: "ignore", windowsHide: true });
  return probe.status === 0 ? "pwsh.exe" : join(env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}
// NuGet and Squirrel use MAX_PATH. Allocate short scratch paths on the selected output drive.
async function withScratch(out, work) {
  const scratch = await mkdtemp(join(out, "ac-"));
  try {
    return await work(scratch);
  } finally {
    if (dirname(scratch) !== out) throw new Error("Invalid packaging scratch directory.");
    await rm(scratch, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
  }
}

export async function buildWindowsDistribution(out, buildApp, buildInstaller) {
  const root = resolve(out);
  await mkdir(root, { recursive: true });
  const run = await mkdtemp(join(root, "windows-"));
  const appDirectory = await withScratch(root, scratch => buildApp(run, scratch));
  if (!buildInstaller) return { appDirectory };

  const result = await withScratch(root, async scratch => {
    const env = { ...process.env, SQUIRREL_TEMP: scratch, TEMP: scratch, TMP: scratch };
    try {
      return await buildInstaller(run, scratch, appDirectory, env);
    } catch (error) {
      // Squirrel writes diagnostics beside its executable. Retain this build's log.
      try {
        await copyFile(join(scratch, "vendor", "Squirrel-Releasify.log"), join(run, "Squirrel-Releasify.log"));
      } catch (copyError) {
        if (copyError.code !== "ENOENT") console.error("Could not retain the Squirrel log", copyError.code);
      }
      console.error("Windows installer output in", run);
      throw error;
    }
  });
  return { appDirectory, ...result };
}

// Signed builds must use a separately pinned SDK tool, never the bundled Windows 7 binary.
// The expected digest comes from the release configuration, not from the supplied file.
export async function stageSignTool(vendor, env) {
  if (!env.AC_WINDOWS_SIGN_PARAMS?.trim()) return;
  const source = env.AC_WINDOWS_SIGNTOOL_EXE;
  const digest = env.AC_WINDOWS_SIGNTOOL_SHA256?.trim().toLowerCase();
  if (!source || !digest || !/^[a-f0-9]{64}$/u.test(digest)) {
    throw new Error("Signed builds require AC_WINDOWS_SIGNTOOL_EXE and AC_WINDOWS_SIGNTOOL_SHA256.");
  }
  const target = join(vendor, "signtool.exe");
  if (digest === await fileSha256(target)) throw new Error("Use a current Windows SDK instead of the bundled SignTool.");
  await copyFile(source, target);
  if (await fileSha256(target) !== digest) throw new Error("Staged SignTool does not match AC_WINDOWS_SIGNTOOL_SHA256.");
}

export async function buildSquirrelInstaller(run, scratch, appDirectory, env) {
  // The pinned Squirrel releasifier starts 7z.exe, while the npm package supplies architecture-specific names.
  const vendor = join(scratch, "vendor");
  await cp(join(require.resolve("electron-winstaller/package.json"), "..", "vendor"), vendor, {
    recursive: true, filter: path => !path.endsWith("Squirrel-Releasify.log"),
  });
  await copyFile(join(vendor, "7z-x64.exe"), join(vendor, "7z.exe"));
  await copyFile(join(vendor, "7z-x64.dll"), join(vendor, "7z.dll"));
  // The bundled NuGet 2.x can spill large parts to Windows isolated storage on the system drive.
  // A verified modern NuGet can pack the same nuspec for the pinned Squirrel releasifier.
  if (env.AC_WINDOWS_NUGET_EXE) {
    const stagedNuget = join(vendor, "nuget.exe");
    await copyFile(env.AC_WINDOWS_NUGET_EXE, stagedNuget);
    if (await fileSha256(stagedNuget) !== nuget6144Sha256) throw new Error("AC_WINDOWS_NUGET_EXE must be the pinned NuGet CLI 6.14.4 binary.");
  }
  await stageSignTool(vendor, env);
  const outputDirectory = join(run, "installer");
  const child = spawnSync(process.execPath, [join(desktop, "scripts", "squirrel-installer.mjs"), appDirectory, outputDirectory, vendor],
    { env, stdio: "inherit", windowsHide: true });
  if (child.status !== 0) throw child.error ?? new Error(`Squirrel installer exited with status ${child.status}.`);
  const verify = spawnSync(powershell(env), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(desktop, "scripts", "verify-squirrel-extraction.ps1"),
    "-InstallerDirectory", outputDirectory, "-Vendor", vendor, "-Scratch", scratch], { env, stdio: "inherit", windowsHide: true });
  if (verify.status !== 0) throw verify.error ?? new Error("Squirrel extraction did not match the full package.");
  return { installer: join(outputDirectory, "AcademicCloud-Setup.exe"), signingRequested: Boolean(env.AC_WINDOWS_SIGN_PARAMS?.trim()) };
}

async function main() {
  if (process.platform !== "win32") throw new Error("Build the Windows installer on Windows.");
  const config = JSON.parse(await readFile(join(desktop, "package.json"), "utf8"));
  const lock = JSON.parse(await readFile(join(desktop, "package-lock.json"), "utf8"));
  if (lock.version !== config.version || lock.packages[""].version !== config.version) {
    throw new Error("The desktop version must match its lockfile before packaging.");
  }
  const electronZipDir = process.env.AC_DESKTOP_ELECTRON_ZIP_DIR;
  if (electronZipDir) {
    const zipName = `electron-v${config.devDependencies.electron}-win32-x64.zip`;
    const checksums = JSON.parse(await readFile(join(dirname(require.resolve("electron/package.json")), "checksums.json"), "utf8"));
    if (await fileSha256(join(electronZipDir, zipName)) !== checksums[zipName]) throw new Error("Cached Electron ZIP does not match the pinned checksum.");
  }
  const out = process.env.AC_DESKTOP_OUTPUT_DIR || join(desktop, "out");
  const office = await checkOfficeImage(process.env.AC_WINDOWS_LIBREOFFICE_DIR);
  const result = await buildWindowsDistribution(out, async (run, scratch) => {
    const source = join(scratch, "source");
    await mkdir(source);
    await copyFile(join(desktop, "package.json"), join(source, "package.json"));
    await mkdir(join(source, "src"));
    for (const file of config.files) {
      await copyFile(join(desktop, file), join(source, file));
    }
    await writeDistribution(join(source,"distribution.json"), JSON.stringify(buildDistribution(process.argv.slice(2),process.env)));
    // Validate the staged main-process module graph before building either executable.
    await init;
    for (const file of config.files.filter(name => name.endsWith(".mjs"))) {
      const staged = join(source, file);
      const [imports] = parse(await readFile(staged, "utf8"));
      for (const specifier of imports) {
        if (specifier.n?.startsWith(".")) await access(resolve(dirname(staged), specifier.n));
      }
    }
    const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
    const notices = join(scratch, "notices");
    await stageWindowsNotices(repoRoot, notices);
    const localCore = join(scratch, "local-core");
    await stageLocalCore(repoRoot, localCore);
    await stageDesktopCompute(repoRoot, join(source, "compute-runtime"));
    const frontend = fileURLToPath(new URL("../../frontend/", import.meta.url));
    const vite = join(dirname(createRequire(join(frontend, "package.json")).resolve("vite/package.json")), "bin", "vite.js");
    for (const [name, directory] of [["desktop-catalog", "research-runtime"], ["offline", "offline"], ["workstation", "workstation"]]) {
      const result = spawnSync(process.execPath, [vite, "build", "--config", `vite.${name}.config.ts`, "--outDir", join(source, directory)],
        { cwd: frontend, stdio: "inherit", windowsHide: true });
      if (result.status !== 0) throw result.error ?? new Error(`The desktop ${name} build failed.`);
    }
    await assertNoPublicHandbook(join(repoRoot, "backend/src/directory/handbook-directory.json"),
      [join(localCore, "backend/dist"), join(localCore, "database"), source]);

    const [appDirectory] = await packager({
      dir: source, out: run, tmpdir: scratch, name: "AcademicCloud", executableName: "AcademicCloud",
      icon: join(desktop, "src", "academiccloud.ico"),
      appVersion: config.version, electronVersion: config.devDependencies.electron,
      ...(electronZipDir ? { electronZipDir } : {}),
      platform: "win32", arch: "x64", extraResource: [localCore, notices], asar: { unpackDir: "**/canvas-win32-x64-msvc" }, prune: false,
      win32metadata: { CompanyName: "AcademicCloud", ProductName: config.productName },
    });
    // Install once, outside app.asar, in the versioned Squirrel app directory.
    await installWindowsOffice(office, join(appDirectory, "resources"));
    return appDirectory;
  }, process.argv.includes("--app-only") ? undefined : buildSquirrelInstaller);
  console.log(JSON.stringify(result));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
