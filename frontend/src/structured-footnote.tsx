import { useId, useState } from "react";
import { footnoteLayoutText, noteLabelParts, type ManuscriptFootnoteBlock } from "@academiccloud/compute-contracts/manuscript-footnote-layout";

type Layout = readonly ManuscriptFootnoteBlock[];

export function StructuredFootnote({ layout, zh, onChange }: {
  layout: Layout; zh: boolean; onChange: (text: string, layout: Layout) => void;
}) {
  const [editing, setEditing] = useState(false);
  const prefix = useId() + "-note-";
  const [hint, setHint] = useState(false);
  function change(blockIndex: number, text: string, address?: [number, number, number]) {
    const updated = layout.map((block, i) => {
      if (i !== blockIndex) return block;
      if (block.type === "paragraph") return { ...block, text };
      if (!address) return block;
      const [r, c, p] = address;
      return { ...block, rows: block.rows.map((row, j) => j !== r ? row :
        row.map((cell, k) => k !== c ? cell : cell.map((part, n) => n === p ? text : part))) };
    });
    onChange(footnoteLayoutText(updated), updated);
  }
  function part(text: string, i: number, label: string, paragraph:number, address?: [number, number, number]) {
    const block = layout[i]!;
    if (editing) return <textarea aria-label={label} value={text} onChange={e => {
      const next = e.target.value;
      if (block.links?.some(link => link.paragraph === paragraph && !next.startsWith(link.label,link.offset))) {
        setHint(true);
        return;
      }
      setHint(false);
      change(i,next,address);
    }}/>;
    return <p style={{whiteSpace:"pre-wrap"}}>{noteLabelParts(text,block,paragraph).map(({text,link}) => link ?
      <sup key={link.id}><a id={prefix+link.id} href={"#"+prefix+link.target} onClick={e => {
        e.preventDefault();
        const target = e.currentTarget.ownerDocument.getElementById(prefix+link.target);
        target?.focus({preventScroll:true});
        target?.scrollIntoView({block:"center"});
      }}>{text}</a></sup> : text)}</p>;
  }
  return <details className="ms-structured-footnote">
    <summary>{zh ? "查看脚注段落与表格" : "View note paragraphs and tables"}</summary>
    <button type="button" className="ms-fmt-btn no-print" onClick={() => setEditing(!editing)}>
      {editing ? (zh ? "完成编辑" : "Done editing") : (zh ? "编辑脚注文字" : "Edit note text")}</button>
    {editing && hint && <p role="status">{zh ? "请保留交叉引用标记及其位置。" : "Keep the linked label in its original position."}</p>}
    {layout.map((block, i) => {
      let paragraph = 0;
      return block.type === "paragraph"
      ? <div key={i}>{part(block.text, i, (zh ? "脚注段落 " : "Note paragraph ") + (i+1), 0)}</div>
      : <div key={i} style={{overflowX:"auto"}}><table>
        {block.columnWidthsTwips && <colgroup>{block.columnWidthsTwips.map((width,c) => <col key={c} style={{width: `${width / 20}pt`}}/>)}</colgroup>}
        <tbody>{block.rows.map((row,r) =>
        <tr key={r}>{row.map((cell,c) => {
          const span = block.columnSpans?.[r]?.[c] ?? 1;
          return <td key={c} colSpan={span > 1 ? span : undefined}>{cell.map((text,p) =>
            <div key={p}>{part(text, i, (zh ? "脚注表格 " : "Note table ") + [i+1,r+1,c+1,p+1].join("."), paragraph++, [r,c,p])}</div>
          )}</td>;
        })}</tr>
      )}</tbody></table></div>})}
  </details>;
}
