import { createContext, useContext } from "react";
import Image from "@tiptap/extension-image";
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from "@tiptap/react";
import { FigurePreview } from "./manuscript-figure.tsx";

export const FigureContext = createContext<{zh:boolean; edit:(id:string) => void} | null>(null);

function PictureView({node}: NodeViewProps) {
  const context = useContext(FigureContext);
  return <NodeViewWrapper contentEditable={false}>
    {context && <FigurePreview figure={node.attrs.figure} zh={context.zh} edit={() => context.edit(node.attrs.manuscriptBlockId)}/>}
  </NodeViewWrapper>;
}

// Only the local picker and validated document bridge can supply image bytes.
// Clipboard HTML and Markdown must never create an arbitrary image request.
export const ScholarlyFigureNode = Image.extend({
  draggable: false,
  addAttributes: () => ({figure:{default:null, rendered:false}}),
  addInputRules: () => [],
  parseHTML: () => [],
  renderHTML: () => ["figure", {}],
  addNodeView: () => ReactNodeViewRenderer(PictureView),
});
