/**
 * Pure-Node zero-dependency AWS S3 Signature Version 4 client for cloud-independent DR
 * (Cloudflare R2, Backblaze B2, AWS S3, MinIO, or cross-region S3-compatible OSS).
 * Supports streaming multipart upload (8 MiB parts) to keep RAM bounded under 1 GiB VPS limits.
 */
import { createHash, createHmac } from "node:crypto";
import { Readable } from "node:stream";

export type ObjectStoreDialect = "auto" | "s3-v4" | "aliyun-oss-v4";

export interface S3CompatibleConfig {
  readonly endpoint: string;
  readonly region: string;
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly prefix?: string;
  readonly forcePathStyle?: boolean;
  readonly dialect?: ObjectStoreDialect;
  readonly timeoutMs?: number;
}

export interface S3HeadResult {
  readonly exists: boolean;
  readonly contentLength: number | null;
  readonly etag: string | null;
}

export interface S3ListedObject {
  readonly key: string;
  readonly size: number;
  readonly etag: string | null;
}

const EMPTY_SHA256 = createHash("sha256").update("").digest("hex");
const DEFAULT_PART_SIZE_BYTES = 8 * 1024 * 1024; // 8 MiB (above S3 5 MiB minimum, well under VPS RAM)

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function encodeRfc3986(segment: string): string {
  return encodeURIComponent(segment).replace(/[!'()*]/gu, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeS3Path(path: string): string {
  return path
    .split("/")
    .map((seg) => encodeRfc3986(seg))
    .join("/");
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/gu, "");
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

function xmlDecode(str: string): string {
  return str
    .replace(/&amp;/gu, "&")
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, '"')
    .replace(/&apos;/gu, "'");
}

export class S3CompatibleClient {
  readonly #endpointUrl: URL;
  readonly #region: string;
  readonly #bucket: string;
  readonly #accessKeyId: string;
  readonly #secretAccessKey: string;
  readonly #prefix: string;
  readonly #forcePathStyle: boolean;
  readonly #dialect: "s3-v4" | "aliyun-oss-v4";
  readonly #timeoutMs: number;

  constructor(config: S3CompatibleConfig) {
    const url = new URL(config.endpoint);
    const isLoopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1";
    if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback)) {
      throw new Error("S3 DR endpoint must use https:// (http:// permitted only for loopback tests)");
    }
    this.#endpointUrl = url;
    this.#region = (config.region || "auto").trim();
    this.#bucket = config.bucket.trim();
    this.#accessKeyId = config.accessKeyId.trim();
    this.#secretAccessKey = config.secretAccessKey.trim();
    if (!this.#bucket || !this.#accessKeyId || !this.#secretAccessKey) {
      throw new Error("S3 DR config requires bucket, accessKeyId, and secretAccessKey");
    }
    this.#prefix = (config.prefix ?? "").replace(/^\/+|\/+$/gu, "");
    const detectedAliyun =
      config.dialect === "aliyun-oss-v4" ||
      ((!config.dialect || config.dialect === "auto") && url.hostname.toLowerCase().endsWith(".aliyuncs.com"));
    this.#dialect = detectedAliyun ? "aliyun-oss-v4" : "s3-v4";
    this.#forcePathStyle =
      typeof config.forcePathStyle === "boolean" ? config.forcePathStyle : !detectedAliyun;
    this.#timeoutMs = Math.max(5_000, Math.min(300_000, config.timeoutMs ?? 60_000));
  }

  get dialect(): "s3-v4" | "aliyun-oss-v4" {
    return this.#dialect;
  }

  private fullKey(relativeKey: string): string {
    const clean = relativeKey.replace(/^\/+/gu, "");
    return this.#prefix ? `${this.#prefix}/${clean}` : clean;
  }

  relativeKeyFromFull(fullKey: string): string {
    if (!this.#prefix) return fullKey.replace(/^\/+/gu, "");
    const pfx = `${this.#prefix}/`;
    return fullKey.startsWith(pfx) ? fullKey.slice(pfx.length) : fullKey;
  }

  private buildRequestUrl(key: string, queryParams: Record<string, string> = {}): { url: URL; canonicalUri: string; canonicalQuery: string } {
    const url = new URL(this.#endpointUrl.toString());
    const encodedKey = key ? encodeS3Path(key) : "";
    let requestPath: string;
    let canonicalUri: string;
    if (this.#forcePathStyle) {
      requestPath = encodedKey ? `/${encodeRfc3986(this.#bucket)}/${encodedKey}` : `/${encodeRfc3986(this.#bucket)}`;
      canonicalUri = requestPath;
    } else {
      const bucketPrefix = `${this.#bucket}.`;
      if (!url.hostname.toLowerCase().startsWith(bucketPrefix.toLowerCase())) {
        url.hostname = `${bucketPrefix}${url.hostname}`;
      }
      requestPath = encodedKey ? `/${encodedKey}` : "/";
      // Aliyun OSS Signature V4 canonical URI ALWAYS includes /<bucket>/ even for virtual-hosted URLs.
      canonicalUri =
        this.#dialect === "aliyun-oss-v4"
          ? encodedKey
            ? `/${encodeRfc3986(this.#bucket)}/${encodedKey}`
            : `/${encodeRfc3986(this.#bucket)}/`
          : requestPath;
    }
    url.pathname = requestPath;

    const sortedEntries = Object.entries(queryParams).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const canonicalQuery = sortedEntries
      .map(([k, v]) =>
        this.#dialect === "aliyun-oss-v4" && v === ""
          ? encodeRfc3986(k)
          : `${encodeRfc3986(k)}=${encodeRfc3986(v)}`,
      )
      .join("&");
    url.search = canonicalQuery ? `?${canonicalQuery}` : "";
    return { url, canonicalUri, canonicalQuery };
  }

  private signHeaders(options: {
    method: string;
    canonicalUri: string;
    canonicalQuery: string;
    host: string;
    payloadSha256: string;
    extraHeaders?: Record<string, string>;
    now?: Date;
  }): Record<string, string> {
    const { amzDate, dateStamp } = formatAmzDate(options.now ?? new Date());
    if (this.#dialect === "aliyun-oss-v4") {
      const ossRegion = this.#region.replace(/^oss-/iu, "");
      const ossPayloadHash = "UNSIGNED-PAYLOAD";
      const rawHeaders: Record<string, string> = {
        host: options.host,
        "x-oss-content-sha256": ossPayloadHash,
        "x-oss-date": amzDate,
      };
      for (const [k, v] of Object.entries(options.extraHeaders ?? {})) {
        rawHeaders[k.toLowerCase()] = v.trim();
      }
      const signedNames = Object.keys(rawHeaders)
        .filter((n) => n === "host" || n === "content-type" || n === "content-md5" || n.startsWith("x-oss-"))
        .sort();
      const additionalNames = signedNames.filter((n) => n === "host");
      const canonicalHeaders = signedNames.map((n) => `${n}:${rawHeaders[n]}\n`).join("");
      const additionalHeadersStr = additionalNames.join(";");
      const canonicalRequest = [
        options.method.toUpperCase(),
        options.canonicalUri,
        options.canonicalQuery,
        canonicalHeaders,
        additionalHeadersStr,
        ossPayloadHash,
      ].join("\n");
      const credentialScope = `${dateStamp}/${ossRegion}/oss/aliyun_v4_request`;
      const stringToSign = ["OSS4-HMAC-SHA256", amzDate, credentialScope, sha256Hex(canonicalRequest)].join("\n");
      const kDate = hmacSha256(`aliyun_v4${this.#secretAccessKey}`, dateStamp);
      const kRegion = hmacSha256(kDate, ossRegion);
      const kService = hmacSha256(kRegion, "oss");
      const kSigning = hmacSha256(kService, "aliyun_v4_request");
      const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");
      const authParts = [`Credential=${this.#accessKeyId}/${credentialScope}`];
      if (additionalHeadersStr) authParts.push(`AdditionalHeaders=${additionalHeadersStr}`);
      authParts.push(`Signature=${signature}`);
      const headersOut: Record<string, string> = {
        ...rawHeaders,
        authorization: `OSS4-HMAC-SHA256 ${authParts.join(",")}`,
      };
      delete headersOut.host;
      return headersOut;
    }

    const rawHeaders: Record<string, string> = {
      host: options.host,
      "x-amz-content-sha256": options.payloadSha256,
      "x-amz-date": amzDate,
    };
    for (const [k, v] of Object.entries(options.extraHeaders ?? {})) {
      rawHeaders[k.toLowerCase()] = v.trim();
    }

    const sortedNames = Object.keys(rawHeaders).sort();
    const canonicalHeaders = sortedNames.map((n) => `${n}:${rawHeaders[n]}\n`).join("");
    const signedHeaders = sortedNames.join(";");
    const canonicalRequest = [
      options.method.toUpperCase(),
      options.canonicalUri,
      options.canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      options.payloadSha256,
    ].join("\n");

    const credentialScope = `${dateStamp}/${this.#region}/s3/aws4_request`;
    const stringToSign = ["AWS4-HMAC-SHA256", amzDate, credentialScope, sha256Hex(canonicalRequest)].join("\n");

    const kDate = hmacSha256(`AWS4${this.#secretAccessKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, this.#region);
    const kService = hmacSha256(kRegion, "s3");
    const kSigning = hmacSha256(kService, "aws4_request");
    const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");

    const headersOut: Record<string, string> = {
      ...rawHeaders,
      authorization: `AWS4-HMAC-SHA256 Credential=${this.#accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    };
    delete headersOut.host;
    return headersOut;
  }

  private async send(options: {
    method: string;
    key: string;
    query?: Record<string, string>;
    body?: Buffer;
    extraHeaders?: Record<string, string>;
  }): Promise<Response> {
    const { url, canonicalUri, canonicalQuery } = this.buildRequestUrl(options.key, options.query);
    const payloadSha256 = options.body ? sha256Hex(options.body) : EMPTY_SHA256;
    const mergedExtraHeaders: Record<string, string> = { ...(options.extraHeaders ?? {}) };
    if (this.#dialect === "aliyun-oss-v4" && options.body && !mergedExtraHeaders["content-md5"]) {
      mergedExtraHeaders["content-md5"] = createHash("md5").update(options.body).digest("base64");
    }
    const headers = this.signHeaders({
      method: options.method,
      canonicalUri,
      canonicalQuery,
      host: url.host,
      payloadSha256,
      ...(Object.keys(mergedExtraHeaders).length > 0 ? { extraHeaders: mergedExtraHeaders } : {}),
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    timer.unref?.();
    try {
      return await fetch(url.toString(), {
        method: options.method,
        headers,
        ...(options.body ? { body: new Uint8Array(options.body) } : {}),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async headObject(relativeKey: string): Promise<S3HeadResult> {
    const res = await this.send({ method: "HEAD", key: this.fullKey(relativeKey) });
    if (res.status === 404) return { exists: false, contentLength: null, etag: null };
    if (!res.ok) throw new Error(`S3 HEAD failed with HTTP ${res.status}`);
    const len = res.headers.get("content-length");
    return {
      exists: true,
      contentLength: len ? Number(len) : null,
      etag: res.headers.get("etag"),
    };
  }

  async putObject(
    relativeKey: string,
    body: Buffer,
    contentType = "application/octet-stream",
    options: { ifNoneMatchStar?: boolean } = {},
  ): Promise<{ etag: string | null }> {
    const extraHeaders: Record<string, string> = {
      "content-type": contentType,
      ...(options.ifNoneMatchStar
        ? this.#dialect === "aliyun-oss-v4"
          ? { "x-oss-forbid-overwrite": "true" }
          : { "if-none-match": "*" }
        : {}),
    };
    const res = await this.send({
      method: "PUT",
      key: this.fullKey(relativeKey),
      body,
      extraHeaders,
    });
    if (!res.ok) {
      throw new Error(`S3 PUT failed with HTTP ${res.status}`);
    }
    return { etag: res.headers.get("etag") };
  }

  async getObjectBuffer(relativeKey: string): Promise<Buffer | null> {
    const res = await this.send({ method: "GET", key: this.fullKey(relativeKey) });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`S3 GET failed with HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }

  async getObjectStream(relativeKey: string): Promise<Readable | null> {
    const res = await this.send({ method: "GET", key: this.fullKey(relativeKey) });
    if (res.status === 404) return null;
    if (!res.ok || !res.body) throw new Error(`S3 GET stream failed with HTTP ${res.status}`);
    return Readable.fromWeb(res.body as import("node:stream/web").ReadableStream);
  }

  async deleteObject(relativeKey: string): Promise<void> {
    const res = await this.send({ method: "DELETE", key: this.fullKey(relativeKey) });
    if (res.status === 404 || res.status === 204 || res.ok) return;
    throw new Error(`S3 DELETE failed with HTTP ${res.status}`);
  }

  async putBucketVersioning(status: "Enabled" | "Suspended" = "Enabled"): Promise<void> {
    const xml = `<?xml version="1.0" encoding="UTF-8"?><VersioningConfiguration><Status>${status}</Status></VersioningConfiguration>`;
    const res = await this.send({
      method: "PUT",
      key: "",
      query: { versioning: "" },
      body: Buffer.from(xml, "utf8"),
      extraHeaders: { "content-type": "application/xml" },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Bucket versioning PUT failed with HTTP ${res.status}: ${body.slice(0, 200)}`);
    }
  }

  async getBucketVersioning(): Promise<string | null> {
    const res = await this.send({ method: "GET", key: "", query: { versioning: "" } });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Bucket versioning GET failed with HTTP ${res.status}`);
    const xml = await res.text();
    return /<Status>([^<]+)<\/Status>/u.exec(xml)?.[1] ?? null;
  }

  async putBucketLifecycle(lifecycleXml: string): Promise<void> {
    const res = await this.send({
      method: "PUT",
      key: "",
      query: { lifecycle: "" },
      body: Buffer.from(lifecycleXml, "utf8"),
      extraHeaders: { "content-type": "application/xml" },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Bucket lifecycle PUT failed with HTTP ${res.status}: ${body.slice(0, 200)}`);
    }
  }

  async getBucketLifecycle(): Promise<string | null> {
    const res = await this.send({ method: "GET", key: "", query: { lifecycle: "" } });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Bucket lifecycle GET failed with HTTP ${res.status}`);
    return await res.text();
  }

  async putObjectStreamMultipart(
    relativeKey: string,
    source: Readable,
    contentType = "application/octet-stream",
    partSizeBytes = DEFAULT_PART_SIZE_BYTES,
    options: { ifNoneMatchStar?: boolean } = {},
  ): Promise<{ totalBytes: number; partsCount: number; etag: string | null }> {
    const key = this.fullKey(relativeKey);
    if (options.ifNoneMatchStar) {
      const existing = await this.headObject(relativeKey);
      if (existing.exists) {
        throw new Error(`S3 PUT precondition failed: object already exists (${relativeKey})`);
      }
    }
    const pending: Buffer[] = [];
    let pendingBytes = 0;
    let totalBytes = 0;
    let uploadId: string | null = null;
    const completedParts: Array<{ partNumber: number; etag: string }> = [];

    const flushPart = async (buf: Buffer) => {
      if (!uploadId) {
        const initRes = await this.send({
          method: "POST",
          key,
          query: { uploads: "" },
          extraHeaders: { "content-type": contentType },
        });
        if (!initRes.ok) throw new Error(`S3 CreateMultipartUpload failed with HTTP ${initRes.status}`);
        const xml = await initRes.text();
        const match = /<UploadId>([^<]+)<\/UploadId>/u.exec(xml);
        if (!match?.[1]) throw new Error("S3 CreateMultipartUpload missing UploadId");
        uploadId = xmlDecode(match[1]);
      }
      const partNumber = completedParts.length + 1;
      const partRes = await this.send({
        method: "PUT",
        key,
        query: { partNumber: String(partNumber), uploadId },
        body: buf,
      });
      if (!partRes.ok) throw new Error(`S3 UploadPart ${partNumber} failed with HTTP ${partRes.status}`);
      const etag = partRes.headers.get("etag") ?? `"part-${partNumber}"`;
      completedParts.push({ partNumber, etag });
    };

    try {
      for await (const rawChunk of source) {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
        if (chunk.length === 0) continue;
        pending.push(chunk);
        pendingBytes += chunk.length;
        totalBytes += chunk.length;

        while (pendingBytes >= partSizeBytes) {
          const combined = Buffer.concat(pending);
          const slice = combined.subarray(0, partSizeBytes);
          const remainder = combined.subarray(partSizeBytes);
          pending.length = 0;
          if (remainder.length > 0) pending.push(remainder);
          pendingBytes = remainder.length;
          await flushPart(slice);
        }
      }

      const finalBuf = pending.length > 0 ? Buffer.concat(pending) : Buffer.alloc(0);
      if (!uploadId) {
        // Fits in a single PUT — avoids multipart round-trips for small files!
        const single = await this.putObject(relativeKey, finalBuf, contentType, options);
        return { totalBytes, partsCount: 1, etag: single.etag };
      }

      if (finalBuf.length > 0) {
        await flushPart(finalBuf);
      }

      const completeXml =
        `<CompleteMultipartUpload>` +
        completedParts.map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${p.etag}</ETag></Part>`).join("") +
        `</CompleteMultipartUpload>`;
      const compRes = await this.send({
        method: "POST",
        key,
        query: { uploadId },
        body: Buffer.from(completeXml, "utf8"),
        extraHeaders: {
          "content-type": "application/xml",
          ...(options.ifNoneMatchStar && this.#dialect === "aliyun-oss-v4"
            ? { "x-oss-forbid-overwrite": "true" }
            : {}),
        },
      });
      if (!compRes.ok) throw new Error(`S3 CompleteMultipartUpload failed with HTTP ${compRes.status}`);
      const respXml = await compRes.text();
      const etagMatch = /<ETag>([^<]+)<\/ETag>/u.exec(respXml);
      return {
        totalBytes,
        partsCount: completedParts.length,
        etag: etagMatch?.[1] ? xmlDecode(etagMatch[1]) : null,
      };
    } catch (error) {
      if (uploadId) {
        await this.send({ method: "DELETE", key, query: { uploadId } }).catch(() => undefined);
      }
      throw error;
    }
  }

  async listObjects(relativePrefix = ""): Promise<S3ListedObject[]> {
    const out: S3ListedObject[] = [];
    const fullPrefix = relativePrefix ? this.fullKey(relativePrefix) : this.#prefix ? `${this.#prefix}/` : "";
    let continuationToken: string | undefined;

    for (let page = 0; page < 100; page++) {
      const query: Record<string, string> = { "list-type": "2", "max-keys": "1000" };
      if (fullPrefix) query.prefix = fullPrefix;
      if (continuationToken) query["continuation-token"] = continuationToken;

      const res = await this.send({ method: "GET", key: "", query });
      if (!res.ok) throw new Error(`S3 ListObjectsV2 failed with HTTP ${res.status}`);
      const xml = await res.text();
      const itemRegex = /<Contents>([\s\S]*?)<\/Contents>/gu;
      let match: RegExpExecArray | null;
      while ((match = itemRegex.exec(xml)) !== null) {
        const block = match[1]!;
        const k = /<Key>([^<]+)<\/Key>/u.exec(block)?.[1];
        const s = /<Size>(\d+)<\/Size>/u.exec(block)?.[1];
        const e = /<ETag>([^<]+)<\/ETag>/u.exec(block)?.[1];
        if (k) {
          out.push({ key: xmlDecode(k), size: s ? Number(s) : 0, etag: e ? xmlDecode(e) : null });
        }
      }
      const truncated = /<IsTruncated>true<\/IsTruncated>/u.test(xml);
      const next = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/u.exec(xml)?.[1];
      if (!truncated || !next) break;
      continuationToken = xmlDecode(next);
    }
    return out;
  }
}
