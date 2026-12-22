import type { LocalPullWorkerConfig } from "./local-pull.js";
import { boundedNetworkSignal } from "./network.js";

export const TEXT_WINDOW_PAGES = 500;
export const MAX_PHYSICAL_PAGE = 1_000_000;
export type TextIterationOutcome = "idle" | "queued" | "succeeded" | "failed" | "lease_lost";

interface TextWindowClaim {
  extraction: { id: string; attemptId: string };
  lease: { heartbeatAfterMilliseconds: number };
}

interface TextWindowContext {
  signal: AbortSignal;
  attempt: { attemptId: string; workerId: string };
  fetchImplementation: typeof fetch;
  call(path: string, body?: Record<string, unknown>): Promise<Response>;
}

export async function runTextWindow<Claim extends TextWindowClaim>(
  config: LocalPullWorkerConfig,
  options: { fetchImplementation?: typeof fetch; signal?: AbortSignal },
  task: {
    kind: "native" | "ocr";
    parseClaim(value: unknown): Claim;
    failureCode(error: unknown): string;
    run(claim: Claim, context: TextWindowContext): Promise<number>;
  },
): Promise<TextIterationOutcome> {
  const ocr = task.kind === "ocr";
  if (config.mode === "PAUSED" || (ocr && config.sharedOcr !== true)) return "idle";
  options.signal?.throwIfAborted();
  const fetchImplementation = options.fetchImplementation ?? fetch;
  const post = (path: string, body: unknown, signal?: AbortSignal) => fetchImplementation(config.coreBaseUrl + path, {
    method: "POST",
    headers: { authorization: "Bearer " + config.machineSecret, "content-type": "application/json", "x-academiccloud-text-windows": "1" },
    body: JSON.stringify(body),
    signal: boundedNetworkSignal(signal, 30_000),
  });
  const label = ocr ? "OCR extraction" : "text extraction";
  const root = "/api/internal/compute/text";
  const pulled = await post(root + (ocr ? "/ocr/pull" : "/pull"), { workerId: config.workerId }, options.signal);
  if (pulled.status === 204 || pulled.status === 404) return "idle";
  if (!pulled.ok) throw new Error(`${label} pull failed with status ${pulled.status}`);
  const claim = task.parseClaim(await pulled.json());
  const base = root + "/" + encodeURIComponent(claim.extraction.id);
  const attempt = { attemptId: claim.extraction.attemptId, workerId: config.workerId };
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
  let lost = false;
  const call = async (path: string, body: Record<string, unknown> = {}, requestSignal = signal) => {
    requestSignal.throwIfAborted();
    const response = await post(base + path, { ...attempt, ...body }, requestSignal);
    if (response.status === 409) {
      const conflict = await response.json().catch(() => null) as { error?: string } | null;
      if (conflict?.error === "extraction_lease_lost") {
        lost = true;
        controller.abort();
      }
    }
    if (!response.ok) throw new Error(`${label} ${path} failed with status ${response.status}`);
    return response;
  };

  let pending: Promise<void> | undefined;
  const heartbeat = setInterval(() => {
    if (pending || signal.aborted) return;
    pending = call("/heartbeat").then(() => undefined).catch((error: unknown) => {
      // OCR may invoke a metered adapter. Stop when its lease cannot be confirmed.
      // Native extraction tolerates a transient outage. An explicit lost lease always aborts both.
      if (ocr) controller.abort(error);
    }).finally(() => { pending = undefined; });
  }, claim.lease.heartbeatAfterMilliseconds);
  try {
    let pageCount: number;
    try {
      signal.throwIfAborted();
      pageCount = await task.run(claim, { attempt, signal, call, fetchImplementation });
    } finally {
      clearInterval(heartbeat);
      await pending;
    }
    signal.throwIfAborted();
    const completed = await call("/complete", { pageCount });
    const result = await completed.json() as { state?: string };
    if (result.state !== "queued" && result.state !== "succeeded") throw new Error("Invalid text completion state");
    return result.state;
  } catch (error: unknown) {
    if (lost) return "lease_lost";
    if (options.signal?.aborted) throw error;
    try {
      // A failed OCR heartbeat cancels page work, but its still-owned attempt can report the failure.
      const cause = controller.signal.aborted ? controller.signal.reason : error;
      await call("/fail", { code: task.failureCode(cause) }, options.signal ?? new AbortController().signal);
    } catch (reportError) {
      if (lost) return "lease_lost";
      if (options.signal?.aborted) throw reportError;
    }
    return "failed";
  } finally {
    controller.abort();
  }
}
