import type { ManuscriptCitationStyle, ManuscriptDocumentV1 } from "../../backend/src/contracts/manuscripts.ts";
import type { ManuscriptDetailView } from "./manuscript-api.ts";
import { withHandleStore } from "./file-source-recovery.ts";

export interface StoredDraft {
  readonly authoredReview?: ManuscriptDetailView["authoredReview"];
  readonly accountId?: string;
  readonly revision: number;
  readonly savedAt: string;
  readonly title: string;
  readonly citationStyle: ManuscriptCitationStyle;
  readonly doc: ManuscriptDocumentV1;
}

// Array keys cannot collide with the string keys for file and directory handles.
const keyFor = (id:string, account?:string) => ["manuscript-draft",account ?? "",id];
const legacyKey = (id:string) => "academiccloud.manuscript.draft."+id;
const pending = new Map<string, Promise<unknown>>();

// Finish each transaction before a later save, discard or reopen of the same draft.
function ordered<T>(key:string[], work:()=>Promise<T>):Promise<T> {
  const name=JSON.stringify(key);
  const prior=pending.get(name);
  const result=prior ? prior.then(work,work) : work();
  pending.set(name,result);
  const release=()=>{ if (pending.get(name)===result) pending.delete(name); };
  void result.then(release,release);
  return result;
}

function readable(value:unknown,account?:string):value is StoredDraft {
  const draft=value as Partial<StoredDraft>|null;
  return !!draft && draft.accountId===account &&
    typeof draft.title==="string" && typeof draft.citationStyle==="string" &&
    draft.doc?.schemaVersion===1 && Array.isArray(draft.doc.blocks);
}

function legacyDraft(id:string,account?:string) {
  try {
    const raw=window.localStorage.getItem(legacyKey(id));
    const value:unknown=raw && JSON.parse(raw);
    return readable(value,account) ? value : null;
  } catch { return null; }
}

async function discard(id:string,account?:string) {
  if (typeof indexedDB!=="undefined")
    await withHandleStore("readwrite",store=>store.delete(keyFor(id,account)));
  if (legacyDraft(id,account)) window.localStorage.removeItem(legacyKey(id));
}

export function clearStoredDraft(id:string,account?:string) {
  return ordered(keyFor(id,account),()=>discard(id,account)).catch(()=>{ /* Retry on the next matching open. */ });
}

export function recoverableManuscriptDraft(ms:ManuscriptDetailView,account?:string) {
  const key=keyFor(ms.id,account);
  return ordered(key,async()=>{
    const saved=await withHandleStore<StoredDraft>("readonly",store=>store.get(key));
    const draft=readable(saved,account) ? saved : legacyDraft(ms.id,account);
    if (draft && draft.title===ms.title && draft.citationStyle===ms.citationStyle &&
        JSON.stringify(draft.doc)===JSON.stringify(ms.content)) {
      await discard(ms.id,account).catch(()=>{});
      return null;
    }
    return draft;
  });
}

export function writeStoredDraft(id:string,draft:StoredDraft,verify=false):Promise<boolean> {
  const key=keyFor(id,draft.accountId);
  return ordered(key,async()=>{
    if (typeof indexedDB==="undefined") {
      const legacy=legacyKey(id);
      if (window.localStorage.getItem(legacy) && !legacyDraft(id,draft.accountId)) return false;
      const value=JSON.stringify(draft);
      window.localStorage.setItem(legacy,value);
      return !verify || window.localStorage.getItem(legacy)===value;
    }
    if (!await withHandleStore("readwrite",store=>store.put(draft,key))) return false;
    if (verify) {
      const copy=await withHandleStore<StoredDraft>("readonly",store=>store.get(key));
      if (JSON.stringify(copy)!==JSON.stringify(draft)) return false;
    }
    return true;
  }).catch(()=>false);
}
