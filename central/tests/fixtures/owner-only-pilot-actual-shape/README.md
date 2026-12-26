# Owner-only pilot actual-shape fixture — repo-local, synthetic only

This directory is the repo-local synthetic fixture source for the test; no external fixture paths are used.
fixture references in `central/tests/owner-only-pilot-actual-shape.test.ts`.

Place it at:

    central/tests/fixtures/owner-only-pilot-actual-shape/

and point `FX` at `here('./fixtures/owner-only-pilot-actual-shape/')`, `META` at
`join(FX, 'actual-shape-meta.json')`, and `EVIDENCE_DIR` at `FX`. No environment override
or machine path is needed.

Contents are entirely synthetic: deterministic synthetic media bytes, a synthetic Ed25519
media public key (no private key is stored here), synthetic owner approval, synthetic AI
technical review, synthetic trusted context/signed state, and synthetic GCM-encrypted stored
objects. There are no real owner statements, real media, live logs, or secrets.
The fixture matches the reviewed actual shapes (ad-to-text.guide-library.v1, no-schema GHL
protected receipt, ats.guide-independent-ai-pilot-technical-review.v1) and the signed state:

- signed-state-v3.json sha256 f65a1079c41831bc2664eded9ccc114ccdaaa09451b8c88ccfbe9ef4e538d5f5
- canonical payload (state minus operatorSignature and revocation) a9b1c2ae9cecad509b41558dbff047e069bcaa99a4910fd3b5ef50e1820975ce
- operator public key spki sha256 8d54c52de183120a1fd8774b27b7fa28ed272e8a4c0c12e34bafbd8011cf026b
- manifest sha256 d8b2cd4213d89f7f50b8630075e1fc5cd323423ad5342dd9b3f4262ec5b036d5
- index sha256 f56e053389da460290b38776537421c5914ba2bd41ce3e8e52cb85f44e2a00bb
- owner approval sha256 6c805e983c1951d8bf252016c8333a1ed0fce216e72b4c61e224385ff6203726
- protected receipt sha256 9ff7ef20161e87a47f482d34dbeb36746d4ebd9d894c6d27eee19e48f333b79a
- asset set sha256 82def40a5a1db3a53b6aaf9d9ce4bfe9a2fc0cc911f7bcd351c02b7a1b520761
- scope sha256 c9156a1d3203289e8f04504318741f545d497cb7ddaf2f8a05958944f5b5a06c

`FIXTURE-SHA256SUMS.txt` lists the SHA-256 of every file. `actual-shape-meta.json` is the
lean metadata object consumed by the test (no paths or private key fields).
