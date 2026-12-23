import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const script = new URL("./windows-ocr.ps1", import.meta.url);
const contract = name => {
  const packaged = new URL("../compute-runtime/node_modules/@academiccloud/compute-contracts/dist/" + name, import.meta.url);
  return import(existsSync(packaged) ? packaged : new URL("../../compute-contracts/dist/" + name, import.meta.url));
};
export const ocrContract = () => contract("ocr-engine.js");
export const ocrServicesContract = () => contract("ocr-services.js");

const errorWithCode = code => Object.assign(new Error(code), { code });

async function startWindowsOcr(signal) {
  if (process.platform !== "win32" || !process.env.SystemRoot) throw errorWithCode("engine_unavailable");
  signal.throwIfAborted();
  const command = Buffer.from(await readFile(script, "utf8"), "utf16le").toString("base64");
  signal.throwIfAborted();
  const powershell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const child = spawn(powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", command],
    { shell: false, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  const exited = Promise.withResolvers();
  let pending = null;
  let buffer = "";
  const stop = code => {
    pending?.reject(errorWithCode(code));
    pending = null;
    child.kill();
  };
  const abort = () => stop("aborted");
  signal.addEventListener("abort", abort, { once: true });
  child.once("error", () => stop("engine_unavailable"));
  child.stdin.on("error", () => stop("engine_unavailable"));
  child.once("close", () => {
    signal.removeEventListener("abort", abort);
    pending?.reject(errorWithCode(signal.aborted ? "aborted" : "engine_failed"));
    pending = null;
    exited.resolve();
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", chunk => {
    buffer += chunk;
    if (buffer.length > 128 * 1024) { stop("engine_failed"); return; }
    const end = buffer.indexOf("\n");
    if (end < 0) return;
    if (!pending || buffer.slice(end + 1).trim()) { stop("engine_failed"); return; }
    try { pending.resolve(JSON.parse(buffer.slice(0, end))); }
    catch { stop("engine_failed"); }
    pending = null;
    buffer = "";
  });
  async function next(input) {
    if (pending || child.exitCode !== null || child.signalCode !== null || signal.aborted) throw errorWithCode(signal.aborted ? "aborted" : "engine_failed");
    const reply = Promise.withResolvers();
    pending = reply;
    // A stuck WinRT call cannot be reused. Fail this attempt and let the next
    // run resume from the last committed page with a fresh process.
    const timer = input === undefined ? setTimeout(() => stop("engine_unavailable"), 30_000)
      : setTimeout(() => stop("engine_failed"), 90_000);
    try {
      if (input !== undefined) child.stdin.write(input + "\n");
      return await reply.promise;
    } finally { clearTimeout(timer); }
  }
  async function close() {
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 1000);
    try { await exited.promise; } finally { clearTimeout(timer); }
  }
  try {
    const ready = await next();
    const {validDesktopOcrLanguages} = await ocrContract();
    if (ready?.type !== "ready" || !/^\d+(?:\.\d+){2,3}$/u.test(ready.version) ||
      !validDesktopOcrLanguages(ready.languages)) throw errorWithCode("engine_unavailable");
    return { ready, next, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function probeWindowsOcr() {
  try {
    const process = await startWindowsOcr(AbortSignal.timeout(5000));
    try { return process.ready.languages.length ? process.ready : null; }
    finally { await process.close(); }
  } catch { return null; }
}

// WinRT reports each word in the deskewed frame. Map the four line corners back
// to the actual raster before retaining a normalized enclosing rectangle.
export function windowsLineBoxes(text, bounds, angle, imageWidth, imageHeight) {
  if (!Array.isArray(bounds) || bounds.length > 512 || (angle !== null && !Number.isFinite(angle))
    || ![imageWidth, imageHeight].every(value => Number.isSafeInteger(value) && value > 0)) return [];
  const textBoundary = offset => offset === text.length || !/[\uDC00-\uDFFF]/u.test(text[offset]);
  const radians = (angle ?? 0) * Math.PI / 180;
  const cos = Math.cos(radians), sin = Math.sin(radians);
  const boxes = [];
  let previousEnd = 0;
  for (const row of bounds) {
    if (!Array.isArray(row) || row.length !== 6 || !row.every(Number.isFinite)) return [];
    const [start, end, left, top, right, bottom] = row;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < previousEnd || end <= start
      || end > text.length || !textBoundary(start) || !textBoundary(end) || right <= left || bottom <= top) return [];
    previousEnd = end;
    const corners = [[left, top], [right, top], [right, bottom], [left, bottom]].map(([x, y]) => {
      const dx = x - imageWidth / 2, dy = y - imageHeight / 2;
      return [.5 + (dx * cos - dy * sin) / imageWidth, .5 + (dx * sin + dy * cos) / imageHeight];
    });
    const xs = corners.map(point => point[0]), ys = corners.map(point => point[1]);
    const x = Math.max(0, Math.min(...xs)), y = Math.max(0, Math.min(...ys));
    const width = Math.min(1, Math.max(...xs)) - x, height = Math.min(1, Math.max(...ys)) - y;
    if (width > 0 && height > 0) boxes.push({ start, end, x, y, width, height });
  }
  return boxes;
}

export async function openWindowsOcr(language, signal, locate = false) {
  const process = await startWindowsOcr(signal);
  const languages = process.ready.languages;
  if (!languages.length || (language !== "auto" && !languages.includes(language))) {
    await process.close();
    throw errorWithCode("language_unavailable");
  }
  return { close: process.close, version: process.ready.version, languages, async recognize(image, frame, tag = language) {
    if (!languages.includes(tag)) throw errorWithCode("language_unavailable");
    const png = Buffer.from(image).toString("base64");
    const reply = await process.next([tag, locate ? "line-boxes" : "text", png].join("\n"));
    if (reply?.type !== "page" || typeof reply.text !== "string" || reply.text.length > 16_000 ||
      typeof reply.truncated !== "boolean") throw errorWithCode("engine_failed");
    const lineBoxes = locate && frame ? windowsLineBoxes(reply.text, reply.bounds, reply.angle, frame.imageWidth, frame.imageHeight) : [];
    const geometry = lineBoxes.length ? { imageWidth: frame.imageWidth, imageHeight: frame.imageHeight, rotation: frame.rotation, lineBoxes } : null;
    return { text: reply.text, truncated: reply.truncated, angle: reply.angle, ...(geometry && { geometry }) };
  } };
}
