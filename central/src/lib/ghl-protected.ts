import { createDecipheriv } from "node:crypto";

// stage-ghl.py writes a sequence of independent base64 AES-GCM records.
// Fixed-size records allow seeks without reading previous clips or blocks.
const block = 256 * 1024;
const encoded = (n: number) => Math.ceil((12 + n + 16) / 3) * 4;
const stride = encoded(block);
function requireSpan(value: unknown): asserts value {
  if (!value) throw new Error("Guide storage unavailable");
}

async function readStored(url: string, start: number, end: number, total: number) {
  const signal = AbortSignal.timeout(30000);
  const options: RequestInit = {
    headers: { Range: 'bytes=' + start + '-' + end, 'Accept-Encoding': 'identity' },
    signal, credentials: 'omit', redirect: 'manual', cache: 'no-store'
  };
  let res = await fetch(url, options);
  // A file link may hand off to the provider's object store. Never forward
  // application credentials, and never follow arbitrary redirect chains.
  if ([301,302,303,307,308].includes(res.status)) {
    await res.body?.cancel();
    const next = new URL(res.headers.get('location') || '');
    requireSpan(next.protocol === 'https:' && !next.username && !next.password &&
      !next.port && !next.hash && ['storage.googleapis.com','assets.cdn.filesafe.space',
        'assets-registry.leadconnectorhq.com'].includes(next.hostname));
    res = await fetch(next, options);
  }
  requireSpan(res.body);
  const reader = res.body.getReader();
  try {
    const full = res.status === 200 && !res.headers.has('content-range');
    requireSpan(full || (res.status === 206 &&
      res.headers.get('content-range') === 'bytes ' + start + '-' + end + '/' + total));
    const length = full ? total : end - start + 1;
    const header = res.headers.get('content-length');
    if (header && !res.headers.has('content-encoding')) requireSpan(Number(header) === length);
    const bytes = Buffer.alloc(end - start + 1);
    const skip = full ? start : 0;
    let read = 0;
    while (read < skip + bytes.length) {
      const { done, value } = await reader.read();
      requireSpan(!done && value && read + value.length <= length);
      const offset = Math.max(0, skip - read);
      if (offset < value.length) {
        bytes.set(value.subarray(offset, skip + bytes.length - read), Math.max(0, read - skip));
      }
      read += value.length;
    }
    return bytes;
  } finally { await reader.cancel().catch(() => {}); }
}

// Only called with a validated catalog URL and aligned plaintext range.
// The caller also verifies decrypted blocks against the signed release index.
export async function protectedSpan(url: string, name: string, sha256: string,
                                    size: number, from: number, to: number) {
  const secret = process.env.ATS_GHL_MEDIA_KEY;
  requireSpan(secret && /^[0-9a-f]{64}$/.test(secret));
  requireSpan(from >= 0 && from % block === 0 && from <= to && to < size &&
    ((to + 1) % block === 0 || to === size - 1) && size <= 4 * 1024 * 1024);
  const key = Buffer.from(secret, "hex");
  const total = Math.floor(size / block) * stride + (size % block ? encoded(size % block) : 0);
  const first = from / block * stride;
  const last = Math.min(total, (Math.floor(to / block) + 1) * stride) - 1;
  const bytes = await readStored(url, first, last, total);
  let offset = from;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const start = (offset - from) / block * stride;
      const length = Math.min(block, size - offset);
      const raw = bytes.toString('latin1', start, start + encoded(length));
      const packed = Buffer.from(raw, 'base64');
      requireSpan(packed.length === length + 28 && packed.toString('base64') === raw);
      const decipher = createDecipheriv('aes-256-gcm', key, packed.subarray(0, 12));
      decipher.setAAD(Buffer.from(['ats/ghl/v1', name, sha256, size, offset].join('/')));
      decipher.setAuthTag(packed.subarray(-16));
      const data = Buffer.concat([decipher.update(packed.subarray(12, -16)), decipher.final()]);
      controller.enqueue(data);
      offset += length;
      if (offset > to) controller.close();
    }
  });
}
