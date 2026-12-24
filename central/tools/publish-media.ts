// Explicit operator commands only. No imports from app routes to this file.
import { createHash, createPrivateKey, sign } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { db } from "../src/lib/core";
import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import {
  assetKey, blockBytes, digest, formats, indexKey, indexLimit, manifestLimit,
  ghlLocation, ghlReceipt, mediaEnv, mediaStorage, releasePin, reviewedAssets, verifyIndex,
} from "../src/lib/media";

type Store = ReturnType<typeof mediaStorage>;
type Asset = ReturnType<typeof reviewedAssets>[number];
function required(condition: unknown): asserts condition {
  if (!condition) throw new Error("Missing or inconsistent release inputs");
}

async function read(path: string, limit: number, privateKey = false) {
  required(isAbsolute(path));
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    required(info.isFile() && info.size > 0 && info.size <= limit);
    if (privateKey) required((info.mode & 0o077) === 0);
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < info.size) {
      const { bytesRead } = await file.read(bytes, offset, info.size - offset, offset);
      required(bytesRead > 0);
      offset += bytesRead;
    }
    required((await file.stat()).size === info.size);
    return bytes;
  } finally { await file.close(); }
}

async function assetBytes(root: string, asset: Asset) {
  const bytes = await read(join(root, asset.name), asset.bytes);
  required(bytes.length === asset.bytes && digest(bytes) === asset.sha256);
  return bytes;
}

// Deterministic reconstruction binds the original assembly and every served block.
// All commands finish this pass before signing or attempting any network writes.
async function prepare(root: string) {
  required(isAbsolute(root) && (await lstat(root)).isDirectory());
  const raw = await read(join(root, "manifest.json"), manifestLimit);
  const manifestSha256 = digest(raw);
  required(manifestSha256 === mediaEnv("ATS_MEDIA_MANIFEST_SHA256"));
  const manifest = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
  const assets = reviewedAssets(manifest);
  const blocks: Record<string, string[]> = {};
  for (const asset of assets) {
    const bytes = await assetBytes(root, asset);
    const hashes: string[] = [];
    for (let offset = 0; offset < bytes.length; offset += blockBytes) {
      hashes.push(digest(bytes.subarray(offset, offset + blockBytes)));
    }
    blocks[asset.name] = hashes;
  }
  const index = Buffer.from(JSON.stringify({
    schema: "ats.guide-index.v1", manifest, manifestSha256, blockBytes, blocks,
  }));
  required(index.length <= indexLimit);
  return { assets, index, manifest };
}

async function signOffline(index: Buffer, keyPath: string, receipt: string) {
  required(isAbsolute(receipt));
  const key = createPrivateKey(await read(keyPath, 16384, true));
  required(key.asymmetricKeyType === "ed25519");
  const hash = digest(index);
  const signature = sign(null, index, key).toString("base64");
  verifyIndex(index, { hash, signature, manifestHash: mediaEnv("ATS_MEDIA_MANIFEST_SHA256"),
    publicKey: mediaEnv("ATS_MEDIA_PUBLIC_KEY").replace(/\\n/g, "\n") });
  await writeFile(receipt, JSON.stringify({
    ATS_MEDIA_INDEX_SHA256: hash, ATS_MEDIA_SIGNATURE: signature,
  }, null, 2) + "\n", { flag: "wx", mode: 0o600 });
}

async function confirm(store: Store, key: string, bytes: Buffer) {
  const result = await store.client.send(new GetObjectCommand({ Bucket: store.bucket, Key: key }),
    { abortSignal: AbortSignal.timeout(180000) });
  required(result.Body);
  const stream = result.Body.transformToWebStream().getReader();
  try {
    required(result.$metadata.httpStatusCode === 200 && result.ContentLength === bytes.length &&
      !result.ContentEncoding);
    const hash = createHash("sha256");
    let length = 0;
    for (;;) {
      const { done, value } = await stream.read();
      if (done) break;
      length += value.length;
      required(length <= bytes.length);
      hash.update(value);
    }
    required(length === bytes.length && hash.digest("hex") === digest(bytes));
  } finally { await stream.cancel().catch(() => {}); }
}

async function createOnce(store: Store, key: string, bytes: Buffer, type: string) {
  try {
    await store.client.send(new PutObjectCommand({
      Bucket: store.bucket, Key: key, Body: bytes, ContentLength: bytes.length,
      ContentType: type, CacheControl: "private, no-store", IfNoneMatch: "*",
    }), { abortSignal: AbortSignal.timeout(180000) });
  } catch (error) {
    // A prior successful run may own this key. Only accept identical bytes.
    if ((error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode !== 412) throw error;
  }
  await confirm(store, key, bytes);
}

async function publish(root: string, assets: Asset[], index: Buffer) {
  const pin = releasePin();
  verifyIndex(index, pin);
  const store = mediaStorage({
    accessKeyId: mediaEnv("ATS_MEDIA_PUBLISH_ACCESS_KEY_ID"),
    secretAccessKey: mediaEnv("ATS_MEDIA_PUBLISH_SECRET_ACCESS_KEY"),
    sessionToken: process.env.ATS_MEDIA_PUBLISH_SESSION_TOKEN || undefined,
  });
  try {
    for (const asset of assets) {
      const bytes = await assetBytes(root, asset);
      await createOnce(store, assetKey(asset), bytes, formats[asset.format].type);
    }
    // Make the release available only after readback of all 39 private files.
    await createOnce(store, indexKey(pin.hash), index, "application/json");
  } finally { store.client.destroy(); }
}

// Upload is a separate operator action. Register only the approved release and
// the normalized references from its receipt, without any GHL or S3 credentials.
// The same evidence validator backs the non-mutating `verify` preflight so an
// operator can confirm the signed library and existing encrypted uploads before
// any catalog write.
async function ghlEvidence(path: string, index: Buffer) {
  const pin = releasePin(), location = ghlLocation();
  const library = verifyIndex(index, pin);
  const manifest = JSON.parse(JSON.parse(index.toString("utf8")).manifest);
  const raw = await read(path, 256 * 1024);
  // Bind the operator's complete, reconciled inventory, including its folder
  // and upload identities, to the signed index before consuming any URLs.
  required(manifest.protectedGhlReceiptSha256 === digest(raw) &&
    typeof manifest.preReleaseSha256 === "string" && /^[a-f0-9]{64}$/.test(manifest.preReleaseSha256));
  const staged = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  const receipt = ghlReceipt(staged, location, library);
  required(!staged.pending && staged.inventoryMatched === 13);
  const key = mediaEnv("ATS_GHL_MEDIA_KEY");
  const uploads = Object.values(receipt.files) as { url: string; bytes: number }[];
  required(staged.mode === "protected" && /^[a-f0-9]{64}$/.test(key) &&
    digest(Buffer.from(key, "hex")) === staged.keyId &&
    uploads.every(f => f.url.endsWith(".txt") && f.bytes <= 4 * 1024 * 1024));
  return { pin, location, library, staged, receipt, rawDigest: digest(raw) };
}

// Non-mutating registration preflight: verify the exact signed index and the
// existing protected Convert and Flow Go High Level uploads, then stop. No
// database connection, no object upload and no configuration change.
async function verifyReady(signingReceiptPath: string, ghlReceiptPath: string, index: Buffer) {
  const raw = await read(signingReceiptPath, 4096);
  const signed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  required(signed && Object.keys(signed).sort().join(",") === "ATS_MEDIA_INDEX_SHA256,ATS_MEDIA_SIGNATURE");
  required(/^[a-f0-9]{64}$/.test(signed.ATS_MEDIA_INDEX_SHA256) &&
    /^[A-Za-z0-9+/]{86}==$/.test(signed.ATS_MEDIA_SIGNATURE));
  verifyIndex(index, {
    hash: signed.ATS_MEDIA_INDEX_SHA256, signature: signed.ATS_MEDIA_SIGNATURE,
    publicKey: mediaEnv("ATS_MEDIA_PUBLIC_KEY").replace(/\\n/g, "\n"),
    manifestHash: mediaEnv("ATS_MEDIA_MANIFEST_SHA256"),
  });
  const evidence = await ghlEvidence(ghlReceiptPath, index);
  const clips = [...evidence.library.values()].filter(asset => asset.format === "mp4").length;
  console.log(JSON.stringify({
    schema: "ats.guide-verify.v1", ok: true, clips, assets: evidence.library.size,
    manifestSha256: mediaEnv("ATS_MEDIA_MANIFEST_SHA256"),
    indexSha256: signed.ATS_MEDIA_INDEX_SHA256,
    protectedReceiptSha256: evidence.rawDigest,
    uploadsReused: Object.keys(evidence.staged.files).length,
    keyIdMatched: true, locationMatched: true,
  }));
  return evidence;
}

async function registerGhl(root: string, path: string, index: Buffer) {
  const { pin, location, library, receipt } = await ghlEvidence(path, index);
  const sidecars = new Map<string, Buffer>();
  for (const asset of library.values()) {
    if (asset.format !== "mp4") sidecars.set(asset.name, await assetBytes(root, asset));
  }

  const pool = db();
  try {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const release = [location, pin.hash, index, JSON.stringify(receipt)];
      const inserted = await client.query(
        "INSERT INTO guide_libraries(location_id,index_hash,index_bytes,receipt) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
        release);
      if (!inserted.rowCount) {
        // An exact retry is harmless. Never replace a location, file, URL or signed index.
        required((await client.query(
          "SELECT 1 FROM guide_libraries WHERE location_id=$1 AND index_hash=$2 AND index_bytes=$3 AND receipt=$4",
          release)).rowCount === 1);
      }
      for (const [name, content] of sidecars) {
        const args = [location, pin.hash, name, content];
        const sql = inserted.rowCount
          ? "INSERT INTO guide_sidecars(location_id,index_hash,name,content) VALUES($1,$2,$3,$4)"
          : "SELECT 1 FROM guide_sidecars WHERE location_id=$1 AND index_hash=$2 AND name=$3 AND content=$4";
        required((await client.query(sql, args)).rowCount === 1);
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  } finally { await pool.end(); }
}

async function main() {
  const [command, root, ...args] = process.argv.slice(2);
  required(root && (
    (command === "sign" && args.length === 2) ||
    (command === "verify" && args.length === 2 && mediaEnv("ATS_MEDIA_BACKEND") === "ghl") ||
    (command === "register-ghl" && args.length === 1 && mediaEnv("ATS_MEDIA_BACKEND") === "ghl") ||
    (command === "publish" && !args.length && mediaEnv("ATS_MEDIA_BACKEND") === "s3")));
  const { assets, index } = await prepare(root);
  if (command === "sign") {
    await signOffline(index, args[0], args[1]);
    console.log("Offline guide receipt written. Nothing uploaded.");
  } else if (command === "verify") {
    await verifyReady(args[0], args[1], index);
    console.log("Signed guide index and existing protected uploads verified. Nothing was written.");
  } else if (command === "register-ghl") {
    await registerGhl(root, args[0], index);
    console.log("Approved GHL guide catalog registered. Runtime configuration unchanged.");
  } else {
    await publish(root, assets, index);
    console.log("Private library stored and read back. Runtime configuration unchanged.");
  }
}

main().catch(() => {
  console.error("Media operation stopped. Review the signed inputs, media receipt, storage and credentials before resuming.");
  process.exitCode = 1;
});
