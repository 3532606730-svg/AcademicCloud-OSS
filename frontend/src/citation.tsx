import { AssistantButton } from "./assistant-button.tsx";
import { documentDialogContext, resourceAssistantContext, useAssistantBroker, usePublishAssistantContext, type AssistantContextData } from "./assistant-context.tsx";
import { isSelectedHoldings } from "../../backend/src/drive/document-source.ts";
import { isImeKey } from "./ime-key.ts";
import { ApiError } from "./api.ts";
import { useEffect, useRef, useState } from "react";

import type {
  AcademicCloudApi,
  CitationLocator,
  CitationLocatorType,
  CitationResult,
  CitationStyleId,
  LibraryHolding,
  LibrarySummary,
} from "./api.ts";
import { useLanguage } from "./i18n-react.tsx";
import { LibraryIcon } from "./icons.tsx";
import "./document-panels.css";

const STYLES: ReadonlyArray<{ id: CitationStyleId; label: string }> = [
  { id: "chicago-notes-bibliography", label: "Chicago Notes & Bibliography" },
  { id: "lishi-yanjiu", label: "《历史研究》" },
  { id: "wenshizhe", label: "《文史哲》" },
  { id: "gb-t-7714-2025", label: "GB/T 7714—2025" },
];

const LOCATORS: readonly CitationLocatorType[] = [
  "page", "page_range", "volume", "fascicle", "chapter", "juan", "folio",
  "line", "item", "document_number", "archive_call_number", "custom",
];

interface LocatorDraft extends CitationLocator { id: number; }

function useCitationDialog(onClose: () => void, busy: boolean, returnFocus?: HTMLElement | null) {
  const ref = useRef<HTMLDialogElement>(null);
  const closeRef = useRef(onClose);
  const busyRef = useRef(busy);
  closeRef.current = onClose;
  busyRef.current = busy;
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const previous = returnFocus ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    const cancel = (event: Event) => {
      event.preventDefault();
      if (!busyRef.current) closeRef.current();
    };
    const keydown = (event: KeyboardEvent) => {
      if (isImeKey(event) || (event.target instanceof Element && event.target.closest(".details-assistant-host"))) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (!busyRef.current) closeRef.current();
      }
    };
    dialog.addEventListener("cancel", cancel);
    dialog.addEventListener("keydown", keydown);
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
    dialog.querySelector<HTMLElement>("select, button, input")?.focus();
    return () => {
      dialog.removeEventListener("cancel", cancel);
      dialog.removeEventListener("keydown", keydown);
      if (dialog.open && typeof dialog.close === "function") dialog.close();
      previous?.focus();
    };
  }, [returnFocus]);
  return ref;
}

export async function copyCitationText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.append(textarea);
  textarea.select();
  const copied = document.execCommand?.("copy") ?? false;
  textarea.remove();
  if (!copied) throw new Error("clipboard_unavailable");
}

function locatorLabel(type: CitationLocatorType, t: ReturnType<typeof useLanguage>["t"]): string {
  return t(`citation.locator.${type}`);
}

function citationSourceHref(source: string): string | undefined {
  try {
    const url = new URL(source);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

type CitationTarget = {library:LibrarySummary;holding:LibraryHolding} | {
  resource: {libraryId:string;resourceId:string;sourceId:string;title:string;authorLabels?:string[] | null;artifactId?:string;artifactVersionId?:string};
};

export function CitationDialog(props: CitationTarget & {
  api: Pick<AcademicCloudApi,"generateLibraryCitation">;
  returnFocus?: HTMLElement | null;
  onClose: () => void;
}) {
  const {api,returnFocus,onClose} = props;
  const chinese=useLanguage().language==="zh-CN";
  const target = "resource" in props ? props.resource : {
    libraryId:props.library.id, resourceId:props.holding.file.id, sourceId:props.holding.sourceId,
    artifactVersionId:props.holding.versionId, authorLabels:props.holding.authorLabels,
    title:props.holding.catalogueDisplayTitle || props.holding.canonicalTitle || props.holding.file.displayName,
  };
  const {libraryId,resourceId,sourceId,artifactVersionId} = target;
  // Printed locators are draft citation text, never reader-page coordinates.
  const context:AssistantContextData = "resource" in props
    ? resourceAssistantContext(props.resource,chinese)
    : documentDialogContext(libraryId,props.holding);
  return <CitationFormDialog assistantContext={context} title={target.title} authors={target.authorLabels ?? []}
    contextKey={JSON.stringify([libraryId,"resource" in props ? target : props.holding])}
    resourceKey={JSON.stringify([libraryId, resourceId,sourceId])} returnFocus={returnFocus} onClose={onClose}
    generate={async request => {
      if (!api.generateLibraryCitation) throw new Error("citation_unavailable");
      try {
        return await api.generateLibraryCitation(libraryId,resourceId,sourceId
          ? {...request,sourceId,...(artifactVersionId && {artifactVersionId})} : request);
      } catch (error) {
        if (error instanceof ApiError && error.code === "offline_citation_unavailable") return null;
        throw error;
      }
    }} />;
}

export interface CitationFormDialogProps {
  assistantContext?: AssistantContextData;
  title: string;
  authors?: readonly string[];
  contextKey: string;
  resourceKey?: string;
  generate: (request: { style: CitationStyleId; locators: CitationLocator[] }) => Promise<CitationResult | null>;
  returnFocus?: HTMLElement | null | undefined;
  onClose: () => void;
}

export function CitationFormDialog({
  assistantContext, title, authors = [], contextKey, resourceKey = contextKey, generate: requestCitation, returnFocus, onClose,
}: CitationFormDialogProps) {
  const { language, t } = useLanguage();
  const [style, setStyle] = useState<CitationStyleId>("lishi-yanjiu");
  const [locators, setLocators] = useState<LocatorDraft[]>([{ id: 1, type: "page", value: "" }]);
  const [result, setResult] = useState<CitationResult | null>(null);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState<boolean | "noSnapshot">(false);
  const [copied, setCopied] = useState<"citation" | "fullNote" | "shortNote" | "bibliography" | null>(null);
  const nextId = useRef(2);
  const requestId = useRef(0);
  const feedbackId = useRef(0);
  const mounted = useRef(true);
  const locatorResource = useRef(resourceKey);
  const contextKeyRef = useRef(contextKey);
  const dialogRef = useCitationDialog(onClose, generating, returnFocus);
  const broker = useAssistantBroker();
  const assistant = assistantContext && broker?.available ? broker : undefined;
  const zh = language === "zh-CN";
  usePublishAssistantContext(assistantContext && isSelectedHoldings(assistantContext.selectedHoldings)
    ? assistantContext : resourceAssistantContext(undefined,zh), 60, !!assistant);

  contextKeyRef.current = contextKey;
  useEffect(() => {
    mounted.current = true;
    requestId.current++;
    feedbackId.current++;
    setResult(null);
    setGenerating(false);
    setError(false);
    setCopied(null);
    if (locatorResource.current !== resourceKey) {
      locatorResource.current = resourceKey;
      setLocators([{ id: 1, type: "page", value: "" }]);
      nextId.current = 2;
    }
    return () => {
      mounted.current = false;
      requestId.current++;
      feedbackId.current++;
    };
  }, [contextKey, resourceKey]);

  function invalidate() {
    requestId.current++;
    feedbackId.current++;
    setResult(null);
    setGenerating(false);
    setError(false);
    setCopied(null);
  }

  function updateLocator(id: number, update: Partial<LocatorDraft>) {
    setLocators((current) => current.map((locator) => locator.id === id ? { ...locator, ...update } : locator));
    invalidate();
  }

  function requestLocators(): CitationLocator[] | null {
    const normalized: CitationLocator[] = [];
    for (const locator of locators) {
      const value = locator.value.trim();
      const label = locator.label?.trim();
      if (!value && !label) continue;
      if (!value || (locator.type === "custom" && !label)) return null;
      normalized.push({
        type: locator.type,
        value,
        ...(locator.type === "folio" && locator.side ? { side: locator.side } : {}),
        ...(locator.type === "custom" ? { label: label! } : {}),
      });
    }
    return normalized;
  }

  async function generate() {
    const currentRequest = ++requestId.current;
    feedbackId.current++;
    const normalized = requestLocators();
    if (normalized === null) {
      setResult(null);
      setError(true);
      return;
    }
    setGenerating(true);
    setError(false);
    setCopied(null);
    setResult(null);
    const requestedContext = contextKey;
    try {
      const citation = await requestCitation({ style, locators: normalized });
      if (mounted.current && currentRequest === requestId.current && requestedContext === contextKeyRef.current) {
        if (citation === null) setError("noSnapshot");
        else setResult(citation);
      }
    } catch {
      if (mounted.current && currentRequest === requestId.current && requestedContext === contextKeyRef.current) {
        setResult(null);
        setError(true);
      }
    } finally {
      if (mounted.current && currentRequest === requestId.current && requestedContext === contextKeyRef.current) setGenerating(false);
    }
  }

  async function copy(kind: "citation" | "fullNote" | "shortNote" | "bibliography", value: string) {
    const currentFeedback = ++feedbackId.current;
    const requestedContext = contextKey;
    try {
      await copyCitationText(value);
      if (mounted.current && currentFeedback === feedbackId.current && requestedContext === contextKeyRef.current) {
        setCopied(kind);
        setError(false);
      }
    } catch {
      if (mounted.current && currentFeedback === feedbackId.current && requestedContext === contextKeyRef.current) {
        setCopied(null);
        setError(true);
      }
    }
  }

  const sourceHref = result ? citationSourceHref(result.style.source) : undefined;
  return (
    <dialog ref={dialogRef} data-assistant={assistant?.presentation} className="citation-modal document-panel document-panel--drawer" aria-labelledby="citation-dialog-title">
      <header className="document-panel-heading">
        <div className="document-panel-identity">
          <span className="document-panel-symbol"><LibraryIcon size={24} /></span>
          <div className="document-panel-title">
            <span className="document-panel-eyebrow">{t("citation.action")}</span>
            <h2 id="citation-dialog-title" title={title}>{title}</h2>
            {authors.length > 0 && <span className="document-panel-subtitle">{authors.join(" · ")}</span>}
          </div>
        </div>
        {assistant && <AssistantButton zh={zh} className="button button--quiet" />}
        <button className="button button--quiet" type="button" onClick={onClose} disabled={generating} aria-label={t("citation.closeAria")}>{t("preview.close")}</button>
      </header>
      <div className="citation-body">
        {error && <div className="alert alert--error" role="alert">{error === "noSnapshot"
          ? (language === "zh-CN" ? "离线题录不可用。请联网后重新保存这份原件。" : "Offline catalogue record unavailable. Reconnect and save this original again.")
          : t("citation.error")}</div>}
        <div className="citation-controls">
        <label className="citation-style-field">{t("citation.style")}
          <select value={style} onChange={(event) => { setStyle(event.target.value as CitationStyleId); invalidate(); }}>
            {STYLES.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
          </select>
        </label>
        <fieldset className="citation-locators">
          <legend>{t("citation.locators")}</legend>
          <p className="citation-locator-help" id="citation-locator-help">{language === "zh-CN"
            ? "填写原书印刷页码，或卷、叶等定位。PDF 页序号可能与印刷页码不同。"
            : "Use printed page numbers or other scholarly locators. PDF page positions may differ from printed page numbers."}</p>
          {locators.map((locator) => (
            <div className={`citation-locator-row${locator.type === "custom" || locator.type === "folio" ? " citation-locator-row--extended" : ""}`} key={locator.id}>
              <select aria-label={t("citation.locatorType")} value={locator.type} onChange={(event) => {
                const type = event.target.value as CitationLocatorType;
                setLocators((current) => current.map((item) => {
                  if (item.id !== locator.id) return item;
                  const { side: _side, label: _label, ...base } = item;
                  return { ...base, type };
                }));
                invalidate();
              }}>
                {LOCATORS.map((type) => <option key={type} value={type}>{locatorLabel(type, t)}</option>)}
              </select>
              {locator.type === "custom" && <input aria-label={t("citation.customLabel")} placeholder={t("citation.customLabel")} maxLength={32} value={locator.label ?? ""} onChange={(event) => updateLocator(locator.id, { label: event.target.value })} />}
              <input aria-label={t("citation.locatorValue")} aria-describedby="citation-locator-help" placeholder={t("citation.locatorValue")} maxLength={128} value={locator.value} onChange={(event) => updateLocator(locator.id, { value: event.target.value })} />
              {locator.type === "folio" && <select aria-label={t("citation.folioSide")} value={locator.side ?? ""} onChange={(event) => {
                const side = event.target.value;
                if (side) updateLocator(locator.id, { side: side as "recto" | "verso" });
                else setLocators((current) => current.map((item) => {
                  if (item.id !== locator.id) return item;
                  const { side: _side, ...base } = item;
                  return base;
                }));
                invalidate();
              }}>
                <option value="">{t("citation.folioUnspecified")}</option><option value="recto">{t("citation.recto")}</option><option value="verso">{t("citation.verso")}</option>
              </select>}
              <button className="button button--small button--quiet" type="button" aria-label={t("citation.removeLocator")} onClick={() => { setLocators((current) => current.filter((item) => item.id !== locator.id)); invalidate(); }}>{t("citation.removeLocator")}</button>
            </div>
          ))}
          {locators.length < 12 && <button className="button button--small" type="button" onClick={() => { setLocators((current) => [...current, { id: nextId.current++, type: "page", value: "" }]); invalidate(); }}>{t("citation.addLocator")}</button>}
        </fieldset>
        </div>
        {!result && <section className="citation-empty" aria-label={language === "zh-CN" ? "引用预览" : "Citation preview"}>
          <LibraryIcon size={22} />
          <h3>{language === "zh-CN" ? "生成可复制的引用" : "Create a citation to copy"}</h3>
          <p>{language === "zh-CN" ? "选择引文格式，按需要填写定位，再生成注释与参考文献。" : "Choose a style and add any locators you need, then generate the note and bibliography entry."}</p>
        </section>}
        {result && <div className="citation-results" aria-live="polite">
          {result.offlineSavedAt !== undefined && <p className="muted">
            {language === "zh-CN" ? "离线题录保存时间" : "Offline catalogue record saved on"} {new Date(result.offlineSavedAt).toLocaleString(language)}
          </p>}
          {result.completeness === "partial" && <p className="citation-partial">{t("citation.partial")}</p>}
          <CitationOutput label={result.outputs.fullNote ? t("citation.fullNote") : t("citation.citation")} kind={result.outputs.fullNote ? "fullNote" : "citation"} value={result.outputs.fullNote ?? result.outputs.citation} copied={copied} onCopy={copy} />
          {result.outputs.shortNote && <CitationOutput label={t("citation.shortNote")} kind="shortNote" value={result.outputs.shortNote} copied={copied} onCopy={copy} />}
          <CitationOutput label={t("citation.bibliography")} kind="bibliography" value={result.outputs.bibliography} copied={copied} onCopy={copy} />
          <details className="citation-provenance resource-disclosure">
            <summary>{t("citation.provenance")}</summary>
            <dl>
              <dt>{t("citation.style")}</dt><dd>{result.style.label}</dd>
              <dt>{language === "zh-CN" ? "实现范围" : "Implementation scope"}</dt><dd>{result.style.compliance === "official"
                ? (language === "zh-CN" ? "官方样式" : "Official style")
                : (language === "zh-CN" ? "已核验的生产子集" : "Verified production subset")}</dd>
              <dt>{language === "zh-CN" ? "样式来源" : "Style source"}</dt><dd>{sourceHref
                ? <a href={sourceHref} target="_blank" rel="noopener noreferrer">{result.style.source}</a>
                : result.style.source}</dd>
              <dt>{language === "zh-CN" ? "来源版本" : "Source revision"}</dt><dd>{result.style.sourceRevision}</dd>
              <dt>{language === "zh-CN" ? "样式版本" : "Style revision"}</dt><dd>{result.style.revision}</dd>
              <dt>{language === "zh-CN" ? "核验日期" : "Verified on"}</dt><dd>{result.style.verifiedAt}</dd>
              <dt>{language === "zh-CN" ? "处理器" : "Processor"}</dt><dd>{result.style.processor} {result.style.processorVersion}</dd>
              <dt>SHA-256</dt><dd><code>{result.style.sha256}</code></dd>
            </dl>
          </details>
        </div>}
      </div>
      <footer className="document-panel-footer">
        <button className="button button--primary citation-generate" type="button" disabled={generating} onClick={() => void generate()}>{generating ? t("citation.generating") : t("citation.generate")}</button>
      </footer>
      {assistant && <div className="details-assistant-host" ref={assistant.setDialogHost} />}
    </dialog>
  );
}

function CitationOutput({
  label,
  kind,
  value,
  copied,
  onCopy,
}: {
  label: string;
  kind: "citation" | "fullNote" | "shortNote" | "bibliography";
  value: string;
  copied: "citation" | "fullNote" | "shortNote" | "bibliography" | null;
  onCopy: (kind: "citation" | "fullNote" | "shortNote" | "bibliography", value: string) => Promise<void>;
}) {
  const { t } = useLanguage();
  return <section className="citation-output"><header><h3>{label}</h3><button className="button button--small button--quiet" type="button" onClick={() => void onCopy(kind, value)}>{copied === kind ? t("citation.copied") : t("citation.copy")}</button></header><p>{value}</p></section>;
}
