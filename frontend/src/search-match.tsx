import type { ReactNode } from "react";

export type DeviceIndexProgress = "indexing" | "incomplete";

export function deviceIndexNotice(state: DeviceIndexProgress | "available" | "unavailable" | undefined, zh:boolean) {
  if (state === "indexing") return zh ? "本机正在索引正文，检索结果将自动更新。" : "Indexing text on this device. Results will update automatically.";
  if (state === "incomplete") return zh ? "部分本机文献未能完成索引，检索结果可能不全。" : "Some documents could not be indexed on this device. Results may be incomplete.";
  return null;
}

export function ocrSourceLabel(source: "private" | "shared" | "machine", zh: boolean) {
  switch (source) {
    case "private": return zh ? "我的 OCR 校订" : "My OCR correction";
    case "shared": return zh ? "公共校订" : "Shared correction";
    case "machine": return zh ? "机器识别" : "Machine OCR";
  }
}

export function searchMatchLabel(kind: "exact" | "normalized" | "variant_folded" | "lexical_similarity" | "semantic_vector", zh: boolean) {
  switch (kind) {
    case "exact": return zh ? "精确匹配" : "Exact";
    case "normalized": return zh ? "格式或大小写匹配" : "Text normalization match";
    case "variant_folded": return zh ? "繁简/异体字匹配" : "Variant match";
    case "lexical_similarity": return zh ? "字词相似" : "Lexical similarity";
    case "semantic_vector": return zh ? "词形相近" : "Similar terms";
  }
}

export function marked(snippet: string, highlights: ReadonlyArray<readonly [number, number]> = []): ReactNode[] {
  const parts: ReactNode[] = [];
  let at = 0;
  highlights.forEach(([start, end], index) => {
    if (start > at) parts.push(snippet.slice(at, start));
    parts.push(<mark key={index}>{snippet.slice(start, end)}</mark>);
    at = end;
  });
  if (at < snippet.length) parts.push(snippet.slice(at));
  return parts;
}
