import { createContext, useContext } from "react";
import { Node, NodeViewWrapper, ReactNodeViewRenderer, type Editor, type NodeViewProps } from "@tiptap/react";
import { applyAtomicBlock } from "./word-atomic-block.ts";
import {
  DEFAULT_MANUSCRIPT_TOC, validManuscriptTocSettings, type ManuscriptBlockNode, type ManuscriptTocSettings,
} from "@academiccloud/compute-contracts/manuscript-types";
import { ManuscriptToc } from "./manuscript-toc.tsx";

export const TocContext = createContext<{
  blocks: readonly ManuscriptBlockNode[];
  zh: boolean;
  edit: (id: string) => void;
} | null>(null);

export function jumpToHeading(editor: Editor, id: string) {
  editor.state.doc.forEach((node, offset) => {
    if (node.type.name === "heading" && node.attrs.manuscriptBlockId === id)
      editor.chain().focus().setTextSelection(offset + 1).scrollIntoView().run();
  });
}

function ContentsView({editor, node}: NodeViewProps) {
  const context = useContext(TocContext);
  return <NodeViewWrapper contentEditable={false}>
    {context && <ManuscriptToc blocks={context.blocks} zh={context.zh} settings={node.attrs.settings}
      edit={() => context.edit(node.attrs.manuscriptBlockId)} jump={id => jumpToHeading(editor, id)} />}
  </NodeViewWrapper>;
}

// The rendered entries live outside the document, history and clipboard payload.
export const ScholarlyTocNode = Node.create({
  name: "scholarlyToc",
  group: "block",
  atom: true,
  addAttributes: () => ({ settings: { default: DEFAULT_MANUSCRIPT_TOC, rendered: false, parseHTML: element => {
    try {
      const settings: unknown = JSON.parse(element.getAttribute("data-ms-toc") ?? "");
      if (validManuscriptTocSettings(settings)) return settings;
    } catch { /* Use default settings for malformed clipboard markup. */ }
    return DEFAULT_MANUSCRIPT_TOC;
  } } }),
  parseHTML: () => [{tag: "div[data-ms-toc]"}],
  renderHTML: ({node}) => ["div", {"data-ms-toc": JSON.stringify(node.attrs.settings)}],
  addNodeView: () => ReactNodeViewRenderer(ContentsView),
});

export function applyToc(editor: Editor, id: string | null, settings: ManuscriptTocSettings | null) {
  applyAtomicBlock(editor, id, "scholarlyToc", "settings", settings);
}
