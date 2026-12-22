export function readRemotePdfRange(url: string, size: number, begin: number, end: number, signal: AbortSignal, fetcher?: typeof fetch, etag?: string): Promise<Uint8Array<ArrayBuffer>>;
