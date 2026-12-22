import { isDeepStrictEqual } from "node:util";
import type { WordReview, WordReviewComment, WordReviewRevision } from "@academiccloud/compute-contracts/manuscript-types";
import type { AuthoredReview } from "../contracts/manuscripts.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import { ManuscriptError } from "./validation.js";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const groups = ["comments","revisions"] as const;
const ids = {type:"array",maxItems:10000,items:{type:"string",pattern:uuid.source}};
export const authoredReviewSchema = {type:"object",additionalProperties:false,required:groups,
  properties:{comments:ids,revisions:ids}};

function invalid():never { throw new ManuscriptError("invalid_input","invalid_review_authorship"); }

function claims(input:unknown):AuthoredReview {
  if (!input || typeof input!=="object" || Object.keys(input).some(k=>k!=="comments" && k!=="revisions")) invalid();
  const value=input as AuthoredReview;
  for (const key of groups) {
    const entries=value[key];
    if (!Array.isArray(entries) || entries.length>10000 || new Set(entries).size!==entries.length ||
        !entries.every(id=>typeof id==="string" && uuid.test(id))) invalid();
  }
  return value;
}

export function readAuthorship(json:string|null|undefined) {
  return json ? claims(JSON.parse(json)) : undefined;
}

type Entry=WordReviewComment|WordReviewRevision;
function sameEntry(a:Entry,b:Entry,typing=false) {
  if (a.id!==b.id || a.author!==b.author || a.date!==b.date || a.dateUtc!==b.dateUtc) return false;
  if ("kind" in a) return "kind" in b && a.kind===b.kind && a.paragraphBreak===b.paragraphBreak &&
    isDeepStrictEqual(a.formatChange,b.formatChange) &&
    (a.paragraphBreak===undefined || a.anchor.blockId===b.anchor.blockId) && (typing || a.text===b.text);
  return !("kind" in b) && a.parentId===b.parentId && a.text===b.text;
}

// For undo after a save, inspect only versions recording one of the missing
// authored IDs. The account that saved an arbitrary Word file proves nothing.
export function previousAuthorship(db:SqliteDatabase, account:string, manuscript:string) {
  return (group:keyof AuthoredReview, missing:Map<string,Entry>)=>{
    const recovered=new Set<string>();
    const versions=db.prepare<[string,string,string,string],{content_json:string;authored_review_json:string}>(`
      SELECT content_json,authored_review_json FROM research_manuscript_revisions
      WHERE account_id=? AND manuscript_id=? AND authored_review_json IS NOT NULL
      AND EXISTS(SELECT 1 FROM json_each(authored_review_json,?) WHERE value IN (SELECT value FROM json_each(?)))
      ORDER BY revision DESC`).iterate(account,manuscript,"$."+group,JSON.stringify([...missing.keys()]));
    for (const row of versions) {
      const owned=new Set(readAuthorship(row.authored_review_json)?.[group]);
      const review:WordReview|undefined=JSON.parse(row.content_json).wordReview;
      for (const old of review?.[group] ?? []) {
        const item=missing.get(old.id);
        if (item && owned.has(old.id) && sameEntry(old,item)) {
          recovered.add(old.id);
          missing.delete(old.id);
        }
      }
      if (!missing.size) break;
    }
    return recovered;
  };
}

// The account comes from the authenticated draft or edition, never a field
// inside the document. Only a new signed-in editing action can add authorship.
export function reviewAuthorship(next:WordReview|undefined, prior?:WordReview, owned?:AuthoredReview,
  action?:{login:string|null;ids:unknown}, recover?:ReturnType<typeof previousAuthorship>):AuthoredReview|undefined {
  const requested=action && claims(action.ids);
  if (!owned && !requested && !recover) return;
  const result={comments:[] as string[],revisions:[] as string[]};
  for (const group of groups) {
    const current=next?.[group] ?? [];
    const explicit=new Set(requested?.[group]);
    const previous=new Map<string,Entry>();
    for (const item of prior?.[group] ?? []) previous.set(item.id,item);
    const verified=new Set(owned?.[group]);
    const missing=new Map<string,Entry>();
    for (const item of current) {
      const old=previous.get(item.id);
      // Sync replays all verified IDs. Only a current login can sign new text.
      const signing=explicit.has(item.id) && action?.login!=null && item.author===action.login;
      const kept=old && verified.has(item.id) && sameEntry(old,item,signing);
      if (kept || (!old && signing)) {
        explicit.delete(item.id);
        result[group].push(item.id);
      } else if (recover && uuid.test(item.id) && (!old || (verified.has(item.id) && explicit.has(item.id)))) {
        missing.set(item.id,item);
      }
    }
    if (recover && missing.size) {
      const restored=recover(group,missing);
      for (const id of restored) explicit.delete(id);
      result[group].push(...restored);
    }
    if (explicit.size) invalid();
    result[group].sort();
  }
  return result.comments.length || result.revisions.length ? result : undefined;
}
