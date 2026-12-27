import { describeWordFormatChange } from "./manuscript-word-format.ts";
import { validWordFormatChange, wordReviewSurroundings } from "@academiccloud/compute-contracts/manuscript-types";
import { subscriptionSettings } from "../../backend/src/research-sources/federated-defaults.ts";
import { pageRangeLabel, type PageNumberingStyle } from "../../backend/src/contracts/page-numbering.ts";
import { CANONICAL_METADATA_FIELDS, TYPE_FIELD_NAMES } from "../../backend/src/metadata/metadata.ts";
import { BIBLIOGRAPHIC_FIELD_NAMES } from "../../backend/src/bibliography/bibliography.ts";
import { useCatalogFieldDisplay } from "./batch-catalog-review.tsx";

type Fields = Record<string, unknown>;
type Text = (cn: string, en: string) => string;
export type ReviewRows = Array<[string, unknown, boolean?, {prefix:string;suffix:string}?]>;

export function reviewCellLocation(anchor:Fields, base:0|1, text:Text) {
  const {row,column,endRow,endColumn}=anchor;
  if (typeof row!=="number" || typeof column!=="number") return;
  const cell=(r:number,c:number)=>text(`第 ${r+1-base} 行第 ${c+1-base} 列`,`Row ${r+1-base}, column ${c+1-base}`);
  return cell(row,column)+(typeof endRow==="number" && typeof endColumn==="number" ? " → "+cell(endRow,endColumn) : "");
}

export function revisionContext(rows:ReviewRows,location:unknown,change:Fields,text:Text,showBlock:boolean) {
  const {blockIndex,prefix,suffix}=record(location);
  if (typeof blockIndex!=="number" || typeof prefix!=="string" || typeof suffix!=="string") return;
  if (showBlock) rows.push([text("位置","Location"),text(`第 ${blockIndex} 段`,`Paragraph ${blockIndex}`)]);
  if (change.kind==="comment") {
    rows.push([text("批注位置","Comment position"),text("〔此处〕","[Here]"),true,{prefix,suffix}]);
    return;
  }
  const value=change.paragraphBreak ? text("分段处","Paragraph break") : change.proposedText ?? change.text;
  if (typeof value!=="string" || !value || (!prefix && !suffix)) return;
  // The complete text already has its own row. Keep this locator short.
  const {suffix:first,prefix:last}=wordReviewSurroundings(value,value);
  const excerpt=change.paragraphBreak ? " "+value+" " : value.length<=96 ? value : first+last.slice(1);
  rows.push([text("修订位置","Change in context"),excerpt,true,{prefix,suffix}]);
}

export function moveDecision(rows:ReviewRows,change:Fields,location:unknown,accept:boolean,text:Text) {
  const {blockIndex,prefix,suffix}=record(record(location).from);
  if (typeof blockIndex==="number" && typeof prefix==="string" && typeof suffix==="string") {
    rows.push([text("原位 · 第 "+blockIndex+" 段","Original position · Paragraph "+blockIndex),text("〔此处〕","[Here]"),true,{prefix,suffix}]);
  } else rows.push([text("原位","Original position"),text("请回到文稿核对","Check the manuscript")]);
  rows.push([text("移动文字","Moved text"),change.proposedText ?? change.text,true],
    [text("确认后","On approval"),accept ? text("接受移动，文字留在现位","Accept the move and keep the text here")
      : text("拒绝移动，文字移回原位","Reject the move and return the text to its original position")]);
}

export function formatDecision(rows:ReviewRows,change:Fields,accept:boolean,text:Text) {
  const format=change.formatChange;
  if (!validWordFormatChange(format)) {
    rows.push([text("字符格式","Character formatting"),text("无法显示变更，请回到文稿核对。","Change unavailable. Check the manuscript.")]);
    return;
  }
  rows.push([text("选文","Selected text"),change.proposedText ?? change.text,true],
    [text("格式修订","Formatting change"),text(describeWordFormatChange(format,true),describeWordFormatChange(format,false))],
    [text("确认后","On approval"),accept ? text("接受修订，保留当前格式，文字不变","Accept and keep the current formatting without changing the text")
      : text("拒绝修订，恢复原格式，文字不变","Reject and restore the previous formatting without changing the text")]);
}

export function paragraphDecision(inserted:boolean,accepted:boolean,text:Text) {
  return inserted
    ? accepted ? text("接受插入分段符，保留两段","Accept the inserted paragraph break and keep two paragraphs")
      : text("拒绝插入分段符，合为一段","Reject the inserted paragraph break and join the paragraphs")
    : accepted ? text("接受删除分段符，保留合并后的段落","Accept the deleted paragraph break and keep one paragraph")
      : text("拒绝删除分段符，恢复为两段","Reject the deleted paragraph break and restore two paragraphs");
}

export function record(value: unknown): Fields {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
}

export function useCatalogueReview(before: Fields, after: Fields, enabled: boolean): ReviewRows {
  const {label, value, changedReference, zh} = useCatalogFieldDisplay();
  const rows: ReviewRows = [];
  if (!enabled) return rows;
  const compare = (name: string, key: string, old: unknown, next: unknown) => {
    if (JSON.stringify(old ?? null) === JSON.stringify(next ?? null)) return;
    const from = value(old, key), to = value(next, key);
    if (from === "—" && to === "—" && old == null) return;
    rows.push([name, from === to ? changedReference(from) :
      from + " → " + (next == null || (Array.isArray(next) && !next.length) ? (zh ? "清空" : "Clear") : to), true]);
  };
  for (const key of CANONICAL_METADATA_FIELDS) {
    if (key === "typeFields") {
      for (const field of TYPE_FIELD_NAMES) compare(label(field), field, record(before[key])[field], record(after[key])[field]);
    } else compare(label(key), key, before[key], after[key]);
  }
  if (typeof after.containerTitle === "string") {
    rows.push([zh ? "所在期刊或文集" : "Journal or collected work", after.containerTitle, true],
      [zh ? "确认后" : "On approval", zh ? "关联同名作品，无匹配时新建。重名或仅别名匹配时停止写入。" :
        "Link an exact title or create it if absent. Ambiguous titles and alias-only matches stop the change."]);
  }
  if ("bibliography" in before || "bibliography" in after) {
    for (const key of BIBLIOGRAPHIC_FIELD_NAMES) {
      // Canonical metadata is reviewed above. Contributor rows are compared as one ordered list.
      if (key.startsWith("contributor.") || CANONICAL_METADATA_FIELDS.some(field => field === key)) continue;
      const read = (profile: unknown) => key.split(".").reduce<unknown>((current, part) => record(current)[part], profile);
      compare(label(key), key, read(before.bibliography), read(after.bibliography));
    }
  }
  return rows;
}

// Keep verbatim research text in the review. Identifiers belong to the expandable record.
export function researchReview(name: unknown, before: Fields, input: Fields, text: Text): ReviewRows {
  const rows: ReviewRows = [];
  const add = (cn: string, en: string, value: unknown, multiline = false) => {
    if (Array.isArray(value)) value = value.filter(item => typeof item === "string").join("\n");
    if (typeof value === "number" || typeof value === "string" && value.trim()) rows.push([text(cn, en), String(value), multiline]);
  };
  const count = (cn: string, en: string, items: unknown) => {
    if (Array.isArray(items) && items.length) add(cn, en, text(items.length + " 项", items.length + " linked"));
  };
  const enumLabel = (value: unknown, names: Record<string, string>) => typeof value === "string" && Object.hasOwn(names, value)
    ? text(names[value]!, value.replaceAll("_", " ")) : value;
  if (name==="propose_shared_review" || name==="decide_shared_review") {
    const prior=record(before.suggestion);
    const deciding=name==="decide_shared_review";
    const anchor=record(prior.anchor ?? input.anchor);
    const block=record(before.block);
    const change=deciding ? prior : input;
    add("协作稿","Shared manuscript",before.title);
    add("所有者","Owner",before.ownerLogin);
    add("版本","Version",before.revision);
    add("署名","Attribution",text("当前账号 · AI，协作者可见","Your account · AI, visible to collaborators"));
    const cells=reviewCellLocation(record(before.gridPosition ?? anchor),0,text);
    if (cells) add("表格位置","Table location",cells);
    else if (anchor.endBlockId) add("批注范围","Comment range",text("跨段选文","Multiple paragraphs"));
    if (prior.origin==="document" && !prior.authorLogin) add("文件署名","File author",prior.fileAuthor || text("未署名","Unnamed"));
    else if (prior.authorLogin) add("提出人","Reviewer",String(prior.authorLogin)+(prior.origin==="agent" ? " · AI" : ""));
    const passage=Array.isArray(block.children) ? block.children.map(child=>record(child).text ?? "").join("") : block.text;
    const tracked=prior.origin==="document" && (prior.kind==="insert" || prior.kind==="delete" || prior.kind==="move" || prior.kind==="format");
    if (tracked) {
      revisionContext(rows,before.location,prior,text,true);
      if (prior.kind==="move") {
        moveDecision(rows,prior,before.location,input.decision==="accepted",text);
        return rows;
      }
      if (prior.kind==="format") {
        formatDecision(rows,prior,input.decision==="accepted",text);
        return rows;
      }
      const inserted=prior.kind==="insert";
      if (prior.paragraphBreak) {
        add("确认后","On approval",paragraphDecision(inserted,input.decision==="accepted",text));
        return rows;
      }
      add(inserted ? "插入文字" : "删除文字",inserted ? "Inserted text" : "Deleted text",prior.proposedText,true);
      add("确认后","On approval",input.decision==="accepted"
        ? text("接受修订，保留当前正文","Accept the change and keep the current text")
        : inserted ? text("拒绝修订，移除插入的文字","Reject the change and remove the inserted text")
        : text("拒绝修订，恢复删除的文字","Reject the change and restore the deleted text"));
      return rows;
    }
    const edit=["insert","delete","replace"].includes(String(change.kind));
    const {start,end}=anchor;
    const exact=typeof start==="number" && typeof end==="number";
    const verbatim=(cn:string,en:string,value:unknown)=>{
      if (typeof value!=="string" || !value.length) return;
      if (/^ +$/u.test(value)) {
        rows.push([text(cn,en),text(`${value.length} 个空格`,value.length===1 ? "1 space" : `${value.length} spaces`)]);
        return;
      }
      const edge=/^\s/u.test(value) ? (/\s$/u.test(value) ? text("首尾含空白","leading and trailing whitespace")
        : text("开头含空白","leading whitespace")) : /\s$/u.test(value) ? text("末尾含空白","trailing whitespace") : "";
      rows.push([text(cn,en)+(edge ? " · "+edge : ""),value,true]);
    };
    if (edit) {
      const index=before.blockIndex;
      if (typeof index==="number" && index>0) add("位置","Location",text(`第 ${index} 段`,`Paragraph ${index}`));
      if (typeof anchor.item==="number") add("列表项","List item",anchor.item+1);
      if (change.detached) add("位置","Location",text("原位置已失效","Original location unavailable"));
      else if (exact) {
        if (!before.location) add("上下文","Context",text("请在协作稿中核对原文位置","Check the position in the shared manuscript"));
        revisionContext(rows,before.location,{text:change.kind==="insert" ? change.proposedText : change.quoteText},text,false);
      } else if (change.kind==="insert") {
        add("插入位置","Insertion point",index===0 ? text("在文末新增一段","New paragraph at the end") : text("追加到块末","Append to block"));
      } else add("修改范围","Scope",text("整块","Entire block"));
      if (exact && change.kind!=="insert") verbatim("原文","Passage",change.quoteText);
      else if (!exact && !change.detached && index!==0) {
        if (typeof passage==="string") verbatim("原文","Passage",passage);
        else add("原文","Passage",text("请在协作稿中核对整块内容","Check the entire block in the shared manuscript"));
      }
    } else if (prior.kind==="comment" && exact && start===end && !anchor.endBlockId && before.location) {
      revisionContext(rows,before.location,prior,text,true);
      add("原批注选文","Original selection",prior.quoteText,true);
    } else if (prior.origin==="document" && !prior.quoteText) add("原文","Passage",text("请在协作稿中核对完整选区","Check the full selection in the shared manuscript"));
    else add("原文","Passage",prior.quoteText || input.quoteText || passage,true);
    if (prior.kind) {
      if (edit && prior.kind!=="delete") verbatim(prior.kind==="insert" ? "插入文字" : "替换为",prior.kind==="insert" ? "Insert" : "Replace with",prior.proposedText);
      else add(prior.kind==="comment" ? "批注" : "修改建议",prior.kind==="comment" ? "Comment" : "Suggested change",
        prior.kind==="delete" ? text("删除所示原文","Delete the passage shown") : prior.proposedText,true);
      add("理由","Reason",prior.rationale,true);
    }
    if (deciding) {
      const result=input.decision==="open" ? text("重新打开批注","Reopen comment") :
        input.decision==="rejected" ? text("拒绝这项修改，保留原文","Reject this change and keep the text") :
        change.kind==="comment" ? text("将此批注标记为已解决","Resolve this comment") :
        text("采纳这项修改并更新协作稿正文","Accept this change and update the shared text");
      add("确认后","On approval",result);
    } else {
      const label=input.parentId ? text("发送回复","Send reply") : input.kind==="comment" ? text("添加批注","Add comment") :
        input.kind==="delete" ? text("建议删除所示原文","Suggest deleting this passage") :
        input.kind==="insert" ? text("建议插入","Suggest inserting") : text("建议替换为","Suggest replacing with");
      if (input.kind==="delete") add("操作","Action",label);
      else if (edit) verbatim(label,label,input.proposedText);
      else add(label,label,input.proposedText,true);
      if (edit) add("确认后","On approval",text("仅提交修改建议，另行采纳后才会更改正文","Submit the suggestion only. The text changes only after separate acceptance."));
      add("理由","Reason",input.rationale,true);
    }
    return rows;
  }
  if (name === "save_document_page_mapping") {
    const range = (item: Fields) => pageRangeLabel({
      physicalStart: Number(item.physicalStart), physicalEnd: Number(item.physicalEnd),
      printedStartNumber: Number(item.printedStartNumber ?? 1), numberingStyle: (item.numberingStyle ?? "arabic") as PageNumberingStyle,
      citationPrefix: String(item.citationPrefix ?? "").trim().slice(0, 80),
    });
    if (Array.isArray(before.mappings)) add("已有页码", "Existing page numbers", before.mappings.map(item => range(record(item))), true);
    add("新增页码", "New page numbers", range(input));
    add("备注", "Note", input.note, true);
    return rows;
  }
  if (name === "undo_change_history_entry") {
    add("将撤销", "Change to undo", before.summary, true);
    add("记录时间", "Recorded", before.createdAt);
    return rows;
  }
  add("当前题名", "Current title", before.title);
  add("题名", "Title", input.title);
  switch (name) {
    case "save_project_memory_entry":
      add("类型", "Kind", enumLabel(input.entryKind, {goal:"目标", method:"方法", concept:"概念", judgment:"判断", open_question:"待解问题", scope:"范围", glossary:"术语", style_rule:"写作规范"}));
      add("依据", "Basis", enumLabel(input.epistemicStatus ?? "ai_inferred", {user_confirmed:"研究者确认", hypothesis:"假设", ai_inferred:"AI 推断"}));
      add("内容", "Content", input.content, true);
      add("标签", "Tags", input.tags);
      break;
    case "save_classical_transcription":
      add("原件", "Original", input.fileId ? text("关联原件", "Linked original") : text("未关联", "Not linked"));
      add("PDF 页码", "PDF page", input.physicalPage);
      add("排版", "Layout", input.layoutDirection === "horizontal" ? text("横排", "Horizontal") : text("竖排", "Vertical"));
      add("校订状态", "Review status", enumLabel(input.status ?? "draft", {draft:"草稿",proofread:"已校对",verified:"已核实"}));
      add("底本文字", "Base text", input.baseText, true);
      add("标点本", "Punctuated text", input.punctuatedText, true);
      if (Array.isArray(input.collationNotes)) add("校勘记", "Variants", input.collationNotes.map(item => {
        const n = record(item);
        return [n.witness, [n.lemma, n.reading].join(" → "), n.note].filter(Boolean).join(" · ");
      }), true);
      break;
    case "save_glossary_term":
      add("术语", "Term", input.term);
      add("异写", "Variants", input.variants);
      add("释义", "Definition", input.definition, true);
      add("译名", "Translations", Object.entries(record(input.translations)).map(([lang, word]) => lang + " · " + word), true);
      add("用法", "Usage", input.usageNotes, true);
      count("来源", "Sources", input.sourceRefs);
      break;
    case "save_argument_claim":
      add("论点", "Claim", input.claimText, true);
      add("类型", "Kind", enumLabel(input.claimKind, {thesis:"主论点",sub_claim:"分论点",hypothesis:"假设",historiographical_critique:"史学批评"}));
      add("状态", "Status", enumLabel(input.status, {draft:"草稿",supported:"已有支持",contested:"有争议",revised:"已修订"}));
      count("支持证据", "Supporting evidence", input.supportingEvidenceIds);
      count("反证", "Counterevidence", input.counterEvidenceIds);
      add("回应", "Rebuttal", input.rebuttalNotes, true);
      add("可信度说明", "Confidence", input.confidenceNote, true);
      break;
    case "create_scholarly_link": {
      const kinds = {holding:"文献",page_note:"页注",evidence_card:"证据卡",manuscript:"文稿",glossary_term:"术语",project_memory:"课题记忆",transcription:"录文",history_entity:"历史实体",argument_claim:"论点"};
      add("关联对象", "Materials", [enumLabel(input.fromKind, kinds), enumLabel(input.toKind, kinds)].join(" → "));
      add("关系", "Relation", enumLabel(input.linkType ?? "relates", {cites:"引用",supports:"支持",contradicts:"反驳",relates:"相关",defines:"定义",transcribes:"录文",refines:"补充"}));
      add("说明", "Label", input.label);
      add("摘录", "Excerpt", input.excerpt, true);
      break;
    }
    case "import_bibliography_records":
      if (typeof before.importCount==="number") {
        add("将导入", "To import", String(before.importCount));
        add("重复", "Duplicates", String(before.duplicateCount));
        add("缺少有效题名等，已跳过", "Unusable entries skipped", String(before.skippedCount));
        if(input.fromAttachment) add("来源","Source",text("本轮书目附件","Attached bibliography"));
      } else add("导入范围","Import scope",text("旧请求仅处理前 100 条，去重后导入。","Legacy request covers the first 100 parsed records. Duplicates are skipped."));
      add("书目原文", "Bibliography input", input.rawText, true);
      break;
    case "create_academic_subscription": {
      add("类型", "Kind", enumLabel(input.kind, {scholar:"学者",keyword:"关键词",journal:"期刊",publisher:"出版社",institution:"机构",rss_feed:"RSS 订阅",database_query:"数据库检索"}));
      const keys = Array.isArray(input.sourceKeys) ? input.sourceKeys.filter((key): key is string => typeof key === "string") : undefined;
      const settings = subscriptionSettings(keys, typeof input.checkIntervalMinutes === "number" ? input.checkIntervalMinutes : undefined);
      if (input.kind === "rss_feed") add("检查时访问的网址", "URL visited when checking", input.queryOrUrl, true);
      else {
        add("检查时发送的检索词", "Query sent when checking", input.queryOrUrl, true);
        const names: Record<string, string> = { openalex_works: "OpenAlex", crossref_works: "Crossref", arxiv_preprints: "arXiv" };
        add("检索范围", "Databases", settings.databases.map(key => Object.hasOwn(names, key) ? names[key] : key).join(" · "));
        if (keys && keys.length > settings.selected.length) add("范围限制", "Source limit",
          text(`仅保存前 ${settings.selected.length} 个来源。`, `Only the first ${settings.selected.length} sources will be saved.`));
      }
      add("订阅", "Subscription", text(`创建后启用，检查间隔 ${settings.interval} 分钟`, `Enabled on creation, interval ${settings.interval} minutes`));
      break;
    }
    case "triage_subscription_item":
      add("处理方式", "Disposition", enumLabel(input.status, {unread:"标为未读",project:"加入课题",dismissed:"忽略"}));
      break;
    case "record_history_entity":
    case "record_history_relation":
    case "record_timeline_event": {
      add("名称", "Name", input.canonicalName);
      add("类别", "Kind", enumLabel(input.entityKind, {person:"人物",place:"地点",office:"官职",event:"事件",work:"著作"}));
      add("别名", "Aliases", input.aliases);
      if (Array.isArray(before.entities)) add("相关对象", "Entities", before.entities.map(item => record(item).canonicalName).join(input.relationType ? " → " : " · "));
      add("关系", "Relation", input.relationType);
      add("时间", "Date", input.historicalDateLabel ?? input.dateLabel);
      add("起始", "Start", input.dateStart ?? input.ceYearStart);
      add("结束", "End", input.dateEnd ?? input.ceYearEnd);
      add("地点", "Location", input.location);
      add("说明", "Description", input.description ?? input.summary, true);
      add("可信度", "Certainty", enumLabel(input.certainty, {confirmed:"已确认",probable:"可能",algorithmic:"算法推断"}));
      break;
    }
  }
  count("相关证据", "Evidence", input.evidenceIds);
  return rows;
}
