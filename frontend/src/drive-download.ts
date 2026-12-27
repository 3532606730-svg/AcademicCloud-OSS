const LARGE_FILE_BYTES = 16 * 1024 * 1024;
const MAX_LARGE = 3;
const MAX_TRANSFERS = 12;

// Do not let a few books throttle the entire selection of small papers.
// Only three workers may take large files. They rejoin the shared small queue
// once the books have all started. Keep the selection index for the filename.
export async function runDirectoryDownloads<Row extends { item: { sizeBytes: number } }>(
  rows: readonly Row[],
  signal: AbortSignal,
  processFile: (index: number, row: Row) => Promise<void>,
) {
  const large: number[] = [], small: number[] = [];
  for (const [index, row] of rows.entries()) {
    (row.item.sizeBytes > LARGE_FILE_BYTES ? large : small).push(index);
  }
  const books = large.values(), papers = small.values();
  const largeWorkers = Math.min(MAX_LARGE, large.length);
  const workers = Math.min(MAX_TRANSFERS, largeWorkers + small.length);
  await Promise.all(Array.from({ length: workers }, async (_, worker) => {
    while (!signal.aborted) {
      const index = (worker < largeWorkers ? books.next().value : undefined) ?? papers.next().value;
      if (index === undefined) return;
      await processFile(index, rows[index]!);
    }
  }));
}
