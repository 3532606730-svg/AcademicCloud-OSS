import { useState } from "react";
import { AUTHORITY_ROLES, MATERIAL_TYPES, TYPE_FIELD_NAMES, type MaterialType } from "../../backend/src/metadata/metadata.ts";
import type { CatalogApplyResult, CatalogFieldDiff, CatalogPreview, CatalogPreviewItem } from "./api.ts";
import { useLanguage } from "./i18n-react.tsx";
import type { MessageKey } from "./i18n.ts";

export interface ReviewAcknowledgements { evidence: boolean; humanConflict: boolean; clear: boolean }
export const EMPTY_ACKNOWLEDGEMENTS: ReviewAcknowledgements = { evidence: false, humanConflict: false, clear: false };
const LABELS: Record<string, [string, string]> = {
  canonicalTitle: ["题名", "Title"], subtitle: ["副题名", "Subtitle"], alternativeTitles: ["其他题名", "Other titles"],
  materialType: ["资料类型", "Resource type"], materialClass: ["文献类别", "Material class"], contributors: ["责任者", "Contributors"],
  dateStatement: ["日期说明", "Date statement"], identifiers: ["标识符", "Identifiers"], series: ["丛书", "Series"], volume: ["卷册", "Volume"], language: ["语种", "Language"],
  "publication.publisher": ["出版社", "Publisher"], "publication.place": ["出版地", "Publication place"], "publication.publicationDate": ["出版日期", "Publication date"],
  "publication.editionNumber": ["版次", "Edition number"], "publication.printing": ["印次", "Printing"],
  "carrierEdition.editionType": ["载体版本类型", "Carrier edition type"], "carrierEdition.editionStatement": ["载体版本说明", "Carrier edition"],
  "carrierEdition.facsimileStatement": ["影印来源说明", "Facsimile provenance"],
  "sourceEdition.dynasty": ["原本朝代", "Source dynasty"], "sourceEdition.reignTitle": ["原本年号", "Source reign"], "sourceEdition.reignYear": ["年号纪年", "Reign year"],
  "sourceEdition.absoluteYear": ["原本公历年", "Source year"], "sourceEdition.printer": ["刻印者", "Source printer"], "sourceEdition.imprint": ["原本刊记", "Source imprint"],
  "sourceEdition.bookshop": ["书坊", "Bookshop"], "sourceEdition.institution": ["刊印机构", "Source institution"], "sourceEdition.printingPlace": ["刊印地", "Source printing place"],
  "sourceEdition.editionType": ["原本版本类型", "Source edition type"], "sourceEdition.editionStatement": ["原本版本说明", "Source edition"],
  "sourceEdition.holdingInformation": ["原本藏本信息", "Source holding information"], typeFields: ["专属类型信息", "Type-specific fields"],
  authorityLinks: ["规范名称关联", "Authority links"], displayName: ["文件显示名", "Display filename"],
};
const STATUS: Record<string, [string, string]> = {
  auto: ["待确认", "For confirmation"], review: ["需要审核", "Needs review"], unknown: ["信息不足", "Insufficient information"],
  excluded: ["不参与编目", "Excluded"], stale: ["资料已变化", "Source changed"], collision: ["名称冲突", "Name collision"], unchanged: ["无需修改", "Unchanged"],
  applied: ["已应用", "Applied"], not_found: ["资料不可用", "Resource unavailable"], invalid_input: ["建议不可应用", "Cannot apply suggestion"],
  conflict: ["存在冲突", "Conflict"], acknowledgement_required: ["需要确认审核事项", "Review acknowledgements required"],
  preserve: ["保留现值", "Preserve current"], set: ["设置新值", "Set value"], clear: ["明确清空", "Explicit clear"],
  unsupported: ["此处不支持，保留现值", "Unsupported here; preserve current"],
  human: ["人工确认", "Human confirmed"], ai: ["AI 建议", "AI suggestion"], unattributed: ["既有值，未标注权威", "Existing, unattributed"], none: ["未设置", "Not set"],
  unverified: ["外部证据，需人工核对", "External evidence; verify manually"], insufficient: ["证据不足", "Insufficient evidence"], failed: ["提取失败", "Extraction failed"],
};

const REVIEW_WARNINGS: Record<string, [string,string]> = {
  uncertain_material_class: ["文献类别待核对", "Check the material class"],
  uncertain_contributor: ["请对照原件核对署名和角色", "Check contributor names and roles against the original"],
  suspicious_title: ["题名可能有误", "Check the title"],
  duplicate_title_subtitle: ["题名和副题名可能重复", "Title and subtitle may be duplicates"],
  contributor_embedded_in_title: ["题名可能包含责任者", "The title may include a contributor"],
  publisher_as_contributor: ["出版者可能被列作责任者", "The publisher may be listed as a contributor"],
  publisher_shaped_contributor: ["责任者可能是出版机构", "A contributor may be a publisher"],
  invalid_isbn: ["ISBN 校验未通过", "The ISBN checksum is invalid"],
  modern_carrier_source_edition_reversal: ["请核对载体版本与原本的对应关系", "Check the carrier and source editions"],
  missing_field_provenance: ["部分字段缺少来源", "Some fields lack sources"],
  field_confidence_below_auto_apply_gate: ["部分字段识别把握较低，请对照原页", "Check uncertain fields against the source pages"],
};

export function canSelectCatalogItem(item: CatalogPreviewItem, result?: CatalogApplyResult["status"]): boolean {
  return (item.category === "review" || item.category === "auto")
    && result !== "applied" && result !== "unchanged" && result !== "stale";
}

export function needsMaterialType(item: CatalogPreviewItem): boolean {
  return item.category === "review" && item.evidence.origin === "library" && item.warnings.includes("missing_required_material_type");
}

type ChangeTypes = (ids: string[], type: MaterialType | undefined) => void;

function TypePicker({ label, selected, disabled, onChange }: {
  label: string; selected?: MaterialType | undefined; disabled: boolean; onChange: (type: MaterialType | undefined) => void;
}) {
  const { value, zh } = useCatalogFieldDisplay();
  return <label>{label} <select value={selected ?? ""} disabled={disabled}
    onChange={event => onChange(MATERIAL_TYPES.find(type => type === event.target.value))}>
    <option value="">{zh ? "请选择" : "Choose type"}</option>
    {MATERIAL_TYPES.map(type => <option key={type} value={type}>{value(type, "materialType")}</option>)}
  </select></label>;
}

export function useCatalogFieldDisplay() {
  const { language, t } = useLanguage();
  const zh = language === "zh-CN";
  function label(key: string) {
    const field = TYPE_FIELD_NAMES.find(name => name === key);
    return field ? t(`metadata.field.${field}`) : LABELS[key]?.[zh ? 0 : 1] ?? (zh ? "资料信息" : "Resource information");
  }
  const status = (key: string) => STATUS[key]?.[zh ? 0 : 1] ?? (zh ? "需要审核" : "Needs review");
  function value(input: unknown, field: string): string {
    if (input === null || input === undefined || input === "") return "—";
    if (Array.isArray(input)) return input.length ? input.map((entry) => value(entry, field)).join("；") : "—";
    if (typeof input === "object") {
      const row = input as Record<string, unknown>;
      if (field === "authorityLinks") {
        const role = AUTHORITY_ROLES.find(name => name === row.role);
        if (role) return [t(`metadata.role.${role}`), typeof row.canonicalLabel === "string" ? row.canonicalLabel : ""].filter(Boolean).join(" · ");
      }
      if (typeof row.label === "string") {
        const responsibility = typeof row.roleLabel === "string" && row.roleLabel.trim()
          ? row.roleLabel : typeof row.role === "string" ? t(`contributorRole.${row.role}` as MessageKey) : "";
        return `${row.label}${responsibility ? ` · ${responsibility}` : ""}`;
      }
      if (typeof row.scheme === "string" && typeof row.value === "string") return `${row.scheme.toUpperCase()}: ${row.value}`;
      const entries = Object.entries(row).filter(([key]) => !["id", "authorityId", "ownerDomainId"].includes(key));
      return entries.length ? entries.map(([key, val]) => `${label(key)}: ${value(val, key)}`).join("；") : "—";
    }
    if (field === "materialClass") return t(`materialClass.${String(input)}` as MessageKey);
    if (field.endsWith("editionType")) return t(`editionType.${String(input)}` as MessageKey);
    if (field === "materialType") return ({ book: zh ? "图书" : "Book", article: zh ? "文章" : "Article", manuscript: zh ? "手稿" : "Manuscript",
      inscription: zh ? "碑刻" : "Inscription", archival_document: zh ? "档案" : "Archival document" } as Record<string, string>)[String(input)] ?? String(input);
    return String(input);
  }
  function changedReference(display: string) {
    return display + (zh ? " · 关联已更换" : " · References changed");
  }
  return { label, status, value, changedReference, zh };
}

function FieldTable({ fields, applied }: { fields: CatalogFieldDiff[]; applied: boolean }) {
  const { label, status, value, zh } = useCatalogFieldDisplay();
  return <div className="catalog-field-table" role="table" aria-label={zh ? "将应用的字段差异" : "Field changes to apply"}>
    <div role="row" className="catalog-field-header"><span role="columnheader">{zh ? "字段与处理" : "Field / action"}</span><span role="columnheader">{zh ? "当前" : "Current"}</span><span role="columnheader">{zh ? "确认后" : "After confirmation"}</span></div>
    {fields.map((field) => <div role="row" className="catalog-field-row" data-operation={field.operation} key={field.field}>
      <div role="cell"><strong>{label(field.field)}</strong><small>{status(field.operation)}</small>
        {field.sourcePages && <small>{field.sourcePages.length
          ? (zh ? "PDF 第 " + field.sourcePages.join("、") + " 页" : "PDF pp. " + field.sourcePages.join(", "))
          : (zh ? "PDF 内嵌信息" : "Embedded PDF metadata")}</small>}
        {field.notes === "material_type_preserved_with_type_fields" && <small>{zh ? "既有专属类型信息需要在资料编辑中处理。" : "Existing type-specific facts require the resource editor."}</small>}</div>
      <div role="cell"><span>{value(field.currentValue, field.field)}</span><small>{status(field.currentAuthority)}</small></div>
      <div role="cell"><span>{value(field.proposedValue, field.field)}</span><small>{!applied && field.proposedAuthority === "human"
        ? (zh ? "应用后记为人工确认" : "Will be marked as human-confirmed on apply")
        : status(field.proposedAuthority)}</small></div>
    </div>)}
  </div>;
}

type OpenPage = (physicalPage: number, trigger: HTMLElement) => void;

function ReviewItem({ item, selected, busy, result, onToggle, materialType, onTypesChange, openPage }: {
  openPage: OpenPage | undefined;
  item: CatalogPreviewItem; selected: boolean; busy: boolean; result: CatalogApplyResult["status"] | undefined; onToggle: () => void;
  materialType: MaterialType | undefined; onTypesChange: ChangeTypes;
}) {
  const { t } = useLanguage();
  const { zh, value } = useCatalogFieldDisplay();
  const librarySuggestion = item.evidence.origin === "library";
  const [expanded, setExpanded] = useState(librarySuggestion && canSelectCatalogItem(item));
  const [showPreserved, setShowPreserved] = useState(false);
  const changes = item.fields.filter((field) => !["preserve", "unchanged"].includes(field.operation));
  const needsType = needsMaterialType(item);
  const completed = result === "applied" || result === "unchanged";
  const changeCount = result === "unchanged" ? 0 : changes.length + (needsType && materialType ? 1 : 0);
  const warnings = item.warnings.filter((warning) => warning !== "unverified_evidence"
    && !(needsType && materialType && warning === "missing_required_material_type"));
  const cautions = new Set(item.evidence.warnings?.map(code => REVIEW_WARNINGS[code]?.[zh ? 0 : 1]
    ?? (zh ? "识别结果存在疑点，请对照原页核验。" : "Check uncertain suggestions against the original pages.")));
  return <article className="catalog-review-item" data-status={result ?? item.category}>
    <header>
      <label className="catalog-review-select"><input type="checkbox" disabled={busy || !canSelectCatalogItem(item, result) || (needsType && !materialType)} checked={selected} onChange={onToggle} />
        <strong>{item.currentFilename}</strong></label>
      <span className="catalog-status">{STATUS[result ?? item.category]?.[zh ? 0 : 1]}</span>
    </header>
    {!librarySuggestion && <p className="catalog-proposed-name">{item.proposedFilename ? `→ ${item.proposedFilename}` : zh ? "保留当前文件名" : "Keep current filename"}</p>}
    <div className="catalog-review-summary"><span>{zh ? `${changeCount} 个字段变化` : `${changeCount} field ${changeCount === 1 ? "change" : "changes"}`}</span>
      {!item.identityMatch && <span>{zh ? "来源已变化，不可应用" : "Source changed; cannot apply"}</span>}
      {completed && materialType && <span>{value(materialType, "materialType")}</span>}
      {!completed && <span>{librarySuggestion && item.evidence.state === "unverified" ? (zh ? "AI 建议，待核对" : "AI suggestion for review") : STATUS[item.evidence.state]?.[zh ? 0 : 1]}</span>}</div>
    {item.notes && <p className="catalog-review-note">{item.notes}</p>}
    {result === "stale" && <p className="catalog-review-note">{librarySuggestion
      ? zh ? "资料已更新，请重新核对建议。" : "Refresh suggestions to review the updated record."
      : zh ? "资料已更新，请重新导入结果后核对。" : "Reimport the results to review the updated record."}</p>}
    {!completed && cautions.size > 0 && <ul className="catalog-review-warnings">{[...cautions].map(note => <li key={note}>{note}</li>)}</ul>}
    {!completed && warnings.length > 0 && <ul className="catalog-review-warnings">{warnings.map((warning) => <li key={warning}>{
      warning === "invalid_isbn_removed" || warning === "internal_test_resource_excluded" ? t(`batchCatalog.warning.${warning}`)
        : warning === "legacy_preserve_semantics" ? zh ? "旧格式中缺失或空值的字段将保留现值。" : "Missing or empty legacy fields preserve existing values."
          : warning === "missing_required_title" ? zh ? "缺少可用题名，请修正结果后重新导入。" : "A usable title is required; correct and reimport the results."
            : warning === "missing_required_material_type" ? zh ? "资料类型未确定，请核对原页后补充。" : "Resource type is unresolved; check the source pages before completing it."
            : zh ? "外部证据需要人工核对。" : "External evidence requires human review."
    }</li>)}</ul>}
    {needsType && !completed && <TypePicker label={zh ? "资料类型" : "Resource type"} selected={materialType} disabled={busy || !canSelectCatalogItem(item, result)}
      onChange={type => onTypesChange([item.resourceId], type)} />}
    {item.evidence.notes && item.evidence.notes !== item.notes && <p className="catalog-review-note">{item.evidence.notes}</p>}
    <button type="button" className="button button--quiet button--small" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? zh ? "收起字段" : "Collapse fields" : zh ? "核对字段与依据" : "Review fields and evidence"}</button>
    {expanded && <div className="catalog-review-expanded">
      <p className="muted">{!librarySuggestion && (zh ? "外部结果，依据未核验。" : "External results; evidence unverified.")} {item.evidence.pages.length > 0 && (librarySuggestion && openPage && item.identityMatch && result !== "stale"
        ? <>{zh ? "核对原件" : "Check PDF"} {item.evidence.pages.map(index => <button key={index} type="button" className="button button--quiet button--small" disabled={busy}
          aria-label={zh ? `核对原件第 ${index + 1} 页` : `Check PDF p. ${index + 1}`}
          onClick={event => openPage(index + 1, event.currentTarget)}>{zh ? `第 ${index + 1} 页` : `p. ${index + 1}`}</button>)}</>
        : zh ? `依据页码：${item.evidence.pages.map((page) => page + 1).join("、")}。` : `Evidence pages: ${item.evidence.pages.map((page) => page + 1).join(", ")}.`)}
        {!librarySuggestion && (zh ? ` 模型自评（未校准）：${item.confidence}/100。` : ` Model self-rating (uncalibrated): ${item.confidence}/100.`)}</p>
      <FieldTable fields={showPreserved ? item.fields : changes} applied={result === "applied"} />
      <button className="button button--quiet button--small" type="button" aria-expanded={showPreserved} onClick={() => setShowPreserved(!showPreserved)}>
        {showPreserved ? zh ? "只看变化" : "Show changes only" : zh ? "查看保留与未变化的字段" : "Show preserved and unchanged fields"}</button>
    </div>}
  </article>;
}

export function BatchCatalogReview({ preview, selected, onSelectionChange, acknowledgements, onAcknowledge, busy, results, materialTypes, onTypesChange, openPageFor }: {
  openPageFor: (resourceId: string) => OpenPage | undefined;
  materialTypes: ReadonlyMap<string, MaterialType>; onTypesChange: ChangeTypes;
  preview: CatalogPreview; selected: ReadonlySet<string>; onSelectionChange: (ids: ReadonlySet<string>) => void;
  acknowledgements: ReviewAcknowledgements; onAcknowledge: (value: ReviewAcknowledgements) => void; busy: boolean; results: CatalogApplyResult[] | null;
}) {
  const { language } = useLanguage(); const zh = language === "zh-CN";
  const [filter, setFilter] = useState("all"); const [page, setPage] = useState(0);
  const pageSize = 25;
  const outcomes = new Map(results?.map(result => [result.resourceId, result.status]));
  const counts = new Map<string, number>();
  for (const item of preview.items) {
    const status = outcomes.get(item.resourceId) ?? item.category;
    counts.set(status, (counts.get(status) ?? 0) + 1);
  }
  const selectable = (item: CatalogPreviewItem) => canSelectCatalogItem(item, outcomes.get(item.resourceId));
  const filtered = preview.items.filter((item) => filter === "all" || filter === "selected" && selected.has(item.resourceId)
    || filter === "review" && selectable(item) || filter === "blocked" && (!canSelectCatalogItem(item) || outcomes.get(item.resourceId) === "stale"));
  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize)); const currentPage = Math.min(page, pageCount - 1);
  const visible = filtered.slice(currentPage * pageSize, (currentPage + 1) * pageSize);
  const missingType = (item: CatalogPreviewItem) => needsMaterialType(item) && !materialTypes.has(item.resourceId);
  const pendingTypes = visible.filter(item => selectable(item) && missingType(item));
  const requirements = preview.items.filter((item) => selected.has(item.resourceId)).reduce((all, item) => ({
    evidence: all.evidence || item.requiresAcknowledgement.evidence, clear: all.clear || item.requiresAcknowledgement.clear,
    humanConflict: all.humanConflict || item.requiresAcknowledgement.humanConflict,
  }), { ...EMPTY_ACKNOWLEDGEMENTS });
  const acknowledgementLabels = {
    evidence: zh ? "我已核对所选建议的来源与内容，将其作为人工修正提交。" : "I checked the selected suggestions against their sources and submit them as human corrections.",
    humanConflict: zh ? "我确认替换所选条目中标明冲突的人工权威值。" : "I confirm replacing the existing human-authoritative values marked as conflicts in selected items.",
    clear: zh ? "我确认清空所选条目中明确标示为空的字段。" : "I confirm clearing the fields explicitly shown as empty in selected items.",
  };
  return <>
    {!preview.items.some(item => item.evidence.origin === "library") && <p className="catalog-batch-identity">{zh ? "批次" : "Batch"} {preview.batchId} · {preview.items.length} {zh ? "项" : "items"} · {zh ? "计划有效至" : "Plan expires"} {new Date(preview.expiresAt).toLocaleTimeString(language)}</p>}
    <p className="batch-catalog-counts" role="status">{[...counts].map(([key, count]) => `${STATUS[key]?.[zh ? 0 : 1]} ${count}`).join(" · ")}</p>
    <div className="catalog-review-toolbar"><label>{zh ? "显示" : "Show"} <select value={filter} onChange={(event) => { setFilter(event.target.value); setPage(0); }}>
      <option value="all">{zh ? "全部条目" : "All items"}</option><option value="review">{zh ? "可审核" : "Reviewable"}</option><option value="blocked">{zh ? "无法应用" : "Blocked"}</option><option value="selected">{zh ? "已选择" : "Selected"}</option></select></label>
      <button type="button" className="button button--quiet button--small" disabled={busy} onClick={() => onSelectionChange(new Set(filtered.filter(item => selectable(item) && !missingType(item)).map((item) => item.resourceId)))}>{zh ? "选择此筛选下可审核条目" : "Select reviewable filtered items"}</button>
      <button type="button" className="button button--quiet button--small" disabled={busy} onClick={() => onSelectionChange(new Set())}>{zh ? "取消选择" : "Clear selection"}</button><strong>{zh ? `已选 ${selected.size}` : `${selected.size} selected`}</strong></div>
    {pendingTypes.length > 1 && <div className="catalog-review-toolbar"><TypePicker disabled={busy}
      label={zh ? `为本页缺类型的 ${pendingTypes.length} 项补选并勾选` : `Set type and select ${pendingTypes.length} untyped items on this page`}
      onChange={type => onTypesChange(pendingTypes.map(item => item.resourceId), type)} /></div>}
    <div className="catalog-review-list">{visible.map((item) => <ReviewItem key={item.resourceId} item={item} openPage={openPageFor(item.resourceId)} materialType={materialTypes.get(item.resourceId)} onTypesChange={onTypesChange} selected={selected.has(item.resourceId)} busy={busy} result={outcomes.get(item.resourceId)} onToggle={() => {
      const next = new Set(selected); if (next.has(item.resourceId)) next.delete(item.resourceId); else next.add(item.resourceId); onSelectionChange(next);
    }} />)}</div>
    {pageCount > 1 && <nav className="catalog-review-pages" aria-label={zh ? "审核分页" : "Review pages"}><button type="button" className="button button--quiet" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>{zh ? "上一页" : "Previous"}</button><span>{currentPage + 1} / {pageCount}</span><button type="button" className="button button--quiet" disabled={currentPage + 1 >= pageCount} onClick={() => setPage(currentPage + 1)}>{zh ? "下一页" : "Next"}</button></nav>}
    {selected.size > 0 && <fieldset className="catalog-acknowledgements"><legend>{zh ? "确认所选修改" : "Confirm selected changes"}</legend>
      {(Object.keys(requirements) as Array<keyof ReviewAcknowledgements>).filter((key) => requirements[key]).map((key) => <label key={key}><input type="checkbox" disabled={busy} checked={acknowledgements[key]} onChange={(event) => onAcknowledge({ ...acknowledgements, [key]: event.target.checked })} /><span>{acknowledgementLabels[key]}</span></label>)}
    </fieldset>}
    {results && <section className="catalog-apply-results" aria-label={zh ? "逐项应用结果" : "Per-item apply results"}><h4>{zh ? "逐项结果" : "Per-item results"}</h4><ul>{results.map((result) => <li key={result.resourceId}><span>{result.displayName ?? preview.items.find((item) => item.resourceId === result.resourceId)?.currentFilename}</span><strong>{STATUS[result.status]?.[zh ? 0 : 1]}{result.replayed ? zh ? "（此前已完成）" : " (completed previously)" : ""}</strong></li>)}</ul></section>}
  </>;
}
