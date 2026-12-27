import { it, expect, vi } from "vitest";
import type { PDFDataRangeTransport } from "pdfjs-dist";
import { localPdfTransport, localPdfHead } from "./local-pdf-transport.ts";
import { desktopLocalPdf } from "./desktop-host.ts";

it("overlaps desktop reads, preserves offsets and refuses an invalidated original", async () => {
  const block = 1024 * 1024;
  const first = Promise.withResolvers<Uint8Array>();
  const read = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce(new Uint8Array(block).fill(2))
    .mockResolvedValueOnce(new Uint8Array([3])).mockResolvedValueOnce(null);
  const file = desktopLocalPdf({ size: block * 2 + 1, handle: "sample", kind: "ready" },
    { read } as unknown as Parameters<typeof desktopLocalPdf>[1]);
  const result = file.readRange(0, file.size);
  expect(read).toHaveBeenCalledTimes(2);
  first.resolve(new Uint8Array(block).fill(1));
  const bytes = await result;
  expect([bytes[0], bytes[block], bytes[block * 2]]).toEqual([1, 2, 3]);
  await expect(file.readRange(0, block)).rejects.toThrow("no longer available");
});

it("uses the first chunk once and reads subsequent ranges on demand", async () => {
  const file = { size: 10, readRange: vi.fn(async (start: number, end: number) => new Uint8Array(end - start)) };
  const onDataRange = vi.fn();
  const T = class { onDataRange = onDataRange; };
  const transport = localPdfTransport(T as unknown as typeof PDFDataRangeTransport, file, vi.fn(), { end: 4, bytes: localPdfHead(file, 4) });
  transport.requestDataRange(0, 4);
  transport.requestDataRange(4, 8);
  await vi.waitFor(() => expect(onDataRange).toHaveBeenCalledTimes(2));
  expect(file.readRange.mock.calls).toEqual([[0, 4], [4, 8]]);
});
