/**
 * Synthetic-only fixture for central-app guide playback regression tests.
 *
 * NO live media, DB, network or production credentials are touched:
 *  - a 13-clip "approved" manifest is built from the real interview scripts
 *  - an Ed25519-signed 39-asset index is built from deterministic fake bytes
 *  - a GHL receipt is matched to the fake location
 *  - Pool.prototype.query is replaced with an in-process interpreter for the
 *    ONLY two queries the guide path issues (session JOIN + guide_libraries)
 *  - global fetch is replaced by a Range-honouring in-memory object store
 */
import { createCipheriv, createHash, generateKeyPairSync, sign } from 'node:crypto';
import { Pool } from 'pg';
import interview from '../src/components/ad-to-text/interview.json';

export const BLOCK_BYTES = 256 * 1024;
export const ORIGIN = 'https://central.example';
export const LOCATION = 'synthetic_location';
export const OWNER_TOKEN = 'a'.repeat(64);
export const GHL_MEDIA_KEY = 'e'.repeat(64);

export const sha = (data: string | Uint8Array) =>
  createHash('sha256').update(data).digest('hex');

export function makeBytes(seed: string, length: number): Buffer {
  const out = Buffer.alloc(length);
  let x = 2166136261;
  for (let i = 0; i < seed.length; i++) x = Math.imul(x ^ seed.charCodeAt(i), 16777619) >>> 0;
  for (let i = 0; i < length; i++) out[i] = (x + i * 97) & 255;
  return out;
}

/** Encrypt one mp4 as the GHL protected-upload .txt records (AES-256-GCM, 256 KiB blocks). */
export function encodeProtectedBody(name: string, plaintext: Buffer, sha256: string,
  keyHex: string = GHL_MEDIA_KEY, aadName: string = name): Buffer {
  const key = Buffer.from(keyHex, 'hex');
  const records: string[] = [];
  for (let off = 0; off < plaintext.length; off += BLOCK_BYTES) {
    const part = plaintext.subarray(off, Math.min(off + BLOCK_BYTES, plaintext.length));
    const iv = createHash('sha256').update('ats-iv:' + name + ':' + off).digest().subarray(0, 12);
    const c = createCipheriv('aes-256-gcm', key, iv);
    c.setAAD(Buffer.from(['ats/ghl/v1', aadName, sha256, plaintext.length, off].join('/')));
    const ct = Buffer.concat([c.update(part), c.final()]);
    records.push(Buffer.concat([iv, ct, c.getAuthTag()]).toString('base64'));
  }
  return Buffer.from(records.join(''), 'utf8');
}

export type SyntheticGuide = {
  clips: Array<{ id: string; script: string }>;
  assetBytes: Map<string, Buffer>;
  blocks: Record<string, string[]>;
  manifest: string;
  manifestSha256: string;
  indexBytes: Buffer;
  signature: string;
  publicKeyPem: string;
  privateKeyPem: string;
  receipt: any;
  longClip: string;
  longClipBytes: number;
  protectedBodies?: Map<string, Buffer>;
};

export function buildSyntheticGuide(opts: { longClipBytes?: number; protected?: boolean } = {}): SyntheticGuide {
  const longClipBytes = opts.longClipBytes ?? BLOCK_BYTES + 12345;
  const raw = [...(interview as any).steps, ...(interview as any).alternateDestination] as Array<{ id: string; script: string }>;
  const clips = raw.map(({ id, script }) => ({ id, script }));
  const assetBytes = new Map<string, Buffer>();
  const manifestClips: Record<string, any> = {};

  clips.forEach(({ id, script }, i) => {
    const txt = Buffer.from(script + '\n');
    const mp4 = makeBytes(id + '.mp4', i === 0 ? longClipBytes : 5000 + i * 17);
    const jpg = makeBytes(id + '.jpg', 300 + i);
    const vtt = makeBytes(id + '.vtt', 100 + i);
    assetBytes.set(id + '.mp4', mp4); assetBytes.set(id + '.jpg', jpg); assetBytes.set(id + '.vtt', vtt);
    manifestClips[id] = {
      state: 'approved', durationMs: 1000 + i, scriptSha256: sha(script),
      reviewRef: 'review-' + id, authorizationRef: 'auth-synthetic',
      files: {
        mp4: { sha256: sha(mp4), bytes: mp4.length },
        jpg: { sha256: sha(jpg), bytes: jpg.length },
        vtt: { sha256: sha(vtt), bytes: vtt.length },
        txt: { sha256: sha(txt), bytes: txt.length },
      },
    };
  });

  const manifest = JSON.stringify({
    schema: 'ad-to-text.guide-library.v1', state: 'approved', model: 'happywan/video',
    version: 'v-synthetic-1', language: 'en', presenterRevision: 'presenter-synthetic',
    scriptRevision: 'r2', authorizationRef: 'auth-synthetic', clips: manifestClips,
  });
  const blocks: Record<string, string[]> = {};
  for (const [name, buf] of assetBytes) {
    const hashes: string[] = [];
    for (let i = 0; i < buf.length; i += BLOCK_BYTES) {
      hashes.push(sha(buf.subarray(i, Math.min(i + BLOCK_BYTES, buf.length))));
    }
    blocks[name] = hashes;
  }
  const index = JSON.stringify({
    schema: 'ats.guide-index.v1', manifest, manifestSha256: sha(manifest), blockBytes: BLOCK_BYTES, blocks,
  });
  const indexBytes = Buffer.from(index);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const signature = sign(null, indexBytes, privateKey).toString('base64');
  const receipt: any = { locationId: LOCATION, folderId: 'folder_synthetic', files: {} };
  for (const { id } of clips) {
    const b = assetBytes.get(id + '.mp4')!;
    receipt.files[id + '.mp4'] = {
      fileId: 'file_' + id,
      url: 'https://assets.cdn.filesafe.space/' + LOCATION + '/media/' + id + '.mp4',
      bytes: b.length, sha256: sha(b),
    };
  }
  let protectedBodies: Map<string, Buffer> | undefined;
  if (opts.protected) {
    protectedBodies = new Map();
    for (const { id } of clips) {
      const b = assetBytes.get(id + '.mp4')!;
      protectedBodies.set(id + '.txt', encodeProtectedBody(id + '.mp4', b, sha(b)));
      receipt.files[id + '.mp4'].url = 'https://assets.cdn.filesafe.space/' + LOCATION + '/media/' + id + '.txt';
    }
  }
  return {
    clips, assetBytes, blocks, manifest, manifestSha256: sha(manifest), indexBytes, signature,
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    receipt, longClip: clips[0].id, longClipBytes, protectedBodies,
  };
}

export function installSyntheticMediaEnv(guide: SyntheticGuide): void {
  Object.assign(process.env, {
    ATS_ORIGIN: ORIGIN,
    DATABASE_URL: 'postgres://synthetic:synthetic@127.0.0.1:5432/ats_synthetic',
    ATS_MEDIA_INDEX_SHA256: sha(guide.indexBytes),
    ATS_MEDIA_SIGNATURE: guide.signature,
    ATS_MEDIA_PUBLIC_KEY: guide.publicKeyPem,
    ATS_MEDIA_MANIFEST_SHA256: guide.manifestSha256,
    ATS_MEDIA_BACKEND: 'ghl',
    ATS_GHL_MEDIA_LOCATION_ID: LOCATION,
    ATS_GHL_MEDIA_KEY: GHL_MEDIA_KEY,
  });
}

export type GuideHarness = {
  guide: SyntheticGuide;
  installations: any[];
  sessions: Map<string, any>;
  fetchCalls: Array<{ url: string; range: string | null }>;
  fetchMode: 'range' | 'full-200';
  addInstallation: (over?: Record<string, any>) => any;
  addSession: (token: string, installationId: string, opts?: { epoch?: string; expired?: boolean }) => void;
  call: (path: string, opts?: {
    token?: string | null; range?: string | null; urlOrigin?: string;
    headers?: Record<string, string>;
  }) => Promise<Response>;
  restore: () => void;
};

export function createGuideHarness(guide: SyntheticGuide): GuideHarness {
  installSyntheticMediaEnv(guide);
  const installations: any[] = [];
  const sessions = new Map<string, any>();
  const fetchCalls: Array<{ url: string; range: string | null }> = [];
  const harness: GuideHarness = {
    guide, installations, sessions, fetchCalls, fetchMode: 'range',
    addInstallation, addSession, call, restore,
  };

  const scope = (id: string, over: Record<string, any> = {}) => ({
    installationId: id, tenantId: 'tenant-synthetic', companyId: 'company-synthetic',
    locationId: LOCATION, workspaceId: 'workspace-synthetic', origin: ORIGIN,
    permissionRevision: 'perm-synthetic', ...over,
  });

  function addInstallation(over: Record<string, any> = {}) {
    const id = over.id ?? 'inst-synthetic';
    const row = {
      id, scope: scope(id, over.scope ?? {}), business: 'Synthetic Co', owner_hash: 'ownerhash',
      release_hash: 'releasehash', media_hash: guide.manifestSha256, key_box: 'keybox',
      epoch: '1', active: true, ...over,
    };
    installations.push(row);
    return row;
  }

  function addSession(token: string, installationId: string, o: { epoch?: string; expired?: boolean } = {}) {
    sessions.set(sha(token), {
      token_hash: sha(token), installation: installationId, epoch: o.epoch ?? '1',
      tab_hash: sha('tab'), sealed: 'sealed', expired: !!o.expired,
    });
  }

  const origQuery = (Pool.prototype as any).query;
  (Pool.prototype as any).query = async function (sql: any, params: any[] = []) {
    const text = typeof sql === 'string' ? sql : sql.text;
    if (text.includes('FROM sessions s JOIN installations i')) {
      const row = sessions.get(params[0]);
      if (!row || row.expired) return { rows: [] };
      const inst = installations.find(i => i.id === row.installation && String(i.epoch) === String(row.epoch) && i.active);
      if (!inst) return { rows: [] };
      return { rows: [{ ...inst, token_hash: row.token_hash, tab_hash: row.tab_hash, sealed: row.sealed }] };
    }
    if (text.includes('FROM guide_libraries')) {
      if (params[0] !== LOCATION || params[1] !== sha(guide.indexBytes)) return { rows: [] };
      return { rows: [{ index_bytes: guide.indexBytes, receipt: guide.receipt }] };
    }
    if (text.includes('FROM guide_sidecars')) {
      const bytes = guide.assetBytes.get(params[2]);
      return { rows: bytes ? [{ content: bytes }] : [] };
    }
    throw new Error('guide-fixture: unexpected SQL: ' + text);
  };

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any = {}) => {
    const u = String(url);
    const prefix = 'https://assets.cdn.filesafe.space/' + LOCATION + '/media/';
    if (!u.startsWith(prefix)) throw new Error('guide-fixture: unexpected fetch ' + u);
    const name = u.slice(prefix.length);
    const buf = guide.protectedBodies?.get(name) ?? guide.assetBytes.get(name);
    if (!buf) return new Response('not found', { status: 404 });
    const h = new Headers(init.headers as any);
    const r = h.get('range');
    fetchCalls.push({ url: u, range: r });
    if (harness.fetchMode === 'full-200' || !r) {
      return new Response(buf, { status: 200, headers: { 'content-length': String(buf.length) } });
    }
    const m = /^bytes=(\d+)-(\d+)$/.exec(r)!;
    const a = Number(m[1]), b = Math.min(Number(m[2]), buf.length - 1);
    const part = buf.subarray(a, b + 1);
    return new Response(part, {
      status: 206,
      headers: { 'content-length': String(part.length), 'content-range': 'bytes ' + a + '-' + b + '/' + buf.length },
    });
  }) as any;

  async function call(path: string, opts: {
    token?: string | null; range?: string | null; urlOrigin?: string; headers?: Record<string, string>;
  } = {}): Promise<Response> {
    const { NextRequest } = await import('next/server');
    const { GET } = await import('../src/app/api/ad-to-text/[...path]/route.ts');
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.token !== null) headers.cookie = '__Host-ats=' + (opts.token ?? OWNER_TOKEN);
    if (opts.range !== undefined && opts.range !== null) headers.range = opts.range;
    const url = (opts.urlOrigin ?? ORIGIN) + '/api/ad-to-text/' + path;
    const req = new NextRequest(url, { method: 'GET', headers });
    return await (GET as any)(req, { params: Promise.resolve({ path: path.split('/') }) });
  }

  function restore() {
    (Pool.prototype as any).query = origQuery;
    globalThis.fetch = origFetch;
  }

  return harness;
}