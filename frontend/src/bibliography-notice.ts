export function invalidEntriesLabel(entries: number[], zh: boolean) {
  const ranges: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const start = entries[i]!;
    while (i + 1 < entries.length && entries[i + 1] === entries[i]! + 1) i++;
    ranges.push(entries[i] === start ? String(start) : start + "–" + entries[i]);
  }
  return zh ? "第 " + ranges.join("、") + " 条未导入，请检查题名和格式。" :
    "Check titles and formatting for skipped entries " + ranges.join(", ") + ".";
}
