import type { LocalResearchOutcome } from "@academiccloud/compute-contracts/local-research";

import "./local-research-result.css";

export function ResearchResult({ answer, zh }: { answer: LocalResearchOutcome; zh: boolean }) {
  if (!answer.ok) {
    const messages = { invalid_input: zh ? "请检查输入。" : "Check the input.", not_authorized: zh ? "当前会话不能使用本机研究工具。" : "Local research is unavailable for this session.",
      busy: zh ? "另一个本机计算正在进行。" : "Another local calculation is running.", aborted: zh ? "已取消。" : "Cancelled.",
      timeout: zh ? "计算超时，请缩小范围。" : "Calculation timed out. Try a smaller range." };
    return <p role="status">{messages[answer.code as keyof typeof messages] ?? (zh ? "本机研究工具暂不可用。" : "Local research is temporarily unavailable.")}</p>;
  }
  const value = answer.value;
  if (value.observation === "textual_witness_collation") return <section aria-label={zh ? "对勘结果" : "Collation result"}>
    {value.comparisons.map(comparison => <div key={comparison.label}>
      <p>{comparison.comparable ? (zh ? `${comparison.variantCount} 处异文 · 相似度 ${(comparison.similarity * 100).toFixed(1)}%` : `${comparison.variantCount} variants · ${(comparison.similarity * 100).toFixed(1)}% similar`)
        : comparison.reason === "too_divergent"
          ? (zh ? `增删合计超过 ${value.limits.edits} 次，未能对齐。请按对应段落分段对勘。` : `More than ${value.limits.edits} insertions and deletions prevented alignment. Compare shorter, matching passages.`)
          : (zh ? "文本过长，未能对齐。请按对应段落分段对勘。" : "The passages are too long to align. Compare shorter, matching passages.")}</p>
      {comparison.variantsTruncated && <p role="status">{zh ? `仅列出前 ${comparison.variants.length} 处异文。请分段对勘以查看其余异文。` : `Showing the first ${comparison.variants.length} variants. Compare shorter passages for the remaining readings.`}</p>}
      {comparison.variants.length > 0 && <table className="collation-readings"><thead><tr>
        <th scope="col">{zh ? "底本前文" : "Preceding base text"}</th>
        <th scope="col">{zh ? "底本" : "Base"}</th><th scope="col">{zh ? "校本" : "Witness"}</th></tr></thead><tbody>
        {comparison.variants.map((variant, index) => <tr key={index}>
          <th scope="row"><bdi>{variant.context || (zh ? "篇首" : "Beginning")}</bdi></th>
          <td dir="auto">{variant.base || "—"}</td><td dir="auto">{variant.witness || "—"}</td></tr>)}
      </tbody></table>}
    </div>)}
  </section>;
  const result = value.result;
  const empty = zh ? "当前纪年表查无对应记录。" : "No matching entry in the chronology table.";
  return <section aria-label={zh ? "换算结果" : "Conversion result"}>
    {result.mode === "reign_to_ce" && (result.matches.length ? <ul>{result.matches.map(match =>
      <li key={`${match.regime}:${match.ruler}:${match.era}`}>{match.regime} · {match.ruler} · {match.era} · {match.ceLabel ?? match.spanYears}</li>)}</ul> : <p>{empty}</p>)}
    {result.mode === "ce_to_historical" && <><p>{result.ceLabel} · {result.ganzhi}</p>{result.eras.length ? <ul>{result.eras.map(era => <li key={`${era.regime}:${era.ruler}:${era.era}`}>{era.label}</li>)}</ul> : <p>{empty}</p>}</>}
    {result.mode === "ganzhi_lookup" && (result.matches.length ? <ul>{result.matches.map(match => <li key={match.ceYear}>{match.ceLabel} · {match.eras.join("、")}</li>)}</ul>
      : <p>{result.validGanzhi ? empty : zh ? "这个干支组合无效。" : "This sexagenary combination is invalid."}</p>)}
    {result.mode === "hijri_to_ce" && <p>{result.startDate} – {result.endDate} · {result.calendar}</p>}
    <small>{zh ? "按版本化纪年表和历算规则计算。" : "Calculated from the versioned chronology table and calendar rules."} {value.datasetVersion}</small>
  </section>;
}
