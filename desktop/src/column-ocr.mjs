import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const distribution = "AcademicCloudComputeV2";

// Only one in-memory frame crosses the local pipe. Never pass a file path,
// user text, account information or command arguments from a document.
export async function readChineseColumn(image, cells, signal) {
  return recognize(image, cells, signal);
}

export const paddle = "paddle_ppocrv6_small_local";
export const cyrillic = "paddle_cyrillic_v5_local";
export const pageModels = new Map([
  [paddle, {revision:"bd619643acac4b9650c040234da8d944476ee3f1", language:"中文检测和识别，可尝试竖排"}],
  [cyrillic, {revision:"712d2d65556ccc1ea7b5d2bb232b018838b6a3ab", language:"西里尔文字识别，包括俄文"}],
]);

function offlineScript() {
  const packaged = new URL("../compute-runtime/member_paddle_offline.py", import.meta.url);
  return readFile(existsSync(packaged) ? packaged : new URL("../../compute/scripts/member_paddle_offline.py", import.meta.url), "base64");
}

// Once per worker batch, before advertising the optional model. No page data or native inference.
export async function hasCyrillicModel(wsl, signal) {
  try {
    const script = await offlineScript();
    const {stdout} = await promisify(execFile)(wsl, ["-d",distribution,"--cd","/","--exec",
      "/srv/academiccloud-compute/current/runtime/paddle/venv/bin/python","-I","-B","-c",
      "import base64;exec(base64.b64decode('" + script + "'))","--check-cyrillic"],
      {windowsHide:true, timeout:5000, signal, maxBuffer:4096});
    return stdout.trim() === "ready";
  } catch {
    signal.throwIfAborted();
    return false;
  }
}

export async function readLocalPage(frame, signal, model = paddle) {
  if (!pageModels.has(model)) return null;
  if (!frame.image?.length || frame.image.length > 2 * 1024 * 1024) return null;
  return recognize(frame.image, null, signal, frame, model);
}

export async function runningLocalCompute(signal) {
  if (process.platform !== "win32" || !process.env.SystemRoot) return null;
  const wsl = join(process.env.SystemRoot, "System32", "wsl.exe");
  if (!existsSync(wsl)) return null;
  try {
    const { stdout } = await promisify(execFile)(wsl, ["--list", "--running", "--quiet"], {
      encoding: "utf16le", windowsHide: true, timeout: 2000, signal,
    });
    if (!stdout.split(/\r?\n/u).some(name => name.trim() === distribution)) return null;
    return wsl;
  } catch {
    signal.throwIfAborted();
    return null;
  }
}

async function recognize(image, cells, signal, frame, model) {
  const wsl = await runningLocalCompute(signal);
  if (!wsl) return null;
  try {
    const [runner, python] = await Promise.all([
      readFile(new URL("./column-ocr-linux.mjs", import.meta.url), "base64"), offlineScript(),
    ]);
    signal.throwIfAborted();
    const child = spawn(wsl, ["-d", distribution, "--cd", "/", "--exec",
      "/srv/academiccloud-compute/current/runtime/node/bin/node", "--input-type=module", "-e",
      "await import('data:text/javascript;base64," + runner + "')", python, model === cyrillic ? "cyrillic" : frame ? "page" : "column"],
    { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    return await receiveColumn(child, image, cells, signal, frame, model);
  } catch {
    signal.throwIfAborted();
    return null;
  }
}

export async function receiveColumn(child, image, cells, signal, frame, model = paddle) {
  let output = "";
  let ready = false;
  const maximum = frame ? 192 * 1024 : 4096;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(frame ? 102_000 : 42_000)]);
  let forceStop;
  const close = () => {
    if (forceStop) return;
    child.stdin.end();
    forceStop = setTimeout(() => child.kill(), 1000);
    forceStop.unref();
  };
  deadline.addEventListener("abort", close, { once: true });
  const exited = new Promise(resolve => child.once("close", resolve));
  child.on("error", close);
  child.stdin.on("error", () => {});
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", chunk => {
    if (deadline.aborted || output.length > maximum) return;
    output += chunk;
    if (output.length > maximum) return close();
    if (!ready && output.startsWith("ready\n")) {
      ready = true;
      output = output.slice(6);
      child.stdin.write(Buffer.from(image).toString("base64") + "\n");
    }
  });
  const code = await exited;
  clearTimeout(forceStop);
  deadline.removeEventListener("abort", close);
  signal.throwIfAborted();
  if (!ready || code !== 0 || deadline.aborted || output.length > maximum) return null;
  if (frame) return pageReading(JSON.parse(output).rows, frame, model);
  const { text } = JSON.parse(output);
  if (typeof text !== "string" || /[\p{Cc}\p{Cs}]/u.test(text) || [...text.trim()].length !== cells) return null;
  return { text: text.trim(), truncated: false, engine: "paddle_ppocrv6_small_local", engineVersion: "3.7.0" };
}

function pageReading(rows, { imageWidth: width, imageHeight: height }, model) {
  if (!Array.isArray(rows) || !rows.length || rows.length > 512 || !(width > 0 && height > 0)) return null;
  const lineBoxes = [], scores = [];
  let text = "";
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 3) return null;
    const [value, box, score] = row;
    if (typeof value !== "string" || !value.trim() || /[\p{Cc}\p{Cs}]/u.test(value) ||
        !Array.isArray(box) || box.length !== 4 || !box.every(Number.isFinite) ||
        !Number.isFinite(score) || score < 0 || score > 1) return null;
    const [x,y,right,bottom] = box;
    if (x < 0 || y < 0 || right <= x || bottom <= y || right > width || bottom > height) return null;
    if (text) text += "\n";
    const start = text.length;
    text += value.trim();
    if (text.length > 16000) return null;
    lineBoxes.push({start, end:text.length, x:x/width, y:y/height, width:(right-x)/width, height:(bottom-y)/height});
    scores.push(score);
  }
  return {text, scores, geometry:{lineBoxes}, truncated:false, engine:model, engineVersion:"3.7.0"};
}
