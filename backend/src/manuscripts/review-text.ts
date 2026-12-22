import type { WordReviewRevision } from "@academiccloud/compute-contracts/manuscript-types";

type Inline = { type?:string; text:string };
type PlainRun = { type:"text";text:string };
export const bodyText = (runs: readonly Inline[]) => runs.filter(n => n.type !== "footnote").map(n => n.text).join("");

// Only the changed span is replaced. Runs outside it keep their marks and footnotes keep their order.
export function replaceInlineText<T extends Inline>(runs: readonly T[], replacement: string, exact?:{start:number;end:number}): (T|PlainRun)[] {
  const current = bodyText(runs);
  if (current === replacement) return [...runs];
  let start = exact?.start ?? 0, end = exact?.end ?? current.length, nextEnd = replacement.length-(current.length-end);
  while (!exact && start < end && start < nextEnd && current[start] === replacement[start]) start++;
  while (!exact && end > start && nextEnd > start && current[end - 1] === replacement[nextEnd - 1]) { end--; nextEnd--; }
  const inserted = replacement.slice(start, nextEnd);
  let position = 0, applied = false;
  const result: (T|PlainRun)[] = runs.map(run => {
    if (run.type === "footnote") return run;
    const offset = position;
    position += run.text.length;
    if (position <= start || (offset >= end && applied)) return run;
    const before = run.text.slice(0, Math.max(0, start - offset));
    const after = run.text.slice(Math.max(0, end - offset));
    const text = before + (applied ? "" : inserted) + after;
    applied = true;
    return { ...run, text };
  });
  if (!applied && inserted) result.push({ type: "text", text: inserted });
  return result;
}

export function wordDecisionSummary(change:WordReviewRevision,accepted:boolean) {
  const label=change.kind==="move" ? "移动" : change.kind==="format" ? "字符格式修订" : change.kind==="insert" ? "插入" : "删除";
  return (accepted ? "接受" : "拒绝")+" Word "+label+(change.paragraphBreak ? "段落标记" : "");
}

export function revertWordText<T extends Inline>(value:string | readonly T[], change:WordReviewRevision) {
  if (change.kind==="move" || change.kind==="format" || change.paragraphBreak!==undefined) return;
  const {anchor,kind,text}=change;
  const {context,start,end}=anchor;
  const updated=context.slice(0,start)+(kind==="delete" ? text : "")+context.slice(end);
  if (typeof value==="string") return value===context ? updated : undefined;
  if (bodyText(value)!==context) return;
  let offset=0;
  for (const node of value) {
    if (node.type==="footnote") {
      if (offset>start && offset<end) return;
    } else offset+=node.text.length;
  }
  return replaceInlineText(value,updated,anchor);
}
