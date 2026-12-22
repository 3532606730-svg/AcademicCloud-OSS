import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { createHash } from "node:crypto";
import { buildWindowsDistribution, powershell, stageSignTool } from "../scripts/package-windows.mjs";
import { checkOfficeImage } from "../scripts/stage-windows-office.mjs";
import { probeOffice } from "./office-pdf.mjs";
import { stageWindowsNotices } from "../scripts/stage-windows-notices.mjs";
import { runtimeFile } from "../scripts/stage-local-core.mjs";
import { fileURLToPath } from "node:url";

test("the installer check uses PowerShell 7 when present and the built-in one otherwise", () => {
  assert.equal(powershell({SystemRoot: "D:\\Windows"}, () => ({status: 0})), "pwsh.exe");
  assert.equal(powershell({SystemRoot: "D:\\Windows"}, () => ({status: null})),
    join("D:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));
});

test("PDF rendering assets retain codecs without shipping the optional scripting runtime", () => {
  for (const separator of ["/", "\\"]) {
    const keep = name => runtimeFile(["node_modules", "pdfjs-dist", "wasm", name].join(separator));
    for (const name of ["quickjs-eval.js", "quickjs-eval.wasm"]) assert.equal(keep(name), false);
    for (const name of ["jbig2.wasm", "openjpeg.wasm", "qcms_bg.wasm", "LICENSE_JBIG2"]) assert.equal(keep(name), true);
  }
});

test("Windows resources include licenses, reject missing notices and exclude unrelated files", async t => {
  const root = await mkdtemp(join(tmpdir(), "ac-notices-test-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  const notices = join(root, "notices");
  const repo = fileURLToPath(new URL("../../", import.meta.url));
  await stageWindowsNotices(repo, notices);
  for (const file of ["LICENSE", "legal/licenses/citeproc.txt", "legal/WINDOWS-NATIVE-NOTICES.md",
    "legal/licenses/CPL-1.0.txt", "legal/licenses/Setup-zlib-header.txt",
    "compute-contracts/LICENSE.OpenCC.txt", "frontend/public/prototype-fonts/source-OFL.txt"]) {
    assert.deepEqual(await readFile(join(notices,file)), await readFile(join(repo,file)));
  }
  await writeFile(join(notices, "legal", "draft.txt"), "private draft");
  await stageWindowsNotices(notices, join(root, "copy"));
  await assert.rejects(stat(join(root, "copy", "legal", "draft.txt")), {code:"ENOENT"});
  await rm(join(notices, "legal", "licenses", "citeproc.txt"));
  await assert.rejects(stageWindowsNotices(notices, join(root,"incomplete")), /citeproc/);
  await writeFile(join(notices,"legal","sources.json"), JSON.stringify({entries:[{notices:[],extra:["licenses/../draft.txt"]}]}));
  await assert.rejects(stageWindowsNotices(notices, join(root,"invalid")), /Invalid license path/);
});

test("packaged Office never searches the host and packaging rejects incomplete or modified runtimes", async t => {
  const root = await mkdtemp(join(tmpdir(), "ac-office-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(checkOfficeImage(undefined), /AC_WINDOWS_LIBREOFFICE_DIR/);
  await assert.rejects(checkOfficeImage("relative"), /AC_WINDOWS_LIBREOFFICE_DIR/);
  assert.equal(await probeOffice(root), null);
  for (const name of ["program", "share", "presets", "Fonts", "System64"]) await mkdir(join(root, name));
  for (const name of ["LICENSE.html", "license.txt", "CREDITS.fodt"]) await writeFile(join(root, name), "fixture");
  await assert.rejects(checkOfficeImage(root), { code: "ENOENT" });
  await writeFile(join(root, "NOTICE"), "fixture");
  await assert.rejects(checkOfficeImage(root), /Unexpected LibreOffice runtime/);
});

test("Windows packaging keeps only its products, retained diagnostics and caller-owned files", async t => {
  const root = await mkdtemp(join(tmpdir(), "ac-pack-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const previous = join(root, "windows-old");
  await mkdir(previous);
  const original = join(previous, "keep");
  await writeFile(original, "previous release");
  let lastRun, staging;
  async function buildApp(run, scratch) {
    lastRun = run;
    staging = scratch;
    await mkdir(join(scratch, "source"));
    await mkdir(join(scratch, "local-core"));
    const app = join(run, "AcademicCloud-win32-x64");
    await mkdir(app);
    await writeFile(join(app, "AcademicCloud.exe"), "packaged application");
    return app;
  }

  const { appDirectory } = await buildWindowsDistribution(root, buildApp);
  assert.equal(await readFile(join(appDirectory, "AcademicCloud.exe"), "utf8"), "packaged application");
  assert.deepEqual((await readdir(root)).sort(), [basename(lastRun), basename(previous)].sort());
  assert.deepEqual(await readdir(lastRun), ["AcademicCloud-win32-x64"]);

  const previousTemp = process.env.SQUIRREL_TEMP;
  async function install(run, scratch, app, env) {
    assert.equal(dirname(app), run);
    await assert.rejects(stat(staging), { code: "ENOENT" });
    assert.equal(dirname(scratch), root);
    assert.equal(env.SQUIRREL_TEMP, scratch);
    assert.equal(env.TMP, scratch);
    assert.equal(env.TEMP, scratch);
    assert.equal(process.env.SQUIRREL_TEMP, previousTemp);
    await mkdir(join(scratch, "tempa"));
    await mkdir(join(scratch, "vendor"));
    await writeFile(join(scratch, "vendor", "Squirrel-Releasify.log"), "this build");
    const output = join(run, "installer");
    await mkdir(output);
    const file = join(output, "AcademicCloud-Setup.exe");
    await writeFile(file, "installer output");
    return { installer: file };
  }
  const result = await buildWindowsDistribution(root, buildApp, install);
  assert.equal(await readFile(result.installer, "utf8"), "installer output");
  assert.deepEqual((await readdir(lastRun)).sort(), ["AcademicCloud-win32-x64", "installer"]);

  const injected = new Error("releasify failed");
  await assert.rejects(buildWindowsDistribution(root, buildApp, async (...args) => {
    await install(...args);
    throw injected;
  }), error => error === injected);
  assert.equal(await readFile(join(lastRun, "Squirrel-Releasify.log"), "utf8"), "this build");
  assert.equal(await readFile(join(lastRun, "installer", "AcademicCloud-Setup.exe"), "utf8"), "installer output");
  await assert.rejects(buildWindowsDistribution(root, async (_run, scratch) => {
    await mkdir(join(scratch, "local-core"));
    throw new Error("failed to stage");
  }), /failed to stage/u);
  assert.ok((await readdir(root)).every(name => name.startsWith("windows-")));
  assert.equal(await readFile(original, "utf8"), "previous release");
});

test("signed packaging requires an independently pinned replacement and stages only a matching copy", async t => {
  const root = await mkdtemp(join(tmpdir(), "ac-sign-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = join(root, "signtool.exe");
  const sdk = join(root, "sdk.exe");
  await writeFile(target, "legacy");
  await writeFile(sdk, "replacement");
  await stageSignTool(root, {});
  assert.equal(await readFile(target, "utf8"), "legacy");
  const env = { AC_WINDOWS_SIGN_PARAMS: "test", AC_WINDOWS_SIGNTOOL_EXE: sdk };
  const digest = value => createHash("sha256").update(value).digest("hex");
  await assert.rejects(stageSignTool(root, env), /require AC_WINDOWS_SIGNTOOL_EXE/);
  await assert.rejects(stageSignTool(root, { ...env, AC_WINDOWS_SIGNTOOL_SHA256: digest("legacy") }), /current Windows SDK/);
  await assert.rejects(stageSignTool(root, { ...env, AC_WINDOWS_SIGNTOOL_SHA256: digest("wrong") }), /does not match/);
  await writeFile(target, "legacy");
  await stageSignTool(root, { ...env, AC_WINDOWS_SIGNTOOL_SHA256: digest("replacement").toUpperCase() });
  assert.equal(await readFile(target, "utf8"), "replacement");
  assert.equal(await readFile(sdk, "utf8"), "replacement");
});
