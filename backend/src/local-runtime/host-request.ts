export function waitForHost(
  pendingHost: Map<number, (value: unknown) => void>, id: number,
  message: {type:string; accountId?:string | undefined; kind?:string | undefined; input?:unknown},
  signal: AbortSignal | undefined,
  send: (message: {type:string; nonce:number}, callback: (error: Error | null) => void) => void
): Promise<unknown> {
  return new Promise(resolve => {
    const finish = (value:unknown) => {
      clearTimeout(timer);
      pendingHost.delete(id);
      signal?.removeEventListener("abort",cancel);
      resolve(value);
    };
    const cancel = () => {
      finish(null);
      try { send({type:"cancel-host",nonce:id},()=>{}); } catch { /* disconnected */ }
    };
    // Bound one missing host reply, not the research turn or provider stream.
    // Allow time for the desktop compute queue and its individual network reads.
    const timer = setTimeout(cancel, 120_000);
    pendingHost.set(id,finish);
    signal?.addEventListener("abort",cancel,{once:true});
    try { send({...message,nonce:id}, error => { if (error) finish(null); }); }
    catch { finish(null); }
  });
}
