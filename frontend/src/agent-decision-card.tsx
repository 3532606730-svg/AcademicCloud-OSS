import { validParagraphFormatPatch, type ParagraphFormatPatch, DEFAULT_MANUSCRIPT_PAGE_SETTINGS, mergeManuscriptPageSettings, validAcademicStyles } from "@academiccloud/compute-contracts/manuscript-types";
import { localFontFamilies, unlistedFonts } from "./word-local-fonts.ts";
import { translationReviewText, translationScopeLabel } from "./v1-workstation-api.ts";
import { fontFace, isNoteNumberFormat, formatRunningNumber, isPageColumns, isRunningContent, mergeRunningContent, type RunningContent, type RunningLine } from "@academiccloud/compute-contracts/manuscript-page-layout";
import { researchStatusLabels } from "./manuscript-editor-utils.ts";
import { useState } from "react";
import type { AssistantContextData } from "./assistant-context.tsx";
import type { AgentDecision } from "./agent-session.ts";
import { useLanguage } from "./i18n-react.tsx";
import { formatDecision, moveDecision, paragraphDecision, reviewCellLocation, revisionContext, record, researchReview, useCatalogueReview, type ReviewRows } from "./agent-review-fields.ts";
import "./agent-decision-card.css";

/** Core supplies the complete bounded diff. Keep it available as scrollable text. */
export function describeValue(value: unknown): string {
  try { return JSON.stringify(value, null, 1) ?? String(value); } catch { return String(value); }
}
const OPERATIONS: Record<string, [string, string]> = {
  catalogue_patch: ["修改书目", "Edit catalogue record"],
  ocr_correction: ["保存识别更正", "Save OCR correction"],
  ocr_retry: ["重试识别", "Retry OCR"],
};

const ACTION_TITLES: Record<string, [string, string]> = {
  v1_workstation_write: ["修改研究工作台", "Update research workspace"],
  scholarly_v2_write: ["修改研究工作台", "Update research workspace"],
  recognize_on_device: ["在本机识别 PDF", "Recognize PDF on this device"],
  start_cloud_ocr: ["启动云端 OCR 识别", "Start Cloud OCR"],
  resume_existing_book: ["继续整书识别", "Resume book OCR"],
  retry_page_with_client_render: ["重新识别本页", "Retry page OCR"],
  resume_cloud_book: ["恢复云端 OCR 识别", "Resume Cloud OCR"],
  pause_ocr_book: ["暂停整书 OCR 任务", "Pause book OCR job"],
  cancel_ocr_book: ["取消整书 OCR 任务", "Cancel book OCR job"],
  link_project_source: ["关联文献到研究项目", "Link holding to research project"],
  create_evidence_card: ["保存结构化证据卡", "Save structured evidence card"],
  insert_manuscript_footnote: ["向文稿插入核验脚注", "Insert verified manuscript footnote"],
  patch_manuscript_text: ["修改文稿文字", "Edit manuscript text"],
};

const WORKSTATION_TITLES: Record<string, [string, string]> = {
  save_project_memory_entry: ["保存项目记忆", "Save project memory"],
  save_document_page_mapping: ["保存文献页码映射", "Save document page mapping"],
  save_document_translation: ["保存独立译文", "Save separate translation"],
  revise_document_translation: ["修订已有译文", "Revise saved translation"],
  record_history_entity: ["登记历史实体", "Record historical entity"],
  record_history_relation: ["登记历史关系", "Record historical relation"],
  record_timeline_event: ["登记时间线事件", "Record timeline event"],
  undo_change_history_entry: ["撤销工作台变更", "Undo workspace change"],
  create_academic_subscription: ["创建学术订阅", "Create academic subscription"],
  triage_subscription_item: ["分拣订阅条目", "Triage subscription item"],
  propose_shared_manuscript_patch: ["审阅协作稿修改", "Review shared manuscript changes"],
  propose_shared_review: ["向协作稿提交审阅意见","Send feedback to collaborators"],
  decide_shared_review: ["处理协作稿审阅意见","Decide a shared review"],
  start_deep_research: ["启动专题检索", "Start saved search"],
  save_glossary_term: ["保存术语", "Save glossary term"],
  create_scholarly_link: ["建立研究关联", "Link research materials"],
  save_classical_transcription: ["保存录文", "Save transcription"],
  save_argument_claim: ["保存论点", "Save argument"],
  import_bibliography_records: ["导入参考文献", "Import bibliography"],
};

function translationLinked(input: Record<string, unknown>) {
  return [input.libraryId, input.fileId, input.sourceId].every(id => typeof id === "string" && id.trim());
}

function translationLanguage(value: unknown, text: (cn: string, en: string) => string) {
  const tag = typeof value === "string" ? value.trim() : "";
  if (!tag || tag === "auto" || tag === "und") return text("语种未定", "Undetermined");
  if (tag === "mul") return text("多种语言", "Multiple languages");
  if (tag.toLowerCase() === "lzh") return text("文言文", "Classical Chinese");
  try {
    return new Intl.DisplayNames([text("zh-CN", "en")], { type: "language" }).of(tag) ?? tag;
  } catch { return tag; }
}

function runningContentChanges(value: RunningContent, previous: unknown, text: (cn: string, en: string) => string, section = false): string[] {
  const before = isRunningContent(previous) ? previous : {};
  const labels = {
    header: text("页眉", "Header"), footer: text("页脚", "Footer"),
    firstHeader: text("首页页眉", "First-page header"), firstFooter: text("首页页脚", "First-page footer"),
    evenHeader: text("偶数页页眉", "Even-page header"), evenFooter: text("偶数页页脚", "Even-page footer"),
    start: text("起始页码", "Starting page number"), numberFormat: text("页码格式", "Page number format"),
  };
  const numbers = {
    decimal: "1, 2, 3", lowerRoman: "i, ii, iii", upperRoman: "I, II, III",
    lowerLetter: "a, b, c", upperLetter: "A, B, C",
  };
  const alignments = {left:text("左对齐","Left"), center:text("居中","Center"), right:text("右对齐","Right")};
  const show = (item: RunningLine | RunningContent["numberFormat"] | number) => {
    if (item === undefined) return text("自动", "Automatic");
    if (typeof item === "number") return String(item);
    if (typeof item === "string") return numbers[item];
    const parts = item.parts.map(part => typeof part === "string" ? JSON.stringify(part)
      : part.field === "page" ? text("〔当前页码〕", "[Page number]") : text("〔总页数〕", "[Page count]"));
    const details = [alignments[item.align], parts.join(" ") || text("空行", "Blank line")];
    const { fontSizePt, color, bottomBorder } = item.format ?? {};
    if (fontSizePt) details.push(fontSizePt + text(" 磅", " pt"));
    if (color) details.push(text("文字颜色 ", "Text color ") + color);
    if (bottomBorder) details.push(text("底线 ", "Bottom border ") + bottomBorder.widthEighths / 8 +
      text(" 磅 ", " pt ") + bottomBorder.color + text("，间距 ", ", spacing ") + bottomBorder.spacePt + text(" 磅", " pt"));
    if (item.format && details.length === 2) details.push(text("默认格式", "Default formatting"));
    return details.join(" · ");
  };
  const reset = !Object.keys(value).length;
  const after = reset ? {} : mergeRunningContent(before, value);
  const keys = Object.keys(reset ? before : value) as Array<keyof RunningContent>;
  const changes = keys.flatMap(key => {
    if (section) return [labels[key] + " → " + show(value[key])];
    const from = show(before[key]), to = show(after[key]);
    return from === to ? [] : [labels[key] + " " + from + " → " + to];
  });
  if (reset && !section) changes.unshift(text("全部页眉页脚内容和页码设置恢复自动", "Reset all header and footer content and numbering to automatic"));
  return changes;
}

function paragraphChanges(patch: ParagraphFormatPatch, text:(cn:string,en:string)=>string): string[] {
  if (!Object.keys(patch).length) return [text("清除本段直接排版，恢复样式设置","Reset paragraph formatting to inherited values")];
  const points = (n:number) => n / 20 + text(" 磅"," pt");
  const labels:Record<string,string> = {
    left:text("左缩进","Left indent"),right:text("右缩进","Right indent"),
    before:text("段前","Space before"),after:text("段后","Space after"),
    keepNext:text("与下段同页","Keep with next"),keepLines:text("段中不分页","Keep lines together"),
    pageBreakBefore:text("段前分页","Page break before"),widowControl:text("孤行控制","Widow control"),tabs:text("制表位","Tab stops"),
    firstLine:text("首行缩进","First-line indent"),line:text("行距","Line spacing"),
  };
  const result:string[] = [];
  const inherit = text("恢复继承","Inherit");
  for (const [key,item] of Object.entries(patch)) {
    if (key === "line" || key === "lineRule" || key === "firstLine" || key === "firstLineChars") continue;
    if (key === "tabs" && patch.tabs) {
      const align = {left:text("左对齐","left"),center:text("居中","center"),right:text("右对齐","right"),
        decimal:text("小数点对齐","decimal"),clear:text("清除","clear")};
      const leader = {none:text("无前导符","no leader"),dot:text("点前导符","dot leader"),
        hyphen:text("短划线前导符","hyphen leader"),underscore:text("下划线前导符","underscore leader")};
      const stops = patch.tabs.map(tab => points(tab.pos) + " " + align[tab.align] + (tab.leader ? " " + leader[tab.leader] : ""));
      result.push(labels.tabs + " " + (stops.join(", ") || text("清空","Clear all")));
    } else {
      result.push(labels[key] + " " + (item === null ? inherit : typeof item === "number" ? points(item) :
        item ? text("开","on") : text("关","off")));
    }
  }
  if ("firstLine" in patch || "firstLineChars" in patch) {
    const n = patch.firstLine ?? patch.firstLineChars;
    const label = n != null && n < 0 ? text("悬挂缩进","Hanging indent") : labels.firstLine;
    result.push(label + " " + (n == null ? inherit : patch.firstLineChars != null
      ? Math.abs(n) / 100 + text(" 字"," characters") : points(Math.abs(n))));
  }
  if ("line" in patch || "lineRule" in patch) {
    const value = patch.line == null ? inherit : patch.lineRule === "auto" ? +(patch.line / 240).toFixed(4) + "×" :
      (patch.lineRule === "exact" ? text("固定值 ","Exactly ") : text("最小值 ","At least ")) + points(patch.line);
    result.push(labels.line + " " + value);
  }
  return result;
}

function manuscriptStyle(value: unknown, text: (cn: string, en: string) => string, previous?: unknown, section = false): string {
  const keys: Record<string, string> = {
    kind:"分节方式", nextPage:"下一页", continuous:"连续", oddPage:"奇数页", evenPage:"偶数页", nextColumn:"下一栏",
    lineGridPitch:"文档行网格", columns:"分栏", count:"栏数", space:"栏间距", separator:"分隔线", width:"宽", height:"高",
    runningContent:"页眉页脚内容及页码", firstHeader:"首页页眉", firstFooter:"首页页脚", evenHeader:"偶数页页眉", evenFooter:"偶数页页脚", numberFormat:"页码格式",
    footnoteNumberFormat: "脚注编号", endnoteNumberFormat: "尾注编号",
    pageSize: "纸张", fontFamily: "字体", latinFontFamily: "西文字体", fontSizePt: "字号", lineSpacing: "正文行距", noteLineSpacing: "注释行距", inherit: "沿用样式",
    firstLineIndentChars: "首行缩进（字符）", widowControl: "孤行控制", includeTitleParagraph: "显示文稿题名",
    paragraphSpacing: "段间距（磅）", margins: "页边距（磅）", runningElements: "页眉页脚", header: "页眉",
    footer: "显示页脚", differentFirstPage: "首页不同", before: "段前", after: "段后", top: "上", right: "右", bottom: "下",
    left: "左", gutter: "装订线", align: "对齐", firstLineIndent: "首行缩进", bold: "粗体", italic: "斜体", underline: "下划线",
    academicStyles: "按样式覆盖", styleRole: "段落样式", body: "正文", title: "题名", heading1: "一级标题", heading2: "二级标题", heading3: "三级标题",
    table: "表格", caption: "题注", quote: "引文", abstract: "摘要", bibliography: "参考文献", footnote: "脚注", endnote: "尾注",
    all: "全文（含列表和表格，不含注释）", typography: "字符格式", fontSizeCsPt: "复杂文字字号", spacingTwips: "字距",
    ascii: "ASCII 字体", hAnsi: "非 ASCII 西文字体", eastAsia: "东亚字体", cs: "复杂文字字体",
    lang: "语言", langEastAsia: "东亚语言", langBidi: "双向文字语言", strike: "删除线", verticalAlign: "字符位置",
    superscript: "上标", subscript: "下标", baseline: "基线", fontRules: "分文字字体",
    Han: "汉字", Latin: "拉丁字母", Cyrillic: "西里尔字母", Digit: "数字", Kana: "假名", Mongolian: "蒙古文", Tibetan: "藏文", Arabic: "阿拉伯文",
    blockquotes: "全部块引文", center: "居中", justify: "两端对齐", headings: "全部标题", paragraphs: "全部段落（含题名、摘要、题注和参考文献）",
  };
  const english: Record<string,string> = {
    kind:"Section start", nextPage:"Next page", continuous:"Continuous", oddPage:"Odd page", evenPage:"Even page", nextColumn:"Next column",
    lineGridPitch:"Line grid", columns:"Columns", count:"Count", space:"Gap", separator:"Separator", width:"Width", height:"Height",
    runningContent:"Header and footer content and numbering", firstHeader:"First-page header", firstFooter:"First-page footer",
    evenHeader:"Even-page header", evenFooter:"Even-page footer", numberFormat:"Page number format",
    blockquotes: "All block quotations", paragraphs: "All paragraphs including title, abstract, captions and bibliography",
    academicStyles: "Style overrides", styleRole: "Paragraph style", body: "Body", title: "Title", heading1: "Heading 1", heading2: "Heading 2", heading3: "Heading 3",
    table: "Table", caption: "Caption", quote: "Quotation", abstract: "Abstract", bibliography: "Bibliography", footnote: "Footnote", endnote: "Endnote",
    all: "All text including lists and tables, excluding notes", typography: "Character formatting", fontSizeCsPt: "Complex script size",
    ascii: "ASCII font", hAnsi: "High ANSI font", eastAsia: "East Asian font", cs: "Complex script font",
    lang: "Language", langEastAsia: "East Asian language", langBidi: "Bidirectional language", strike: "Strikethrough",
    verticalAlign: "Position", spacingTwips: "Letter spacing", fontRules: "Fonts by script",
    footnoteNumberFormat: "Footnote numbering", endnoteNumberFormat: "Endnote numbering",
    lineSpacing: "Body line spacing", noteLineSpacing: "Note line spacing", fontSizePt: "Font size",
    firstLineIndentChars: "First-line indent (characters)", runningElements: "Header and footer",
    footer: "Show footer", differentFirstPage: "Different first page",
    margins: "Margins (pt)", paragraphSpacing: "Paragraph spacing (pt)", inherit: "Use original styles",
  };
  const display = (key: string) => text(keys[key] ?? key, english[key] ?? key.replace(/[A-Z]/gu, c => " " + c.toLowerCase()));
  const scalar = (key: string, item: unknown, group: string) => {
    if (typeof item === "boolean") return item ? text("开", "on") : text("关", "off");
    if ((key === "footnoteNumberFormat" || key === "endnoteNumberFormat") && isNoteNumberFormat(item)) return [1,2,3].map(n=>formatRunningNumber(n,item)).join(", ");
    if (key === "kind" || key === "styleRole" || key === "align" || key === "verticalAlign" || item === "inherit") return display(String(item));
    if (typeof item === "number") {
      if (group === "pageSize" || (group === "columns" && key === "space")) return item / 20 + text(" 磅"," pt");
      if (group === "margins" || group === "paragraphSpacing") return String(item / 20);
      if (key === "lineGridPitch") return item ? item / 20 + text(" 磅"," pt") : text("关闭","off");
      if (key === "spacingTwips") return item / 20 + text(" 磅", " pt");
      if (key === "fontSizePt" || key === "fontSizeCsPt") return item + text(" 磅", " pt");
      if (key === "lineSpacing" || key === "noteLineSpacing") return +item.toFixed(4) + "×";
    }
    return String(item);
  };
  const format = (entry: unknown, before: unknown, group = ""): string => {
    const old = record(before);
    return Object.entries(record(entry)).flatMap(([key, item]) => {
      if (item === old[key]) return [];
      if (key === "paragraphFormat" && validParagraphFormatPatch(item)) return paragraphChanges(item,text);
      if (section && key === "runningContent" && item === null) return [
        text("全部页眉页脚链接前节，页码续前节", "Link all headers and footers to previous section and continue page numbering")];
      if (section && item === null) return [display(key) + text(" → 链接前节"," → Link to previous section")];
      if (key === "columns" && isPageColumns(item)) {
        if (item.custom) {
          const details = item.custom.map(({width,space},i) => {
            const gap = i + 1 < item.count ? " · " + display("space") + " " + scalar("space",space,key) : "";
            return text(`第 ${i+1} 栏宽 ${width/20} 磅`,`Column ${i+1} width ${width/20} pt`) + gap;
          });
          return [display(key), ...details, display("separator") + " " + scalar("separator",item.separator,key)];
        }
        if (Array.isArray(record(old[key]).custom)) {
          return [display(key), text("恢复等宽","Restore equal widths"), format(item,undefined,key)];
        }
      }
      if (key === "runningContent" && section) {
        const entries = Object.entries(record(item));
        const content = Object.fromEntries(entries.filter(([,v]) => v !== null));
        const reset = entries.filter(([,v]) => v === null).map(([field]) => field === "start"
          ? text("页码续前节","Continue page numbering")
          : (field === "footer" ? text("页脚","Footer") : field === "header" ? text("页眉","Header") : display(field)) + text(" → 链接前节"," → Link to previous section"));
        return isRunningContent(content) ? [...runningContentChanges(content, undefined, text, true), ...reset] : reset;
      }
      if (key === "runningContent" && isRunningContent(item)) return runningContentChanges(item, old[key], text);
      if (key === "academicStyles" && !Object.keys(record(item)).length) return [text("清除全部样式覆盖", "Reset all style overrides")];
      if (group === "academicStyles" && !Object.keys(record(item)).length) return [display(key) + text(" 恢复默认", " reset to defaults")];
      if (key === "fontRules" && Array.isArray(item)) {
        return item.map(rule => {
          const { script, language, fontFamily } = record(rule);
          const name = text(keys[String(script)] ?? String(script), String(script));
          return display(key) + " · " + name + (language ? " (" + language + ")" : "") + " → " + fontFamily;
        });
      }
      if (item && typeof item === "object") {
        const nested = format(item, old[key], key);
        return nested ? [display(key) + " · " + nested] : [];
      }
      const from = old[key] === undefined ? "" : scalar(key, old[key], group) + " → ";
      const label = key === "lineSpacing" && group ? text("行距", "Line spacing")
        : group === "margins" && key === "footer" ? text("页脚距底边", "Footer distance from bottom")
        : group === "margins" && key === "header" ? text("页眉距顶边", "Header distance from top") : display(key);
      return [label + " " + from + scalar(key, item, group)];
    }).join(" · ");
  };
  if (typeof value === "string") return display(value);
  return format(value, previous) || text("设置未变", "No change to settings");
}

function wordReviewDetails(edit: Record<string, unknown>, change: Record<string, unknown>,
  text: (cn: string, en: string) => string): ReviewRows {
  const { blockIndex, endBlockIndex, kind, replyCount } = change;
  const rows: ReviewRows = [];
  if (typeof blockIndex === "number") {
    const range = typeof endBlockIndex === "number" && endBlockIndex !== blockIndex;
    const location = range ? text(`第 ${blockIndex}–${endBlockIndex} 段`, `Paragraphs ${blockIndex}–${endBlockIndex}`)
      : text(`第 ${blockIndex} 段`, `Paragraph ${blockIndex}`);
    const cells=reviewCellLocation(change,1,text);
    rows.push([text("位置", "Location"), cells ? location+" · "+cells : location]);
  }
  rows.push([edit.op === "comment" ? text("批注署名", "Comment author") : text("Word 文件署名", "Word file author"), change.author || text("未署名", "Unnamed")]);
  if (change.quote) rows.push([text("选文", "Selected text"), change.quote, true]);
  if (kind==="comment" && !change.quote) revisionContext(rows,change.location,change,text,false);
  if (edit.op === "reply" && change.signedBy) rows.push([text("回复署名", "Reply author"), change.signedBy]);
  if (edit.op === "comment") {
    rows.push([text("AI 新增批注", "New AI comment"), change.signedText ?? edit.text, true]);
  } else if (kind === "comment") {
    rows.push([text("原批注", "Original comment"), change.text, true]);
    if (typeof replyCount === "number") rows.push([text("已有回复", "Existing replies"), String(replyCount)]);
    if (edit.op === "reply") rows.push([text("AI 回复", "AI reply"), change.signedText ?? edit.text, true]);
    else rows.push([text("AI 建议", "AI proposal"), edit.decision === "resolve"
      ? text("将批注标为已解决，保留批注和回复，正文不变。", "Resolve the thread. Keep the comment, replies and manuscript text.")
      : text("重新打开批注，保留批注和回复，正文不变。", "Reopen the thread. Keep the comment, replies and manuscript text.")]);
  } else if (kind === "move") {
    revisionContext(rows,change.location,change,text,false);
    moveDecision(rows,change,change.location,edit.decision==="accept",text);
  } else if (kind === "format") {
    revisionContext(rows,change.location,change,text,false);
    formatDecision(rows,change,edit.decision==="accept",text);
  } else if (kind === "insert" || kind === "delete") {
    revisionContext(rows,change.location,change,text,false);
    const accept = edit.decision === "accept";
    if (change.paragraphBreak) {
      rows.push([text("AI 建议","AI proposal"),paragraphDecision(kind==="insert",accept,text)]);
      return rows;
    }
    rows.push([text("AI 建议", "AI proposal"), kind === "insert"
      ? accept ? text("接受插入，保留以下文字", "Accept the insertion and keep this text")
        : text("拒绝插入，移除以下文字", "Reject the insertion and remove this text")
      : accept ? text("接受删除，移除以下文字", "Accept the deletion and remove this text")
        : text("拒绝删除，恢复以下文字", "Reject the deletion and restore this text")],
    [kind === "insert" ? text("插入文字", "Inserted text") : text("删除文字", "Deleted text"), change.text, true]);
  } else {
    rows.push([text("AI 建议", "AI proposal"), text("无法预览 Word 审阅内容", "Word review preview unavailable")]);
  }
  return rows;
}

function proposedFonts(after: Record<string, unknown>) {
  const edits = isSharedPatch(after) ? record(after.input).edits :
    after.action === "patch_manuscript_text" ? after.edits : undefined;
  const names = new Set<string>();
  const add = (value: unknown) => {
    const name = fontFace(value);
    if (name) names.add(name);
  };
  for (const item of Array.isArray(edits) ? edits : []) {
    const edit = record(item);
    if (edit.op === "page") {
      const settings = record(edit.settings);
      for (const style of [settings, ...Object.values(record(settings.academicStyles))]) {
        add(record(style).fontFamily);
        add(record(style).latinFontFamily);
      }
    } else if (edit.op === "format") {
      const typography = record(edit.typography);
      for (const slot of ["ascii", "hAnsi", "eastAsia", "cs"]) add(typography[slot]);
      if (Array.isArray(edit.fontRules)) for (const rule of edit.fontRules) add(record(rule).fontFamily);
    }
  }
  return [...names];
}

function ProposalFontCheck({ names, text }: { names: string[]; text: (cn: string, en: string) => string }) {
  const [result, setResult] = useState<string[] | "checking" | "unavailable" | null>(null);
  async function check() {
    setResult("checking");
    try { setResult(unlistedFonts(names, await localFontFamilies())); }
    catch { setResult("unavailable"); }
  }
  return <div>
    <button type="button" className="button button--small" disabled={result === "checking"} onClick={() => void check()}>
      {result === "checking" ? text("正在核对…", "Checking…") : text("核对本机字体", "Check local fonts")}
    </button>
    {result === "unavailable" ? <p role="status">{text("无法读取本机字体列表，尚未核实。", "Could not read the local font list. Availability is unknown.")}</p>
      : Array.isArray(result) && <p role="status">{result.length
        ? text("本机字体列表中未找到以下字体，显示时可能替换。", "These font families were not listed locally and may be substituted. ") + result.join(text("、", ", "))
        : text("本机已列出所需字体，个别字符仍可能使用替代字体。", "All requested families are listed locally. Individual characters may still use fallback fonts.")}</p>}
  </div>;
}

function isSharedPatch(after: Record<string, unknown>) {
  return after.action === "scholarly_v2_write" && after.toolName === "propose_shared_manuscript_patch";
}

function workspaceDetails(before: Record<string, unknown>, after: Record<string, unknown>,
  text: (cn: string, en: string) => string, context?: AssistantContextData, translationScope?: AgentDecision["translationScope"]): ReviewRows | null {
  const sharedPatch = isSharedPatch(after);
  // Never attach local text to the operation or its persisted approval.
  const word=context?.word, target=record(after.input);
  const sameDraft=word && !context?.wordPending && word.revision===before.revision && (sharedPatch
    ? !!word.editionId && word.editionId===target.editionId && word.sharedId===target.sharedId && word.revision===target.expectedRevision
    : !word.editionId && after.action==="patch_manuscript_text" && !!context.manuscriptId &&
      context.manuscriptId===before.manuscriptId && context.manuscriptId===after.manuscriptId && word.revision===after.revision);
  if (sharedPatch) {
    const { edits } = record(after.input);
    if (!Array.isArray(edits) || !edits.length) return [];
    after = { action: "patch_manuscript_text", edits, noteSizeChanges: before.noteSizeChanges,
      researchChanges: before.researchChanges, figureChanges: before.figureChanges, referenceChanges: before.referenceChanges };
  }
  const project = text("项目", "Project"), manuscript = text("文稿", "Manuscript");
  const source = text("文献", "Source"), locator = text("文献位置", "Source location");
  const paragraph = typeof after.blockIndex === "number" ? text(`第 ${after.blockIndex} 段`, `Paragraph ${after.blockIndex}`) : null;
  const ending = (words: string) => { const characters = [...words]; return (characters.length > 24 ? "…" : "") + characters.slice(-24).join(""); };
  const removedNotes = (notes: unknown) => Array.isArray(notes) && notes.length
    ? "\n" + text(`一并删除其中 ${notes.length} 条脚注：`, `Its ${notes.length} notes are removed as well: `) + notes.map(note => "“" + note + "”").join(text("；", "; ")) : "";
  const sourcePage = (value: unknown) => typeof value === "number" ? text(`PDF 第 ${value} 页`, `PDF page ${value}`) : null;
  const locationOf = ({physicalPage, locator}: Record<string, unknown>) => {
    const page = sourcePage(physicalPage);
    const detail = typeof locator === "string" ? locator.trim() : "";
    // Only elide an identical, explicitly labelled PDF page. Edition pages and ranges are independent.
    const prefix = /^PDF\s*(?:第\s*(\d+)\s*页|page\s+(\d+))\s*(?:$|[·，,；;]\s*)/iu.exec(detail);
    const rest = prefix && page && (prefix[1] ?? prefix[2]) === String(physicalPage) ? detail.slice(prefix[0].length) : detail;
    return [page, rest].filter(Boolean).join(" · ");
  };
  switch (after.action) {
    case "scholarly_v2_write": {
      const input = record(after.input);
      if (after.toolName !== "start_deep_research") return researchReview(after.toolName, before, input, text);
      const sources = Array.isArray(input.sourceKeys) ? input.sourceKeys.join(", ") : "";
      return [[text("研究问题", "Research question"), input.researchQuestion, true],
        [text("主题", "Topic"), input.topic, true],
        [text("工作区检索式", "Workspace queries"), Array.isArray(input.localQueries) ? input.localQueries.join("\n") : null, true],
        [text("检索范围", "Search scope"), input.useExternalDatabases === true
          ? text("工作区资料及获准的学术数据库", "Workspace materials and authorized academic databases") : text("仅工作区资料", "Workspace materials only")],
        ...(input.useExternalDatabases === true ? [[text("发送给学术数据库的检索词", "Query sent to academic databases"), input.topic, true],
          [text("数据库", "Databases"), sources || text("已启用的数据库", "Enabled databases")]] as ReviewRows : [])];
    }
    case "v1_workstation_write":
      if (after.toolName === "save_document_translation") {
        const input = record(after.input);
        const { notes, glossary } = translationReviewText(input.uncertainNotes, input.glossarySnapshot);
        const linked = translationLinked(input);
        const page = typeof input.physicalPage === "number" && Number.isSafeInteger(input.physicalPage) &&
          input.physicalPage > 0 && input.physicalPage <= 1_000_000 ? sourcePage(input.physicalPage) : null;
        return [
          [text("原件", "Original document"), linked ? text("保存时关联原件", "Will link to the original") : text("未关联", "Not linked")],
          [locator, page ?? (linked ? text("未指定页码", "No page specified") : null)],
          [text("译文范围", "Translation scope"), translationScopeLabel(input.scopeKind, text)],
          [text("语种", "Languages"), translationLanguage(input.sourceLanguage, text) + " → " + translationLanguage(input.targetLanguage, text)],
          [text("原文", "Original text"), input.sourceText, true],
          [text("译文", "Translation"), input.translatedText, true],
          [text("待核对", "Points to verify"), notes, true],
          [text("术语", "Glossary"), glossary, true],
        ];
      }
      if (after.toolName === "revise_document_translation") return [
        [locator, sourcePage(before.physicalPage)],
        [text("译文范围", "Translation scope"), translationScope ? translationScopeLabel(translationScope, text) : text("范围未明", "Unknown scope")],
        [text("当前修订号", "Current revision"), typeof before.revision === "number" ? String(before.revision) : null],
        [text("当前译文", "Current translation"), before.translatedText, true],
        [text("修订后译文", "Revised translation"), record(after.input).translatedText, true],
      ];
      return researchReview(after.toolName, before, record(after.input), text);
    case "start_cloud_ocr":
    case "resume_cloud_book":
    case "resume_existing_book":
    case "pause_ocr_book":
    case "cancel_ocr_book": {
      const saved = before.savedPhysicalPages ?? before.alreadySavedPrivateOcrPages;
      const count = Array.isArray(saved) ? saved.length : saved;
      return [[source, before.title], [text("总页数", "Total pages"), String(before.pageCount ?? after.pageCount ?? "—")],
        [text("已保存页数", "Pages saved"), typeof count === "number" ? String(count) : null]];
    }
    case "retry_page_with_client_render":
      return [[locator, sourcePage(after.physicalPage)]];
    case "link_project_source":
      return [[project, after.projectTitle], [source, after.displayTitle], [text("备注", "Note"), after.note, true]];
    case "create_evidence_card": {
      const location = locationOf(after);
      const details: ReviewRows = [[project, after.projectTitle], [source, after.sourceTitle], [locator, location],
        [text("原文摘录", "Quotation"), after.originalText, true], [text("译文", "Translation"), after.translationText, true]];
      if (after.web) {
        const web=record(after.web);
        details.splice(2,0,[web.existingId ? text("引用已存网页","Use saved web source") :
          text("同时添加网页书目","Also add web bibliography"),record(web.bibliography).url,true],
          [text("访问时间","Accessed"),web.retrievedAt]);
      }
      if (Array.isArray(after.comparisonWitnesses)) {
        for (const item of after.comparisonWitnesses) {
          const witness = record(item);
          const reference = [witness.sourceTitle, locationOf(witness)].filter(Boolean).join(" · ");
          details.push([text("对勘原页", "Comparison page"), reference], [text("原文摘录", "Quotation"), witness.originalText, true]);
        }
      }
      details.push([text("研究笔记", "Research note"), after.analysisNote, true]);
      return details;
    }
    case "insert_manuscript_footnote": {
      const link = record(after.sourceLink);
      const location = [link.citationLabel, locationOf(link)].filter(Boolean).join(" · ");
      return [[manuscript, after.manuscriptTitle], [text("插入位置", "Insertion point"), typeof after.afterText === "string"
          ? paragraph + text(`，紧跟“${ending(after.afterText)}”之后`, `, right after “${ending(after.afterText)}”`)
          : paragraph + text("末尾", ", at the end")],
        [text("段落摘录", "Excerpt"), before.blockPreview, true], [text("新增脚注", "New footnote"), after.footnoteText, true], [locator, location]];
    }
    case "patch_manuscript_text":
      if (Array.isArray(after.edits)) {
        const header: ReviewRows = sharedPatch
          ? [[text("协作稿", "Shared manuscript"), before.title], [text("所有者", "Owner"), before.ownerLogin]]
          : [[manuscript, after.manuscriptTitle]];
        header.push([text("当前版本", "Current revision"), String(before.revision)]);
        if (sharedPatch) {
          header.push([text("确认后", "After approval"), text("将直接修改协作稿，所有协作者都能看到改动。",
            "These changes will update the shared manuscript directly and be visible to all collaborators.")]);
        }
        const edit = record(after.edits[0]);
        if (edit.op==="format" && edit.target==="selection" && after.edits.length===1) {
          const {op,target,expectedText,selection,...settings}=edit;
          return [...header,[text("仅所选文字","Selected text only"),
            text("原文","Original text")+" · “"+expectedText+"”\n"+
            text("格式变化","Formatting changes")+" · "+manuscriptStyle(settings,text),true]];
        }
        if (sameDraft && word.anchor && !word.reviewId && (word.anchor.endBlockId || word.anchor.start!==word.anchor.end) &&
            after.edits.some(change=>record(change).op==="format" || record(change).op==="page"))
          header.push([text("修改范围","Change scope"),text("这次排版不限于所选文字，请核对下方范围。",
            "This formatting is not limited to your selection. Check the scope below.")]);
        if (after.edits.length === 1 && (edit.op === "review" || edit.op === "comment" || edit.op === "reply")) {
          return [...header, ...wordReviewDetails(edit, record(after.wordReviewChange), text)];
        }
        let pageSettings = record(before.pageSettings);
        const tocSummary = (settings: Record<string,unknown>) => [
          text(`标题 ${settings.minLevel}–${settings.maxLevel} 级`, `Heading levels ${settings.minLevel}–${settings.maxLevel}`),
          settings.pageNumbers ? text("显示页码", "Page numbers on") : text("隐藏页码", "Page numbers off"),
          settings.hyperlinks ? text("启用超链接", "Hyperlinks on") : text("停用超链接", "Hyperlinks off"),
        ].join(" · ");
        const figureSummary = (value: unknown) => {
          const figure = record(value);
          const empty = text("空","Empty");
          return [
            Number(figure.widthTwips)/20 + " × " + Number(figure.heightTwips)/20 + text(" 磅"," pt"),
            manuscriptStyle(figure.align,text),
            text("题注","Caption") + " “" + (figure.caption || empty) + "”",
            text("替代文字","Alt text") + " “" + (figure.alt || empty) + "”",
          ].join(" · ");
        };
        const evidence = Array.isArray(after.researchEvidence) ? after.researchEvidence.map(record) : [];
        const notes = new Map((Array.isArray(before.notes) ? before.notes : []).map(record).map(note => [note.id, note] as const));
        const citedNotes = new Map<string, string>();
        const noteReference = (id: unknown) => {
          const note = notes.get(id);
          if (typeof id !== "string" || !note || typeof note.number !== "number" || !Number.isInteger(note.number) || note.number < 1)
            return text("出处缺失", "Source unavailable");
          const kind = note.placement === "endnote" ? text("尾注", "Endnote") : text("脚注", "Footnote");
          const ref = kind + " " + note.number;
          if (!citedNotes.has(id)) citedNotes.set(id, [ref, note.citationLabel, locationOf(note), note.excerpt].filter(Boolean).join(" · "));
          return ref;
        };
        const statuses=Object.fromEntries(Object.entries(researchStatusLabels).map(([key,value])=>[key,text(...value)]));
        const changes = after.edits.map((item, i) => {
          const edit = record(item);
          const sectionKind = record(before.sectionBreaks)[String(edit.blockIndex)];
          const toc = record(before.tablesOfContents)[String(edit.blockIndex)];
          const where = text(`第 ${edit.blockIndex} 段`, `Paragraph ${edit.blockIndex}`) + (toc
            ? text(" 动态目录", " table of contents") + " (" + tocSummary(record(toc)) + ")" : typeof sectionKind === "string"
            ? text(" 分节符"," section break") + " (" + manuscriptStyle(sectionKind,text) + ")" : "");
          const excerpt = sameDraft && typeof edit.after==="number" && edit.after>0 && (edit.op==="insert" || edit.op==="move")
            ? context.wordExcerpt?.(edit.after) : undefined;
          const afterBlock = edit.after === 0 ? text("文首", "the start") :
            text(`原第 ${edit.after} 段之后`, `after original paragraph ${edit.after}`) + (excerpt ? " · “" + excerpt + "”" : "");
          const label = `${i + 1}. `;
          const review = record(record(after.researchChanges)[String(i)]);
          if (!review.rows && sharedPatch && (edit.op === "research" || (edit.op === "insert" && record(edit.block).type === "research_table")))
            return label + text("无法预览研究表变更", "Research table preview unavailable");
          if (review.rows) {
            const insert = edit.op === "insert";
            const spec = insert ? record(edit.block) : edit;
            const headings = insert ? spec.columns : spec.appendColumns;
            const lines = [
              label + (insert ? text("插入研究表","Insert research table") + " · " + afterBlock :
                where + (review.enabled ? text(" · 转为研究表"," · Enable research table") : text(" · 更新研究表"," · Update research table"))),
              [review.previousCaption && review.previousCaption !== review.caption ? review.previousCaption + " → " + review.caption : review.caption,
               text(`${review.rows} 行 × ${review.columns} 列`,`${review.rows} rows × ${review.columns} columns`)].filter(Boolean).join(" · "),
            ];
            if (Array.isArray(headings)) lines.push((insert ? text("表头","Headers") : text("新增列","Add columns")) + " · " + headings.join(" | "));
            if (spec.appendRows) lines.push(text(`新增 ${spec.appendRows} 行`,`Append ${spec.appendRows} ${spec.appendRows === 1 ? "row" : "rows"}`));
            if (Array.isArray(spec.cells)) spec.cells.forEach((item,j) => {
              const cell = record(item);
              const old = record(Array.isArray(review.changes) ? review.changes[j] : undefined);
              const kept = sharedPatch && Array.isArray(old.retained) ? old.retained.map(record) : [];
              const count = !sharedPatch && typeof old.retainedCount === "number" && Number.isInteger(old.retainedCount) ? old.retainedCount : 0;
              const retained = kept.map(note => notes.has(note.id) ? noteReference(note.id) :
                typeof note.number !== "number" ? text("原注","Original note") :
                (note.placement === "endnote" ? text("尾注","Endnote") : text("脚注","Footnote")) + " " + note.number);
              const references = sharedPatch && Array.isArray(cell.sourceNoteIds)
                ? [...new Set(cell.sourceNoteIds)].filter(id => !kept.some(note=>note.id===id)).map(noteReference)
                : Array.isArray(cell.evidenceIds) ? cell.evidenceIds.map(id => {
                    const index = evidence.findIndex(e => e.evidenceId === id);
                    return index < 0 ? text("出处缺失", "Source unavailable") : index + 1;
                  }) : [];
              const value = cell.text ?? old.previousText;
              lines.push(text(`第 ${cell.row} 行第 ${cell.column} 列`,`Row ${cell.row}, column ${cell.column}`) + " · " +
                (old.previousText ? old.previousText + " (" + statuses[String(old.previousStatus)] + ") → " : "") +
                (value ? value + " · " : "") + statuses[String(cell.status)] +
                (count > 0 ? " [" + text(`保留 ${count} 条原注`, `Keep ${count} existing ${count === 1 ? "note" : "notes"}`) + "]" : "") +
                (retained.length ? " [" + text("保留 ","Keep ") + retained.join(", ") + "]" : "") +
                (references.length ? " [" + (retained.length ? text("新增 ","Add ") : "") + references.join(", ") + "]" : ""));
            });
            if (spec.span) {
              const span = record(spec.span);
              lines.push(text(`第 ${span.row} 行第 ${span.column} 格`, `Row ${span.row}, cell ${span.column}`) + " · " +
                (span.op === "merge" ? text(`合并相邻 ${span.count} 格`, `Merge ${span.count} adjacent cells`) :
                  text("拆分，内容留在首格", "Split, keeping content in the first cell")));
            }
            if (spec.sort) {
              const order = record(spec.sort);
              lines.push(text(`按第 ${order.column} 列`,`Sort column ${order.column} `) +
                (order.descending ? text("降序","descending") : text("升序","ascending")));
            }
            if (spec.rules === "three_line") lines.push(text("学术三线表","Three-line table"));
            else if (spec.rules) {
              const widths = record(spec.rules);
              lines.push(text("线宽（磅）","Line widths (pt)") + " · " +
                [text("顶线","Top"),text("表头","Header"),text("底线","Bottom"),text("内横线","Rows"),text("内竖线","Columns"),text("两侧","Sides")]
                  .map((name,k) => name + " " + Number(widths[["top","header","bottom","insideH","insideV","sides"][k]!])/8).join(" · "));
            }
            return lines.join("\n");
          }
          const figure = record(record(after.figureChanges)[String(i)]);
          if (figure.before) {
            const description = text(" 图片"," figure") + " (" + figureSummary(figure.before) + ")";
            if (edit.op === "insert") {
              const source = record(edit.block).sourceBlockIndex;
              return label + text(`复制原第 ${source} 段的图片`, `Copy figure from original paragraph ${source}`) +
                " · " + afterBlock + "\n" + figureSummary(figure.after);
            }
            if (edit.op === "move") return label + where + description + " → " + afterBlock;
            if (edit.op === "remove") return label + text("删除", "Remove ") + where + description;
            if (edit.op === "figure") return label + where + description + " → " + figureSummary(figure.after);
          }
          switch (edit.op) {
            case "rename_caption": return label + where + " · " + text("题注","Caption") + " · " +
              (edit.expectedText || text("空题注","Empty caption")) + " → " + edit.replacementText;
            case "number_caption": {
              const level = edit.restartLevel;
              const rule = level === undefined ? "" : level === 0 ? text("连续编号", "Continuous numbering") :
                text(`遇到 ${level} 级或更高级标题后重新编号`, `Restart after a heading of level ${level} or higher`);
              return label + where + " · " + (edit.expectedText || text("空题注","Empty caption")) + " → " +
                text("自动编号", "Auto-number") + " " + edit.sequence + (rule && " · " + rule);
            }
            case "reference_caption": {
              const part = edit.part === "title" ? text("仅题注文字", "Caption text only") :
                edit.part === "caption" ? text("整项题注", "Entire caption") :
                edit.part === "label" ? text("标签和编号", "Label and number") : text("题注编号", "Caption number");
              const value=record(after.referenceChanges)[String(i)];
              if (typeof value==="string") return label + (edit.target==="selection" ? text("更新所选引用","Update selected reference") : text("更新引用","Update reference")) + " · " +
                edit.expectedText + " → " + value + " (" + part + ")";
              return label + where + " · " + edit.expectedText + " → " +
                text(`引用原第 ${edit.sourceBlockIndex} 段的${part}`, `${part} from original paragraph ${edit.sourceBlockIndex}`);
            }
            case "replace": return label + where + " · " + edit.expectedText + " → " + (edit.replacementText || text("删除", "Remove"));
            case "cell": return label + where + text(` 第 ${edit.row} 行第 ${edit.column} 列`, ` row ${edit.row}, column ${edit.column}`) + " · " + edit.expectedText + " → " + edit.replacementText;
            case "heading": return label + where + " → " + (edit.level ? text(`标题 ${edit.level}`, `Heading ${edit.level}`) : text("正文", "Body"));
            case "move": return label + where + " → " + afterBlock;
            case "remove": {
              const removed = record(record(after.removals)[String(i)]);
              const size = removed.rows ? text(`（整张表格，${removed.rows} 行 ${removed.columns} 列）`, ` (whole table, ${removed.rows} rows, ${removed.columns} columns)`) : "";
              return label + text("删除", "Remove ") + where + size + (sectionKind || toc ? "" : " · " + (edit.expectedText || text("空段落或分页符", "Blank paragraph or page break"))) + removedNotes(removed.notes);
            }
            case "list": return label + where + " · " + (edit.ordered === true ? text("编号列表", "Numbered list") : edit.ordered === false ? text("项目列表", "Bulleted list") : text("列表", "List")) + "\n" +
              text("原有各条", "Current entries") + "\n" + edit.expectedText + "\n" + text("改为", "New entries") + "\n" +
              (Array.isArray(edit.items) ? edit.items.map(item => "- " + item).join("\n") : "") + removedNotes(record(record(after.removals)[String(i)]).notes);
            case "block_quotation": return label + where + " → " + (edit.enabled ? text("缩进引文", "Indented quotation") : text("正文段落", "Paragraph"));
            case "remove_note": {
              const note = record(notes.get(edit.noteId));
              return label + text("删除", "Remove ") + (note.placement === "endnote" ? text("尾注", "endnote") : text("脚注", "footnote")) + " " + (note.number ?? "?") + " · “" + edit.expectedText + "”";
            }
            case "toc": return label + where + " → " + tocSummary(record(edit.settings));
            case "section": return label + where + " → " + (edit.settings === null
              ? text("恢复普通分页，移除此分节设置","Change to page break and remove section settings")
              : text("设置下一节","Set following section") + " · " + manuscriptStyle(edit.settings,text,undefined,true));
            case "insert": {
              const block = record(edit.block);
              if (block.type === "toc") return label + text("插入动态目录", "Insert table of contents") +
                " · " + afterBlock + "\n" + tocSummary(block);
              if (block.type === "page_break" && block.section) return label + text("插入分节符","Insert section break") +
                " · " + afterBlock + "\n" + manuscriptStyle(block.section,text,undefined,true);
              const kind = block.type === "page_break" ? text("分页符", "Page break") :
                block.type === "heading" ? text(`标题 ${block.level}`, `Heading ${block.level}`) :
                block.type === "blockquote" ? text("引文", "Quotation") :
                block.type === "list" ? (block.ordered ? text("编号列表", "Numbered list") : text("项目列表", "Bulleted list")) :
                block.type === "table" ? (block.headerRow ? text("含表头的表格", "Table with header") : text("表格", "Table")) : text("段落", "Paragraph");
              const body = Array.isArray(block.rows) ? block.rows.map(row => Array.isArray(row) ? row.join(" | ") : "").join("\n") : Array.isArray(block.items) ? block.items.map(item => "- " + item).join("\n") : block.text;
              const layout = block.paragraphFormat || block.align
                ? " · " + manuscriptStyle({align:block.align,paragraphFormat:block.paragraphFormat},text) : "";
              return label + text("插入", "Insert ") + kind + " · " + afterBlock + layout + (body ? "\n" + body : "");
            }
            case "format": {
              const { op, target, ...settings } = edit;
              if (target === "footnotes" || target === "endnotes") {
                const series = target === "footnotes" ? text("现有脚注正文", "Existing footnote text") : text("现有尾注正文", "Existing endnote text");
                const count = record(after.noteSizeChanges)[i];
                const changed = typeof count === "number" ? text(`（更改 ${count} 条）`, ` (${count} changed)`) : "";
                return label + series + " → " + record(edit.typography).fontSizePt + text(" 磅", " pt") + changed +
                  text("，保留注号、交叉引用和注内表格的独立字号。", ". Keep note markers, cross-references and separate table font sizes.");
              }
              const scope = typeof target === "number" ? text(`第 ${target} 段`, `Paragraph ${target}`) : manuscriptStyle(target, text);
              return label + scope + " · " + manuscriptStyle(settings, text);
            }
            case "note_text": {
              const note = record(notes.get(edit.noteId));
              const kind = note.placement === "endnote" ? text("尾注", "Endnote") : text("脚注", "Footnote");
              return label + kind + " " + (note.number ?? "?") + "\n" +
                text("原文", "Before") + " · “" + edit.expectedText + "”\n" +
                text("修改后", "After") + " · “" + edit.text + "”";
            }
            case "note": {
              const note = record(notes.get(edit.noteId));
              return label + text("注释 ", "Note ") + (note.number ?? "?") + " → " +
                (edit.placement === "footnote" ? text("脚注", "Footnote") : text("尾注", "Endnote")) + (note.excerpt ? " · " + note.excerpt : "");
            }
            case "page": {
              const summary = manuscriptStyle(edit.settings, text, pageSettings);
              const delta = record(edit.settings);
              if ((delta.academicStyles === undefined || validAcademicStyles(delta.academicStyles)) &&
                  (delta.runningContent === undefined || isRunningContent(delta.runningContent))) {
                const merged = mergeManuscriptPageSettings({ ...DEFAULT_MANUSCRIPT_PAGE_SETTINGS, ...pageSettings }, delta);
                pageSettings = { ...pageSettings, ...delta, ...(merged.academicStyles && {academicStyles: merged.academicStyles}),
                  ...(merged.runningContent && {runningContent: merged.runningContent}) };
              }
              return label + text("全文排版", "Page layout") + "\n" + summary;
            }
            default: return label + describeValue(item);
          }
        });
        const rows: ReviewRows = [...header,
          [after.edits.every(edit => record(edit).op === "page") ? text("排版变更", "Layout changes")
            : after.edits.every(edit => record(edit).op === "note_text") ? text("注释正文变更", "Note text changes")
            : after.edits.every(edit => record(edit).op === "reference_caption") ? text("交叉引用变更", "Cross-reference changes")
            : text("依次修改（段号按现在的文稿）", "Changes in order (paragraph numbers of the current draft)"), changes.join("\n\n"), true]];
        if (citedNotes.size) rows.push([text("引用本稿已有注释", "Existing notes cited"), [...citedNotes.values()].join("\n"), true]);
        if (evidence.length) rows.push([text("本次引用的证据（编号对应上方单元格）","Evidence cited in this change (numbers match the cells above)"),
          evidence.map((note,i) => "[" + (i+1) + "] " + note.text).join("\n\n"), true]);
        return rows;
      }
      return [[manuscript, after.manuscriptTitle], [text("修改位置", "Edit location"), paragraph],
        [text("原文字", "Before"), before.text, true], [text("修改后", "After"), after.text, true]];
    default:
      return null;
  }
}

/**
 * One proposal the run is waiting for. Core owns the operation, its evidence and the digest; this card only shows them and reports the
 * human's decision, which is why nothing here is authorised by being displayed.
 */
export function AgentDecisionCard({ decision, busy, onConfirm, onRevoke, wordContext }: { decision: AgentDecision; busy?: boolean;
  wordContext?: AssistantContextData;
  onConfirm?: ((decision: AgentDecision) => void) | undefined; onRevoke?: ((decision: AgentDecision) => void) | undefined }) {
  const { language } = useLanguage();
  const text = (cn: string, en: string) => language === "zh-CN" ? cn : en;
  const [expandedId, expand] = useState<string | null>(null);
  const { proposal } = decision, approved = decision.approvalState === "approved";
  const afterRecord = record(proposal.after);
  const action = typeof afterRecord.action === "string" ? afterRecord.action : null;
  const titlePair: [string, string] = action === "patch_manuscript_text" && Array.isArray(afterRecord.edits)
    ? ["审阅文稿修改", "Review manuscript changes"]
    : Array.isArray(afterRecord.comparisonWitnesses)
    ? ["保存版本对勘", "Save version comparison"]
    : ((action === "v1_workstation_write" || action === "scholarly_v2_write") && typeof afterRecord.toolName === "string" ? WORKSTATION_TITLES[afterRecord.toolName] : undefined)
      ?? (action ? ACTION_TITLES[action] : undefined) ?? OPERATIONS[proposal.operation] ?? ["确认修改", "Confirm change"];
  const fonts = approved ? [] : proposedFonts(afterRecord);
  const wholeBook = record(afterRecord.wholeBook);
  const before = record(proposal.before);
  const cataloguePatch = !action && proposal.operation === "catalogue_patch";
  const catalogue = useCatalogueReview(before, afterRecord, cataloguePatch);
  const detail: ReviewRows = decision.deviceOnly ? [
    [text("文献", "Source"), record(proposal.before).title],
    [text("识别语言", "OCR language"), afterRecord.language === "auto"
      ? text("按每页内容自动选择", "Choose automatically for each page") : afterRecord.language],
    afterRecord.pages === null && typeof wholeBook.pendingPageCount === "number" && typeof wholeBook.pageCount === "number"
      ? [text("识别范围", "OCR scope"), text(`整书共 ${wholeBook.pageCount} 页，识别全部 ${wholeBook.pendingPageCount} 个缺字页。`,
        `Recognize all ${wholeBook.pendingPageCount} missing pages in this ${wholeBook.pageCount}-page PDF.`)]
      : [text("PDF 物理页", "Physical PDF pages"), Array.isArray(afterRecord.pages) ? afterRecord.pages.join(", ") : "", true],
  ] : workspaceDetails(before, afterRecord, text, wordContext, decision.translationScope) ?? (proposal.operation === "ocr_correction" ? [
    [text("PDF 页码", "PDF page"), String(afterRecord.physicalPage ?? before.physicalPage ?? "—")],
    [text("原文", "Before"), before.text, true], [text("校订后", "After"), afterRecord.text, true],
  ] : catalogue);
  const structuredCatalogue = cataloguePatch && ("bibliography" in before || "bibliography" in afterRecord);
  const technical = (!action && !structuredCatalogue) || action === "v1_workstation_write" || action === "scholarly_v2_write" || (proposal.operation === "ocr_retry" && !decision.deviceOnly);
  const preview: ReviewRows = [[text("目标课题", "Destination project"), decision.projectTitle],
    [text("目标文献", "Source document"), decision.sourceTitle], ...detail];
  if (!action && proposal.evidenceReceiptIds.length) preview.push([text("依据", "Evidence"),
    text(`${proposal.evidenceReceiptIds.length} 项已记录的读取`, `${proposal.evidenceReceiptIds.length} recorded reads`)]);
  const translation = action === "v1_workstation_write" && afterRecord.toolName === "save_document_translation";
  const isCloudOcr = action === "start_cloud_ocr" || action === "resume_cloud_book";
  const billedPages = afterRecord?.pagesToBill ?? afterRecord?.pageCount ?? "?";
  const endpoint = afterRecord?.endpointOrigin ?? text("未标明的服务地址", "an unspecified service endpoint");
  const costCny = afterRecord?.estimatedCostCny ?? "?";
  const costUsd = afterRecord?.estimatedCostUsd ?? "?";
  return <section className="agent-decision" aria-label={text("等待确认的修改", "Change awaiting approval")} data-state={decision.approvalState}>
    <h4>{text(...titlePair)}</h4>
    {isCloudOcr && (
      <p>
        {text(
          `预计按 ${String(billedPages)} 页计费，约 ¥${String(costCny)}（约 $${String(costUsd)}）。确认后将使用你的 DeepSeek 凭据把整个 PDF 发送到 ${String(endpoint)}，识别结果仅保存在你的账户中。`,
          `Estimated charge for ${String(billedPages)} pages (~CNY ${String(costCny)} / ~$${String(costUsd)}). Confirming sends the entire PDF to ${String(endpoint)} using your DeepSeek credential and saves results privately to your account.`,
        )}
      </p>
    )}
    {translation && !translationLinked(record(afterRecord.input)) && <p role="note" className="agent-translation-warning">
      {text("此译文未关联原件。保存后无法从译文跳转到原文所在页。", "This translation has no linked original. You won’t be able to open the source page from it.")}
    </p>}
    {technical && (afterRecord.toolName === "create_scholarly_link" || !detail.some(([, value]) => typeof value === "string" && value.length)) && <p role="note">
      {text("请展开技术信息，核对完整变更后再确认。", "Open technical details to check the full change before confirming.")}
    </p>}
    <dl className="agent-decision-preview">
      {preview.map(([label, value, multiline, context], index) => typeof value === "string" && (value.length || action === "patch_manuscript_text") ?
        <div className="agent-decision-field" key={index}><dt>{label}</dt><dd>{context ? <pre tabIndex={0}>{context.prefix}<mark className="word-review-mark">{value}</mark>{context.suffix}</pre> : multiline
          ? <pre tabIndex={0}>{value || text("删除这段文字", "Remove this text")}</pre> : value}</dd></div> : null)}
    </dl>
    {fonts.length > 0 && <ProposalFontCheck key={proposal.digest} names={fonts} text={text}/>}
    {technical && <details key={proposal.id} className="agent-decision-technical" onToggle={event => expand(event.currentTarget.open ? proposal.id : null)}>
      <summary>{text("技术信息", "Technical details")}</summary>
      {expandedId === proposal.id && <>
        <pre tabIndex={0} aria-label={text("当前", "Before")}>{describeValue(proposal.before)}</pre>
        <pre tabIndex={0} aria-label={text("改为", "After")}>{describeValue(proposal.after)}</pre>
      </>}
    </details>}
    {decision.deviceOnly && <p>{text("零 OCR 费用。页图和识别文字留在本机，仅回传处理页数。", "No OCR fee. Images and text stay on this device. Only page counts are reported.")}</p>}
    {decision.directCatalogueCommit && <p>{text("仅写入你确认的书目元数据，不留存本机 OCR 原文，且不发起额外模型请求。", "Writes only the confirmed catalogue metadata without storing raw OCR or making another model request.")}</p>}
    {decision.clientExecution && !decision.deviceOnly && <p>{text("阅读器会经 AcademicCloud 把页图交给配对设备。", "The Reader sends the rendered page through AcademicCloud to the paired device.")}</p>}
    {decision.deviceOnly && busy && <p role="status">{text("正在确认或执行本机识别…", "Confirming or running device OCR…")}</p>}
    {decision.deviceOnly && !onConfirm && <p>{text("请回到发起本轮研究的桌面客户端执行。", "Use the desktop app that started this turn to run OCR.")}</p>}
    {approved && !decision.deviceOnly && !decision.directCatalogueCommit ? <p role="status">{text("已确认，等待继续执行。", "Approved; waiting to continue.")}</p>
      : <div className="agent-decision-actions">
        <button type="button" className="agent-decision-confirm" disabled={!!busy || (decision.deviceOnly && !onConfirm) || (decision.directCatalogueCommit && !onConfirm)} onClick={() => onConfirm?.(decision)}>{approved
          ? (decision.directCatalogueCommit ? text("继续写入书目", "Apply catalogue update") : text("继续本机识别", "Continue device OCR"))
          : text("确认并执行", "Confirm and apply")}</button>
        <button type="button" className="agent-decision-reject" disabled={!!busy} onClick={() => onRevoke?.(decision)}>{afterRecord.wordReviewChange
          ? text("拒绝 AI 建议", "Decline AI proposal") : text("拒绝", "Reject")}</button>
      </div>}
  </section>;
}
