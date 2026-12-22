import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, readdir, writeFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { OFFICE_RELEASE, probeOffice } from "../src/office-pdf.mjs";

// The x64 administrative image is extracted from the signed TDF Windows MSI.
// Pin the actual deployed bytes, not a mutable path, file count or version label.
const imageDigest = "bbdbb8e4b9706edcd0c4e4f5fad029508f0420a6ae364eea860df07d73d1012a";
const writerDigest = "db2d4d37bd7a07c258d1412a58e13a905cd9f17dbda10d7b713ef2cc8397c629";
const notices = ["LICENSE.html", "license.txt", "NOTICE", "CREDITS.fodt"];
const roots = ["program", "share", "presets", "Fonts", "System64", ...notices];

async function imageFiles(root) {
  if (!root || !isAbsolute(root)) throw new Error("Set AC_WINDOWS_LIBREOFFICE_DIR to the absolute LibreOffice 26.2.4.2 x64 administrative image path.");
  const files = new Map();
  async function visit(relative) {
    // Omit third-party extensions, local Python caches and developer launchers.
    if (relative === "share/extensions" || relative.endsWith("/__pycache__") ||
        relative === "program/soffice-safe.cmd" || relative.endsWith(".pyc")) return;
    const path = join(root, relative);
    const stat = await lstat(path);
    if (stat.isDirectory()) {
      for (const child of await readdir(path)) await visit(relative + "/" + child);
      return;
    }
    if (!stat.isFile()) throw new Error("Unexpected link or special file in the Office image.");
    // Private VC++ runtime and Writer fonts only. Never register them with Windows.
    const target = relative.replace(/^System64\//u, "program/").replace(/^Fonts\//u, "share/fonts/truetype/");
    if (files.has(target)) throw new Error("Duplicate Office component path.");
    files.set(target, path);
  }
  for (const name of roots) await visit(name);
  return files;
}

async function digestFiles(files, destination) {
  const digest = createHash("sha256");
  const directories = new Set();
  for (const name of [...files.keys()].sort()) {
    const from = files.get(name);
    const path = destination ? join(destination, name) : from;
    if (destination) {
      const directory = dirname(path);
      if (!directories.has(directory)) {
        await mkdir(directory, { recursive: true });
        directories.add(directory);
      }
      await copyFile(from, path);
    }
    const hash = createHash("sha256");
    for await (const bytes of createReadStream(path)) hash.update(bytes);
    digest.update(name).update("\0").update(hash.digest());
  }
  return digest.digest("hex");
}

export async function checkOfficeImage(root) {
  const files = await imageFiles(root);
  const digest = await digestFiles(files);
  if (digest !== imageDigest) throw new Error("Unexpected LibreOffice runtime or license files. Image SHA-256 " + digest);
  // Squirrel 2.0.1 stops streaming at stored nested ZIPs in Impress templates.
  // Validate the full image first, then stage only the Writer distribution.
  for (const name of files.keys()) if (name.startsWith("share/template/common/presnt/")) files.delete(name);
  return files;
}

export async function installWindowsOffice(files, resources) {
  const target = join(resources, "office");
  await mkdir(target);
  if (await digestFiles(files, target) !== writerDigest) throw new Error("Staged LibreOffice image failed verification.");
  if (!(await probeOffice(resources))?.python) throw new Error("Staged LibreOffice or its Python/UNO runtime is unavailable.");
  await writeFile(join(target, "SOURCE.txt"), [
    OFFICE_RELEASE, "Copyright LibreOffice contributors. LibreOffice is a trademark of The Document Foundation.",
    "Unmodified runtime files with application-local dependencies. See " + notices.join(", ") + ".",
    "Source code (MPL 2.0 and applicable third-party licenses)",
    "https://git.libreoffice.org/core/+/0229ac93fcf0d7cbc6376066c6f35021cef002dc",
    "https://github.com/LibreOffice/core/tree/0229ac93fcf0d7cbc6376066c6f35021cef002dc",
    "https://downloadarchive.documentfoundation.org/libreoffice/old/26.2.4.2/src/",
    "Runtime image SHA-256 " + writerDigest, "",
  ].join("\r\n"), { flag: "wx" });
}
