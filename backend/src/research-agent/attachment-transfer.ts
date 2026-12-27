import {createHash} from "node:crypto";
import {getHeapStatistics} from "node:v8";
import {freemem} from "node:os";
import type {ResearchAgentPrincipal} from "./store.js";
import type {ResearchAttachment} from "./contracts.js";

export type AttachmentPart = {requestId:string; index:number; text:string};
export type AttachmentManifest = Omit<ResearchAttachment,"text"> & {parts:number;digest:string};
type Pending = {chunks:string[]; bytes:number; expiry:NodeJS.Timeout};
export class AttachmentTransferError extends Error {
  constructor(readonly status:409|507) { super(status===507?"attachment_resource_unavailable":"attachment_part_unconfirmed"); }
}

// Private to a single server instance. An interrupted transfer can be resent
// under the original request id. No partial file enters durable chat storage.
export class AttachmentTransfers {
  private pending = new Map<string,Pending>();
  private reserved=0;
  private key(p:ResearchAgentPrincipal,id:string,requestId:string) {
    return JSON.stringify([p.accountId,p.authRevision,id,requestId]);
  }
  private remove(key:string) {
    const upload=this.pending.get(key);
    if (!upload) return;
    clearTimeout(upload.expiry);
    this.reserved-=upload.bytes;
    this.pending.delete(key);
  }
  clear() { for (const key of this.pending.keys()) this.remove(key); }
  append(p:ResearchAgentPrincipal,id:string,{requestId,index,text}:AttachmentPart) {
    const key=this.key(p,id,requestId);
    const upload=this.pending.get(key);
    if (!text.isWellFormed() || index>(upload?.chunks.length??0)) throw new AttachmentTransferError(409);
    if (upload && index<upload.chunks.length) {
      if (upload.chunks[index]!==text) throw new AttachmentTransferError(409);
      upload.expiry.refresh();
      return;
    }
    // Reserve room for the decoded string, join, UTF-8 conversion and SQLite
    // copies. Avoid allocating from any client-declared total length.
    const bytes=Math.max(2*text.length,Buffer.byteLength(text))+128;
    const heap=getHeapStatistics();
    if ((this.reserved+bytes)*5>Math.min(heap.total_available_size,freemem())) {
      this.remove(key);
      throw new AttachmentTransferError(507);
    }
    const current=upload??{chunks:[] as string[],bytes:0,expiry:setTimeout(()=>this.remove(key),15*60_000).unref()};
    current.chunks.push(text);
    current.bytes+=bytes;
    this.reserved+=bytes;
    current.expiry.refresh();
    this.pending.set(key,current);
  }
  assemble(p:ResearchAgentPrincipal,id:string,requestId:string,file:AttachmentManifest):ResearchAttachment {
    const key=this.key(p,id,requestId);
    const upload=this.pending.get(key);
    const {parts,digest,...metadata}=file;
    if (!upload || upload.chunks.length!==parts) throw new AttachmentTransferError(409);
    let text:string;
    try { text=upload.chunks.join(""); }
    catch { this.remove(key); throw new AttachmentTransferError(507); }
    if (createHash("sha256").update(text).digest("hex")!==digest) throw new AttachmentTransferError(409);
    this.remove(key);
    return {...metadata,text};
  }
}
