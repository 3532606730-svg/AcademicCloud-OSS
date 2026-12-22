// Invoked inside the installed local Compute environment. Release its native
// lease only after Python exits, even when the desktop closes the input pipe.
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { realpath } from "node:fs/promises";
import { createInterface } from "node:readline";

const base = "/srv/academiccloud-compute";
const release = await realpath(base + "/current");
const { createNativeResourceGuard } = await import("file://" + release + "/compute/dist/native-resource.js");
const guard = createNativeResourceGuard({
  pythonPath: "/usr/bin/python3", lockPath: base + "/coordination/native-resource.lock", sharedHost: true,
  selectors: { localPull: base + "/current", catalogBridge: base + "/catalog-current" },
});
const input = createInterface({ input: process.stdin });
const stop = new AbortController();
input.on("close", () => stop.abort());
process.on("SIGTERM", () => stop.abort());
// A shared local job may be finishing. Retry only a busy response and
// leave the input on the desktop until we hold the exclusive lease.
let lease = await guard.acquire();
for (const wait of [500, 1000, 2000, 3000]) {
  if (lease || stop.signal.aborted) break;
  await delay(wait, undefined, { signal: stop.signal });
  lease = await guard.acquire();
}
if (!lease) process.exit(1);
try {
  const mode = process.argv[2] === "cyrillic" ? "--page-cyrillic" : process.argv[2] === "page" ? "--page" : "--column";
  const signal = AbortSignal.any([lease.signal, stop.signal, AbortSignal.timeout(mode === "--column" ? 30_000 : 90_000)]);
  signal.throwIfAborted();
  signal.addEventListener("abort", () => input.close(), { once: true });
  const lines = input[Symbol.asyncIterator]();
  process.stdout.write("ready\n");
  const { value } = await lines.next();
  if (!value || value.length > 12 * 1024 * 1024) throw Error("invalid frame");
  signal.throwIfAborted();
  const python = release + "/runtime/paddle/venv/bin/python";
  const child = spawn(python, ["-I", "-B", "-c", Buffer.from(process.argv[1], "base64").toString(), mode], {
    stdio: ["pipe", "inherit", "ignore"], env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME },
  });
  const closed = new Promise(resolve => child.once("close", resolve));
  child.on("error", () => stop.abort());
  child.stdin.on("error", () => stop.abort());
  signal.addEventListener("abort", () => child.kill("SIGKILL"), { once: true });
  child.stdin.end(Buffer.from(value, "base64"));
  if (await closed !== 0 || signal.aborted) process.exitCode = 1;
} finally {
  await lease.release();
  input.close();
  process.stdin.destroy();
}
