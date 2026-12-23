import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { AgentSessionApi } from "./agent-session.ts";
import { isAgentToolName } from "./agent-tool-labels.ts";
import Markdown, { defaultUrlTransform } from "react-markdown";
import type { Element, Root } from "hast";
import remarkGfm from "remark-gfm";
import { cjkEmphasis } from "./markdown-cjk-emphasis.ts";
import { mentionsPages, pageMentions, type AnswerPage } from "./answer-page-mentions.ts";

// Core issues UUIDs for approvals and receipts. Leave DOI and URL paths alone.
export const bareUuid = /(?:^|[^\w/#=])[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}\b/iu;

// Restrict folding to explicitly labelled fields. The reader still needs bare
// shelfmarks, quoted sources, link targets and identifiers embedded in prose.
const fieldLine = /^(?:(?:manuscript|project|library|collection|document|source|selection|object|proposal|receipt|run|turn|conversation|approval|tool[ _]?call)[ _]?id|(?:文稿|课题|馆藏|文献|来源|选区|提案|回执|会话|审批|工具调用)\s*(?:ID|编号))\s*[:：]\s*([\w-]+)[.。]?$/iu;
const toolLine = /^(?:tool[ _]?name|工具名(?:称)?)\s*[:：]\s*([a-z0-9_]+)[.。]?$/iu;
const sourceKey = /^(?:src_[\da-f]{32}|(?:src|sel)_[\da-f]{24})$/iu;

function systemField(raw: string, streaming: boolean) {
  if (raw.length > 160) return false;
  // A streaming code span is still literal Markdown until the closing backtick arrives.
  const line = streaming ? raw.replace(/([:：])\s*\x60/u, "$1") : raw;
  const id = fieldLine.exec(line)?.[1];
  if (id) return sourceKey.test(id) || (id.length === 36 && bareUuid.test(id)) ||
    (streaming && /^(?:(?:src|sel)_[\da-f]{0,31}|[\da-f]{8}-[\da-f-]{0,26})$/iu.test(id));
  const tool = toolLine.exec(line)?.[1];
  return !!tool && isAgentToolName(tool);
}

type Inline = Element["children"][number];
function fieldText(node: Inline): string {
  if (node.type === "text") return node.value;
  if (node.type === "element" && ["strong","em","code"].includes(node.tagName))
    return node.children.map(fieldText).join("");
  // Never infer a field from the visible label of a link or embedded markup.
  return "\0";
}

// Markdown can put several field lines and the finding in one paragraph.
// Keep the original inline nodes (including citation actions) in reading order.
function foldLines(node: Element, streaming: boolean): Element[] {
  const lines: Inline[][] = [[]];
  for (const child of node.children) {
    if (child.type === "element" && child.tagName === "br") continue; // remark also emits a newline
    if (child.type !== "text" || !child.value.includes("\n")) {
      lines.at(-1)!.push(child);
      continue;
    }
    for (const [i,value] of child.value.split(/\r?\n/u).entries()) {
      if (i) lines.push([]);
      if (value) lines.at(-1)!.push({type:"text", value});
    }
  }
  const prose: Inline[] = [], fields: Inline[] = [];
  let label = "";
  for (const [index,line] of lines.entries()) {
    const raw = line.map(fieldText).join("").trim();
    const field = systemField(raw, streaming && index === lines.length-1);
    if (field && !label) {
      const zh = /\p{Script=Han}/u.test(raw);
      label = toolLine.test(raw) ? (zh ? "技术详情" : "Technical details") : (zh ? "内部编号" : "Internal reference");
    }
    const target = field ? fields : prose;
    if (target.length) target.push({type:"element",tagName:"br",properties:{},children:[]});
    target.push(...line);
  }
  if (!fields.length) return [node];
  const summary: Element = {type:"element",tagName:"summary",properties:{},children:[{type:"text",value:label}]};
  const details: Element = {type:"element",tagName:"details",properties:{},children:[summary,...fields]};
  if (node.tagName === "li") return [{...node,children:[...prose,details]}];
  return prose.length ? [{...node,children:prose},details] : [details];
}

function foldSystemFields({streaming}: {streaming:boolean}) {
  return (tree: Root, file: {toString():string}) => {
    const text = file.toString();
    if (!/(?:id|编号|工具名(?:称)?|tool[ _]?name)[ \t*\x60_]*[:：]/iu.test(text)) return;
    function fold(node: Element) {
      return foldLines(node, streaming && node.position?.end.offset === text.length);
    }
    tree.children = tree.children.flatMap((node):Root["children"] => {
      if (node.type !== "element") return [node];
      if (node.tagName === "p") return fold(node);
      if (node.tagName === "ul" || node.tagName === "ol") {
        node.children = node.children.flatMap((item):Inline[] => {
          if (item.type !== "element" || item.tagName !== "li") return [item];
          item.children = item.children.flatMap((child):Inline[] =>
            child.type === "element" && child.tagName === "p" ? fold(child) : [child]);
          return fold(item);
        });
      }
      return [node];
    });
  };
}

export type OpenSourcePage = (resourceId: string, sourceId: string, physicalPage: number) => void;
const ID = "[A-Za-z0-9_-]{1,128}";
const CITATION = new RegExp(`^ac://page/(${ID})/(${ID})/([1-9][0-9]{0,6})$`, "u");

/** A citation the assistant writes as ac://page/RESOURCE/SOURCE/PAGE; the reader rechecks access when it opens the page. */
export function citationTarget(href: string | undefined): { resourceId: string; sourceId: string; physicalPage: number } | null {
  const match = href ? CITATION.exec(href) : null;
  return match ? { resourceId: match[1]!, sourceId: match[2]!, physicalPage: Number(match[3]) } : null;
}

// A page number is ambiguous only when it occurs in different editions.
// Do not trust model-supplied labels or the currently open document for titles.
function ambiguousPages(text: string) {
  const groups = new Map<number, Set<string>>();
  for (const [, href] of text.matchAll(/\]\((ac:\/\/page\/[^)\s]+)\)/gu)) {
    if (!href) continue;
    const page = citationTarget(href);
    if (!page) continue;
    const links = groups.get(page.physicalPage) ?? new Set<string>();
    links.add(href);
    groups.set(page.physicalPage, links);
  }
  return new Set([...groups.values()].filter(links => links.size > 1).flatMap(links => [...links]));
}

type ReadPages = NonNullable<AgentSessionApi["readPages"]>;
/** An answer far up in a long conversation asks for its pages only when it is scrolled into view. */
function useSeen(element: RefObject<HTMLElement | null>): boolean {
  const [seen, setSeen] = useState(typeof IntersectionObserver === "undefined");
  useEffect(() => {
    if (seen || !element.current) return;
    const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) setSeen(true); });
    observer.observe(element.current);
    return () => observer.disconnect();
  }, [seen, element]);
  return seen;
}

/** The pages this answer read: their titles tell editions apart, and pages named in plain words become links. */
function useAnswerPages(text: string, seen: boolean, runId?: string, load?: ReadPages) {
  const [result, setResult] = useState<{runId: string; load: ReadPages; titles: Map<string, string>; pages: AnswerPage[]}>();
  useEffect(() => {
    setResult(undefined);
    if (!runId || !load || !seen) return;
    const pending = ambiguousPages(text), mentions = mentionsPages(text);
    if (!pending.size && !mentions) return;
    const stop = new AbortController();
    const verified = new Map<string, string>();
    const pages: AnswerPage[] = [];
    void (async () => {
      let offset: number | null = 0;
      while (offset !== null && offset < 128 && (pending.size || mentions) && !stop.signal.aborted) {
        const batch: Awaited<ReturnType<ReadPages>> = await load(runId, offset, stop.signal);
        pages.push(...batch.pages);
        for (const page of batch.pages) {
          const href = `ac://page/${page.resourceId}/${page.sourceId}/${page.physicalPage}`;
          if (pending.delete(href) && page.title?.trim()) verified.set(href, page.title.trim());
        }
        if (batch.nextOffset !== null && batch.nextOffset <= offset) break;
        offset = batch.nextOffset;
      }
      if (stop.signal.aborted) return;
      const editions = new Map<string, Set<string>>();
      for (const [href, title] of verified) {
        const sources = editions.get(title) ?? new Set<string>();
        sources.add(href.slice(0, href.lastIndexOf("/")));
        editions.set(title, sources);
      }
      for (const [href, title] of verified) {
        const sources = editions.get(title)!;
        if (sources.size > 1) {
          const index = [...sources].indexOf(href.slice(0, href.lastIndexOf("/")));
          verified.set(href, `${index + 1} · ${title}`);
        }
      }
      setResult({runId, load, titles:verified, pages});
    })().catch(() => { /* Leave original links intact. Clicks still revalidate access. */ });
    return () => stop.abort();
  }, [text, seen, runId, load]);
  return result && result.runId === runId && result.load === load ? result : undefined;
}

/**
 * Model answers as Markdown: tables, web links and citation links render; raw HTML, images, form inputs and other links do not.
 * A citation opens its page in the reader when the page that hosts the answer can do so.
 */
export function AnswerMarkdown({ text, streaming = false, onOpenSource, approvedExternalUrls, runId, readPages }: {
  text: string; streaming?: boolean; onOpenSource?: OpenSourcePage | undefined; approvedExternalUrls?: readonly string[];
  runId?: string | undefined; readPages?: ReadPages | undefined;
}) {
  const root = useRef<HTMLDivElement>(null);
  const read = useAnswerPages(text, useSeen(root), runId, readPages), titles = read?.titles;
  const plugins = useMemo(() => [remarkGfm, cjkEmphasis, ...(read?.pages.length ? [pageMentions(read.pages)] : [])], [read]);
  return <div className="ga-markdown" dir="auto" ref={root}>
    <Markdown remarkPlugins={plugins} rehypePlugins={[[foldSystemFields,{streaming}]]} skipHtml disallowedElements={["img", "input"]}
      urlTransform={url => citationTarget(url) ? url : defaultUrlTransform(url)} components={{
        a: ({ children, href }) => {
          const citation = citationTarget(href);
          const title = href && titles?.get(href);
          if (citation) return onOpenSource
            ? <button type="button" className="ga-cite" onClick={() => onOpenSource(citation.resourceId, citation.sourceId, citation.physicalPage)}>
                {title && <><bdi title={title}>{title}</bdi> · </>}{children}
              </button>
            : <span className="ga-cite">{children}</span>;
          return href && (href.startsWith("https://") || href.startsWith("http://")) && (!approvedExternalUrls || approvedExternalUrls.includes(href))
            ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> : <span>{children}</span>;
        },
        table: ({ children }) => <div className="ga-table"><table>{children}</table></div>,
      }}>{text}</Markdown>
  </div>;
}
