import { createHash, randomUUID } from "node:crypto";
import { constants, watch } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { SealedJsonStore } from "./sealed-store.mjs";

const pageSize = 128;
const maxScanned = 4096;
async function batchContract() {
  if (!process.versions.electron) return import(new URL("../../backend/src/contracts/bibliography-batches.ts", import.meta.url).href);
  const {app} = await import("electron");
  const base = app.isPackaged ? join(process.resourcesPath,"local-core") : join(app.getAppPath(),"..");
  return import(pathToFileURL(join(base,"backend/dist/contracts/bibliography-batches.js")).href);
}
const digest = value => createHash("sha256").update(value).digest("hex");
const fileType = name => /\.(?:bib|ris)$/iu.test(name);
const identity = stat => [stat.dev,stat.ino,stat.birthtimeNs].join(":");
const revision = stat => [identity(stat),stat.size,stat.mtimeNs,stat.ctimeNs].join(":");
const regular = stat => stat.isFile() && !stat.isSymbolicLink() && stat.ino>0n && stat.nlink===1n;
const samePath = (a,b) => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
const failed = code => ({ok:false,code});

async function folderCurrent(folder) {
  const stat = await lstat(folder.path,{bigint:true});
  return stat.isDirectory() && !stat.isSymbolicLink() && identity(stat) === folder.identity && samePath(await realpath(folder.path),folder.path);
}

export class BibliographyFolder {
  #active;
  constructor({notify=()=>{}}={}) { this.notify=notify; }

  close() {
    if (!this.#active) return;
    this.#active.watcher.close();
    clearTimeout(this.#active.timer);
    this.#active=undefined;
  }

  closeProject(projectId,binding) {
    if (this.#active?.context.projectId===projectId && this.#active.binding===binding) this.close();
  }

  #watch(folder,context) {
    if (this.#active?.id === folder.id && this.#active.binding === context.binding) {
      this.#active.context=context;
      return;
    }
    this.close();
    const watcher = watch(folder.path,{persistent:false,recursive:false});
    const active={id:folder.id,binding:context.binding,watcher,context};
    this.#active=active;
    const changed=() => {
      clearTimeout(active.timer);
      active.timer=setTimeout(async()=>{
        if (this.#active!==active) return;
        if (!await active.context.current().catch(()=>false)) {if (this.#active===active) this.close();return;}
        if (this.#active===active) this.notify(active.context.event);
      },150);
    };
    watcher.on("change",(_event,name)=>{if (!name || fileType(String(name))) changed();});
    watcher.on("error",()=>{if(this.#active===active){this.close();if (active.context.event) this.notify(active.context.event);}});
  }

  #store({databasePath,projectId,storage}) {
    return new SealedJsonStore(join(dirname(databasePath),"bibliography-folder-"+digest(projectId)+".v1"),storage,
      4*1024*1024,()=>({folder:null,receipts:[]}),state=>state && Array.isArray(state.receipts) && state.receipts.length<=maxScanned &&
      (state.folder===null || (typeof state.folder?.path==="string" && typeof state.folder?.id==="string" && typeof state.folder?.identity==="string")));
  }

  async #files(folder, receipts, requestedPage) {
    if (!await folderCurrent(folder)) throw Error("folder_unavailable");
    const names = [];
    let limited = false, examined = 0;
    for await (const entry of await opendir(folder.path)) {
      if (++examined > maxScanned) { limited = true; break; }
      if (entry.isFile() && fileType(entry.name) && !entry.name.includes(":")) names.push(entry.name);
    }
    // Stable pages across restarts. Only inspect the metadata of this page's direct children.
    names.sort();
    const pageCount = Math.max(1, Math.ceil(names.length / pageSize));
    const page = Math.min(requestedPage, pageCount - 1);
    const files = [];
    for (const name of names.slice(page * pageSize, (page + 1) * pageSize)) {
      const path=join(folder.path,name);
      const stat=await lstat(path,{bigint:true}).catch(()=>null);
      if (!stat || !regular(stat)) continue;
      const id=digest(folder.id+"\0"+name), stamp=revision(stat);
      const receipt=receipts.find(row=>row.id===id && row.stamp===stamp);
      files.push({id,name,version:digest(stamp),state:receipt?"processed":"pending",
        ...(receipt && {added:receipt.added,duplicates:receipt.duplicates})});
    }
    if (!await folderCurrent(folder)) throw Error("folder_unavailable");
    return {files, page, pageCount, limited};
  }

  async run(method,input,context) {
    const page = input.page ?? 0;
    if (!Number.isInteger(page) || page < 0 || page >= maxScanned / pageSize) return failed("invalid_request");
    const store=this.#store(context);
    if (method==="set") {
      const chosen=input.directory;
      if (!isAbsolute(chosen) || (process.platform==="win32" && /^[/\\]{2}/u.test(chosen))) return failed("folder_unavailable");
      const stat=await lstat(chosen,{bigint:true});
      if (!stat.isDirectory() || stat.isSymbolicLink() || stat.ino<=0n) return failed("folder_unavailable");
      const path=await realpath(chosen);
      if (process.platform==="win32" && /^[/\\\\]{2}/u.test(path)) return failed("folder_unavailable");
      const folder={id:randomUUID(),path,identity:identity(stat)};
      if (!await folderCurrent(folder) || !await context.current()) return failed("folder_unavailable");
      if (!await store.update(async state=>{
        if (!await context.current()) return false;
        if (state.folder?.identity!==folder.identity || !samePath(state.folder.path,path)) {
          state.folder=folder;state.receipts=[];
        }
        return true;
      })) return failed("storage_unavailable");
    }
    if (method==="stop") {
      if (!await store.update(async state=>{if (!await context.current()) return false;state.folder=null;state.receipts=[];return true;})) return failed("storage_unavailable");
      this.closeProject(context.projectId,context.binding);return {ok:true,folder:null,files:[]};
    }
    const {folder,receipts}=await store.read();
    if (!folder) {
      if (this.#active && (this.#active.context.projectId!==context.projectId || this.#active.binding!==context.binding)) this.close();
      return method === "import" ? failed("folder_unavailable") : {ok:true,folder:null,files:[]};
    }
    const base={ok:true,folder:basename(folder.path),folderId:folder.id};
    try {
      // Retain only the displayed candidates. A batch need not enumerate the whole
      // folder once per file. Each open below still verifies the root and byte version.
      const cached=method==="import" && this.#active?.id===folder.id && this.#active.binding===context.binding
        && this.#active.inventory?.page === page ? this.#active.inventory : null;
      const inventory=cached ?? await this.#files(folder,receipts,page);
      if (!await context.current()) return failed("not_authorized");
      this.#watch(folder,context);
      this.#active.inventory=inventory;
      if (method!=="import") return {...base,...inventory};
      if (!await folderCurrent(folder)) return failed("folder_unavailable");
      const entry=inventory.files.find(row=>row.id===input.id);
      if (input.folderId!==folder.id || !entry || entry.version!==input.version) return failed("file_changed");
      const path=join(folder.path,entry.name);
      if (!samePath(dirname(resolve(path)),folder.path) || !samePath(await realpath(path),path)) return failed("file_changed");
      const file=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW ?? 0));
      let bytes,stamp;
      try {
        const before=await file.stat({bigint:true}), leaf=await lstat(path,{bigint:true});
        stamp=revision(before);
        if (!regular(before) || !regular(leaf) || revision(leaf)!==stamp || digest(stamp)!==entry.version
          || !await folderCurrent(folder) || !samePath(await realpath(path),path)) return failed("file_changed");
        if (!await context.current()) return failed("not_authorized");
        // One bounded read also protects a file which grows after its initial stat.
        bytes=Buffer.alloc(Number(before.size));
        let offset=0;
        while (offset<bytes.length) {
          const chunk=await file.read(bytes,offset,bytes.length-offset,offset);
          if (!chunk.bytesRead) return failed("file_changed");
          offset+=chunk.bytesRead;
        }
        if (revision(await file.stat({bigint:true}))!==stamp || revision(await lstat(path,{bigint:true}))!==stamp
          || !await folderCurrent(folder) || !await context.current()) return failed("file_changed");
      } finally {await file.close();}
      const hash=digest(bytes);
      let rawText;
      try {rawText=new TextDecoder("utf-8",{fatal:true}).decode(bytes);} catch {return failed("invalid_encoding");}
      // An empty preview cannot exclude valid references later in the file.
      // On retry the project Core deduplicates the batches already saved.
      let parsed=0, added=0, skipped=0;
      const skippedEntries=[],oversizedEntries=[];
      const active=this.#active;
      const authorized=async()=>await context.current() && this.#active===active && active?.id===folder.id && active.binding===context.binding;
      const unchanged=async()=>{
        if (!await folderCurrent(folder)) return false;
        const leaf=await lstat(path,{bigint:true});
        return regular(leaf) && revision(leaf)===stamp && samePath(await realpath(path),path);
      };
      const contract=await batchContract().catch(()=>null);
      if (!contract) return failed("import_unavailable");
      for (const batch of contract.bibliographyBatches(rawText,context.projectId)) {
        if (batch.oversized) { skipped++; oversizedEntries.push(batch.first+1); continue; }
        for (let offset=0; offset!==null;) {
          if (!await unchanged()) return failed("file_changed");
          if (!await authorized()) return failed("not_authorized");
          let response;
          try {
            response=await context.request({method:"POST",path:"/api/research/bibliography/import",
              body:{rawText:batch.rawText,offset,projectId:context.projectId}});
          } catch { return failed("import_unavailable"); }
          if (!await authorized() || [401,403].includes(response?.statusCode)) return failed("not_authorized");
          const {parsedCount,importedCount,skippedCount=0,nextOffset:next,skippedOffsets}=response?.body ?? {};
          if (response?.statusCode!==200 || ![parsedCount,importedCount,skippedCount].every(n=>Number.isSafeInteger(n) && n>=0)
            || importedCount>parsedCount || (next!==null && !(Number.isSafeInteger(next) && next>offset && next<batch.count))
            || parsedCount+skippedCount>(next ?? batch.count)-offset) return failed("import_unavailable");
          if (skippedOffsets!==undefined) {
            if (!Array.isArray(skippedOffsets) || skippedOffsets.length!==skippedCount || new Set(skippedOffsets).size!==skippedCount ||
              skippedOffsets.some(i=>!Number.isSafeInteger(i) || i<offset || i>=(next ?? batch.count))) return failed("import_unavailable");
            for (const i of skippedOffsets) skippedEntries.push(batch.first+i+1);
          }
          parsed+=parsedCount; added+=importedCount; skipped+=skippedCount;
          offset=next;
        }
      }
      if (!await unchanged()) return failed("file_changed");
      if (!await authorized()) return failed("not_authorized");
      if (!parsed && !skipped) return failed("no_entries");
      const duplicates=parsed-added;
      if (!await store.update(async state=>{
        if (state.folder?.id!==folder.id || !await authorized()) return false;
        state.receipts=state.receipts.filter(row=>row.id!==entry.id);
        state.receipts.push({id:entry.id,stamp,hash,parsed,added,duplicates});
        if (state.receipts.length>maxScanned) state.receipts.shift();
        return true;
      })) return failed("receipt_unavailable");
      return {ok:true,added,duplicates,...(skipped && {skipped}),
        ...(skippedEntries.length && {skippedEntries}),...(oversizedEntries.length && {oversizedEntries})};
    } catch {
      if (this.#active?.id===folder.id) this.close();
      return method==="import"?failed("file_changed"):{...base,unavailable:true,files:[]};
    }
  }
}
