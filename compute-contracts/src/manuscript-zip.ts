import { pipeline } from "node:stream/promises";
import { crc32, createDeflateRaw, deflateRawSync, inflateRawSync } from "node:zlib";

export interface ZipEntryInput {
  readonly name: string;
  readonly data: Buffer;
}

export interface ZipReadLimits {
  readonly maxArchiveBytes?: number;
  readonly maxEntries?: number;
  readonly maxUncompressedBytes?: number;
  readonly maxCompressionRatio?: number;
}

const DEFAULT_ZIP_LIMITS = {
  maxArchiveBytes: 10 * 1024 * 1024, // 10 MiB
  maxEntries: 200,
  maxUncompressedBytes: 32 * 1024 * 1024, // 32 MiB
  maxCompressionRatio: 100,
} as const;

/** Deterministic standard ZIP writer (DEFLATE level 6, UTF-8 flag bit 11). */
export function buildZipArchive(entries: readonly ZipEntryInput[]): Buffer {
  return assembleArchive(entries.map(({name,data})=>({
    name, size:data.length, compressed:deflateRawSync(data,{level:6}), crc:crc32(data),
  })));
}

type CompressedEntry = { name:string; size:number; compressed:Buffer; crc:number };

/** Use the same ZIP headers for large generated worksheets without retaining their expanded XML. */
export async function buildZipArchiveFromChunks(entries:readonly {name:string; data:Iterable<string>}[]):Promise<Buffer> {
  const parts:CompressedEntry[]=[];
  for(const entry of entries) {
    let size=0, crc=0;
    function encode(text: string) {
      const chunk = Buffer.from(text);
      size += chunk.length;
      crc = crc32(chunk, crc);
      return chunk;
    }
    function* buffers() {
      let pending="";
      for(const value of entry.data) {
        pending+=value;
        if(pending.length>=65536) {
          yield encode(pending);
          pending="";
        }
      }
      if(pending) yield encode(pending);
    }
    const chunks:Buffer[]=[];
    await pipeline(buffers(), createDeflateRaw({level:6}), async function (source) {
      for await(const chunk of source) chunks.push(chunk as Buffer);
    });
    parts.push({name:entry.name,size,crc,compressed:Buffer.concat(chunks)});
  }
  return assembleArchive(parts);
}

function assembleArchive(entries:readonly CompressedEntry[]):Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const {size,compressed,crc}=entry;

    // Local file header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed 2.0
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8); // deflate
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0x5421, 12); // deterministic DOS date (2022-01-01)
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(size, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBytes, compressed);

    // Central directory header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8
    centralHeader.writeUInt16LE(8, 10); // deflate
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x5421, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(size, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBytes);
    offset += localHeader.length + nameBytes.length + compressed.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirectory, eocd]);
}

export class UnsafeArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeArchiveError";
  }
}

/**
 * Hardened ZIP reader for untrusted DOCX uploads:
 * Enforces archive byte limit, max entry count, max uncompressed size,
 * zip-bomb compression ratio ceiling, CRC-32 check, and path-traversal block.
 */
export function readZipArchiveSafe(
  archive: Buffer,
  limits: ZipReadLimits = {},
): Map<string, Buffer> {
  const maxArchiveBytes = limits.maxArchiveBytes ?? DEFAULT_ZIP_LIMITS.maxArchiveBytes;
  const maxEntries = limits.maxEntries ?? DEFAULT_ZIP_LIMITS.maxEntries;
  const maxUncompressedBytes = limits.maxUncompressedBytes ?? DEFAULT_ZIP_LIMITS.maxUncompressedBytes;
  const maxCompressionRatio = limits.maxCompressionRatio ?? DEFAULT_ZIP_LIMITS.maxCompressionRatio;

  if (archive.length < 22 || archive.length > maxArchiveBytes) {
    throw new UnsafeArchiveError("archive size out of bounds");
  }

  // Locate End of Central Directory record (scanning last 65 KiB + 22 bytes)
  const searchStart = Math.max(0, archive.length - 65_557);
  let eocdOffset = -1;
  for (let pos = archive.length - 22; pos >= searchStart; pos--) {
    if (archive.readUInt32LE(pos) === 0x06054b50) {
      eocdOffset = pos;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new UnsafeArchiveError("not a valid ZIP archive");
  }

  const totalEntries = archive.readUInt16LE(eocdOffset + 10);
  const centralSize = archive.readUInt32LE(eocdOffset + 12);
  const centralOffset = archive.readUInt32LE(eocdOffset + 16);

  if (totalEntries > maxEntries) {
    throw new UnsafeArchiveError(`archive exceeds maximum entry limit (${maxEntries})`);
  }
  if (centralOffset + centralSize > archive.length) {
    throw new UnsafeArchiveError("corrupt central directory bounds");
  }

  const files = new Map<string, Buffer>();
  let totalUncompressed = 0;
  let pos = centralOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > centralOffset + centralSize || archive.readUInt32LE(pos) !== 0x02014b50) {
      throw new UnsafeArchiveError("corrupt central directory header");
    }
    const method = archive.readUInt16LE(pos + 10);
    const expectedCrc = archive.readUInt32LE(pos + 16);
    const compressedSize = archive.readUInt32LE(pos + 20);
    const uncompressedSize = archive.readUInt32LE(pos + 24);
    const nameLen = archive.readUInt16LE(pos + 28);
    const extraLen = archive.readUInt16LE(pos + 30);
    const commentLen = archive.readUInt16LE(pos + 32);
    const localOffset = archive.readUInt32LE(pos + 42);

    const name = archive.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;

    if (name.includes("..") || name.startsWith("/") || name.includes("\\") || name.includes("\0")) {
      throw new UnsafeArchiveError("unsafe entry path");
    }
    if (name.endsWith("/")) continue;

    if (uncompressedSize > maxUncompressedBytes || totalUncompressed + uncompressedSize > maxUncompressedBytes) {
      throw new UnsafeArchiveError("archive exceeds maximum uncompressed byte limit");
    }
    if (compressedSize > 0 && uncompressedSize / compressedSize > maxCompressionRatio && uncompressedSize > 1024 * 1024) {
      throw new UnsafeArchiveError("archive compression ratio exceeds safety limit (possible zip bomb)");
    }

    if (localOffset + 30 > archive.length || archive.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new UnsafeArchiveError("corrupt local file header");
    }
    const localNameLen = archive.readUInt16LE(localOffset + 26);
    const localExtraLen = archive.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > archive.length) {
      throw new UnsafeArchiveError("corrupt compressed entry bounds");
    }

    const rawSlice = archive.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (method === 0) {
      data = Buffer.from(rawSlice);
    } else if (method === 8) {
      data = inflateRawSync(rawSlice, { maxOutputLength: maxUncompressedBytes - totalUncompressed });
    } else {
      throw new UnsafeArchiveError(`unsupported ZIP compression method: ${method}`);
    }

    if (data.length > maxUncompressedBytes - totalUncompressed) {
      throw new UnsafeArchiveError("archive exceeds maximum uncompressed byte limit");
    }
    if (compressedSize > 0 && data.length / compressedSize > maxCompressionRatio && data.length > 1024 * 1024) {
      throw new UnsafeArchiveError("archive compression ratio exceeds safety limit (possible zip bomb)");
    }
    if (crc32(data) !== expectedCrc) {
      throw new UnsafeArchiveError(`CRC-32 mismatch for ${name}`);
    }

    totalUncompressed += data.length;
    files.set(name, data);
  }

  return files;
}
