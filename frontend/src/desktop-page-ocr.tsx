import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { recognizedFrameStyle, recognizedLineBoxes } from "./shared-reader-text.ts";
import type { DeviceTextReceipt } from "../../backend/src/research-agent/session-service.ts";
import { deviceTextLabel, matchDeviceText } from "./device-text-receipt.ts";
import { ReaderRegionSelector, RegionMark, type ReaderRegionFrame } from "./desktop-ocr-region.tsx";
import { hasSearchableOcrPage, OCR_ENGINE_MAX_TEXT_UNITS, type ReaderOcrRegion } from "@academiccloud/compute-contracts";
import { type desktopHost, type DesktopPageOcr } from "./desktop-host.ts";
import { automaticOcr, ocrLanguageName, OcrLanguageNote, ocrMethodReady, OcrOptions, ocrPlanningText, ocrRequest, useOcrMethods } from "./desktop-ocr-options.tsx";
import { ocrRecoveryMessage, ocrReviewMessage } from "./desktop-ocr-progress.ts";
import { ocrEngineName, ocrServiceMessage } from "./ocr-service-text.ts";
import type { OcrServicesConnection } from "./use-ocr-services.ts";

type Compute = NonNullable<NonNullable<ReturnType<typeof desktopHost>>["compute"]>;
type CorrectionDraft = {text:string; revision:number; region?:ReaderOcrRegion | undefined};
export type DeviceCorrectionDrafts = Map<number, CorrectionDraft>;

/** What read the page, in the words the researcher knows it by. */
function readBy({ engine, engineVersion, modelVersion, service }: Extract<DesktopPageOcr, { state: "ready" }>, zh: boolean) {
  return service ? [service.name, modelVersion].filter(Boolean).join(" · ") : ocrEngineName(engine, zh) + " " + engineVersion;
}

function forPage(value: DesktopPageOcr, page: number): DesktopPageOcr {
  return value.state === "ready" && value.physicalPage !== page ? { state: "unavailable" } : value;
}

interface PanelProps {
  contribution?: ((text?: string) => React.ReactNode) | undefined;
  drafts?: DeviceCorrectionDrafts;
  frame?: ReaderRegionFrame | null;
  review?: DeviceTextReceipt;
  handle: string | undefined;
  prepare?: ((scan:(handle:string)=>Promise<void>)=>Promise<void>) | undefined;
  physicalPage: number;
  read: (handle: string, physicalPage: number, region?: ReaderOcrRegion) => Promise<DesktopPageOcr>;
  zh: boolean;
  onAsk?: ((correctionRevision?:number) => void) | undefined;
  /** The assistant cannot read recognised pages on its own, so the text of this page goes along with one question. */
  askOnce?: boolean;
  compute?: Compute;
  services?: OcrServicesConnection | undefined;
  scanReady?: boolean;
  /** The researcher already asked for this page outside the panel. */
  scanNow?: boolean;
  onScanStarted?: () => void;
}

export function DesktopPageOcrPanel(props: PanelProps) {
  const [region,setRegion] = useState<ReaderOcrRegion | undefined>(() => props.drafts?.get(props.physicalPage)?.region);
  const [locked,setLocked] = useState(false);
  const [saved,setSaved] = useState<ReaderOcrRegion[]>([]);
  const selected = props.review ? undefined : region;
  const {read} = props;
  const currentScope = useRef(selected);
  currentScope.current = selected;
  const readScope = useCallback(async (handle: string, page: number) => {
    const result = await read(handle,page,selected);
    if (currentScope.current !== selected) return {state:"unavailable"} as const;
    if (result.state === "unavailable") { setSaved([]); return result; }
    if (result.state === "ready" && (result.physicalPage !== page || result.region?.join() !== selected?.join())) return {state:"unavailable"} as const;
    if (!selected) setSaved(result.savedRegions ?? []);
    else if (result.state === "ready") setSaved(old => old.some(item=>item.join() === selected.join()) ? old : [...old,selected]);
    return result;
  },[read,selected]);
  return <>
    {props.compute && !props.review && <ReaderRegionSelector frame={props.frame} region={selected} saved={saved} onChange={setRegion} disabled={locked} zh={props.zh}/>}
    <DeviceOcrReading key={selected?.join() ?? "page"} {...props} read={readScope} region={selected} onLock={setLocked} onAsk={selected ? undefined : props.onAsk}/>
  </>;
}

function DeviceOcrReading({contribution, handle, prepare, physicalPage, read, zh, onAsk, compute, services, scanReady = true, scanNow = false, onScanStarted, review, frame, region, onLock, drafts, askOnce}: PanelProps & {region:ReaderOcrRegion | undefined; onLock:(locked:boolean)=>void}) {
  const draftField=useRef<HTMLTextAreaElement>(null);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<DesktopPageOcr>();
  const [lineIndex, setLineIndex] = useState(-1);
  const lineSelection = useRef(0);
  const [verified, setVerified] = useState<{ proof: DeviceTextReceipt; text: string | null }>();
  const [choice, setChoice] = useState<ReturnType<typeof automaticOcr>>();
  const canScan = !!compute?.recognizeReaderPage && (result?.state === "empty" || (result?.state === "ready" && result.correctedText === undefined));
  const methods = useOcrMethods(compute, services, canScan);
  const strategy = choice ?? automaticOcr(region ? "region" : "page", methods.usual);
  const available = ocrMethodReady(strategy, methods);
  const [scanning, setScanning] = useState(false);
  const [message, setMessage] = useState("");
  const [draft, showDraft] = useState<CorrectionDraft | null>(() => {
    const stored = drafts?.get(physicalPage);
    return stored && stored.region?.join() === region?.join() ? stored : null;
  });
  function setDraft(value: CorrectionDraft | null) {
    if (value) drafts?.set(physicalPage, value);
    else drafts?.delete(physicalPage);
    showDraft(value);
  }
  const [saving, setSaving] = useState(false);
  const active = useRef(true);
  const editing = draft !== null || saving || scanning;
  useEffect(() => {onLock(editing);return () => onLock(false);},[editing,onLock]);
  useEffect(() => {active.current=true;return () => {active.current=false;};}, []);
  useEffect(() => {
    let active = true;
    setResult(undefined);
    if (!handle) { setResult({state:"empty"}); return; }
    if (review) {
      setVerified(undefined);
      void read(handle, physicalPage).then(page => matchDeviceText(page, physicalPage, review)).then(text => {
        if (active) setVerified({ proof: review, text });
      }, () => { if (active) setVerified({ proof: review, text: null }); });
      return () => { active = false; };
    }
    void read(handle, physicalPage).then(value => {
      if (active) setResult(forPage(value, physicalPage));
    }, () => { if (active) setResult({ state: "unavailable" }); });
    return () => { active = false; };
  }, [read, handle, physicalPage, attempt, review]);

  async function saveCorrection() {
    if (!handle || !draft || !compute?.correctPageOcr || saving || result?.state !== "ready" || draft.revision !== result.revision) return;
    setSaving(true);setMessage("");
    try {
      const saved=await compute.correctPageOcr(handle,physicalPage,draft.revision,draft.text,region);
      if (saved.ok && drafts?.get(physicalPage) === draft) drafts.delete(physicalPage);
      if (!active.current) return;
      if (saved.ok) {
        setResult({...result, correctedText:draft.text, revision:saved.revision});
        showDraft(null);
        setMessage(zh ? "校订已保存在本机。" : "Correction saved on this device.");
      } else if (saved.code === "storage_unavailable") {
        setMessage(ocrRecoveryMessage(saved.code, zh));
      } else if (saved.code === "source_unavailable") {
        setResult({state:"unavailable"});
      } else if (saved.code === "concurrent_change") {
        const refreshed=forPage(await read(handle,physicalPage),physicalPage);
        if (!active.current) return;
        setResult(refreshed);
        setMessage(zh ? "已有更新的校订，请先核对。" : "A newer correction exists. Review it before saving.");
      } else {
        setMessage(zh ? "校订未保存，请检查文字并重试。" : "Correction was not saved. Check the text and retry.");
      }
    } catch {if (active.current) setMessage(zh ? "校订未保存，请重试。" : "Correction was not saved. Try again.");}
    finally {if (active.current) setSaving(false);}
  }

  async function scanPage(original:string) {
    if (!active.current || !compute?.recognizeReaderPage) return;
    try {
      const scan = await compute.recognizeReaderPage(original, physicalPage, ocrRequest(strategy), region);
      if (!active.current) return;
      if (scan.ok) {
        if (!handle) return; // The newly opened original is read by the handle effect.
        const saved = forPage(await read(original, physicalPage), physicalPage);
        if (!active.current) return;
        setResult(saved);
        if (saved.state === "empty") setMessage(zh ? "本次识别未找到文字。" : "No text was recognized on this page.");
      } else if (scan.code === "busy") setMessage(zh ? "本机正在处理其他页面，请稍后重试。" : "The device is busy. Try again shortly.");
      else if (scan.code === "source_unavailable") setResult({ state: "unavailable" });
      else if (scan.code === "language_unavailable" || scan.code === "engine_unavailable" || scan.code !== "invalid_input" && ocrServiceMessage(scan.code, zh)) setMessage(ocrRecoveryMessage(scan.code, zh));
      else if (scan.code === "invalid_input" && region) setMessage(zh ? "请扩大所选区域或减少字格数。" : "Select a larger area or fewer cells.");
      else if (scan.code === "limit_exceeded" && region) setMessage(zh ? "本页保存的识别区域已达上限，请选用已有区域。" : "This page has reached its region limit. Select an existing region.");
      else if (scan.code === "storage_unavailable" || scan.code === "limit_exceeded") setMessage(ocrRecoveryMessage(scan.code, zh));
      else setMessage(zh ? "识别没有完成，请重试。" : "Recognition could not finish. Try again.");
    } catch { setMessage(zh ? "这一页没有识别成功，请重试。" : "This page could not be read. Try again."); }
  }

  async function recognize() {
    if (!canScan || !available || !scanReady || editing) return;
    lineSelection.current++;
    setLineIndex(-1);
    setScanning(true);
    setMessage("");
    try {
      if (handle) await scanPage(handle);
      else await prepare?.(scanPage);
    } finally { if (active.current) setScanning(false); }
  }

  useEffect(() => {
    if (!scanNow || region || !canScan || !available || !scanReady || editing) return;
    onScanStarted?.();
    if (result?.state === "empty") void recognize();
  });

  const needsTranscription = !region && result?.state === "ready" && result.correctedText === undefined && !hasSearchableOcrPage(result);
  const geometry = result?.state === "ready" ? result.geometry : undefined;
  const boxes = result?.state === "ready" && geometry ? recognizedLineBoxes({ text: result.text, geometry }) : [];
  const frameStyle = frame && geometry
    ? recognizedFrameStyle(geometry, frame.viewport.width, frame.viewport.height, (frame.viewport.rotation - geometry.rotation + 360) % 360) : null;
  const selected = boxes[lineIndex];

  async function locateLine(index: number) {
    const intent = ++lineSelection.current;
    setLineIndex(-1);
    if (index < 0 || !handle) return;
    const page = await read(handle, physicalPage).then(value => forPage(value, physicalPage), (): DesktopPageOcr => ({state:"unavailable"}));
    if (!active.current || intent !== lineSelection.current) return;
    setResult(page);
    if (page.state === "ready" && result?.state === "ready" && page.text === result.text && page.revision === result.revision) setLineIndex(index);
  }

  if (review) return <section className="pdf-reader__panel pdf-reader__recognized-plain" aria-label={zh ? "本轮读取的文字" : "Text used for this answer"}>
    <p>{zh ? `PDF 第 ${physicalPage} 页` : `PDF page ${physicalPage}`} · {deviceTextLabel(zh, review.correctionRevision)}</p>
    {verified?.proof !== review ? <p role="status">{zh ? "正在核验文字…" : "Verifying the text…"}</p> :
      verified.text === null ? <p role="alert">{zh ? "此版本的文字已无法核验。" : "This version of the text could not be verified."}</p> :
      <>{review.truncated && <p>{zh ? "本轮只读取了以下节选。" : "Only this excerpt was read."}</p>}<pre dir="auto">{verified.text}</pre></>}
  </section>;
  return <div className="pdf-reader__panel pdf-reader__recognized-plain">
    {result && result.state !== "unavailable" && <OcrLanguageNote zh={zh} missingWindowsLanguages={result.state === "ready" && result.correctedText !== undefined ? undefined
        : (result.emptyRescan ?? result.analysis)?.missingWindowsLanguages} />}
    {!result ? <p role="status">{zh ? "正在读取已保存的文字…" : "Loading the saved text…"}</p>
      : result.state === "ready" ? <>
        <p>{zh ? `PDF 第 ${physicalPage} 页 · 仅存本机` : `PDF page ${physicalPage} · On this device`}</p>
        {result.analysis?.supplementalRegions && <p>{zh ? "仅显示补识别的区域，原生文字仍保留在原页。" : "Only supplemental OCR is shown here. Native text remains on the original page."}</p>}
        {result.emptyRescan && result.correctedText === undefined && <p role="status">{zh ? "上次整书重识别没有读到本页文字，已保留原录文。" : "The last book scan found no text here. The earlier reading was kept."}</p>}
        {needsTranscription ? <p role="status">{zh ? "本页未识别出可检索的文字。请对照原页校订或重新识别。" : "No searchable text was recognized. Check the original and correct or rescan this page."}</p> : result.analysis?.review && result.correctedText === undefined && <p role="status">{ocrReviewMessage(result.analysis, zh)}</p>}
        <details><summary>{zh ? "识别详情" : "Recognition details"}</summary>
          {result.emptyRescan?.text && <><p>{zh ? "上次重识别的原始结果" : "Raw result of the last rescan"}</p><pre dir="auto">{result.emptyRescan.text}</pre></>}
          <p>{zh ? "识别方式" : "Read by"} · {readBy(result, zh)}</p>
          {!result.service && <p>{zh ? "指定语言" : "Language setting"} · {result.strategy ? ocrLanguageName(result.strategy.language, zh) : (zh ? "未记录" : "Unknown")}</p>}
          <p>{zh ? "检测语种" : "Detected language"} · {ocrLanguageName(result.analysis?.languageModel ? result.language : undefined, zh)}</p>
          {ocrPlanningText(result.analysis?.ocrPlanning, zh) && <p>{ocrPlanningText(result.analysis?.ocrPlanning, zh)}</p>}
        </details>
        {region && <p>{zh ? "原页所选区域的机器识别" : "Machine reading of the selected original area"}</p>}
        {region && !result.text && <p>{zh ? "所选区域未识别出文字，可对照原页校录。" : "No text was detected in this area. You can transcribe it from the original."}</p>}
        {result.truncated && <p>{zh ? "本页识别文字不完整。" : "OCR text on this page is incomplete."}</p>}
        {draft && result.revision===draft.revision ? <details>
          <summary>{zh?"查看校订前的文字":"View text before editing"}</summary>
          <pre dir="auto">{result.correctedText ?? result.text}</pre>
        </details> : result.correctedText !== undefined ? <>
          <p>{zh ? "我的校订" : "My correction"} · v{result.revision}</p><pre dir="auto" data-reading>{result.correctedText}</pre>
          <details><summary>{zh ? "机器识别的原文" : "Original machine reading"}</summary>{result.text.trim() ? <pre dir="auto">{result.text}</pre> : <p>{zh ? "未识别出文字。" : "No text was detected."}</p>}</details>
        </> : <pre dir="auto" data-reading>{result.text}</pre>}
        {boxes.length > 0 && frameStyle && <label>
          {zh ? "在原页定位机器识别行" : "Locate an OCR line on the original"}
          <select value={lineIndex} disabled={scanning} onChange={event => void locateLine(Number(event.target.value))}>
            <option value={-1}>{zh ? "选择原始识别行" : "Select an original OCR line"}</option>
            {boxes.map((box, index) => <option key={box.start} value={index}>
              {index + 1}. {result.analysis?.regions.find(region => region.start === box.start)?.review && (zh ? "待核对 · " : "Review · ")}{result.text.slice(box.start, box.end)}
            </option>)}
          </select>
        </label>}
        {frame && frameStyle && selected && createPortal(
          <div className="pdf-reader__ocr-location" style={frameStyle} aria-hidden="true">
            <span style={{left: `${selected.x * 100}%`, top: `${selected.y * 100}%`, width: `${selected.width * 100}%`, height: `${selected.height * 100}%`}}/>
          </div>, frame.sheet)}
        {draft ? <>
          <label>{zh ? "私人校订文字" : "Private correction"}<textarea ref={draftField} autoFocus rows={8} maxLength={OCR_ENGINE_MAX_TEXT_UNITS} value={draft.text} disabled={saving}
            onChange={event=>setDraft({...draft,text:event.target.value})}/></label>
          {!region && handle && compute?.readPageOcr && result.savedRegions?.length && !saving && draft.revision===result.revision ?
            <CompareRegion key={JSON.stringify([handle,physicalPage,result.revision])} areas={result.savedRegions}
              handle={handle} page={physicalPage} read={compute.readPageOcr} frame={frame} zh={zh}
              field={draftField} insert={text=>setDraft({...draft,text})}/> : null}
          {draft.revision !== result.revision && result.revision !== undefined && <button type="button"
            onClick={()=>setDraft({...draft,revision:result.revision!})}>{zh ? "已核对最新版本，保留草稿" : "Reviewed latest version, keep draft"}</button>}
          <button type="button" disabled={saving || draft.revision!==result.revision || draft.text===(result.correctedText ?? result.text)}
            onClick={()=>void saveCorrection()}>{zh ? "保存私人校订" : "Save private correction"}</button>
          <button type="button" disabled={saving} onClick={()=>{setDraft(null);setMessage("");}}>{zh ? "取消" : "Cancel"}</button>
        </> : <>
          {compute?.correctPageOcr && result.revision !== undefined && <button type="button" disabled={scanning} onClick={()=>{
            setMessage("");setDraft({text:result.correctedText ?? result.text,revision:result.revision!,region});
          }}>{region ? (zh ? "校订选区文字" : "Correct this area") : (zh ? "校订本页文字" : "Correct this page")}</button>}
          {!region && !review && !scanning && hasSearchableOcrPage(result) && contribution?.(result.correctedText ?? (result.truncated ? undefined : result.text))}
          {onAsk && hasSearchableOcrPage(result) && <button type="button" className="button button--small"
            onClick={()=>onAsk(result.correctedText === undefined ? undefined : result.revision)}>
            {!askOnce ? (zh ? "就这一页提问" : "Ask about this page") : result.correctedText !== undefined ? (zh ? "用我的校订提问一次" : "Ask once with my correction") :
              (zh ? "用识别文字提问一次" : "Ask once with this text")}
          </button>}
        </>}
      </> : <>
        <p role="status">{!handle ? (zh?"识别时会将原件保存到本机。":"Scanning saves the original on this device.") : result.state === "empty"
          ? region ? (zh ? "所选区域尚未识别。" : "This area has no saved OCR reading.") : (zh ? "这一页还没有识别过。" : "This page has not been read yet.")
          : (zh ? "暂时读不到已保存的文字，请检查原件是否还能打开。" : "The saved text cannot be read. Check that the original still opens.")}</p>
        {handle && result.state === "unavailable" && <button type="button" disabled={scanning} className="button button--small" onClick={() => setAttempt(value => value + 1)}>{zh ? "重新读取" : "Retry"}</button>}
      </>}
    {canScan && !draft && <>
      <OcrOptions strategy={strategy} methods={methods} pages={1} disabled={scanning} onChange={setChoice} zh={zh}/>
      {available && <button type="button" disabled={scanning || !scanReady} onClick={() => void recognize()}>
        {scanning ? (zh ? "正在识别…" : "Reading…") : result?.state === "ready" ? (zh ? "重新识别" : "Read again") :
          region ? (zh ? "识别选区" : "Read the selected area") : (zh ? "识别这一页" : "Read this page")}
      </button>}
    </>}
    {message && <p role="status">{message}</p>}
  </div>;
}

function CompareRegion({areas,handle,page,read,frame,zh,field,insert}:{
  areas:ReaderOcrRegion[]; handle:string; page:number; read:PanelProps["read"]; frame:PanelProps["frame"]; zh:boolean;
  field:React.RefObject<HTMLTextAreaElement | null>; insert:(text:string)=>void;
}) {
  const [area,setArea]=useState<ReaderOcrRegion>();
  const [source,setSource]=useState<Extract<DesktopPageOcr,{state:"ready"}>>();
  const [message,setMessage]=useState("");
  const [checking,setChecking]=useState(false);
  const excerpt=useRef<HTMLTextAreaElement>(null);
  const intent=useRef(0);
  useEffect(()=>()=>{intent.current++;},[]);
  async function lookup(region:ReaderOcrRegion) {
    const row=await read(handle,page,region).catch(()=>null);
    return row?.state==="ready" && row.physicalPage===page && row.region?.join()===region.join() ? row : undefined;
  }
  const unavailable=zh?"区域录文暂不可用，请重新选择。":"Area reading unavailable. Select the area again.";
  async function select(region?:ReaderOcrRegion) {
    const id=++intent.current;
    setArea(region);setSource(undefined);setMessage("");
    if (!region) return;
    const row=await lookup(region);
    if (id!==intent.current) return;
    setSource(row);
    if (!row) setMessage(unavailable);
  }
  async function add() {
    const ref=excerpt.current, dest=field.current;
    if (!area || !source || !ref || !dest || checking) return;
    const text=ref.value.slice(ref.selectionStart,ref.selectionEnd);
    if (!text.trim()) return setMessage(zh?"请先在区域录文中选中文字。":"Select text in the area reading first.");
    const at=dest.selectionStart, before=dest.value;
    if (dest.selectionEnd!==at) return setMessage(zh?"请在整页草稿中单击插入位置，避免覆盖选中文字。":"Place the cursor in the page draft without selecting text.");
    const next=before.slice(0,at)+text+before.slice(at);
    if (next.length>OCR_ENGINE_MAX_TEXT_UNITS || !next.isWellFormed()) return setMessage(zh?"请缩短选文或检查字符边界。":"Shorten the excerpt or check the character boundaries.");
    const id=++intent.current;
    setChecking(true);
    const fresh=await lookup(area);
    if (id!==intent.current) return;
    setChecking(false);
    if (!fresh || fresh.revision!==source.revision || fresh.text!==source.text || fresh.correctedText!==source.correctedText) {
      setSource(fresh);
      return setMessage(fresh ? (zh?"区域录文已更新，请重新核对并选择。":"Area reading changed. Check it and select again.") : unavailable);
    }
    if (dest.value!==before || dest.selectionStart!==at || dest.selectionEnd!==at ||
        ref.value.slice(ref.selectionStart,ref.selectionEnd)!==text) {
      return setMessage(zh?"草稿或选区已变化，请重新核对。":"Draft or selection changed. Check it again.");
    }
    dest.focus();
    dest.setRangeText(text,at,at,"end");
    insert(next);
    setMessage(zh?"已插入草稿，核对后请保存。":"Inserted into the draft. Review before saving.");
  }
  return <div className="pdf-reader__compare-region">
    <label>{zh?"对照区域":"Compare area"} <select disabled={checking} value={area?.join()??""}
      onChange={event=>void select(areas.find(item=>item.join()===event.target.value))}>
      <option value="">{zh?"选择已识别区域":"Choose a saved area"}</option>
      {areas.map((item,i)=><option key={item.join()} value={item.join()}>{zh?"区域":"Area"} {i+1}</option>)}
    </select></label>
    {area && source && <>
      <RegionMark frame={frame} shown={area}/>
      <label>{source.correctedText!==undefined ? (zh?"区域校订":"Corrected area") : (zh?"区域识别文字":"Area reading")}
        <textarea key={area.join()+":"+source.revision} ref={excerpt} readOnly rows={4} dir="auto" value={source.correctedText??source.text}/>
      </label>
      <small>{zh?"先在整页草稿中定位光标，再选取上方需要补入的文字。":"Place the cursor in the page draft, then select the missing text above."}</small>
      <button type="button" disabled={checking} onClick={()=>void add()}>{zh?"将选文插入草稿":"Insert selection into draft"}</button>
    </>}
    {message && <p role="status">{message}</p>}
  </div>;
}
