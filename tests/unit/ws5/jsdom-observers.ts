/**
 * WS5 step 1 — jsdom lacks IntersectionObserver / ResizeObserver, which
 * framer-motion's whileInView mounts. No-op shims only; no production code.
 */
class NoopObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() { return []; }
  readonly root = null;
  readonly rootMargin = '';
  readonly thresholds: readonly number[] = [];
}
const g = globalThis as unknown as Record<string, unknown>;
if (typeof g.IntersectionObserver === 'undefined') g.IntersectionObserver = NoopObserver;
if (typeof g.ResizeObserver === 'undefined') g.ResizeObserver = NoopObserver;
