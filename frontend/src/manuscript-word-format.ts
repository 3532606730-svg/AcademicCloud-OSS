import type { AuthoredReview, ManuscriptDocumentV1 } from "../../backend/src/contracts/manuscripts.ts";
import type { ManuscriptTypography, WordFormatChange, WordReviewAnchor } from "@academiccloud/compute-contracts/manuscript-types";

const typographyNames: Record<keyof ManuscriptTypography, [string,string]> = {
  ascii:["西文字体","ASCII font"], hAnsi:["扩展西文字体","High ANSI font"],
  eastAsia:["东亚字体","East Asian font"], cs:["复杂文种字体","Complex script font"],
  lang:["语言","Language"], langEastAsia:["东亚语言","East Asian language"], langBidi:["双向文字语言","Bidirectional language"],
  fontSizePt:["字号","Size"], fontSizeCsPt:["复杂文种字号","Complex script size"],
  spacingTwips:["字符间距","Spacing"], verticalAlign:["上下标","Vertical alignment"], strike:["删除线","Strikethrough"],
};

export function describeWordFormatChange(change: WordFormatChange | undefined, zh: boolean): string {
  const t=(cn:string,en:string)=>zh ? cn : en;
  if (!change) return t("字符格式","Character formatting");
  const {before,after}=change;
  const parts:string[]=[];
  for (const [key,label] of [["bold",t("粗体","bold")],["italic",t("斜体","italic")],["underline",t("下划线","underline")]] as const) {
    if (before[key]===after[key]) continue;
    parts.push(after[key] ? t("添加","Add ")+label : before[key]===false && after[key]===undefined
      ? t("恢复默认字重","Restore default weight") : t("取消","Remove ")+label);
  }
  for (const key of Object.keys(typographyNames) as (keyof ManuscriptTypography)[]) {
    const from=before.typography?.[key],to=after.typography?.[key];
    if (from===to) continue;
    const value=(v:typeof from)=>{
      if (v===undefined) return t("默认","default");
      if (typeof v==="boolean") return v ? t("开","on") : t("关","off");
      if (typeof v==="number") return (key==="spacingTwips" ? v/20 : v)+t(" 磅"," pt");
      if (key==="verticalAlign" && zh) return v==="superscript" ? "上标" : v==="subscript" ? "下标" : "基线";
      return v;
    };
    parts.push(`${t(...typographyNames[key])} ${value(from)} → ${value(to)}`);
  }
  return parts.join(t("，",", "));
}

export function reviewPreview(doc:ManuscriptDocumentV1,zh:boolean,authored?:AuthoredReview) {
  const review=doc.wordReview;
  if (!review || (!review.comments.length && !review.revisions.length)) return [];
  const t=(cn:string,en:string)=>zh ? cn : en;
  const blocks=new Map(doc.blocks.map((b,i)=>[b.id,i+1]));
  const threads=new Map(review.comments.filter(c=>!c.parentId).map((c,i)=>[c.id,i+1]));
  function location(a:WordReviewAnchor) {
    const index=blocks.get(a.blockId);
    const block=t(`第 ${index} 段`,`Paragraph ${index}`);
    const cell=a.row!==undefined && a.column!==undefined
      ? t(`第 ${a.row+1} 行第 ${a.column+1} 列`,`Row ${a.row+1}, column ${a.column+1}`) : "";
    const range=a.start===a.end ? t(`位置 ${a.start+1}`,`Position ${a.start+1}`) : `${a.start+1}–${a.end}`;
    return [block,cell,range].filter(Boolean).join(" · ");
  }
  const signedComments=new Set(authored?.comments),signedRevisions=new Set(authored?.revisions);
  const byline=(entry:{id:string;author:string},ids:Set<string>)=>
    (entry.author || unnamed)+(ids.has(entry.id) ? t("（本人）"," (you)") : "");
  const unnamed=t("未署名","Unnamed");
  return [
    t("Word 审阅（导入的署名不能证明成员身份）","Word review (imported names do not verify member identity)"),
    ...review.comments.map(c=>{
      const thread=threads.get(c.parentId ?? c.id);
      if (c.parentId) return [t(`回复批注 ${thread}`,`Reply to comment ${thread}`),byline(c,signedComments),c.text].join(" · ");
      const label=t(`批注 ${thread}`,`Comment ${thread}`);
      const range=location(c.anchor)+(c.endAnchor ? " → "+location(c.endAnchor) : "");
      return [label,byline(c,signedComments),c.done ? t("已解决","Resolved") : t("未解决","Open"),range,c.text].join(" · ");
    }),
    ...review.revisions.map(r=>{
      const change=r.kind==="move" ? t("移动","Move") : r.kind==="format" ? describeWordFormatChange(r.formatChange,zh)
        : r.kind==="insert" ? t("插入","Insert") : t("删除","Delete");
      return [change,byline(r,signedRevisions),(r.moveFrom ? location(r.moveFrom)+" → " : "")+location(r.anchor),r.paragraphBreak ? t("段落标记","Paragraph break") : r.text].join(" · ");
    }),
  ];
}
