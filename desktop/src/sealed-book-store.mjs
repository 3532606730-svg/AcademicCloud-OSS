import { createHash, randomUUID } from "node:crypto";
import { link, lstat, open, readFile, rename, unlink } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { toNamespacedPath } from "node:path";
import { SealedJsonStore } from "./sealed-store.mjs";

const sqliteHeader = Buffer.from("SQLite format 3\0");
// These caps apply only when decoding a single legacy file.
const formats = {
  text: { id: 1, legacyBytes: 48 * 1024 * 1024,
    valid: state => state?.version === 1 && Array.isArray(state.books) && (state.cachedOcr === undefined || Array.isArray(state.cachedOcr)) },
  grants: { id: 2, legacyBytes: 256 * 1024, valid: Array.isArray },
};
const slot = key => createHash("sha256").update(key).digest("hex");

const nativeComplete = book => Number(!book.nativeScanPending && book.pageCount > 0 && book.processedPages === book.pageCount);

function check(value) {
  if (!value) throw new Error("Invalid sealed book store");
}

async function exclusiveFile(path, bytes) {
  const file = await open(path, "wx", 0o600);
  try {
    if (bytes) await file.writeFile(bytes);
    await file.sync();
  } finally { await file.close(); }
}

// Keep the original path so a downgraded client fails closed instead of writing
// a second history. SQLite owns the journal. Only opaque keys and sealed values
// (including the embedded edition identity) ever reach SQLite.
export class SealedBookStore {
  #writes = Promise.resolve();

  constructor(path, storage, onCommit, kind = "text", projectOcr, projectCoverage) {
    this.projectCoverage = projectCoverage;
    this.projectOcr = projectOcr;
    this.format = formats[kind];
    this.path = path;
    this.storage = storage;
    this.onCommit = onCommit;
  }

  #seal(value) {
    check(this.storage.isEncryptionAvailable() && this.storage.getSelectedStorageBackend?.() !== "basic_text");
    return this.storage.encryptString(JSON.stringify(value));
  }

  #open(row) {
    const value = JSON.parse(this.storage.decryptString(Buffer.from(row.payload)));
    check(row.id === "selection" ? Array.isArray(value) : typeof value?.key === "string" && slot(value.key) === row.id);
    return value;
  }

  async #prepare() {
    check(this.storage.isEncryptionAvailable() && this.storage.getSelectedStorageBackend?.() !== "basic_text");
    const leaf = await lstat(this.path).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    let original, legacy;
    if (leaf) {
      check(leaf.isFile());
      const file = await open(this.path, "r");
      try {
        const stat = await file.stat();
        check(leaf.ino === stat.ino && leaf.dev === stat.dev && leaf.size === stat.size);
        const head = Buffer.alloc(sqliteHeader.length);
        await file.read(head, 0, head.length, 0);
        if (head.equals(sqliteHeader)) return;
        check(stat.size > 0 && stat.size <= this.format.legacyBytes);
        original = await file.readFile();
      } finally { await file.close(); }
      const old = new SealedJsonStore(this.path, this.storage, this.format.legacyBytes, () => null, this.format.valid);
      const decoded = old.decode(original);
      legacy = Array.isArray(decoded) ? { books: decoded.reverse() } : decoded;
    }

    const staged = this.path + "." + randomUUID() + ".tmp";
    await exclusiveFile(staged);
    try {
      const db = new DatabaseSync(toNamespacedPath(staged));
      try {
        db.exec(`BEGIN; CREATE TABLE records (id TEXT PRIMARY KEY, payload BLOB NOT NULL);
          PRAGMA user_version=2; PRAGMA application_id=${this.format.id};`);
        const insert = db.prepare("INSERT INTO records VALUES (?,?)");
        insert.run("format", this.#seal(this.format.id));
        if (legacy) {
          for (const book of legacy.books) insert.run(slot(book.key), this.#seal(book));
          if (legacy.cachedOcr) insert.run("selection", this.#seal(legacy.cachedOcr));
        }
        db.exec("COMMIT");
      } finally { db.close(); }
      if (legacy) {
        const verify = new DatabaseSync(toNamespacedPath(staged), {readOnly:true});
        try {
          check(verify.prepare("PRAGMA quick_check").get().quick_check === "ok");
          const read = verify.prepare("SELECT * FROM records WHERE id=?");
          for (const book of legacy.books) check(JSON.stringify(this.#open(read.get(slot(book.key)))) === JSON.stringify(book));
          if (legacy.cachedOcr) check(JSON.stringify(this.#open(read.get("selection"))) === JSON.stringify(legacy.cachedOcr));
        } finally { verify.close(); }
        const backup = this.path + ".before-v2-" + randomUUID();
        await exclusiveFile(backup, original);
        check(original.equals(await readFile(backup)));
        const current = await lstat(this.path);
        check(current.isFile() && current.ino === leaf.ino && current.dev === leaf.dev &&
          current.size === leaf.size && current.mtimeMs === leaf.mtimeMs && original.equals(await readFile(this.path)));
        await rename(staged, this.path);
      } else {
        // Publish a fully initialized database without overwriting a concurrent creator.
        try { await link(staged, this.path); }
        catch (error) {
          if (error.code !== "EEXIST") throw error;
          check((await lstat(this.path)).isFile());
        }
      }
    } finally { await unlink(staged).catch(() => {}); }
  }

  // Serialize preparation and writes. No SQL transaction spans a permission check.
  #run(work) {
    const op = this.#writes.then(async () => {
      await this.#prepare();
      const db = new DatabaseSync(toNamespacedPath(this.path));
      try {
        check(db.prepare("PRAGMA user_version").get().user_version === 2);
        check(db.prepare("PRAGMA application_id").get().application_id === this.format.id);
        db.exec("PRAGMA secure_delete=ON; PRAGMA trusted_schema=OFF");
        const { payload } = db.prepare("SELECT payload FROM records WHERE id='format'").get();
        check(JSON.parse(this.storage.decryptString(Buffer.from(payload))) === this.format.id);
        return await work(db);
      } finally { db.close(); }
    });
    this.#writes = op.catch(() => {});
    return op;
  }

  whenIdle() { return this.#writes; }

  // A derived hint only. Old clients replace rows, so invalidate their hints too.
  #nativeProgress(db) {
    db.exec(`CREATE TABLE IF NOT EXISTS native_progress (id TEXT PRIMARY KEY, payload BLOB NOT NULL);
      CREATE TRIGGER IF NOT EXISTS native_insert AFTER INSERT ON records BEGIN DELETE FROM native_progress WHERE id=NEW.id; END;
      CREATE TRIGGER IF NOT EXISTS native_update AFTER UPDATE ON records BEGIN DELETE FROM native_progress WHERE id=OLD.id; END;
      CREATE TRIGGER IF NOT EXISTS native_delete AFTER DELETE ON records BEGIN DELETE FROM native_progress WHERE id=OLD.id; END;`);
    return db.prepare("INSERT OR REPLACE INTO native_progress VALUES (?,?)");
  }

  // Seal the same progress record on writes and lazy backfill. Never store the body,
  // title or corrections in the hint. Account and edition checks still run on every read.
  #progress(book) {
    return {key:book.key,complete:nativeComplete(book),ocr:this.projectOcr?.(book),coverage:this.projectCoverage?.(book)};
  }

  // Read one sealed summary at a time so a library of long books never needs
  // to retain all its page arrays. Existing records without summaries are filled
  // in place only if the underlying ciphertext is unchanged.
  ocrProgress(keys, visit) {
    check(this.projectOcr);
    return this.#progressRows(keys, "ocr", (key,progress) => progress?.ocr ? visit(key,progress.ocr) : undefined);
  }

  coverage(keys, visit) {
    check(this.projectCoverage);
    return this.#progressRows(keys, "coverage", (key,progress) => progress?.coverage ? visit(key,progress.coverage) : undefined);
  }

  #progressRows(keys, field, visit, signal, onUnreadable) {
    return this.#run(async db => {
      check(this.format === formats.text);
      this.#nativeProgress(db);
      const lookup = db.prepare("SELECT records.id,native_progress.payload FROM records LEFT JOIN native_progress USING(id) WHERE id=?");
      const read = db.prepare("SELECT id,payload FROM records WHERE id=?");
      const save = db.prepare("INSERT OR REPLACE INTO native_progress VALUES (?,?)");
      const version = db.prepare("PRAGMA data_version");
      const before = version.get().data_version;
      // This connection is serialized. If another connection changed the store
      // while we yielded, discard pending hints instead of attaching old progress.
      const batch = [];
      let size = 0;
      const flush = () => {
        if (!batch.length) return;
        try {
          db.exec("BEGIN IMMEDIATE");
          if (version.get().data_version === before) {
            for (const [id,sealed] of batch) save.run(id,sealed);
          }
          db.exec("COMMIT");
        } catch {
          if (db.isTransaction) db.exec("ROLLBACK");
        }
        batch.length = 0;
        size = 0;
      };
      let untilYield = performance.now() + 12;
      for (const key of keys) {
        signal?.throwIfAborted();
        if (performance.now() >= untilYield) {
          await new Promise(resolve=>setImmediate(resolve));
          signal?.throwIfAborted();
          untilYield = performance.now() + 12;
        }
        const row = lookup.get(slot(key));
        if (!row) { visit(key,null); continue; }
        let progress;
        if (row.payload) {
          try { progress = this.#open(row); } catch { /* Rebuild from the sealed record below. */ }
        }
        if (progress?.[field] === undefined) {
          const original = read.get(row.id);
          if (!original) { visit(key,null); continue; }
          try { progress = this.#progress(this.#open(original)); }
          catch (error) {
            if (!onUnreadable) throw error;
            onUnreadable(key);
            continue;
          }
          try {
            const sealed = this.#seal(progress);
            batch.push([row.id,sealed]);
            size += sealed.length;
            if (batch.length >= 128 || size >= 1024 * 1024) flush();
          }
          catch { /* Lack of cache space must not prevent an authorized read. */ }
        }
        if (visit(key,progress) === false) break;
      }
      flush();
    });
  }

  nativeWork(entries) {
    return this.#run(db => {
      check(this.format === formats.text);
      this.#nativeProgress(db);
      const lookup = db.prepare("SELECT records.id,native_progress.payload FROM records LEFT JOIN native_progress USING(id) WHERE id=?");
      const pending = [], unknown = [];
      for (const entry of entries) {
        const row = lookup.get(slot(entry.key));
        if (!row) pending.push(entry);
        else if (!row.payload) unknown.push(entry);
        else {
          try { if (!this.#open(row).complete) pending.push(entry); }
          catch { unknown.push(entry); }
        }
      }
      return { pending, unknown };
    });
  }

  async nativePending(keys, signal) {
    const pending = new Set();
    let readable = true;
    await this.#progressRows(keys, "complete", (key,progress) => {
      if (!progress?.complete) pending.add(key);
    }, signal, () => { readable = false; });
    return { pending, readable };
  }

  // Read the generation and the sealed text in one snapshot. INSERT also
  // covers older clients using REPLACE with recursive triggers disabled.
  #searchHints(db) {
    check(this.format === formats.text);
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='search_hints'").get()) return;
    db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS search_hints (id TEXT PRIMARY KEY, generation TEXT NOT NULL, payload BLOB);
      CREATE TRIGGER IF NOT EXISTS search_insert AFTER INSERT ON records BEGIN
        DELETE FROM search_hints WHERE id=NEW.id;
        INSERT INTO search_hints(id,generation) VALUES (NEW.id,hex(randomblob(16)));
      END;
      CREATE TRIGGER IF NOT EXISTS search_update AFTER UPDATE ON records BEGIN
        DELETE FROM search_hints WHERE id IN (OLD.id,NEW.id);
        INSERT INTO search_hints(id,generation) VALUES (NEW.id,hex(randomblob(16)));
      END;
      CREATE TRIGGER IF NOT EXISTS search_delete AFTER DELETE ON records BEGIN
        DELETE FROM search_hints WHERE id=OLD.id;
      END;
      INSERT OR IGNORE INTO search_hints(id,generation) SELECT id,hex(randomblob(16)) FROM records;
      COMMIT`);
  }

  readSearchHints(keys) {
    return this.#run(db => {
      this.#searchHints(db);
      const lookup = db.prepare("SELECT id,generation,payload FROM search_hints WHERE id=?");
      const hints = new Map();
      for (const key of new Set(keys)) {
        const row = lookup.get(slot(key));
        if (!row?.payload) continue;
        try {
          const { generation, hint } = this.#open(row);
          if (generation === row.generation && typeof hint === "string") hints.set(key, hint);
        } catch { /* Discard corrupt or misplaced hints independently. */ }
      }
      return hints;
    });
  }

  saveSearchHints(pairs, versions) {
    return this.#run(db => {
      this.#searchHints(db);
      const save = db.prepare("UPDATE search_hints SET payload=? WHERE id=? AND generation=?");
      let saved = 0;
      for (let i = 0; i < pairs.length; i += 64) {
        const batch = [];
        for (const [key, hint] of pairs.slice(i, i + 64)) {
          const generation = versions?.get(key);
          if (generation && typeof hint === "string") batch.push([this.#seal({ key, generation, hint }), slot(key), generation]);
        }
        if (!batch.length) continue;
        db.exec("BEGIN IMMEDIATE");
        try {
          for (const args of batch) saved += save.run(...args).changes;
          db.exec("COMMIT");
        } catch (error) {
          if (db.isTransaction) db.exec("ROLLBACK");
          throw error;
        }
      }
      return saved;
    });
  }

  #load(db, keys, selection, project, captureVersion = false) {
    const books = [];
    if (captureVersion) this.#searchHints(db);
    const versions = captureVersion && new Map();
    if (keys === null) {
      check(this.format === formats.grants);
      for (const row of db.prepare("SELECT id,payload FROM records WHERE id<>'format' ORDER BY rowid DESC").iterate()) books.push(this.#open(row));
      return { books };
    }
    const read = db.prepare(captureVersion
      ? "SELECT records.id,records.payload,generation FROM records LEFT JOIN search_hints USING(id) WHERE id=?"
      : "SELECT id,payload FROM records WHERE id=?");
    for (const key of new Set(keys)) {
      const row = read.get(slot(key));
      if (!row) continue;
      const book = this.#open(row);
      if (versions && row.generation) versions.set(key, row.generation);
      const value = project ? project(book) : book;
      if (value !== undefined) books.push(value);
    }
    const task = selection && read.get("selection");
    return { books, ...(task && {cachedOcr:this.#open(task)}), ...(versions && { versions }) };
  }

  // SQLite can report blob length without reading or decrypting it. Keep one
  // edition together even when that edition alone exceeds the working budget.
  batches(entries, budget) {
    return this.#run(db => {
      const size = db.prepare("SELECT length(payload) AS bytes FROM records WHERE id=?");
      const batches = [];
      let batch = [], used = 0;
      for (const entry of entries) {
        const bytes = size.get(slot(entry.key))?.bytes ?? 0;
        if (used && used + bytes > budget) {
          batches.push(batch);
          batch = [];
          used = 0;
        }
        batch.push(entry);
        used += bytes;
      }
      if (batch.length) batches.push(batch);
      return batches;
    });
  }

  read(keys, selection = false, project, captureVersion = false) {
    return this.#run(db => this.#load(db, keys, selection, project, captureVersion));
  }

  // Keep ordinary grant enumeration independent of CSL size.
  #citationReader(db) {
    check(this.format === formats.grants);
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='citations'").get()) return null;
    const read = db.prepare("SELECT r.id,r.payload,c.payload AS citation FROM records r JOIN citations c USING(id) WHERE r.id=?");
    return (key, prior) => {
      const row = read.get(slot(key));
      if (!row) return null;
      const revision = prior !== undefined && createHash("sha256").update(row.payload).update(row.citation).digest("hex");
      if (prior && prior.revision === revision) return {prior};
      const grant = this.#open(row);
      const record = this.#open({id:row.id,payload:row.citation});
      if (!grant.binding || !grant.citationId || grant.citationId !== record.citationId) return null;
      return {row,grant,snapshot:record.snapshot,revision};
    };
  }

  citationFields(entries, project, signal, hints) {
    return this.#run(async db => {
      const result = new Map(), read = this.#citationReader(db);
      if (!read) return result;
      let count = 0;
      for (const entry of entries) {
        if (++count % 32 === 0) await new Promise(resolve=>setImmediate(resolve));
        signal?.throwIfAborted();
        let pair;
        try { pair = read(entry.key,hints ? hints.get(entry.key) ?? null : undefined); }
        catch { continue; } // A damaged optional snapshot cannot suppress other books.
        if (!pair) continue;
        if (pair.prior) {
          result.set(entry.key,pair.prior.fields);
          continue;
        }
        const fields = project(entry,pair.grant,pair.snapshot);
        if (!fields) continue;
        result.set(entry.key,fields);
        // Hints are only for the candidate scan. Cap their size without limiting matches.
        if (hints && hints.size < 10000 && JSON.stringify(fields).length <= 1024)
          hints.set(entry.key,{revision:pair.revision,fields});
      }
      return result;
    });
  }

  // Compare both sealed rows on invalidation so a concurrent renewal wins.
  invalidateCitation(key, invalidate) {
    return this.#run(db => {
      const pair = this.#citationReader(db)?.(key);
      if (!pair || !invalidate(pair.grant,pair.snapshot)) return false;
      const {row} = pair;
      return db.prepare(`DELETE FROM citations WHERE id=? AND payload=?
        AND EXISTS (SELECT 1 FROM records WHERE id=? AND payload=?)`).run(row.id,row.citation,row.id,row.payload).changes === 1;
    });
  }

  update(keys, edit, stillAuthorized, selection = false) {
    return this.#run(async db => {
      const version = db.prepare("PRAGMA data_version");
      const before = version.get().data_version;
      const state = this.#load(db, keys, selection);
      const removed = new Set(keys ?? state.books.map(book => book.key));
      if (!await edit(state)) return false;
      if (keys === null) state.books.reverse();
      const records = state.books.map(book => {
        check(removed.delete(book.key));
        return [slot(book.key), this.#seal(book)];
      });
      if (selection) records.push(["selection", this.#seal(state.cachedOcr ?? [])]);
      const citation = state.citation && this.#seal(state.citation);
      // Prepare optional summaries outside the write lock. The record triggers
      // discard the previous hint even if projection or sealing fails this time.
      const summaries = [];
      if (this.format === formats.text) for (const book of state.books) {
        try { summaries.push([slot(book.key),this.#seal(this.#progress(book))]); }
        catch { /* The next authorized read can rebuild from the sealed book. */ }
      }
      if (stillAuthorized && !await stillAuthorized()) return false;
      db.exec("BEGIN IMMEDIATE");
      try {
        check(version.get().data_version === before);
        const upsert = db.prepare("INSERT OR REPLACE INTO records VALUES (?,?)");
        for (const [id, sealed] of records) upsert.run(id, sealed);
        const drop = db.prepare("DELETE FROM records WHERE id=?");
        for (const key of removed) drop.run(slot(key));
        if (summaries.length) {
          const progress = this.#nativeProgress(db);
          for (const [id,sealed] of summaries) progress.run(id,sealed);
        }
        if (this.format === formats.grants) {
          db.exec("CREATE TABLE IF NOT EXISTS citations (id TEXT PRIMARY KEY, payload BLOB NOT NULL)");
          const clear = db.prepare("DELETE FROM citations WHERE id=?");
          for (const key of removed) clear.run(slot(key));
          for (const grant of state.books) {
            if (!grant.binding || !grant.citationId) clear.run(slot(grant.key));
            else if (citation && grant.citationId === state.citation.citationId) {
              db.prepare("INSERT OR REPLACE INTO citations VALUES (?,?)").run(slot(grant.key),citation);
            }
          }
        }
        db.exec("COMMIT");
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      }
      this.onCommit?.();
      return true;
    }).catch(() => false);
  }
}
