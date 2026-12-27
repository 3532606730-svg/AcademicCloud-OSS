import { expect, it } from "vitest";
import { runDirectoryDownloads } from "./drive-download.ts";

const book = 17 * 1024 * 1024;
const rows = (books: number, papers: number) => Array.from({ length: books + papers }, (_, index) => ({
  item: { sizeBytes: index < books ? book : 1024 },
}));

it("keeps papers moving while three books are blocked and preserves original indices", async () => {
  const selection = rows(7, 100);
  const gate = Promise.withResolvers<void>();
  const papersDone = Promise.withResolvers<void>();
  const started = new Set<number>();
  let big = 0, active = 0, peak = 0, peakBig = 0, finished = 0;
  const running = runDirectoryDownloads(selection, new AbortController().signal, async (index, row) => {
    expect(row).toBe(selection[index]);
    expect(started.has(index)).toBe(false);
    started.add(index);
    peak = Math.max(peak, ++active);
    if (row.item.sizeBytes === book) {
      peakBig = Math.max(peakBig, ++big);
      await gate.promise;
      big--;
    } else {
      await Promise.resolve();
      if (++finished === 100) papersDone.resolve();
    }
    active--;
  });
  await papersDone.promise;
  expect(started.size).toBe(103);
  expect(peakBig).toBe(3);
  expect(peak).toBe(12);
  gate.resolve();
  await running;
  expect(peakBig).toBe(3);
  expect(started.size).toBe(selection.length);
});

it("stops issuing further file authorizations when the batch scope ends", async () => {
  const scope = new AbortController();
  const started: number[] = [];
  const running = runDirectoryDownloads(rows(8, 35), scope.signal, async index => {
    started.push(index);
    await Promise.resolve();
  });
  scope.abort();
  await running;
  expect(started).toHaveLength(12);
  await runDirectoryDownloads(rows(4, 0), scope.signal, async index => { started.push(index); });
  expect(started).toHaveLength(12);
});
