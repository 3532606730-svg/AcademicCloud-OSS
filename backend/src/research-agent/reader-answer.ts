import type { Json, ReaderAnswerIssue } from "./contracts.js";

const SDK_CHECKPOINT_OWNER = "academiccloud.ai-sdk.core.v1";

export function reversedQuotePage(raw:string|null): number|undefined {
  if (!raw?.includes('"reversedQuotePage"')) return;
  const checkpoint:Json=JSON.parse(raw);
  if (!checkpoint || typeof checkpoint!=="object" || Array.isArray(checkpoint) ||
      checkpoint.owner!==SDK_CHECKPOINT_OWNER || checkpoint.phase!=="completed") return;
  const page=checkpoint.reversedQuotePage;
  return typeof page==="number" && Number.isSafeInteger(page) && page>0 && page<=9999999 ? page : undefined;
}

export function withoutReaderReceiptIds(text: string, ids: readonly string[]): string {
  for (const id of ids) if (id) text = text.replaceAll(id, "[…]");
  return text;
}

export function readerAnswerIssue(checkpoint: Json): ReaderAnswerIssue | undefined {
  if (!checkpoint || typeof checkpoint !== "object" || Array.isArray(checkpoint) || checkpoint.owner !== SDK_CHECKPOINT_OWNER) return;
  const issue = checkpoint.readerAnswerIssue;
  if (issue === "output_limit" || issue === "source_read_failed" || issue === "source_access_denied") return issue;
}

/** Older SDK runs concatenated all assistant text. Recover its typed spans only
 * when the private checkpoint reproduces the stored output exactly. */
export function withoutHistoricalReaderPreamble(output: string, checkpoint: Json, ids: readonly string[]): string {
  if (!output || !checkpoint || typeof checkpoint !== "object" || Array.isArray(checkpoint)
    || checkpoint.owner !== SDK_CHECKPOINT_OWNER || !Array.isArray(checkpoint.history)) return output;
  const all: string[] = [], answers: string[] = [];
  for (const message of checkpoint.history) {
    if (!message || typeof message !== "object" || Array.isArray(message) || message.role !== "assistant" || !Array.isArray(message.parts)) continue;
    let callsTool = false;
    const text: string[] = [];
    for (const part of message.parts) {
      if (!part || typeof part !== "object" || Array.isArray(part)) continue;
      if (part.kind === "tool_call") callsTool = true;
      if (part.kind === "text" && typeof part.text === "string") text.push(part.text);
    }
    all.push(...text);
    if (!callsTool) answers.push(...text);
  }
  const raw = all.join("");
  return raw === output || withoutReaderReceiptIds(raw, ids) === output ? answers.join("") : output;
}

// Presentation only. Never modify the stored output, approval or tool receipt.
// Keep academic numbers intact. Only map a labelled location in this edition.
export function wordAnswerLocations(text:string, blocks:ReadonlyMap<string,number>,reviewId?:string,bindings?:ReadonlySet<string>) {
  const display=text
    .replace(/^[ \t]*(?:[-*+] )?\*{0,2}(?:(?:revision|review|thread|comment) id|(?:修订|审阅|讨论|批注)编号)\*{0,2}[:：]\*{0,2}[ \t]*["'`]?word_(?:change_)?[a-f0-9]{64}(?![a-z0-9_-])["'`]?[ \t]*\r?\n?/gimu,"")
    .replace(/\bword_(?:change_)?[a-f0-9]{64}\b/gu,"[…]")
    .replace(/(?: with )?(?:access ?scope|review ?digest|访问范围标识|审阅摘要值)[*`"':： \t]{0,10}([a-f0-9]{64})(?![a-z0-9_-])[`"']?/giu,
      (raw,digest:string)=>bindings?.has(digest.toLowerCase()) ? "" : raw)
    .replace(/(^|[\s(（,，])(?:\*\*)?((?:block|paragraph)(?:\s+ID)?|段落编号|段落标识|段落|正文块)(?:\*\*)?\s*[:：]?(?:\*\*)?[ \t]*["'`“]?([a-z0-9_-]{1,128})["'`”]?(?: \(blockIndex: \d+\))?(?=$|[\s).,;:!?。，、；：！？）])/giu,
      (raw,prefix:string,label:string,id:string)=>{
        const number=blocks.get(id);
        if (!number || /^\d+$/u.test(id)) return raw;
        return prefix+(/^[a-z]/iu.test(label) ? "paragraph "+number : "第 "+number+" 段");
      });
  return reviewId ? display.replace(/(?: ?[（(](?:review ID|revision ID|修订编号|批注编号)[:： ]+["'`]?([a-z0-9_-]{1,128})["'`]?[)）]| with (?:the )?(?:word )?(?:revision|review) id ["'`]?([a-z0-9_-]{1,128})["'`]?(?=[.,;\s]|$))/giu,
    (raw,inside:string|undefined,following:string|undefined)=>(inside ?? following)===reviewId ? "" : raw) : display;
}
