import { useEffect, useRef, useState, type FormEvent } from "react";
import type { ChronologyInput, LocalResearchOutcome, LocalResearchRequest } from "@academiccloud/compute-contracts/local-research";
import { ResearchResult } from "./local-research-result.tsx";
import { PublicCatalogSearch } from "./desktop-public-catalog.tsx";
import { desktopHost } from "./desktop-host.ts";
import { useLanguage } from "./i18n-react.tsx";
import { useModalDialog } from "./use-modal-dialog.ts";
import "./desktop-local-research.css";

export function DesktopLocalResearchControl({ disabled = false }: { disabled?: boolean }) {
  const { language } = useLanguage();
  const zh = language === "zh-CN";
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const runtime = desktopHost()?.localResearch;
  if (!runtime) return null;
  return <>
    <button ref={trigger} className="button" type="button" disabled={disabled} onClick={() => setOpen(true)}>
      {zh ? "本机研究工具" : "Local research tools"}
    </button>
    {open && <LocalResearchDialog runtime={runtime} trigger={trigger.current} close={() => setOpen(false)} zh={zh} />}
  </>;
}

export function LocalResearchDialog({ runtime, trigger, close, zh }: {
  runtime: NonNullable<NonNullable<ReturnType<typeof desktopHost>>["localResearch"]>;
  trigger: HTMLElement | null;
  close: () => void;
  zh: boolean;
}) {
  const modeLabel = (chinese: string, english: string) => zh ? chinese : english;
  const dialog = useModalDialog(close, false, trigger);
  const [tab, setTab] = useState<LocalResearchRequest["operation"] | "public_catalog">("chronology");
  const publicCatalog = desktopHost()?.publicCatalog;
  const [mode, setMode] = useState<ChronologyInput["mode"]>("reign_to_ce");
  const [working, setWorking] = useState(false);
  const [answer, setAnswer] = useState<LocalResearchOutcome | null>(null);
  const current = useRef<string | null>(null);
  useEffect(() => () => {
    const request = current.current;
    current.current = null;
    if (request) void runtime.cancel(request).catch(() => undefined);
  }, [runtime]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (current.current || tab === "public_catalog") return;
    const form = new FormData(event.currentTarget);
    const text = (name: string) => String(form.get(name) ?? "");
    const year = (name: string) => Number(text(name));
    let request: LocalResearchRequest;
    if (tab === "collation") request = { operation: tab, input: {
      base: { label: modeLabel("底本", "Base"), text: text("base") },
      witnesses: [{ label: modeLabel("校本", "Witness"), text: text("witness") }],
      foldVariants: form.has("variants"), ignorePunctuation: form.has("punctuation"),
    } };
    else {
      const input: ChronologyInput = mode === "reign_to_ce" ? { mode, reignTitle: text("era"), reignYear: year("year"), ...(text("dynasty").trim() ? { dynasty: text("dynasty").trim() } : {}) }
        : mode === "ce_to_historical" ? { mode, ceYear: year("year") }
        : mode === "hijri_to_ce" ? { mode, hijriYear: year("year") }
        : { mode, ganzhi: text("ganzhi"), startYear: year("start"), endYear: year("end") };
      request = { operation: tab, input };
    }
    const id = crypto.randomUUID();
    current.current = id;
    setAnswer(null); setWorking(true);
    try {
      const result = await runtime.execute(id, request);
      if (current.current === id) setAnswer(result);
    } catch {
      if (current.current === id) setAnswer({ ok: false, code: "runtime_unavailable" });
    } finally {
      if (current.current === id) { current.current = null; setWorking(false); }
    }
  }

  return <dialog ref={dialog} className="desktop-local-research" aria-label={modeLabel("本机研究工具", "Local research tools")}>
    <header><h2>{modeLabel("本机研究工具", "Local research tools")}</h2><button className="button" type="button" onClick={close}>{modeLabel("关闭", "Close")}</button></header>
    <nav aria-label={modeLabel("研究工具", "Research tools")}>
      <button type="button" className="button" disabled={working} aria-pressed={tab === "chronology"} onClick={() => { setTab("chronology"); setAnswer(null); }}>{modeLabel("纪年换算", "Chronology")}</button>
      <button type="button" className="button" disabled={working} aria-pressed={tab === "collation"} onClick={() => { setTab("collation"); setAnswer(null); }}>{modeLabel("文字对勘", "Collation")}</button>
      {publicCatalog && <button type="button" className="button" disabled={working} aria-pressed={tab === "public_catalog"} onClick={() => { setTab("public_catalog"); setAnswer(null); }}>{modeLabel("公开文献检索", "Public sources")}</button>}
    </nav>
    {tab === "public_catalog" && publicCatalog ? <PublicCatalogSearch catalog={publicCatalog} zh={zh} /> : <>
    <form onSubmit={event => { void submit(event); }}>
      <fieldset disabled={working}>
        {tab === "chronology" ? <>
          <label>{modeLabel("换算方式", "Conversion")}<select value={mode} onChange={event => {
            const value = event.target.value;
            if (value === "reign_to_ce" || value === "ce_to_historical" || value === "ganzhi_lookup" || value === "hijri_to_ce") { setMode(value); setAnswer(null); }
          }}>
            <option value="reign_to_ce">{modeLabel("年号转公元", "Reign year to CE")}</option>
            <option value="ce_to_historical">{modeLabel("公元查纪年", "CE to historical years")}</option>
            <option value="ganzhi_lookup">{modeLabel("查干支年", "Sexagenary year lookup")}</option>
            <option value="hijri_to_ce">{modeLabel("伊历转公元", "Hijri year to CE")}</option>
          </select></label>
          {mode === "reign_to_ce" && <><label>{modeLabel("年号", "Reign title")}<input name="era" maxLength={40} required /></label>
            <label>{modeLabel("政权或君主（可选）", "Polity or ruler (optional)")}<input name="dynasty" maxLength={40} /></label></>}
          {mode === "ganzhi_lookup" ? <>
            <label>{modeLabel("干支", "Sexagenary name")}<input name="ganzhi" maxLength={8} required /></label>
            <label>{modeLabel("起年", "Start year")}<input type="number" name="start" min={-5000} max={3000} required /></label>
            <label>{modeLabel("止年", "End year")}<input type="number" name="end" min={-5000} max={3000} required /></label>
          </> : <label key={mode}>{modeLabel("年", "Year")}<input type="number" name="year" required
            min={mode === "ce_to_historical" ? -5000 : 1} max={mode === "reign_to_ce" ? 200 : mode === "hijri_to_ce" ? 2500 : 3000} /></label>}
        </> : <>
          <label>{modeLabel("底本文字", "Base text")}<textarea name="base" maxLength={40_000} rows={4} required /></label>
          <label>{modeLabel("校本文字", "Witness text")}<textarea name="witness" maxLength={40_000} rows={4} required /></label>
          <label className="desktop-local-research-check"><input type="checkbox" name="variants" defaultChecked />{modeLabel("合并繁简异体", "Fold Han variants")}</label>
          <label className="desktop-local-research-check"><input type="checkbox" name="punctuation" defaultChecked />{modeLabel("忽略标点", "Ignore punctuation")}</label>
        </>}
      </fieldset>
      <div className="desktop-local-research-actions">
        <button type="submit" className="button button--primary" disabled={working}>{working ? modeLabel("本机计算中…", "Running on this device…") : modeLabel("开始计算", "Calculate")}</button>
        {working && <button type="button" className="button" onClick={() => { if (current.current) void runtime.cancel(current.current).catch(() => undefined); }}>{modeLabel("取消", "Cancel")}</button>}
      </div>
    </form>
    {answer && <ResearchResult answer={answer} zh={zh} />}
    </>}
  </dialog>;
}
