/**
 * Static text-fallback / refusal-message checks for central guide playback.
 * Source-level guards only (no browser, no network, no live media).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const api = read('../src/components/ad-to-text/api.ts');
const guide = read('../src/components/ad-to-text/Guide.tsx');
const workspace = read('../src/components/ad-to-text/Workspace.tsx');
const route = read('../src/app/api/ad-to-text/[...path]/route.ts');
const media = read('../src/lib/media.ts');

test('Guide has an accessible video-unavailable fallback that keeps the transcript', () => {
  assert.ok(guide.includes('Video unavailable. You can continue with the written guide.'));
  assert.match(guide, /role="status">Video unavailable\. You can continue with the written guide\./);
  assert.match(guide, /<details className=\{s\.transcript\} open=\{failed \|\| noCaptions \|\| undefined\}>/);
  assert.match(guide, /<summary>Guide transcript<\/summary><p>\{transcript\}<\/p>/);
  assert.match(guide, /Captions are unavailable\. Read the transcript below\./);
  // A clip URL is only built when the server advertised the exact guide base.
  assert.match(guide, /const media = base === API \+ '\/guides' \? base \+ '\/' \+ encodeURIComponent\(clip\) : '';/);
  assert.match(api, /^export const API = '\/api\/ad-to-text';/m);
});

test('central Workspace gates the video guide on guideBase and offers the written guide', () => {
  assert.match(workspace, /const hasMedia = session\.guideBase === API \+ '\/guides';/);
  assert.match(workspace, /const videoEnabled = guideLoaded && showGuide && hasMedia;/);
  assert.match(workspace, /\{videoEnabled && <Guide key=\{current\.id\} base=\{session\.guideBase\}/);
  assert.match(workspace, /\{hasMedia && guideLoaded && <button type="button" role="switch" aria-checked=\{showGuide\}/);
  assert.match(workspace, /\{guideLoaded && !videoEnabled && <details className=\{s\.transcript\} key=\{current\.id\}>/);
  assert.match(workspace, /<summary>Read the full guide<\/summary><p>\{current\.script\}<\/p>\s*<\/details>/);
});

test('central route advertises guideBase only when the media manifest hash matches', () => {
  assert.match(route, /const stockMedia=!!s\.media_hash&&s\.media_hash===process\.env\.ATS_MEDIA_MANIFEST_SHA256/);
  assert.match(route, /if\(ownerOnlyStoreEnabled\(\)\)\{/);
  assert.match(route, /loadOwnerOnlyStateForSession\(s,Date\.now\(\)\)/);
  assert.match(route, /check\(stockMedia,404\)/);
  assert.match(route, /if\(ownerState\)guideBase=ownerOnlyGate\(s,null,\{state:ownerState\}\)\.guideBase/);
  assert.match(route, /else if\(stockMedia\)guideBase='\/api\/ad-to-text\/guides'/);
  // The owner-only gate is authoritative for an owner-only state and the stock
  // route is unchanged otherwise (no stock bypass for an owner-only library).
  assert.ok(route.includes('check(stockMedia,404)'));
  assert.equal((route.match(/loadOwnerOnlyStateForSession\(/g) ?? []).length, 2);
});

test('central media 404 message matches the written-guide fallback', () => {
  assert.ok(media.includes('This clip is unavailable. Read the written guide.'));
  assert.match(media, /const unavailable = \(\) => Response\.json\(\{ error: "This clip is unavailable\. Read the written guide\." \},/);
  assert.match(media, /\{ status: 404, headers \}\);/);
});