import { readTypographyAttribute } from "./tiptap-manuscript-format.ts";
import { forEachTypographyRange, typographyCss, validTypography } from "@academiccloud/compute-contracts/manuscript-types";
import { useEffect, useRef, type CSSProperties } from "react";
import type { ManuscriptFootnoteRun, ManuscriptInlineNode } from "../../backend/src/contracts/manuscripts.ts";

function escapeHtml(text: string): string {
  return text
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&#39;");
}

function isSafeHref(href: string | undefined): href is string {
  return typeof href === "string" && /^https?:\/\/[^\s"'<>]+$/iu.test(href.trim());
}

export function renderInlineNodesToHtml(
  nodes: readonly ManuscriptInlineNode[],
  footnoteIndexById: ReadonlyMap<string, number | string>,
): string {
  const parts: string[] = [];
  for (const node of nodes) {
    if (node.type === "footnote") {
      const num = footnoteIndexById.get(node.id) ?? "?";
      parts.push(
        `<button type="button" contenteditable="false" class="ms-fn-chip" data-fn-id="${escapeHtml(node.id)}" title="${escapeHtml(node.text)}">[${escapeHtml(String(num))}]</button>`,
      );
      continue;
    }
    if (node.text.length === 0) continue;
    let html = escapeHtml(node.text).replace(/\n/gu, '<br data-ms-break="1">');
    if (node.typography) {
      const attrs = escapeHtml(JSON.stringify(node.typography));
      const t = node.typography;
      if (t.fontSizeCsPt && t.fontSizeCsPt !== t.fontSizePt && validTypography(t)) {
        html = "";
        forEachTypographyRange(node.text,t,(from,to,slot) => {
          const text = escapeHtml(node.text.slice(from,to)).replace(/\n/gu,'<br data-ms-break="1">');
          html += slot === "cs" ? '<span style="font-size:'+t.fontSizeCsPt+'pt">'+text+'</span>' : text;
        });
      }
      html = `<span data-ms-typography="${attrs}" style="${escapeHtml(typographyCss(node.typography))}">${html}</span>`;
    }
    if (node.bold === false) html = '<span data-ms-regular="1" style="font-weight:400">'+html+'</span>';
    if (node.bold) html = `<strong>${html}</strong>`;
    if (node.italic) html = `<em>${html}</em>`;
    if (node.underline) html = `<u>${html}</u>`;
    if (isSafeHref(node.href)) {
      html = `<a href="${escapeHtml(node.href.trim())}" target="_blank" rel="noopener noreferrer" data-ms-link="1">${html}</a>`;
    }
    parts.push(html);
  }
  return parts.join("");
}

interface TextStyle {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  href?: string;
  typography?: import("@academiccloud/compute-contracts/manuscript-types").ManuscriptTypography;
}

function sameStyle(a: TextStyle, b: TextStyle): boolean {
  return (
    a.bold === b.bold &&
    Boolean(a.italic) === Boolean(b.italic) &&
    Boolean(a.underline) === Boolean(b.underline) &&
    JSON.stringify(a.typography) === JSON.stringify(b.typography) &&
    (a.href ?? "") === (b.href ?? "")
  );
}

// Use one text projection for both the AST and caret offsets. Native Enter
// creates DIV/P lines; a trailing unmarked BR only keeps an empty line editable.
function walkRichDom(root: HTMLElement, visitor: {
  text: (text: string, style: TextStyle, source?: Text) => void;
  footnote?: (id: string) => void;
  boundary?: (node: Node, offset: number) => void;
}): void {
  const isBlock = (node: Node) => node.nodeType === Node.ELEMENT_NODE && /^(DIV|P)$/u.test((node as Element).tagName);
  const walkChildren = (parent: HTMLElement, style: TextStyle) => {
    const children = Array.from(parent.childNodes);
    children.forEach((child, index) => {
      if (index > 0 && (isBlock(child) || isBlock(children[index - 1]!))) visitor.text("\n", style);
      visitor.boundary?.(parent, index);
      walk(child, style);
    });
    visitor.boundary?.(parent, children.length);
  };
  const walk = (node: Node, style: TextStyle) => {
    if (node.nodeType === Node.TEXT_NODE) {
      visitor.text(node.textContent ?? "", style, node as Text);
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as HTMLElement;
    const fnId = el.getAttribute("data-fn-id");
    if (fnId) {
      visitor.footnote?.(fnId);
      return;
    }
    visitor.boundary?.(el, 0);
    const tag = el.tagName.toUpperCase();
    if (tag === "BR") {
      if (el.hasAttribute("data-ms-break") || el.nextSibling) visitor.text("\n", style);
      return;
    }
    const nextStyle = { ...style };
    const typography = readTypographyAttribute(el);
    if (typography) nextStyle.typography = typography;
    if (el.getAttribute("data-ms-regular") === "1") nextStyle.bold = false;
    if (tag === "STRONG" || tag === "B") nextStyle.bold = true;
    if (tag === "EM" || tag === "I") nextStyle.italic = true;
    if (tag === "U") nextStyle.underline = true;
    if (tag === "A") {
      const href = el.getAttribute("href") ?? undefined;
      if (isSafeHref(href)) nextStyle.href = href.trim();
    }
    walkChildren(el, nextStyle);
  };
  walkChildren(root, {});
}

export function parseRichDomToInlineNodes(
  root: HTMLElement,
  footnotesById: ReadonlyMap<string, ManuscriptFootnoteRun>,
): ManuscriptInlineNode[] {
  const raw: ManuscriptInlineNode[] = [];

  const pushText = (text: string, style: TextStyle) => {
    if (!text) return;
    const prev = raw[raw.length - 1];
    if (prev && prev.type === "text" && sameStyle(prev, style)) {
      raw[raw.length - 1] = { ...prev, text: prev.text + text };
    } else {
      raw.push({
        type: "text",
        text,
        ...(style.typography && { typography: style.typography }),
        ...(style.bold !== undefined && { bold: style.bold }),
        ...(style.italic ? { italic: true } : {}),
        ...(style.underline ? { underline: true } : {}),
        ...(style.href ? { href: style.href } : {}),
      });
    }
  };

  walkRichDom(root, {
    text: pushText,
    footnote: (id) => {
      const existing = footnotesById.get(id);
      if (existing) raw.push(existing);
    },
  });

  if (!raw.some((n) => n.type === "text")) {
    raw.unshift({ type: "text", text: "" });
  }
  return raw;
}

function isInsideFootnoteChip(node: Node | null, root: HTMLElement): boolean {
  let cur: Node | null = node;
  while (cur && cur !== root) {
    if (cur.nodeType === Node.ELEMENT_NODE && (cur as HTMLElement).hasAttribute("data-fn-id")) {
      return true;
    }
    cur = cur.parentNode;
  }
  return false;
}

function getDomPoint(root: HTMLElement, targetNode: Node, targetOffset: number): { offset: number; afterFootnoteId?: string } {
  let offset = 0;
  let lastFootnoteId: string | undefined;
  let found: { offset: number; afterFootnoteId?: string } | undefined;
  walkRichDom(root, {
    text: (text, _style, source) => {
      if (source === targetNode) found = {
        offset: offset + Math.min(targetOffset, text.length),
        ...(targetOffset === 0 && lastFootnoteId ? { afterFootnoteId: lastFootnoteId } : {}),
      };
      offset += text.length;
      if (text.length > 0) lastFootnoteId = undefined;
    },
    footnote: (id) => { lastFootnoteId = id; },
    boundary: (node, position) => {
      if (found === undefined && node === targetNode && position === targetOffset) {
        found = { offset, ...(lastFootnoteId ? { afterFootnoteId: lastFootnoteId } : {}) };
      }
    },
  });
  return found ?? { offset };
}

function restoreSelection(root: HTMLElement, offsets: { start: number; end: number }, backwards: boolean,
  afterFootnotes: { start?: string | undefined; end?: string | undefined }): void {
  // This runs only after rendering canonical inline HTML, whose line breaks are BRs.
  const positionAt = (wanted: number, afterFootnoteId?: string): { node: Node; offset: number } => {
    const chip = afterFootnoteId
      ? Array.from(root.querySelectorAll("[data-fn-id]")).find((el) => el.getAttribute("data-fn-id") === afterFootnoteId)
      : null;
    if (chip?.parentNode) return { node: chip.parentNode, offset: Array.from(chip.parentNode.childNodes).indexOf(chip) + 1 };
    let remaining = Math.max(0, wanted);
    let found: { node: Node; offset: number } | undefined;
    const walk = (node: Node) => {
      if (found) return;
      if (node.nodeType === Node.TEXT_NODE) {
        const length = node.textContent?.length ?? 0;
        if (remaining <= length) found = { node, offset: remaining };
        else remaining -= length;
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const el = node as HTMLElement;
      if (el.hasAttribute("data-fn-id")) return;
      if (el.tagName === "BR") {
        const parent = el.parentNode!;
        const index = Array.from(parent.childNodes).indexOf(el);
        if (remaining <= 1) found = { node: parent, offset: index + remaining };
        else remaining -= 1;
        return;
      }
      for (const child of Array.from(el.childNodes)) walk(child);
    };
    walk(root);
    return found ?? { node: root, offset: root.childNodes.length };
  };
  const start = positionAt(offsets.start, afterFootnotes.start);
  const end = positionAt(offsets.end, afterFootnotes.end);
  const anchor = backwards ? end : start;
  const focus = backwards ? start : end;
  window.getSelection()?.setBaseAndExtent(anchor.node, anchor.offset, focus.node, focus.offset);
}

export function getSelectionOffsetsInElement(root: HTMLElement): { start: number; end: number } | null {
  const sel = window.getSelection?.();
  if (!sel || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;
  if (isInsideFootnoteChip(range.startContainer, root) || isInsideFootnoteChip(range.endContainer, root)) {
    return null;
  }
  const start = getDomPoint(root, range.startContainer, range.startOffset).offset;
  const end = getDomPoint(root, range.endContainer, range.endOffset).offset;
  return start <= end ? { start, end } : { start: end, end: start };
}

interface ManuscriptRichBlockProps {
  blockId: string;
  className: string;
  style?: CSSProperties;
  placeholder: string;
  readOnly?: boolean;
  childrenNodes: readonly ManuscriptInlineNode[];
  footnoteIndexById: ReadonlyMap<string, number | string>;
  onFocusBlock: (blockId: string, sel: { start: number; end: number }) => void;
  onSelectionChange: (blockId: string, sel: { start: number; end: number } | null) => void;
  onChangeChildren: (blockId: string, nextChildren: ManuscriptInlineNode[]) => void;
  onClickFootnote: (footnoteId: string) => void;
}

export function ManuscriptRichBlock({
  blockId,
  className,
  style,
  placeholder,
  readOnly = false,
  childrenNodes,
  footnoteIndexById,
  onFocusBlock,
  onSelectionChange,
  onChangeChildren,
  onClickFootnote,
}: ManuscriptRichBlockProps) {
  const elRef = useRef<HTMLDivElement | null>(null);
  const composingRef = useRef(false);
  const footnotesByIdRef = useRef(new Map<string, ManuscriptFootnoteRun>());

  const fnMap = new Map<string, ManuscriptFootnoteRun>();
  for (const n of childrenNodes) {
    if (n.type === "footnote") fnMap.set(n.id, n);
  }
  footnotesByIdRef.current = fnMap;

  const expectedHtml = renderInlineNodesToHtml(childrenNodes, footnoteIndexById);
  // Mount the escaped, canonical HTML along with the block. Mounting hundreds of
  // empty editables, then querying the global selection between individual DOM
  // writes, repeatedly forces Chromium to lay out the entire manuscript.
  const initialHtml = useRef({ __html: expectedHtml });
  const lastHtmlRef = useRef(expectedHtml);

  useEffect(() => {
    const el = elRef.current;
    if (!el || composingRef.current) return;
    // The browser owns DOM and selection during native input. Its parsed AST
    // may serialize differently without representing an external state change.
    if (lastHtmlRef.current === expectedHtml) return;
    if (el.innerHTML !== expectedHtml) {
      const offsets = document.activeElement === el ? getSelectionOffsetsInElement(el) : null;
      const selection = offsets ? window.getSelection() : null;
      const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
      const backwards = Boolean(range && !range.collapsed && selection?.anchorNode === range.endContainer && selection.anchorOffset === range.endOffset);
      const afterFootnotes = offsets && range ? {
        start: getDomPoint(el, range.startContainer, range.startOffset).afterFootnoteId,
        end: getDomPoint(el, range.endContainer, range.endOffset).afterFootnoteId,
      } : {};
      el.innerHTML = expectedHtml;
      if (offsets) restoreSelection(el, offsets, backwards, afterFootnotes);
    }
    lastHtmlRef.current = expectedHtml;
  }, [expectedHtml]);

  const emitSelection = () => {
    const el = elRef.current;
    if (!el) return;
    const offsets = getSelectionOffsetsInElement(el);
    if (offsets) {
      onSelectionChange(blockId, offsets);
    } else if (document.activeElement === el && window.getSelection()?.rangeCount) {
      // An unrepresentable selection replaces the last range. Focus moving to
      // the assistant itself must not clear a valid selection.
      onSelectionChange(blockId, null);
    }
  };

  const commitFromDom = () => {
    const el = elRef.current;
    if (!el || composingRef.current) return;
    const parsed = parseRichDomToInlineNodes(el, footnotesByIdRef.current);
    const nextHtml = renderInlineNodesToHtml(parsed, footnoteIndexById);
    lastHtmlRef.current = nextHtml;
    emitSelection();
    onChangeChildren(blockId, parsed);
  };

  return (
    <div
      ref={elRef}
      role="textbox"
      aria-multiline="true"
      aria-label={placeholder}
      data-block-id={blockId}
      data-placeholder={placeholder}
      contentEditable={!readOnly}
      suppressContentEditableWarning
      dangerouslySetInnerHTML={initialHtml.current}
      className={`ms-rich-editable ${className}`}
      style={style}
      onFocus={() => {
        const el = elRef.current;
        const offsets = el ? (getSelectionOffsetsInElement(el) ?? { start: 0, end: 0 }) : { start: 0, end: 0 };
        onFocusBlock(blockId, offsets);
      }}
      // React tracks the focused editable even when a drag ends outside it.
      onSelect={emitSelection}
      onMouseUp={emitSelection}
      onKeyUp={emitSelection}
      onCompositionStart={() => {
        composingRef.current = true;
      }}
      onCompositionEnd={() => {
        composingRef.current = false;
        commitFromDom();
      }}
      onInput={() => {
        if (!composingRef.current) {
          commitFromDom();
        }
      }}
      onDrop={e => {
        if (e.dataTransfer.files.length || e.dataTransfer.types.includes("text/html")) e.preventDefault();
      }}
      onPaste={(e) => {
        if (readOnly) return;
        e.preventDefault();
        const text = e.clipboardData?.getData("text/plain") ?? "";
        if (!text) return;
        const sel = window.getSelection?.();
        if (sel && sel.rangeCount > 0) {
          const range = sel.getRangeAt(0);
          range.deleteContents();
          const textNode = document.createTextNode(text);
          range.insertNode(textNode);
          range.setStartAfter(textNode);
          range.collapse(true);
          sel.removeAllRanges();
          sel.addRange(range);
        }
        commitFromDom();
      }}
      onClick={(e) => {
        const target = e.target as HTMLElement | null;
        const fnBtn = target?.closest?.("[data-fn-id]") as HTMLElement | null;
        if (fnBtn) {
          e.preventDefault();
          e.stopPropagation();
          const id = fnBtn.getAttribute("data-fn-id");
          if (id) onClickFootnote(id);
          return;
        }
        const link = target?.closest?.("a[data-ms-link]") as HTMLAnchorElement | null;
        if (link && (e.ctrlKey || e.metaKey || readOnly)) {
          e.stopPropagation();
          window.open(link.href, "_blank", "noopener,noreferrer");
        }
      }}
    />
  );
}
