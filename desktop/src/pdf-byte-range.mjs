export async function readRemotePdfRange(url, size, begin, end, signal, fetcher = fetch, etag) {
  if (!Number.isSafeInteger(begin) || !Number.isSafeInteger(end) || begin < 0 || end <= begin || begin >= size) throw new Error("Invalid PDF byte range");
  const response = await fetcher(url, { signal, credentials: "omit", ...(etag && { redirect: "error", cache: "no-store" }), headers: { Range: `bytes=${begin}-${end - 1}` } });
  if (response.status !== 206) { await response.body?.cancel(); throw new Error("PDF range request failed"); }
  const expectedEnd = Math.min(end, size);
  if ((etag && response.headers.get("etag") !== etag) || response.headers.get("content-range") !== `bytes ${begin}-${expectedEnd - 1}/${size}`) {
    await response.body?.cancel(); throw new Error("PDF range identity mismatch");
  }
  if (!response.body) throw new Error("PDF range body missing");
  const reader = response.body.getReader();
  const bytes = new Uint8Array(expectedEnd - begin); let offset = 0;
  try {
    while (true) {
      const chunk = await reader.read(); if (chunk.done) break;
      if (offset + chunk.value.length > bytes.length) throw new Error("PDF range length mismatch");
      bytes.set(chunk.value, offset); offset += chunk.value.length;
    }
  } finally { await reader.cancel().catch(() => {}); }
  if (offset !== bytes.length) throw new Error("PDF range length mismatch");
  return bytes;
}
