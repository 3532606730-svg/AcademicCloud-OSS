import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

const windows = process.platform === "win32";
const failed = code => Object.assign(new Error(code), { code });
export const OFFICE_RELEASE = "LibreOffice 26.2.4.2 0229ac93fcf0d7cbc6376066c6f35021cef002dc";

async function findOffice(resources) {
  if (resources !== undefined) {
    // Never bind a packaged Windows export to a machine-wide or PATH installation.
    if (!isAbsolute(resources)) throw failed("office_unavailable");
    const file = join(resources, "office", "program", "soffice.com");
    return await access(file, constants.X_OK).then(() => file, () => null);
  }
  const folders = (process.env.PATH ?? "").split(delimiter).filter(isAbsolute);
  if (windows) {
    for (const base of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]) {
      if (base && isAbsolute(base)) folders.unshift(join(base, "LibreOffice", "program"));
    }
  }
  if (process.platform === "darwin") folders.unshift("/Applications/LibreOffice.app/Contents/MacOS");
  for (const folder of new Set(folders)) {
    const file = join(folder, windows ? "soffice.com" : "soffice");
    if (await access(file, constants.X_OK).then(() => true, () => false)) return file;
  }
  return null;
}

function runOffice(file, args, timeoutMs, cwd, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    if (windows) {
      // The launcher's Python/UNO helpers and DLLs must come from this same image.
      for (const key of Object.keys(env)) {
        if (/^(PATH|PYTHONHOME|PYTHONPATH|UNO_PATH|URE_BOOTSTRAP|UNO_TYPES|UNO_SERVICES)$/iu.test(key)) delete env[key];
      }
      env.PATH = [dirname(file), join(process.env.SystemRoot, "System32"), process.env.SystemRoot].join(delimiter);
      env.PYTHONDONTWRITEBYTECODE = "1";
    }
    const child = spawn(file, args, { cwd, env, windowsHide: true, detached: !windows, stdio: ["ignore", "pipe", "ignore"] });
    let output = "", expired = false;
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      if (!child.pid) return;
      if (windows) {
        // Only this conversion's launcher and its children, with a unique office profile.
        const killer = spawn(join(process.env.SystemRoot, "System32", "taskkill.exe"),
          ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        killer.on("error", () => child.kill());
      } else {
        try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill(); }
      }
    };
    const timer = setTimeout(() => { expired = true; stop(); }, timeoutMs);
    signal?.addEventListener("abort", stop, { once: true });
    child.stdout.on("data", chunk => { if (output.length < 512) output += chunk.toString().slice(0, 512 - output.length); });
    child.on("error", () => { clearTimeout(timer); reject(failed("office_unavailable")); });
    child.on("close", code => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      if (signal?.aborted) reject(failed("cancelled"));
      else if (expired || code !== 0) reject(failed(expired ? "office_timeout" : "office_conversion_failed"));
      else resolve(output.trim());
    });
  });
}

let cachedOffice, checkingOffice;

export async function probeOffice(resources) {
  const file = await findOffice(resources);
  if (!file) return null;
  const root = await mkdtemp(join(tmpdir(), "academiccloud-office-check-"));
  try {
    const version = await runOffice(file, ["-env:UserInstallation=" + pathToFileURL(join(root, "profile")).href,
      "--headless", "--version"], 30_000, root);
    if (!version.startsWith("LibreOffice ")) return null;
    const folder = dirname(file);
    const python = windows && await Promise.all(["python.exe","uno.py","pyuno.pyd"].map(name => access(join(folder,name))))
      .then(() => true, () => false) ? join(folder,"python.exe") : undefined;
    if (resources !== undefined && (version !== OFFICE_RELEASE || !python)) return null;
    return { file, version:version.split(/[\r\n]/u)[0].slice(0,100), python };
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
  }
}

export async function localOfficeEngine(refresh = false) {
  if (cachedOffice && !refresh) return cachedOffice;
  const packaged = windows && process.versions.electron && (await import("electron")).app.isPackaged;
  checkingOffice ??= probeOffice(packaged ? process.resourcesPath : undefined)
    .catch(() => null).then(value => (cachedOffice = value)).finally(() => { checkingOffice = null; });
  return checkingOffice;
}

// The caller supplies a newly generated manuscript DOCX, never an original selected binary.
export async function renderOfficePdf(docx, engine, signal, refreshLayout = false, tocLinks = [], columnLayouts = []) {
  signal?.throwIfAborted();
  const root = await mkdtemp(join(tmpdir(), "academiccloud-office-"));
  try {
    const profile = join(root, "profile");
    await mkdir(join(profile, "user"), { recursive: true, mode: 0o700 });
    const conf = '<?xml version="1.0"?><oor:items xmlns:oor="http://openoffice.org/2001/registry">'
      + '<item oor:path="/org.openoffice.Office.Jobs/Jobs/org.openoffice.Office.Jobs:Job[\'UpdateCheck\']/Arguments"><prop oor:name="AutoCheckEnabled" oor:op="fuse"><value>false</value></prop></item>'
      + '<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop></item></oor:items>';
    await writeFile(join(profile, "user", "registrymodifications.xcu"), conf, { mode: 0o600 });
    const input = join(root, "manuscript.docx");
    await writeFile(input, docx, { flag: "wx", mode: 0o600 });
    if ((refreshLayout || tocLinks.length || columnLayouts.length) && engine.python) {
      if (columnLayouts.length) await writeFile(join(root, "columns.json"), JSON.stringify(columnLayouts), {flag:"wx",mode:0o600});
      // The packaged script lives in app.asar. Only the current conversion
      // directory and the Python runtime shipped with this Office are used.
      const helper = join(root, "office-pagination.py");
      await writeFile(helper, await readFile(new URL("./office-pagination.py", import.meta.url)), {flag:"wx",mode:0o600});
      await runOffice(engine.python, ["-I","-B",helper,engine.file,tocLinks.map(Number).join("")], 120_000, root, signal);
    } else await runOffice(engine.file, ["-env:UserInstallation=" + pathToFileURL(profile).href, "--headless", "--nologo", "--norestore",
      "--convert-to", "pdf:writer_pdf_Export", "--outdir", root, input], 120_000, root, signal);
    const output = join(root, "manuscript.pdf");
    const info = await stat(output).catch(() => null);
    if (!info?.isFile() || info.size < 8 || info.size > 128 * 1024 * 1024) throw failed("office_conversion_failed");
    const pdf = await readFile(output);
    if (!pdf.subarray(0, 5).equals(Buffer.from("%PDF-"))) throw failed("office_conversion_failed");
    return pdf;
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
  }
}
