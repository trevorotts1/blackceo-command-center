import { createHash, createPublicKey, verify } from "node:crypto";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { db } from "./core";
import { protectedSpan } from "./ghl-protected";
import interview from "../components/ad-to-text/interview.json";

// Shared with the offline publisher. No filesystem or signing key in the server.
export const blockBytes = 256 * 1024;
export const manifestLimit = 256 * 1024;
export const indexLimit = 2 * 1024 * 1024;
export const formats = {
  mp4: { type: "video/mp4", limit: 120 * 1024 * 1024 },
  jpg: { type: "image/jpeg", limit: 8 * 1024 * 1024 },
  vtt: { type: "text/vtt; charset=utf-8", limit: 64 * 1024 },
};
type Format = keyof typeof formats;
type Asset = { name: string; sha256: string; bytes: number; format: Format };
type FileEntry = { sha256: string; bytes: number };
type ReviewedClip = {
  state: string; durationMs: number; scriptSha256: string;
  reviewRef: string; authorizationRef: string;
  files: Record<Format | "txt", FileEntry>;
};
type ReviewedManifest = {
  schema: string; state: string; model: string; version: string;
  language: string; presenterRevision: string; scriptRevision: string;
  authorizationRef: string; clips: Record<string, ReviewedClip>;
};
type Index = {
  schema: string; manifest: string; manifestSha256: string;
  blockBytes: number; blocks: Record<string, string[]>;
};
type Library = Map<string, Asset & { blocks: string[] }>;
const scripts = [...interview.steps, ...interview.alternateDestination];
const prefix = "ad-to-text/guide/r2/";
const hashPattern = /^[0-9a-f]{64}$/;
const tokenPattern = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
export const digest = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
export const assetKey = (asset: Asset) => prefix + "objects/" + asset.sha256 + "." + asset.format;
export const indexKey = (sha256: string) => prefix + "indexes/" + sha256 + ".json";

function requireMedia(ok: unknown): asserts ok {
  if (!ok) throw new Error("Guide library unavailable");
}

export function mediaEnv(name: string) {
  const value = process.env[name];
  requireMedia(value?.trim());
  return value!;
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function reviewedAssets(raw: string): Asset[] {
  requireMedia(text(raw) && Buffer.byteLength(raw) <= manifestLimit);
  const m: ReviewedManifest = JSON.parse(raw);
  requireMedia(m.schema === "ad-to-text.guide-library.v1" && m.state === "approved" &&
    m.model === "happywan/video" && m.scriptRevision === "r2" && m.language === "en" &&
    text(m.version) && tokenPattern.test(m.version) && text(m.presenterRevision) &&
    tokenPattern.test(m.presenterRevision) && text(m.authorizationRef));
  requireMedia(interview.contract === "ad-to-text.v1" && scripts.length === 13 &&
    new Set(scripts.map(s => s.id)).size === 13 && Object.keys(m.clips).length === 13);
  const assets: Asset[] = [];
  for (const { id, script } of scripts) {
    const clip = m.clips[id];
    requireMedia(/^[a-z]+$/.test(id) && clip?.state === "approved" && text(clip.reviewRef) &&
      clip.authorizationRef === m.authorizationRef && clip.scriptSha256 === digest(script) &&
      Number.isSafeInteger(clip.durationMs) && clip.durationMs > 0 && clip.durationMs <= 45000);
    const transcript = script + "\n";
    requireMedia(clip.files.txt.sha256 === digest(transcript) &&
      clip.files.txt.bytes === Buffer.byteLength(transcript));
    for (const format of Object.keys(formats) as Format[]) {
      const { bytes, sha256 } = clip.files[format];
      requireMedia(Number.isSafeInteger(bytes) && bytes > 0 && bytes <= formats[format].limit &&
        text(sha256) && hashPattern.test(sha256));
      assets.push({ name: id + "." + format, format, sha256, bytes });
    }
  }
  return assets;
}

export function releasePin() {
  const hash = mediaEnv("ATS_MEDIA_INDEX_SHA256");
  const signature = mediaEnv("ATS_MEDIA_SIGNATURE");
  const publicKey = mediaEnv("ATS_MEDIA_PUBLIC_KEY").replace(/\\n/g, "\n");
  requireMedia(hashPattern.test(hash) && /^[A-Za-z0-9+/]{86}==$/.test(signature) &&
    publicKey.startsWith("-----BEGIN PUBLIC KEY-----"));
  const manifestHash = mediaEnv("ATS_MEDIA_MANIFEST_SHA256");
  requireMedia(hashPattern.test(manifestHash));
  return { hash, signature, publicKey, manifestHash };
}

export function verifyIndex(raw: Uint8Array, pin: ReturnType<typeof releasePin>): Library {
  requireMedia(raw.length <= indexLimit && digest(raw) === pin.hash);
  const key = createPublicKey(pin.publicKey);
  requireMedia(key.asymmetricKeyType === "ed25519" &&
    verify(null, raw, key, Buffer.from(pin.signature, "base64")));
  const idx: Index = JSON.parse(utf8.decode(raw));
  requireMedia(idx.schema === "ats.guide-index.v1" && idx.blockBytes === blockBytes &&
    text(idx.manifest) && idx.manifestSha256 === pin.manifestHash &&
    digest(idx.manifest) === idx.manifestSha256);
  const assets = reviewedAssets(idx.manifest);
  requireMedia(Object.keys(idx.blocks).length === assets.length);
  const library: Library = new Map();
  for (const asset of assets) {
    const blocks = idx.blocks[asset.name];
    requireMedia(Array.isArray(blocks) && blocks.length === Math.ceil(asset.bytes / blockBytes) &&
      blocks.every(hash => text(hash) && hashPattern.test(hash)));
    if (blocks.length === 1) requireMedia(blocks[0] === asset.sha256);
    library.set(asset.name, { ...asset, blocks });
  }
  return library;
}

export function mediaStorage(credentials: { accessKeyId: string; secretAccessKey: string; sessionToken?: string }) {
  const endpoint = new URL(mediaEnv("ATS_MEDIA_ENDPOINT"));
  requireMedia(endpoint.protocol === "https:" && !endpoint.username && !endpoint.password &&
    !endpoint.search && !endpoint.hash);
  const bucket = mediaEnv("ATS_MEDIA_BUCKET");
  requireMedia(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket));
  return {
    bucket,
    client: new S3Client({
      endpoint: endpoint.href, region: mediaEnv("ATS_MEDIA_REGION"), forcePathStyle: true,
      credentials, maxAttempts: 2, requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
    }),
  };
}

type Store = ReturnType<typeof mediaStorage>;
let reader: Store | undefined;
type GhlReceipt = {
  locationId: string;
  folderId: string;
  files: Record<string, FileEntry & { fileId: string; url: string }>;
};
type GhlStore = { hash: string; receipt: GhlReceipt };
type Catalog = { store: Store | GhlStore; assets: Library };
let cached: { pin: string; library: Promise<Catalog> } | undefined;

export function ghlLocation() {
  const location = mediaEnv("ATS_GHL_MEDIA_LOCATION_ID");
  requireMedia(/^[A-Za-z0-9_-]{1,128}$/.test(location));
  return location;
}

// Match the entire raw URL. Even explicit default ports, userinfo, encoded
// paths, query strings, alternate buckets and other accounts are rejected.
const ghlUrl = /^https:\/\/(?:assets[.]cdn[.]filesafe[.]space|storage[.]googleapis[.]com\/msgsndr)\/([A-Za-z0-9_-]+)\/media\/[A-Za-z0-9_-]{1,256}[.](?:mp4|txt)$/;
// The v3 API also returns a delivery URL scoped by file ID instead of location.
// The uploader reconciles each ID to the location and folder before registration.
const deliveryUrl = /^https:\/\/files[.]leadconnectorhq[.]com\/file\/([a-zA-Z0-9_-]{1,128})\/[a-zA-Z0-9_-]{1,256}[.](?:mp4|txt)$/;
export function ghlReceipt(value: unknown, location: string, assets: Library): GhlReceipt {
  const receipt = value as GhlReceipt;
  const id = /^[A-Za-z0-9_-]{1,128}$/;
  requireMedia(receipt?.locationId === location && text(receipt.folderId) && id.test(receipt.folderId));
  const files: GhlReceipt["files"] = {};
  const ids = new Set<string>(), urls = new Set<string>();
  for (const asset of assets.values()) {
    if (asset.format !== "mp4") continue;
    const file = receipt.files[asset.name];
    requireMedia(file?.bytes === asset.bytes && file.sha256 === asset.sha256 &&
      text(file.fileId) && id.test(file.fileId) && !ids.has(file.fileId) &&
      text(file.url) && !urls.has(file.url) &&
      (ghlUrl.exec(file.url)?.[1] === location || deliveryUrl.exec(file.url)?.[1] === file.fileId));
    ids.add(file.fileId);
    urls.add(file.url);
    files[asset.name] = { fileId: file.fileId, url: file.url, bytes: file.bytes, sha256: file.sha256 };
  }
  requireMedia(Object.keys(receipt.files).length === ids.size);
  return { locationId: location, folderId: receipt.folderId, files };
}

async function catalog(pin: ReturnType<typeof releasePin>, location: string | null): Promise<Catalog> {
  if (location !== null) {
    const { rows } = await db().query<{ index_bytes: Buffer; receipt: unknown }>(
      "SELECT index_bytes,receipt FROM guide_libraries WHERE location_id=$1 AND index_hash=$2",
      [location, pin.hash]);
    requireMedia(rows.length === 1);
    const assets = verifyIndex(rows[0].index_bytes, pin);
    const receipt = ghlReceipt(rows[0].receipt, location, assets);
    return { assets, store: { hash: pin.hash, receipt } };
  }
  reader ??= mediaStorage({
    accessKeyId: mediaEnv("ATS_MEDIA_ACCESS_KEY_ID"),
    secretAccessKey: mediaEnv("ATS_MEDIA_SECRET_ACCESS_KEY"),
    sessionToken: process.env.ATS_MEDIA_SESSION_TOKEN || undefined,
  });
  return { store: reader, assets: await load(reader, pin) };
}

async function load(store: Store, pin: ReturnType<typeof releasePin>) {
  const result = await store.client.send(new GetObjectCommand({
    Bucket: store.bucket, Key: indexKey(pin.hash),
  }), { abortSignal: AbortSignal.timeout(15000) });
  requireMedia(result.Body);
  const stream = result.Body.transformToWebStream().getReader();
  try {
    const size = result.ContentLength;
    requireMedia(result.$metadata.httpStatusCode === 200 && !result.ContentEncoding &&
      size !== undefined && size > 0 && size <= indexLimit);
    const bytes = Buffer.alloc(size);
    let offset = 0;
    for (;;) {
      const { value, done } = await stream.read();
      if (done) break;
      requireMedia(offset + value.length <= size);
      bytes.set(value, offset);
      offset += value.length;
    }
    requireMedia(offset === size);
    return verifyIndex(bytes, pin);
  } finally {
    await stream.cancel().catch(() => {});
  }
}

// A single deployment-wide immutable index. Never cache identity or authorization.
function library() {
  const pin = releasePin();
  const backend = mediaEnv("ATS_MEDIA_BACKEND");
  requireMedia(backend === "s3" || backend === "ghl");
  const location = backend === "ghl" ? ghlLocation() : null;
  const key = JSON.stringify([backend, location, pin]);
  if (cached?.pin === key) return cached.library;
  const pending = catalog(pin, location);
  cached = { pin: key, library: pending };
  pending.catch(() => { if (cached?.library === pending) cached = undefined; });
  return pending;
}

function extent(range: string | null, size: number) {
  if (range === null) return { start: 0, end: size - 1 };
  const m = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
  if (!m || (!m[1] && !m[2])) return null;
  const left = Number(m[1]), right = Number(m[2]);
  if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right)) return null;
  if (!m[1]) return right ? { start: Math.max(0, size - right), end: size - 1 } : null;
  const end = m[2] ? Math.min(size - 1, right) : size - 1;
  return left <= end ? { start: left, end } : null;
}

async function openSpan(store: Store | GhlStore, asset: Asset, from: number, to: number) {
  const range = "bytes=" + from + "-" + to;
  const expected = "bytes " + from + "-" + to + "/" + asset.bytes;
  if ("receipt" in store) {
    if (asset.format !== "mp4") {
      const { rows } = await db().query<{ content: Buffer }>(
        "SELECT content FROM guide_sidecars WHERE location_id=$1 AND index_hash=$2 AND name=$3",
        [store.receipt.locationId, store.hash, asset.name]);
      const content = rows[0]?.content;
      requireMedia(content?.length === asset.bytes && digest(content) === asset.sha256);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(content.subarray(from, to + 1)); controller.close(); },
      });
      return { stream, full: false };
    }
    const url = store.receipt.files[asset.name].url;
    if (url.endsWith(".txt")) {
      const stream = await protectedSpan(url, asset.name, asset.sha256, asset.bytes, from, to);
      return { stream, full: false };
    }
    const result = await fetch(url, {
      headers: { Range: range, "Accept-Encoding": "identity" },
      credentials: "omit", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(120000),
    });
    requireMedia(result.body);
    try {
      const full = result.status === 200;
      const encoding = result.headers.get("content-encoding");
      const length = result.headers.get("content-length");
      requireMedia(!result.redirected && (!encoding || encoding === "identity") &&
        (full ? !result.headers.has("content-range") :
          result.status === 206 && result.headers.get("content-range") === expected) &&
        (length === null || length === String(full ? asset.bytes : to - from + 1)));
      return { stream: result.body, full };
    } catch (error) {
      await result.body.cancel().catch(() => {});
      throw error;
    }
  }
  const result = await store.client.send(new GetObjectCommand({
    Bucket: store.bucket, Key: assetKey(asset), Range: range,
  }), { abortSignal: AbortSignal.timeout(120000) });
  requireMedia(result.Body);
  const stream = result.Body.transformToWebStream();
  try {
    requireMedia(result.$metadata.httpStatusCode === 206 && !result.ContentEncoding &&
      result.ContentRange === expected && result.ContentLength === to - from + 1);
    return { stream, full: false };
  } catch (error) {
    await stream.cancel().catch(() => {});
    throw error;
  }
}

async function streamAsset(store: Store | GhlStore, asset: Asset & { blocks: string[] }, start: number, end: number) {
  // A partial browser request still authenticates whole blocks.
  const first = Math.floor(start / blockBytes), last = Math.floor(end / blockBytes);
  const from = first * blockBytes, to = Math.min((last + 1) * blockBytes, asset.bytes) - 1;
  const { stream, full } = await openSpan(store, asset, from, to);
  const source = stream.getReader();
  const stop = () => source.cancel().catch(() => {});
  let carry = new Uint8Array(0) as Uint8Array;
  let block = full ? 0 : first;
  async function nextBlock() {
    const offset = block * blockBytes;
    const part = new Uint8Array(Math.min(blockBytes, asset.bytes - offset));
    let used = 0;
    while (used < part.length) {
      if (!carry.length) {
        const chunk = await source.read();
        requireMedia(!chunk.done);
        carry = chunk.value;
      }
      const count = Math.min(part.length - used, carry.length);
      part.set(carry.subarray(0, count), used);
      used += count;
      carry = carry.subarray(count);
    }
    requireMedia(digest(part) === asset.blocks[block]);
    block++;
    return part.subarray(Math.max(0, start - offset), Math.min(part.length, end - offset + 1));
  }
  try {
    // Some GHL origins ignore Range. Verify and discard the prefix one block at a time.
    while (block < first) await nextBlock();
    const initial = await nextBlock();
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(initial);
        if (block > last) { controller.close(); void stop(); }
      },
      async pull(controller) {
        try {
          controller.enqueue(await nextBlock());
          if (block > last) { controller.close(); await stop(); }
        } catch {
          await stop();
          controller.error(new Error("Guide playback interrupted"));
        }
      },
      cancel: stop,
    });
  } catch (error) {
    await stop();
    throw error;
  }
}

// Called only after the route checks the current owner session and installation.
export async function guide(name: string, range: string | null): Promise<Response> {
  const headers = new Headers({
    "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin", "Accept-Ranges": "bytes",
  });
  const unavailable = () => Response.json({ error: "This clip is unavailable. Read the written guide." },
    { status: 404, headers });
  const match = /^([a-z]+)\.(mp4|jpg|vtt)$/.exec(name);
  if (!match || !scripts.some(s => s.id === match[1])) return unavailable();
  try {
    const { store, assets } = await library();
    const asset = assets.get(name);
    if (!asset) return unavailable();
    const span = extent(range, asset.bytes);
    if (!span) {
      headers.set("Content-Range", "bytes */" + asset.bytes);
      return new Response(null, { status: 416, headers });
    }
    const { start, end } = span;
    const body = await streamAsset(store, asset, start, end);
    headers.set("Content-Type", formats[asset.format].type);
    headers.set("Content-Length", String(end - start + 1));
    if (range !== null) headers.set("Content-Range", "bytes " + start + "-" + end + "/" + asset.bytes);
    return new Response(body, { status: range === null ? 200 : 206, headers });
  } catch {
    return unavailable();
  }
}
