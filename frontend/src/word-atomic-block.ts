import type { Editor } from "@tiptap/core";
import { NodeSelection } from "@tiptap/pm/state";
import { closeHistory } from "@tiptap/pm/history";

export function applyAtomicBlock(editor: Editor, id: string | null, name: "scholarlyToc" | "image",
  attribute: "settings" | "figure", value: object | null, newId?: string) {
  const {doc, selection, tr, schema} = editor.state;
  let pos = -1;
  if (id !== null) {
    doc.forEach((node, offset) => {
      if (node.type.name === name && node.attrs.manuscriptBlockId === id) pos = offset;
    });
    if (pos < 0) return;
    if (value) tr.setNodeAttribute(pos, attribute, value);
    else tr.delete(pos, pos + 1);
  } else if (value) {
    // Insert beside the top-level block without replacing a range selection or nested content.
    const {$from} = selection;
    pos = !$from.depth ? $from.pos : $from.pos === $from.start(1) ? $from.before(1) : $from.after(1);
    tr.insert(pos, schema.nodes[name]!.create({[attribute]:value, manuscriptBlockId:newId ?? "blk_" + crypto.randomUUID().slice(0,12)}));
  } else return;
  if (value) tr.setSelection(NodeSelection.create(tr.doc, pos));
  editor.view.dispatch(closeHistory(tr).setMeta("skipTrailingNode", true).scrollIntoView());
}
