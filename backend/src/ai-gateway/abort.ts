import { AiConnectionError } from "./connection-ports.js";

export function abortCheck(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason instanceof AiConnectionError ? signal.reason : new AiConnectionError("connection_cancelled");
}

/** Settles as soon as the signal aborts, even if `work` ignores it. */
export function bounded<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => { cleanup(); try { abortCheck(signal); } catch (error) { reject(error); } };
    const cleanup = () => signal.removeEventListener("abort", abort);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) { abort(); return; }
    try { work().then((value) => { cleanup(); resolve(value); }, (error: unknown) => { cleanup(); reject(error); }); }
    catch (error) { cleanup(); reject(error); }
  });
}
