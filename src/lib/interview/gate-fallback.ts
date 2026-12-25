/**
 * Interview-gate fallback (U010) — Edge-safe module that lets the middleware
 * check canonical interview-completion state when the signed cookie is absent
 * or expired.
 *
 * The Edge middleware (src/middleware.ts) cannot import better-sqlite3 or fs,
 * so it can't read .workforce-build-state.json directly. This module provides
 * a lightweight HTTP-based fallback: the middleware fetches a thin Node-runtime
 * endpoint that reads the canonical files and returns the completion signal.
 *
 * EDGE-SAFETY: imports NOTHING Node-only (no fs, no node:crypto, no seam.ts).
 * Uses the Web-standard `fetch` API, plus internal-call.ts which is WebCrypto
 * only (crypto.subtle) — available in both Edge and Node.
 */

import { INTERNAL_GATE_HEADER, INTERNAL_HOST_HEADER, mintInternalGateToken } from '@/lib/interview/internal-call';

/** Path of the gate-status Node endpoint (appended to the internal loopback URL). */
const GATE_STATUS_PATH = '/api/interview/gate-status';

interface GateStatusResponse {
  interviewComplete?: boolean;
  buildCompleted?: boolean;
  priorCompletionDeclared?: boolean;
  standardPlaceholder?: boolean;
}

/**
 * Call the Node-runtime gate-status endpoint as a fallback when the signed
 * `mc_interview_complete` cookie is absent, expired, or fails verification.
 *
 * ROUTING: this is an internal same-process call. It MUST use the internal
 * loopback URL (http://127.0.0.1:PORT), NOT the public request origin.
 * Behind a Cloudflare tunnel, `request.nextUrl.origin` resolves to
 * `https://0.0.0.0:PORT` (or the https public host), and fetching that would
 * attempt a TLS handshake against the plain-HTTP Next server — failing in
 * milliseconds and fail-closing the middleware even when the interview is
 * complete. 127.0.0.1 is used over `localhost` to avoid any IPv6 `::1`
 * ambiguity.
 *
 * @returns true if the canonical files say the interview is complete;
 *   false on any failure (network error, timeout, non-OK status, bad JSON)
 *   so the middleware can fail closed to /interview.
 */
export async function checkInterviewCompleteViaFallback(host?: string | null): Promise<boolean> {
  return (await checkInterviewGateStatus(host)) === true;
}

/**
 * Tri-state variant: true = complete, false = the endpoint DEFINITIVELY said
 * incomplete, null = the check itself failed (timeout, busy server, 5xx, bad
 * JSON). A completed owner holding a valid "complete" cookie must never be
 * locked out by a failed CHECK — only by a definitive "incomplete" answer.
 */
export async function checkInterviewGateStatus(host?: string | null): Promise<boolean | null> {
  const port = process.env.CC_PORT || process.env.PORT || '4000';
  const url = `http://127.0.0.1:${port}${GATE_STATUS_PATH}`;
  // 2026-08-17: the Host-spoofing guard requires Cloudflare edge provenance
  // before honoring a client hostname. This loopback call is server-to-server
  // and has none, so without an attestation it is refused (403) and every
  // client tenant fail-closes to /interview — locked out of their own
  // dashboard. Prove we hold the box secret instead; a plain marker header
  // would be forgeable by anything that can reach the origin.
  const headers: Record<string, string> = {};
  if (host) {
    // `Host` is a FORBIDDEN header in the Fetch spec: Node's fetch (undici)
    // silently DROPS it, so on the Node middleware runtime the receiver only
    // ever saw 127.0.0.1 and the host-bound HMAC could never match. Send the
    // claimed host in a normal x- header, which survives; keep `host` too so
    // an Edge-runtime build keeps behaving exactly as before.
    headers[INTERNAL_HOST_HEADER] = host;
    headers.host = host;
    headers[INTERNAL_GATE_HEADER] = await mintInternalGateToken(host);
  }
  // Bounded retry for unavailable storage: a 5xx/timeout/network blip is
  // unknown, not incomplete. Two attempts total, then null -> middleware
  // stays fail-closed. A definitive 200 body is never retried.
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3_000);
    try {
      const res = await fetch(url, {
        method: 'GET',
        signal: controller.signal,
        headers: host ? headers : undefined,
      });
      clearTimeout(timeout);
      if (res.ok) {
        const body = (await res.json()) as GateStatusResponse;
        return body.interviewComplete === true || body.buildCompleted === true || body.priorCompletionDeclared === true
          || body.standardPlaceholder === true;
      }
      if (res.status < 500) return null; // definitive refusal, not retryable
    } catch {
      clearTimeout(timeout);
    }
    if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return null;
}
