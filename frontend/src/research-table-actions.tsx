import { useState } from "react";
import {
  THREE_LINE_RULES, manuscriptCellText, type ManuscriptFootnoteRun, type ResearchTable,
  type ResearchTableRules, type ResearchTableEdit,
} from "@academiccloud/compute-contracts/manuscript-types";
import { desktopHost } from "./desktop-host.ts";
import { columnName, compareTables, externalTableNotes } from "./word-research-table.ts";

type Common = {table:ResearchTable; zh:boolean};

export function TableRules({table, zh, edit}:Common & {edit:(op:ResearchTableEdit) => void}) {
  const titles = zh
    ? {top:"顶线", header:"表头下线", bottom:"底线", insideH:"内横线", insideV:"内竖线", sides:"两侧"}
    : {top:"Top", header:"Header", bottom:"Bottom", insideH:"Rows", insideV:"Columns", sides:"Sides"};
  const [rules,setRules] = useState<ResearchTableRules>(table.tableFormat?.rules ?? THREE_LINE_RULES);
  return <details>
    <summary>{zh ? "自定义表线" : "Custom rules"}</summary>
    <p>{zh ? "单位为磅。设为 0 隐藏，其余为 0.25 至 12。" : "Use 0 to hide a rule, or 0.25 to 12 pt."}</p>
    <div className="tt-format-grid">
      {(Object.keys(titles) as (keyof ResearchTableRules)[]).map(key => <label key={key}>{titles[key]}
        <input type="number" min={0} max={12} step={0.125} value={rules[key]/8}
          onChange={e => setRules({...rules,[key]:Number(e.target.value)*8})}/>
      </label>)}
    </div>
    <button type="button" className="tt-btn" onClick={() => edit({op:"rules",rules})}>{zh ? "应用表线" : "Apply rules"}</button>
  </details>;
}

export function TableExport({table,zh,notes,title,pendingCaption}:Common & {pendingCaption:boolean;notes:ReadonlyMap<string,ManuscriptFootnoteRun>;title:string}) {
  const [result,setResult] = useState("");
  const [busy,setBusy] = useState(false);
  const host = desktopHost();
  async function save(format:"xlsx"|"csv") {
    if (!host?.saveResearchTable || busy || pendingCaption) return;
    setBusy(true);
    setResult("");
    try {
      const {status,code} = await host.saveResearchTable({table,title:table.caption || title,format,zh,notes:externalTableNotes(table,notes)});
      if (status === "failed") {
        if (code === "too_large") {
          setResult(zh ? "表格和逐格出处合计过大，请拆分表格后再导出。原表未更改。" :
            "This table and its sources are too large to export together. Split the table and try again. The original is unchanged.");
          return;
        }
        throw Error();
      }
      setResult(status === "saved" ? (zh ? "已保存" : "Saved") : status === "exists" ?
        (zh ? "文件已存在，请换一个名称。" : "File exists. Choose another name.") : (zh ? "已取消" : "Cancelled"));
    } catch {
      setResult(zh ? "导出失败，请检查交叉引用或另选保存位置。" : "Export failed. Check references or choose another location.");
    } finally { setBusy(false); }
  }
  return <details>
    <summary>{zh ? "导出" : "Export"}</summary>
    <p>{zh ? "整篇文稿请从“文件”导出 Word 或 PDF。筛选只影响预览。" : "Use File for Word or PDF. Filters affect only the preview."}</p>
    {host?.saveResearchTable ? <div className="tt-font-tools">
      {pendingCaption && <span role="status">{zh ? "请先更新表题或还原修改，再导出。" : "Update or revert the caption before exporting."}</span>}
      {(["xlsx","csv"] as const).map(format => <button type="button" className="tt-btn" key={format} disabled={busy || pendingCaption}
        onClick={() => void save(format)}>{format.toUpperCase()}</button>)}
      {!pendingCaption && result && <span role="status">{result}</span>}
    </div> : <p>{zh ? "请在桌面工作站导出 XLSX 或 CSV。" : "Use the desktop workstation for XLSX or CSV."}</p>}
  </details>;
}

export function CompareResearchTables({table,zh,others,insert}:Common & {
  others:ResearchTable[]; insert:(table:ResearchTable) => void;
}) {
  const [otherId, setOther] = useState("");
  const [a,setA] = useState(1);
  const [b,setB] = useState(1);
  const [open,setOpen] = useState(false);
  const other = others.find(candidate => candidate.id === otherId) ?? others[0];
  if (!other) return null;
  const columns = (source:ResearchTable, value:number, change:(n:number) => void) =>
    <select value={value} onChange={e => change(Number(e.target.value))}>
      {source.rows[0]?.map((_,i) => <option key={i} value={i}>{columnName(source,i)}</option>)}
    </select>;
  const left = table.rows[0]?.[a] === undefined ? 0 : a;
  const right = other.rows[0]?.[b] === undefined ? 0 : b;
  let comparison:ReturnType<typeof compareTables> | undefined;
  if (open) {
    try { comparison = compareTables(table,left,other,right); } catch { /* Explain incompatible keys below. */ }
  }
  return <details onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>{zh ? "跨表比较" : "Compare tables"}</summary>
    <p>{zh ? "按首列逐项匹配。空白表示该表无对应项或原格为空。插入文末后，格注仍引用原注。" :
      "Matched by the first column. Blanks include absent keys and empty values. Inserted notes reference their originals."}</p>
    <div className="tt-format-grid">
      <label>{zh ? "对照表" : "Other table"}<select value={other.id} onChange={e => setOther(e.target.value)}>
        {others.map((item,i) => <option key={item.id} value={item.id}>{item.caption || "#" + (i+1) + " · " + columnName(item,0)}</option>)}
      </select></label>
      <label>{zh ? "本表列" : "Current column"}{columns(table,left,setA)}</label>
      <label>{zh ? "对照列" : "Other column"}{columns(other,right,setB)}</label>
    </div>
    {open && (comparison && comparison.rows.length > 1 ? <>
      <div className="research-grid"><table><tbody>{comparison.rows.map((row,r) => <tr key={r}>
        {row.map((cell,c) => <td key={c}>{manuscriptCellText(cell)}</td>)}
      </tr>)}</tbody></table></div>
      <button type="button" className="tt-btn" onClick={() => insert(comparison.create(
        [table.caption || columnName(table,left), other.caption || columnName(other,right)].join(" × ").slice(0,400)))}>
        {zh ? "将对照表插入文末" : "Append comparison to manuscript"}
      </button>
    </> : <p role="status">{zh ? "请先拆分合并格，并保证两表首列非空、不重复。" :
      "Split merged cells and ensure both first columns contain unique, nonblank keys."}</p>)}
  </details>;
}
