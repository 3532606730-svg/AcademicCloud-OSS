import type { DeepResearchFinding, DeepResearchStep } from "./deep-research-service.js";
import type { GlobalSearchEntityKind } from "../contracts/global-search.js";

const sourceNames: Record<GlobalSearchEntityKind,string> = {
  library_holding:"Library", library_page:"Full-text match", page_note:"Reading note", evidence_card:"Evidence card",
  project:"Project", project_memory:"Project notes", translation:"Translation", transcription:"Transcription", manuscript:"Manuscript",
};

function sourceName(label: string) {
  if (label === "正文命中") return "Full-text match";
  if (label === "资料库") return "Library";
  const kind = /^个人馆藏\/研究工作区 \(([a-z_]+)\)$/u.exec(label)?.[1];
  return kind && Object.hasOwn(sourceNames, kind) ? sourceNames[kind as GlobalSearchEntityKind] : label;
}

export function stepSummary(step: DeepResearchStep, zh: boolean) {
  return zh ? step.summary : step.summaryEn ?? step.summary;
}

export function renderReport(topic: string, question: string, findings: readonly DeepResearchFinding[], steps: readonly DeepResearchStep[],
  version: 2 | 3 | 4 | undefined, withheld = false, zh = true) {
  // Regenerate earlier reports with their original text so a formatting change cannot invalidate a saved hash.
  const legacy = version === undefined;
  const listed = version === 4 ? Infinity : 15;
  const summary = (role: DeepResearchStep["role"]) => {
    const step = steps.find(s => s.role === role);
    return step ? stepSummary(step, zh) : "";
  };
  const databaseSummary = summary("database_search") || summary("database_scout");
  const corpusHits = findings.filter((f) => f.provenanceTier === "personal_corpus");
  const dbHits = findings.filter((f) => f.provenanceTier === "academic_database");
  const webHits = findings.filter((f) => f.provenanceTier === "public_web");
  const heading = (cn:string, en:string, count:number) => "### " + (zh ? cn+"（"+count+" 条）" : en+" ("+count+")");
  const detail = (info:string) => zh ? "（"+info+"）" : " ("+info+")";
  const title = version === 3 || version === 4 ? (zh ? "检索记录 · " : "Search record · ") : (zh ? "Deep Research 报告：" : "Deep Research report · ");
  const reportLines = [
    "# " + title + topic, "",
    ...(legacy || question !== topic ? [(zh ? "> 研究问题：" : "> Research question · ") + question, ""] : []),
    zh ? (legacy ? "## 第一部分：专业学术数据库与授权馆藏实际检索结果" : "## 检索结果") : "## Search results", "",
    ...(withheld ? [zh ? "- 部分已保存来源目前无法核验，已省略相应摘录。"
      : "- Some saved sources cannot be verified. Their excerpts have been omitted.", ""] : []),
    ...(corpusHits.length
      ? [heading(legacy ? "授权馆藏与个人研究工作区" : "资料库与个人研究", "Library and research", corpusHits.length),
        ...corpusHits.slice(0,listed).map((h,i) => {
          const page = h.physicalPage ? (zh ? " · 第 "+h.physicalPage+" 页" : " · p. "+h.physicalPage) : "";
          const depth = h.readingDepth === "excerpt" ? (zh ? "摘录" : "excerpt") : (zh ? "题录" : "catalogue record only");
          return (i+1)+". **"+h.title+"**"+detail((zh ? h.sourceLabel : sourceName(h.sourceLabel))+page+" · "+depth)+
            (legacy || h.excerpt ? (zh ? "— " : " — ")+h.excerpt : "");
        }), ""]
      : withheld ? [] : [zh ? "- 本次检索在当前账户已授权馆藏与私人记录中未命中直接条目。" : "- No matches in your accessible library and research records.", ""]),
    ...(dbHits.length ? [heading("专业学术数据库","Academic databases",dbHits.length),
      ...dbHits.slice(0,listed).map((h,i) => (i+1)+". **"+h.title+"**"+detail(h.sourceLabel+" · "+h.locator+
        (h.url ? " · "+h.url : "")+(zh ? " · 深度："+h.readingDepth : " · "+h.readingDepth.replace("_"," ")))+
        (zh ? "— " : " — ")+h.excerpt), ""] : []),
    ...(legacy || databaseSummary ? ["- "+(databaseSummary || (zh ? "此次只检索了本机资料。" : "Only local sources were searched.")), ""] : []),
    ...(legacy ? [zh ? "## 第二部分：核查评估、反证检视与后续研究建议" : "## Assessment and further research", ""] : []),
    ...(webHits.length ? [heading("公开网络参考","Public web sources",webHits.length),
      ...webHits.map((h,i) => (i+1)+". "+h.title+detail(h.url ?? h.sourceLabel)), ""] : []),
    ...(legacy || steps.some(step => step.role === "citation_verifier" && step.status === "completed") ? [
      ...(!legacy ? [zh ? "## 课题核查" : "## Project review", ""] : []),
      (zh ? "- **引文与诚信核查**：" : "- **Citation and integrity review** · ")+summary("citation_verifier"),
      (zh ? "- **论证与反证审视**：" : "- **Arguments and counterevidence** · ")+summary("counter_critic"),
    ] : []),
  ];
  const reportMarkdown = reportLines.join("\n").slice(0, 524288);
  const provenanceSummary = { personalCorpus: corpusHits.length, academicDatabase: dbHits.length, publicWeb: webHits.length, modelKnowledge: 0 };
  return {reportMarkdown, provenanceSummary};
}
