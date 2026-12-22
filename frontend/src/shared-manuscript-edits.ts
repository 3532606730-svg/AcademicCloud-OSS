import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  DEFAULT_MANUSCRIPT_PAGE_SETTINGS, validManuscriptFigure, validManuscriptTableGrid, validManuscriptTocSettings,
  validWordReview,
} from "@academiccloud/compute-contracts/manuscript-types";
import { validFootnoteLayout } from "@academiccloud/compute-contracts/manuscript-footnote-layout";
import { isSectionSettings, pageGeometry } from "@academiccloud/compute-contracts/manuscript-page-layout";
import { mergeManuscriptEdits, type SharedManuscriptBlock as Block } from "../../backend/src/contracts/shared-manuscript-edits.ts";
import { ApiError, type AcademicCloudApi } from "./api.ts";
import { desktopHost, type DesktopSharedDraft } from "./desktop-host.ts";
import type { SharedManuscriptEditionView as Edition, SharedManuscriptRevisionView as Revision } from "./scholarly-v2-api.ts";
import type { ManuscriptDocumentV1 } from "./manuscript-api.ts";

type Document = Edition["document"];
export type Pending = {
  document?: Document;
  documentConflict?: boolean;
  base: Edition;
  changes: Map<string, Block>;
  conflicts: ReturnType<typeof mergeManuscriptEdits>["conflicts"];
};

// The Word adapter and Core can serialize the same properties in different orders.
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((v,i) => same(v,b[i]));
  if (Array.isArray(b)) return false;
  const left = a as Record<string, unknown>, right = b as Record<string, unknown>;
  return Object.keys(left).every(key => same(left[key],right[key])) &&
    Object.keys(right).every(key => right[key] === undefined || Object.hasOwn(left,key));
}

type WordBlock = ManuscriptDocumentV1["blocks"][number];
type Page = ManuscriptDocumentV1["pageSettings"];

function projectedPage(document: Document): Page {
  const raw = document.pageSettings as Partial<Page> | undefined;
  if (!raw) return DEFAULT_MANUSCRIPT_PAGE_SETTINGS;
  return Object.keys(DEFAULT_MANUSCRIPT_PAGE_SETTINGS).every(key => Object.hasOwn(raw,key))
    ? raw as Page : {...DEFAULT_MANUSCRIPT_PAGE_SETTINGS,...raw};
}

function supported(block: WordBlock) {
  const inline = (nodes:unknown) => Array.isArray(nodes) && nodes.every(node => typeof node?.text === "string" &&
    (node.type === "text" || (node.type === "footnote" && typeof node.id === "string" && node.id &&
      (node.layout === undefined || validFootnoteLayout(node.layout)))));
  switch (block.type) {
    case "paragraph": case "blockquote": return inline(block.children);
    case "heading": return [1,2,3].includes(block.level) && inline(block.children);
    case "list": return Array.isArray(block.items) && block.items.length > 0 && block.items.every(inline);
    case "table": return Array.isArray(block.rows) && block.rows.length > 0 &&
      block.rows.every(row => Array.isArray(row) && row.length > 0 && row.every(cell => typeof cell === "string" || inline(cell))) &&
      validManuscriptTableGrid(block);
    case "figure": return validManuscriptFigure(block);
    case "toc": {
      const {minLevel,maxLevel,pageNumbers,hyperlinks} = block;
      return validManuscriptTocSettings({minLevel,maxLevel,pageNumbers,hyperlinks});
    }
    case "page_break": return !block.section || isSectionSettings(block.section);
    default: return false;
  }
}

// Never save the display projection of an older or unsupported document.
export function sharedWordDocument(document: Document, zh: boolean): {doc:ManuscriptDocumentV1; legacy:boolean} {
  let legacy = document.schemaVersion !== 1;
  let pageSettings = projectedPage(document);
  try {
    pageGeometry(pageSettings);
    if (typeof pageSettings.fontFamily !== "string" || !Number.isFinite(pageSettings.fontSizePt)) throw new Error();
  } catch {
    legacy = true;
    pageSettings = DEFAULT_MANUSCRIPT_PAGE_SETTINGS;
  }
  const ids = new Set<string>();
  const source = document.blocks as unknown as readonly WordBlock[];
  const blocks = source.map((block,i): WordBlock => {
    let id = block?.id;
    if (typeof id !== "string" || !id || ids.has(id)) {
      legacy = true;
      id = "legacy-" + i;
      while (ids.has(id)) id += "-";
    }
    ids.add(id);
    if (block && supported(block)) return block.id === id ? block : {...block,id};
    legacy = true;
    const raw = document.blocks[i];
    const inline = Array.isArray(raw?.children) && raw.children.map(run =>
      typeof run?.text !== "string" ? "" : run.type === "footnote" ? "["+run.text+"]" : run.text).join("");
    const label = [inline,raw?.text,raw?.caption,raw?.alt].find(value => typeof value === "string" && value.length);
    const text = typeof label === "string" ? label : raw?.type === "figure"
      ? (zh ? "［图片无法显示］" : "[Image unavailable]")
      : (zh ? "［此内容暂不支持显示］" : "[Unsupported content]");
    return {id,type:"paragraph",children:[{type:"text",text}]};
  });
  const wordReview = document.wordReview;
  const doc:ManuscriptDocumentV1 = {schemaVersion:1,pageSettings,blocks:legacy ? blocks : source};
  if (wordReview === undefined) return {doc,legacy};
  if (!validWordReview(wordReview,doc.blocks)) return {doc,legacy:true};
  return {doc:{...doc,wordReview},legacy};
}

const wordFields = new Set(["type","id","level","children","align","styleRole","paragraphFormat","firstLineIndent",
  "ordered","items","caption","headerRow","research","rows","columnWidthsTwips","tableFormat","columnSpans",
  "section","src","alt","widthTwips","heightTwips","minLevel","maxLevel","pageNumbers","hyperlinks"]);

function fromWord(base: Document, next: ManuscriptDocumentV1): Document {
  const raw = next as unknown as Document;
  const byId = new Map(base.blocks.map(block => [block.id,block]));
  const blocks = raw.blocks.map(block => {
    const prior = byId.get(block.id);
    if (!prior || prior === block) return block;
    const extras = Object.entries(prior).filter(([key]) => !wordFields.has(key) && !Object.hasOwn(block,key));
    return extras.length ? {...Object.fromEntries(extras),...block} : block;
  });
  const document = {...base,...raw,blocks} as Document & {pageSettings?:unknown};
  // A missing page setting supplies a display default, not an authored override.
  const settings = {...next.pageSettings} as Record<string,unknown>;
  const previous = base.pageSettings as Record<string,unknown> | undefined;
  for (const [key,value] of Object.entries(DEFAULT_MANUSCRIPT_PAGE_SETTINGS)) {
    if (!Object.hasOwn(previous ?? {},key) && same(settings[key],value)) delete settings[key];
  }
  if (Object.keys(settings).length || previous) document.pageSettings = settings;
  else delete document.pageSettings;
  return document;
}

function sameGrant(a: Edition, b: Edition) {
  return a.id === b.id && a.sharedId === b.sharedId && a.accessScope === b.accessScope &&
    a.permission === b.permission && a.invitation?.scope === b.invitation?.scope;
}

function materialize(pending: Pending): Document {
  const base = pending.base.document;
  return pending.document ?? { ...base, blocks: base.blocks.map(block => pending.changes.get(block.id) ?? block) };
}

function difference(base: Edition, document: Document): Pending {
  const {blocks: before, ...settings} = base.document;
  const {blocks, ...nextSettings} = document;
  if (!same(settings,nextSettings) || before.length !== blocks.length ||
      blocks.some((block,i) => before[i]?.id !== block.id || before[i]?.type !== block.type)) {
    return {base, document, changes:new Map(), conflicts:[]};
  }
  const changes = new Map<string,Block>();
  blocks.forEach((block,i) => { if (!same(before[i],block)) changes.set(block.id,block); });
  return {base, changes, conflicts:[]};
}

function reconcile(pending: Pending, latest: Edition, sent?: Pending): Pending | null {
  // Rediff from what was submitted, including undo and new blocks edited in flight.
  if (sent) pending = difference({...sent.base, document:materialize(sent)}, materialize(pending));
  const base = pending.base.document;
  if (pending.document) {
    if (same(pending.document, latest.document)) return null;
    // A full replacement cannot be replayed on top of an unseen revision.
    return {...pending, base:latest, documentConflict:pending.documentConflict || !same(base,latest.document)};
  }
  return reconcileBlocks(base.blocks, latest, [...pending.changes.values()], pending.conflicts.map(c => c.mine.id));
}

function reconcileBlocks(original: Document["blocks"], latest: Edition, local: Block[], conflicts: string[]) {
  // A disputed block has no accepted baseline. Refresh the comparison without
  // treating the last remote wording as permission to overwrite it.
  const disputed = new Set(conflicts);
  const blocks = disputed.size ? original.filter(block => !disputed.has(block.id)) : original;
  const merged = mergeManuscriptEdits({blocks}, latest.document, local, same);
  const changes = new Map<string, Block>();
  merged.document.blocks.forEach((block, i) => {
    if (block !== latest.document.blocks[i]) changes.set(block.id, block);
  });
  // Only a unique, identical remote block confirms a previously disputed edit.
  const unresolved = merged.conflicts.filter(({mine,theirs}) =>
    !disputed.has(mine.id) || !theirs || !same(mine,theirs));
  for (const { mine } of unresolved) changes.set(mine.id, mine);
  return changes.size ? { base: latest, changes, conflicts: unresolved } : null;
}

export function snapshotEdits(draft: Pending | null, edition: Edition) {
  return {
    revision:draft?.base.revision ?? edition.revision,
    original:draft?.base.document.blocks.filter(block => draft.changes.has(block.id)) ?? [],
    changes:draft ? [...draft.changes.values()] : [],
    conflicts:draft?.conflicts.map(c => c.mine.id) ?? [],
    ...(draft?.document && {document:draft.document, documentConflict:!!draft.documentConflict}),
  };
}

export function recoverEdits(saved:DesktopSharedDraft, edition:Edition): Pending | null {
  if (edition.permission && edition.permission !== "edit") return null;
  if (saved.document) {
    if (same(saved.document,edition.document)) return null;
    return {base:edition, document:saved.document, changes:new Map(), conflicts:[],
      documentConflict:!!saved.documentConflict || saved.revision !== edition.revision};
  }
  if (!saved.changes.length) return null;
  return reconcileBlocks(saved.original, edition, saved.changes, saved.conflicts);
}

export function useSharedProtection(accountId:string, edition:Edition|undefined, snapshot:DesktopSharedDraft|null,
  restore:(saved:DesktopSharedDraft)=>void, denied:()=>void) {
  const bridge = desktopHost()?.manuscripts;
  const scope = edition?.accessScope;
  const [status,setStatus] = useState<"idle"|"checking"|"writing"|"sealed"|"failed">("idle");
  const [handle,setHandle] = useState("");
  const present = useRef(false);
  const onOpen = useEffectEvent((saved:DesktopSharedDraft|null)=>{
    present.current = !!saved;
    if (saved && !snapshot) restore(saved);
  });
  const onDenied = useEffectEvent(denied);
  useLayoutEffect(()=>{
    setHandle(""); setStatus("idle");
    if (!edition || edition.permission==="view" || !scope || !bridge?.beginShared || !bridge.saveShared || !bridge.releaseShared) return;
    let live=true, token="";
    setStatus("checking");
    const release = () => { if (token) void bridge.releaseShared!(token).catch(()=>{}); };
    void bridge.beginShared({accountId,sharedId:edition.sharedId,editionId:edition.id,accessScope:scope}).then(result=>{
      if (result.kind==="ready") token=result.handle;
      if (!live) { release(); return; }
      if (result.kind==="denied") {onDenied();return;}
      if (result.kind!=="ready") {setStatus("failed");return;}
      onOpen(result.draft);
      setHandle(result.handle);
      setStatus("idle");
    }).catch(()=>{if(live)setStatus("failed");});
    return ()=>{live=false;release();};
  },[accountId,edition?.id,edition?.sharedId,edition?.permission,scope,bridge]);
  useLayoutEffect(()=>{
    if (!handle || !bridge?.saveShared || (!snapshot && !present.current)) return;
    let live=true;
    present.current = true;
    setStatus("writing");
    void bridge.saveShared(handle,snapshot).catch(()=>false).then(ok=>{
      if (!live) return;
      if (ok) present.current=!!snapshot;
      setStatus(!ok ? "failed" : snapshot ? "sealed" : "idle");
    });
    return ()=>{live=false;};
  },[bridge,handle,snapshot]);
  useLayoutEffect(()=>{
    if (!snapshot || status==="sealed") return;
    const warn=(event:BeforeUnloadEvent)=>{event.preventDefault();event.returnValue=true;};
    window.addEventListener("beforeunload",warn);
    return ()=>window.removeEventListener("beforeunload",warn);
  },[!!snapshot,status]);
  function checkSession() {
    // Project details omit permission. The host verifies edit rights from /access.
    const permission = edition?.sharedId ? (edition.permission ?? "edit") : edition?.permission;
    if (!handle || (permission !== "edit" && permission !== "comment") ||
        !bridge?.checkSharedSession || status === "failed") return null;
    return bridge.checkSharedSession(handle,permission).catch(()=>false);
  }
  return {status, checkSession, discard:()=>{if(handle) void bridge?.saveShared?.(handle,null).catch(()=>{});}};
}

export function useManuscriptEdits(
  api: AcademicCloudApi["scholarlyV2"], account: string, edition: Edition | undefined,
  update: (edition: Edition, revision?: Revision) => void, close: (offline: boolean) => void,
  suspended: boolean, manual = false,
) {
  const [draft, setDraft] = useState<Pending | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const [composing, setComposing] = useState(false);
  const [summary, setSummary] = useState("");
  const generation = useRef(0);
  const writing = useRef(false);

  function pause() {
    generation.current++;
    writing.current = false;
    setSaving(false);
    setFailed(false);
    setComposing(false);
  }
  function reset() {
    pause();
    setDraft(null);
    setSummary("");
  }
  function resume(latest: Edition, saved?: Pending | null) {
    setDraft(current => {
      const pending = saved === undefined ? current : saved;
      if (pending && !sameGrant(pending.base,latest)) return null;
      return pending && pending.base.revision < latest.revision
        ? reconcile(pending, latest) : pending;
    });
  }
  useLayoutEffect(() => {
    reset();
    return () => { generation.current++; };
  }, [api, account, edition?.id, edition?.sharedId, edition?.accessScope, edition?.permission, edition?.invitation?.scope]);

  const document = useMemo(() => draft && edition && sameGrant(draft.base,edition)
    ? materialize(draft) : edition?.document, [draft,edition]);

  function editDocument(next: ManuscriptDocumentV1) {
    if (!edition || (edition.permission && edition.permission !== "edit")) return;
    const inFlight = writing.current;
    setDraft(previous => {
      if (previous?.documentConflict || previous?.conflicts.length) return previous;
      const base = previous?.base ?? edition;
      const pending = difference(base, fromWord(base.document,next));
      if (pending.document || pending.changes.size) return pending;
      // Undo during a write is still an edit against the version being submitted.
      return inFlight ? {...pending, document:pending.base.document} : null;
    });
  }

  function decide(id: string, useMine: boolean) {
    setDraft(previous => {
      if (!previous) return null;
      const changes = new Map(previous.changes);
      if (!useMine) changes.delete(id);
      const conflicts = previous.conflicts.filter(conflict => conflict.mine.id !== id);
      return changes.size ? { ...previous, changes, conflicts } : null;
    });
  }

  async function save() {
    if (suspended || !api || !draft || !edition || !sameGrant(draft.base,edition) ||
        draft.documentConflict || draft.conflicts.length || composing || writing.current) return;
    const ticket = generation.current;
    const { id, sharedId, revision } = draft.base;
    writing.current = true;
    setSaving(true);
    setFailed(false);
    try {
      const result = await api.saveSharedManuscript(sharedId, id, account, {
        expectedRevision: revision,
        ...(draft.document ? {document:draft.document} : {changes:[...draft.changes.values()]}), ...(summary.trim() && {summary: summary.trim()}),
        ...(draft.base.accessScope && {accessScope:draft.base.accessScope}),
      });
      if (ticket !== generation.current) return;
      if (!sameGrant(draft.base,result.edition)) { close(false); return; }
      update(result.edition, result.revision);
      setDraft(current => current && current !== draft ? reconcile(current, result.edition, draft) : null);
      setSummary(current => current === summary ? "" : current);
    } catch (error) {
      if (ticket !== generation.current) return;
      if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
        close(false);
      } else if (error instanceof ApiError && error.status === 409) {
        try {
          const latest = await api.getSharedEdition(account, sharedId, id);
          if (ticket !== generation.current) return;
          if (!sameGrant(draft.base,latest)) { close(false); return; }
          if (latest.revision <= revision) { setFailed(true); return; }
          update(latest);
          setDraft(current => current && reconcile(current, latest));
        } catch (readError) {
          if (ticket !== generation.current) return;
          if (readError instanceof ApiError && [401, 403, 404].includes(readError.status)) close(false);
          else setFailed(true);
        }
      } else setFailed(true);
    } finally {
      if (ticket === generation.current) {
        writing.current = false;
        setSaving(false);
      }
    }
  }

  const autosave = useEffectEvent(save);
  useEffect(() => {
    if (manual || suspended || !draft || draft.documentConflict || draft.conflicts.length || saving || failed || composing) return;
    const timer = window.setTimeout(() => void autosave(), 1250);
    return () => window.clearTimeout(timer);
  }, [draft, saving, failed, composing, summary, suspended, manual]);

  return { draft, document, editDocument, save, saving, failed, decide, reset, pause, resume, summary, setSummary, setComposing, composing };
}
