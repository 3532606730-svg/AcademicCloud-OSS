import { completeOcrReview, type OcrReviewCheck } from "@academiccloud/compute-contracts";
import { createHash, randomUUID } from "node:crypto";
import type { Persistence } from "../persistence/contracts.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import type { SqliteDocumentTextRepository } from "../persistence/sqlite/document-text-repository.js";
import { ACTIVE_LIBRARY_HOLDINGS } from "../persistence/sqlite/library-holdings.js";
import { libraryAccess } from "../library/access.js";
import { LocalOcrError } from "./model.js";
import type { LocalOcrService } from "./service.js";

export interface Policy {enabled:boolean;autoApprove:boolean;profileId:string;modelId:string;maxChanges:number;maxCalls:number;budgetMicros:number;revision:number}
export interface ReviewBinding {sourceId:string;physicalPage:number;digest:string;revision:number;imageDigest:string;reviewId?:string}
export interface ReviewResult extends ReviewBinding {
  model:string;profileId:string;reason:string;risks:string[];verdict:"match"|"mismatch"|"uncertain";
  reviewId:string;originalDigest:string;verified?:OcrReviewCheck[];
}

// Automatic publication is limited to a few spacing or typographic punctuation substitutions.
// Any word, ideograph, digit, line break, order or length change requires a human decision.
export function minorCorrection(before:string,after:string,max:number) {
  if (!before.trim() || before.length!==after.length || before.length>16000) return false;
  let changes=0;
  const groups=[",，", ".．", ":：", ";；", " 　", "？?", "！!"];
  const source=Array.from(before), candidate=Array.from(after);
  if (source.length!==candidate.length) return false;
  for (let i=0;i<source.length;i++) {
    if (source[i]===candidate[i]) continue;
    if (++changes>max || !groups.some(g=>g.includes(source[i]!) && g.includes(candidate[i]!))) return false;
    // Decimal, grouping and time separators can change the interpretation of a figure.
    if (/\p{N}/u.test(source[i-1] ?? "") && /\p{N}/u.test(source[i+1] ?? "")) return false;
  }
  return changes>0 && changes*20<=source.length;
}
type Page = {resourceId:string; sourceId:string; physicalPage:number};
export type Submission = Page & {clientRequestId:string; text:string; consent:true};
export type Decision = Omit<Page,"resourceId"> & {decision:"approve"|"reject"|"withdraw"|"revoke"|"restore"; expectedCurrent?:string|null; compared:boolean; digest:string};
export type Listing = Partial<Page> & {view:"review"|"pending"|"mine"|"history";after?:string};
type Row = {
  display_name?:string; id:string; account_id:string; contributor:string; library_id:string; file_id:string; source_id:string; physical_page:number;
  version:number; restored_from:string|null; base_id:string|null; text:string; digest:string; state:"pending"|"approved"|"rejected"|"withdrawn"|"revoked";
  created_at:string; reviewed_at:string|null; revoked_at:string|null;
};
function fail(code:LocalOcrError["code"]):never { throw new LocalOcrError(code); }
const REVIEW_WINDOW_MS=120_000;
const hash = (text:string) => createHash("sha256").update(text,"utf8").digest("hex");

export class OcrContributions {
  constructor(private db:SqliteDatabase, private persistence:Persistence,
    private ocr:Pick<LocalOcrService,"resolveAuthorizedPdfFile"|"requireSpace">,
    private index:Pick<SqliteDocumentTextRepository,"refreshIndex"|"researchPage">) {}

  private access(account:string, owner=false) {
    const repos=this.persistence.repositories;
    const actor=repos.accounts.findById(account);
    const library=repos.libraries.findDefault();
    if (!actor || !library) return fail("not_found");
    const access=libraryAccess(repos,library.id,actor);
    if (!access || (owner && !access.canCatalogue)) return fail("not_found");
    return {actor,library};
  }
  private checkPage(account:string, library:string, page:Page) {
    const {resource}=this.ocr.resolveAuthorizedPdfFile(account,page.resourceId,page.sourceId);
    if (resource.libraryId!==library || !this.persistence.repositories.libraries.findHoldingByFile(library,page.resourceId)) fail("not_found");
    if (!Number.isSafeInteger(page.physicalPage) || page.physicalPage<1 || page.physicalPage>1_000_000) fail("invalid_request");
    const bounds=this.db.prepare<[string,string],{pages:number|null}>(
      "SELECT max(page_count) AS pages FROM document_text_extractions WHERE file_id=? AND source_id=? AND state='succeeded'"
    ).get(page.resourceId,page.sourceId);
    if (bounds?.pages && page.physicalPage>bounds.pages) fail("invalid_request");
  }
  private current(file:string,source:string,page:number) {
    return this.db.prepare<[string,string,number],{id:string}>(
      "SELECT id FROM active_ocr_contributions WHERE file_id=? AND source_id=? AND physical_page=?"
    ).get(file,source,page)?.id ?? null;
  }
  private row(id:string) {
    return this.db.prepare<[string],Row>("SELECT * FROM ocr_contributions WHERE id=?").get(id) ?? fail("not_found");
  }
  private view(r:Row, review=false) {
    const info=review && this.db.prepare<[string],{outcome_json:string|null;recorded_at:string;model_id:string;
      auto_approve:number;max_changes:number;max_calls:number;budget_micros:number}>(`SELECT outcome_json,recorded_at,model_id,
      auto_approve,max_changes,max_calls,budget_micros
      FROM ocr_contribution_reviews JOIN ocr_review_policies USING(owner_id,file_id,source_id,revision) WHERE contribution_id=?`).get(r.id);
    const outcome=info && (info.outcome_json ? JSON.parse(info.outcome_json) :
      r.state!=="pending" || Date.parse(info.recorded_at)+REVIEW_WINDOW_MS<=Date.now() ? {approved:false,model:info.model_id,reason:"核验未完成，请人工审核。",risks:["unavailable"],verdict:"uncertain"} : undefined);
    const aiReview=info && outcome && {...outcome,autoApprove:!!info.auto_approve,grant:{
      startedAt:info.recorded_at,maxChanges:info.max_changes,maxCalls:info.max_calls,budgetMicros:info.budget_micros,
    }};
    const currentId=this.current(r.file_id,r.source_id,r.physical_page);
    const restorable=review && r.state==="revoked" && !this.db.prepare("SELECT 1 FROM ocr_contributions WHERE restored_from=?").get(r.id);
    return {...(r.display_name && {displayName:r.display_name}),...(restorable && {expectedCurrent:currentId}),...(r.restored_from && {restoredFrom:r.restored_from}),...(aiReview && {aiReview}),
      ...(info && !outcome && {reviewReserved:true}),id:r.id,libraryId:r.library_id,resourceId:r.file_id,sourceId:r.source_id,physicalPage:r.physical_page,
      text:r.text,digest:r.digest,contributor:r.contributor,version:r.version,state:r.state,createdAt:r.created_at,
      reviewedAt:r.reviewed_at,revokedAt:r.revoked_at,current:currentId===r.id};
  }
  submit(account:string,p:Submission) {
    return this.persistence.runInTransaction(()=>{
      const {actor,library}=this.access(account);
      if (p.consent!==true) fail("consent_required");
      if (!p.text.trim() || p.text.includes("\0") || !p.text.isWellFormed() || p.text.length>200_000) fail("invalid_request");
      this.checkPage(account,library.id,p);
      const old=this.db.prepare<[string,string],Row>("SELECT * FROM ocr_contributions WHERE account_id=? AND client_request_id=?").get(account,p.clientRequestId);
      if (old) {
        if (old.file_id!==p.resourceId || old.source_id!==p.sourceId || old.physical_page!==p.physicalPage || old.text!==p.text) fail("idempotency_conflict");
        return this.view(old);
      }
      this.ocr.requireSpace(account);
      const id=randomUUID();
      this.db.prepare(`INSERT INTO ocr_contributions(id,account_id,contributor,client_request_id,library_id,file_id,source_id,
        physical_page,version,base_id,text,digest,state,created_at)
        SELECT @id,@account,@name,@request,@library,@file,@source,@page,coalesce(max(version),0)+1,@base,@text,@digest,'pending',@now
        FROM ocr_contributions WHERE file_id=@file AND source_id=@source AND physical_page=@page`).run({
          id,account,name:actor.loginName,request:p.clientRequestId,library:library.id,file:p.resourceId,source:p.sourceId,
          page:p.physicalPage,base:this.current(p.resourceId,p.sourceId,p.physicalPage),text:p.text,digest:hash(p.text),now:new Date().toISOString()});
      return this.view(this.row(id));
    });
  }
  list(account:string,q:Listing) {
    return this.persistence.runInTransaction(()=>{
      const owner=q.view==="review" || q.view==="pending";
      const {library}=this.access(account,owner);
      const filtered=q.resourceId!==undefined || q.sourceId!==undefined || q.physicalPage!==undefined;
      if (filtered || q.view==="history") {
        if (!q.resourceId || !q.sourceId || !q.physicalPage) fail("invalid_request");
        this.checkPage(account,library.id,q as Page);
      }
      // Keep the original sort group in the cursor. A decision between requests
      // can move the anchor to history while older pending items still exist.
      const queue=q.view==="review";
      const key=queue ? "(c.state='pending'),c.rowid" : "c.rowid";
      const order=queue ? "(c.state='pending') DESC,c.rowid DESC" : "c.rowid DESC";
      const cursor=queue && q.after ? /^([01])_(.+)$/.exec(q.after) : null;
      if (queue && q.after && !cursor) fail("invalid_request");
      const params={account,library:library.id,view:q.view,file:q.resourceId??null,source:q.sourceId??null,page:q.physicalPage??null,
        rank:Number(cursor?.[1]??0),after:cursor?.[2]??q.after??null};
      const rows=this.db.prepare<[typeof params],Row>(`SELECT c.*,f.display_name FROM ocr_contributions c
        JOIN document_current_sources s ON s.file_id=c.file_id AND s.source_id=c.source_id
        JOIN files f ON f.id=c.file_id AND f.state='active'
        WHERE c.library_id=@library AND (@view='review' OR (@view='pending' AND c.state='pending')
          OR (@view='mine' AND c.account_id=@account)
          OR (@view='history' AND c.state IN ('approved','revoked')))
        AND (@file IS NULL OR (c.file_id=@file AND c.source_id=@source AND c.physical_page=@page))
        AND EXISTS (SELECT 1 ${ACTIVE_LIBRARY_HOLDINGS} WHERE libraries.id=c.library_id AND files.id=c.file_id)
        AND (@after IS NULL OR (${key})<(${queue ? "@rank," : ""}(SELECT rowid FROM ocr_contributions WHERE id=@after)))
        ORDER BY ${order} LIMIT 11`).all(params);
      const items=rows.slice(0,10).map(r=>
        this.view(q.view==="history" && r.state==="revoked" ? {...r,text:""} : r,owner));
      const last=rows[9];
      const prefix=queue && last ? Number(last.state==="pending")+"_" : "";
      return {items,nextAfter:rows.length>10 ? prefix+last!.id : null};
    });
  }
  policy(account:string,id:string,update?:Policy):Policy & {usedCalls:number} {
    return this.persistence.runInTransaction(()=>{
      const {actor,library}=this.access(account,true),r=this.row(id);
      if (library.id!==r.library_id) fail("not_found");
      this.checkPage(account,library.id,{resourceId:r.file_id,sourceId:r.source_id,physicalPage:r.physical_page});
      const last=this.db.prepare<[string,string,string],Policy & {authRevision:number}>(`SELECT enabled,auto_approve autoApprove,auth_revision authRevision,
        profile_id profileId,model_id modelId,max_changes maxChanges,max_calls maxCalls,budget_micros budgetMicros,revision FROM ocr_review_policies
        WHERE owner_id=? AND file_id=? AND source_id=? ORDER BY revision DESC LIMIT 1`).get(account,r.file_id,r.source_id);
      const revision=last?.revision ?? 0;
      const enabled=!!last?.enabled && last.authRevision===actor.authRevision;
      if (!update) {
        const usedCalls=enabled ? this.db.prepare<[string,string,string,number],{n:number}>(`SELECT count(*) AS n FROM ocr_contribution_reviews
          WHERE owner_id=? AND file_id=? AND source_id=? AND revision=?`).get(account,r.file_id,r.source_id,revision)!.n : 0;
        return {enabled,usedCalls,autoApprove:enabled && !!last?.autoApprove,revision,profileId:last?.profileId??"",
          modelId:last?.modelId??"",maxChanges:last?.maxChanges??2,maxCalls:last?.maxCalls??20,budgetMicros:last?.budgetMicros??0};
      }
      if (update.revision!==revision) fail("concurrent_change");
      if (typeof update.autoApprove!=="boolean" || (update.autoApprove && !update.enabled) ||
        !Number.isSafeInteger(update.budgetMicros) || update.budgetMicros<0 || update.budgetMicros>1_000_000_000 ||
        !Number.isInteger(update.maxCalls) || update.maxCalls<1 || update.maxCalls>10_000 || !Number.isInteger(update.maxChanges) || update.maxChanges<1 || update.maxChanges>10 ||
        (update.enabled && (!update.profileId.trim() || !update.modelId.trim()))) fail("invalid_request");
      this.db.prepare(`INSERT INTO ocr_review_policies(owner_id,auth_revision,file_id,source_id,revision,enabled,auto_approve,profile_id,model_id,max_changes,max_calls,budget_micros,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(account,actor.authRevision,r.file_id,r.source_id,revision+1,Number(update.enabled),Number(update.autoApprove),update.profileId,update.modelId,update.maxChanges,update.maxCalls,update.budgetMicros,new Date().toISOString());
      return {...update,revision:revision+1,usedCalls:0};
    });
  }

  reviewInput(account:string,id:string,b:ReviewBinding) {
    return this.persistence.runInTransaction(()=>{
      const policy=this.policy(account,id), r=this.row(id);
      if (!policy.enabled || policy.revision!==b.revision || r.state!=="pending" || b.digest!==r.digest ||
          r.source_id!==b.sourceId || r.physical_page!==b.physicalPage || r.base_id!==this.current(r.file_id,r.source_id,r.physical_page)) fail("concurrent_change");
      const page=this.index.researchPage(r.library_id,r.file_id,r.source_id,r.physical_page);
      const originalText=page && !page.truncated ? page.text : "";
      const reviewId=b.reviewId ?? randomUUID();
      const originalDigest=hash(originalText);
      if (b.reviewId!==undefined) {
        if (!this.db.prepare(`SELECT 1 FROM ocr_contribution_reviews WHERE contribution_id=? AND owner_id=? AND revision=?
          AND review_id=? AND image_digest=? AND source_page_digest=? AND outcome_json IS NULL AND recorded_at>?`)
          .get(id,account,b.revision,reviewId,b.imageDigest,originalDigest,new Date(Date.now()-REVIEW_WINDOW_MS).toISOString())) fail("concurrent_change");
      } else {
        // Reserve before inference, including interrupted or inconclusive attempts. A policy change
        // never retries an already reviewed contribution or recycles a previous model response.
        if (policy.usedCalls>=policy.maxCalls) fail("limit_exceeded");
        if (!this.db.prepare(`INSERT INTO ocr_contribution_reviews(contribution_id,owner_id,file_id,source_id,revision,
          source_page_digest,image_digest,review_id,recorded_at) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(contribution_id) DO NOTHING`)
          .run(id,account,r.file_id,r.source_id,b.revision,originalDigest,b.imageDigest,reviewId,new Date().toISOString()).changes) fail("concurrent_change");
      }
      return {reviewId,profileId:policy.profileId,modelId:policy.modelId,physicalPage:r.physical_page,text:r.text,
        originalText,originalDigest,maxChanges:policy.maxChanges,autoApprove:policy.autoApprove};
    });
  }

  review(account:string,id:string,result:ReviewResult) {
    return this.persistence.runInTransaction(()=>{
      const p=this.reviewInput(account,id,result),r=this.row(id);
      if (result.model!==p.modelId || result.profileId!==p.profileId || result.originalDigest!==p.originalDigest) fail("concurrent_change");
      const risks=[...result.risks];
      const verified=result.verified ?? [];
      if (!completeOcrReview(verified) && !risks.includes("unavailable")) risks.push("incomplete");
      if (!minorCorrection(p.originalText,p.text,p.maxChanges)) risks.push("manual_scope");
      // Renewing a grant or changing contributor must not override the Owner's decision on identical text.
      const prior=this.db.prepare<[string,string,number,string],{state:"rejected"|"revoked"}>(
        `SELECT state FROM ocr_contributions WHERE file_id=? AND source_id=? AND physical_page=?
          AND digest=? AND state IN ('rejected','revoked') ORDER BY version DESC LIMIT 1`
      ).get(r.file_id,r.source_id,r.physical_page,r.digest);
      if (prior) risks.push(prior.state);
      const approved=p.autoApprove && result.verdict==="match" && risks.length===0 && !!result.reason.trim();
      const outcome={approved,autoApprove:p.autoApprove,reason:result.reason,model:result.model,verified,risks,verdict:result.verdict};
      if (!this.db.prepare(`UPDATE ocr_contribution_reviews SET outcome_json=?,finished_at=?
        WHERE contribution_id=? AND review_id=? AND outcome_json IS NULL`).run(JSON.stringify(outcome),new Date().toISOString(),id,result.reviewId).changes)
        fail("concurrent_change");
      if (approved) this.decide(account,id,{decision:"approve",compared:true,sourceId:r.source_id,physicalPage:r.physical_page,digest:r.digest});
      return outcome;
    });
  }

  decide(account:string,id:string,d:Decision):ReturnType<OcrContributions["view"]> {
    return this.persistence.runInTransaction(()=>{
      const {library}=this.access(account,d.decision!=="withdraw");
      const r=this.row(id);
      if (r.library_id!==library.id || (d.decision==="withdraw" && r.account_id!==account)) fail("not_found");
      if (d.sourceId!==r.source_id || d.physicalPage!==r.physical_page || d.digest!==r.digest || hash(r.text)!==d.digest) fail("concurrent_change");
      if (d.decision!=="withdraw") this.checkPage(account,library.id,{resourceId:r.file_id,sourceId:r.source_id,physicalPage:r.physical_page});
      if (d.decision==="restore") {
        if (r.state!=="revoked" || !d.compared || d.expectedCurrent!==this.current(r.file_id,r.source_id,r.physical_page) ||
            this.db.prepare("SELECT 1 FROM ocr_contributions WHERE restored_from=?").get(id)) fail("concurrent_change");
        const successor=randomUUID();
        this.db.prepare(`INSERT INTO ocr_contributions(id,account_id,contributor,client_request_id,library_id,file_id,source_id,
          physical_page,version,base_id,text,digest,state,created_at,restored_from)
          SELECT ?,?,?,?,?,?,?,?,coalesce(max(version),0)+1,?,?,?,'pending',?,? FROM ocr_contributions
          WHERE file_id=? AND source_id=? AND physical_page=?`).run(successor,r.account_id,r.contributor,randomUUID(),r.library_id,
            r.file_id,r.source_id,r.physical_page,d.expectedCurrent,r.text,r.digest,new Date().toISOString(),id,r.file_id,r.source_id,r.physical_page);
        return this.decide(account,successor,{...d,decision:"approve"});
      }
      const next=({approve:"approved",reject:"rejected",revoke:"revoked",withdraw:"withdrawn"} as const)[d.decision];
      if (!next) fail("invalid_request");
      if (r.state===next) return this.view(r);
      if (r.state!==(next==="revoked"?"approved":"pending")) fail("concurrent_change");
      const now=new Date().toISOString();
      if (next==="approved") {
        if (d.compared!==true) fail("consent_required");
        if (this.current(r.file_id,r.source_id,r.physical_page)!==r.base_id) fail("concurrent_change");
        this.access(r.account_id);
        this.ocr.requireSpace(account);
        this.db.prepare(`INSERT INTO derived_page_text(id,file_id,source_id,physical_page,derivation,producer_revision,text,text_digest,truncated,recorded_at)
          VALUES (?,?,?,?,'donated_transcription',?,?,?,0,?)`).run(id,r.file_id,r.source_id,r.physical_page,id,r.text,r.digest,now);
      }
      if (next==="revoked") this.db.prepare("UPDATE ocr_contributions SET state=?,revoked_by=?,revoked_at=? WHERE id=?").run(next,account,now,id);
      else this.db.prepare("UPDATE ocr_contributions SET state=?,reviewer_id=?,reviewed_at=? WHERE id=?").run(next,account,now,id);
      if (next==="approved" && this.index.refreshIndex(1,id)!==1) fail("concurrent_change");
      return this.view(this.row(id));
    });
  }
}
