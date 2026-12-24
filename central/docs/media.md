# One private guide library

The interview uses the written r2 scripts in `src/components/ad-to-text/interview.json` even when video is unavailable. Eleven main guides and two alternate destinations share the same library across installations. Booking uses `destination`, qualification uses `qualify`, and both sales choices use `sale`.

## Current state

Keep media masters, receipts, voice tracks, drafts, and assembled libraries outside the web project and source control. Complete independent review and distribution authorization before signing, registration or deployment.

## Server boundary

The Node route must authorize each request against the current owner session and installation before calling `guide(name, range)` in `src/lib/media.ts`. Use the same origin as the interview. The final path segment is an exact interview ID followed by `.mp4`, `.jpg` or `.vtt`. Pass the Range header unchanged or null. Never return a bucket URL, a signed object URL, a transcript file, the index, or a manifest. Keep the media helper out of client bundles and public routes.

The server keeps a single verified immutable library index in memory per warm process. Changing the release pins invalidates it. Failed loads are retriable. Every request still needs authorization. Browser responses use private, no-store caching and same-origin resource policy. Single byte ranges, open ends and suffixes return 206. Invalid, multiple or unsatisfiable ranges return 416. A full response returns 200. Missing configuration, unknown files, or an invalid first block return 404 and the written guide remains available. A later corrupt block interrupts playback before any bytes from that block are sent.

The server requests one contiguous range from storage, rounded out to 256 KiB boundaries. It authenticates whole blocks against the signed index and streams only the requested slices. It never needs to buffer a full video. The publisher computes these hashes from the same bytes used to verify each complete approved file.

## Registration handoff preflight

Before registering, confirm the exact signed library and the existing protected uploads without writing anything. The owner-side `guides/guide_readiness.py` helper validates the same chain from the private pre-release through the review record and prints the next operator command. The central verifier below is the exact server-side reader: it reconstructs and verifies the signed index, reads the protected upload receipt and checks its location, file IDs, URLs, digests, 13-file inventory and key-ID binding. It does not connect to PostgreSQL, upload an object or change configuration.

```sh
python3 -B "$GUIDES/guide_ghl_release.py" verify "$LIBRARY" "$SIGNING_RECEIPT" \
  "$MEDIA/ghl/protected.json" "$MEDIA/ghl/media.key"
```

The wrapper reads the index digest and signature from the signing receipt and requires `ATS_MEDIA_MANIFEST_SHA256` and `ATS_MEDIA_PUBLIC_KEY` to be set, plus the verified `ATS_GHL_MEDIA_LOCATION_ID`. It reads the owner-only media key from the file path (never from the command line). With the central app directory as the working directory and the same local `tsx` environment, the underlying read-only command is

```sh
./node_modules/.bin/tsx tools/publish-media.ts verify "$LIBRARY" "$SIGNING_RECEIPT" "$GHL_RECEIPT"
```

It prints one `ats.guide-verify.v1` JSON line: `ok`, `clips`, `assets`, `manifestSha256`, `indexSha256`, `protectedReceiptSha256`, `uploadsReused`, `keyIdMatched` and `locationMatched`. It prints no media key, upload URL, file ID or location identifier. Any inconsistency (signature, manifest pin, receipt digest, file size/hash, file ID or URL shape, location, key ID, pending upload or unmatched inventory) stops the command.

This is the way to reuse the 13 encrypted clips that already exist in the library owner's Convert and Flow Go High Level account: no new upload, no location change and no key exposure. Registration continues to use the existing receipt and owner-only key, and re-checks the same evidence inside its transaction. Re-signing a new manifest (for example after a corrected review reference) does not require uploading the clips again while the four deliverable formats and their bytes are unchanged.

## Protected media storage

Use ATS_MEDIA_BACKEND=ghl for this deployment. The Convert and Flow Go High Level location belongs to the guide library owner and stays the same across clients. Client sign-in and each installation’s approved media hash remain mandatory. Do not copy guides to client accounts. Convert and Flow Go High Level returns normal file links for direct uploads. A protected upload uses an encrypted text file per clip, so Convert and Flow Go High Level does not preview it as video. The authenticated route decrypts the relevant records and serves an MP4. Each encrypted clip is limited to 4 MiB before encoding. A range-ignoring host may require a full encrypted download. The reader buffers only the selected encoded span per request and verifies each decrypted block before serving it.

1. Retain the original local MP4s, staged receipt, and separate 32-byte media key in a protected private workspace. Preserve a protected recovery copy of the key in the approved secret manager during provisioning. Do not log it, commit it or distribute it to clients. The upload process used a location credential. The runtime and registration process do not require that credential.
2. Use the review and offline signing steps below. Set ATS_GHL_MEDIA_LOCATION_ID to the verified library owner's location ID. Set ATS_GHL_MEDIA_KEY to the 64 lowercase hex characters from the protected key. Use the four release pins described below. No S3 credentials or bucket are required.
3. Apply schema.sql first. For a new database apply runtime-grants.sql. For a database with ats_runtime already installed, grant that role SELECT only on guide_libraries and guide_sidecars. The operator uses the private provisioning DATABASE_URL and optional ATS_DATABASE_CA. After review and signing, from central run `./node_modules/.bin/tsx tools/publish-media.ts register-ghl "$LIBRARY" "$GHL_RECEIPT"` using the absolute approved library directory and protected upload receipt. This registers the signed index, verified references, posters and captions in one transaction. Exact retries reuse the release. Use only previously authorized uploads.
4. Configure the same server-only settings on the central deployment with its restricted runtime DATABASE_URL. Match the installation guide hash to the signed manifest. Keep the media key distinct from the app vault key. Retain prior release settings for rollback. Never place a Convert and Flow Go High Level link, location credential, upload receipt or key in the browser. Keep the written prompts available if any check fails.

## Optional S3 storage and common signing settings

Only use the S3 instructions with ATS_MEDIA_BACKEND=s3. Convert and Flow Go High Level uses the last three rows of the table for release pins.

Use one private S3-compatible bucket with public access disabled, no public CDN or website mapping, HTTPS, path-style addressing, single byte-range GET, and create-only PUT with `If-None-Match: *`. Require conditional writes at the storage policy layer. Deny anonymous access, overwrite and deletion. Give the runtime read permission only under `ad-to-text/guide/r2/`. Give the separate publisher read and create permission only there. Neither role needs listing. Restrict the storage endpoint to the operator-approved provider. Keep all variables server-side. The app uses `@aws-sdk/client-s3`. The operator tool also uses `tsx`.

| Variable | Used by | Value |
| --- | --- | --- |
| ATS_MEDIA_ENDPOINT | App, publisher | Private HTTPS endpoint for the storage service |
| ATS_MEDIA_REGION | App, publisher | Signing region |
| ATS_MEDIA_BUCKET | App, publisher | Private bucket name |
| ATS_MEDIA_ACCESS_KEY_ID, ATS_MEDIA_SECRET_ACCESS_KEY | App only | Read-only storage credentials |
| ATS_MEDIA_SESSION_TOKEN | App only | Optional temporary session token |
| ATS_MEDIA_PUBLISH_ACCESS_KEY_ID, ATS_MEDIA_PUBLISH_SECRET_ACCESS_KEY | Publisher only | Separate storage credentials |
| ATS_MEDIA_PUBLISH_SESSION_TOKEN | Publisher only | Optional temporary session token |
| ATS_MEDIA_MANIFEST_SHA256 | Signer, publisher, app | Exact SHA-256 of the independently approved original manifest, in lowercase hex |
| ATS_MEDIA_PUBLIC_KEY | Signer, publisher, app | Independently pinned Ed25519 public key, SPKI PEM, literal or escaped newlines |
| ATS_MEDIA_INDEX_SHA256, ATS_MEDIA_SIGNATURE | Publisher, app | Receipt values for the exact signed index, lowercase hex and base64 respectively |

Do not place the private signing key or publishing credentials in the deployment. Changing the storage endpoint or credentials requires a fresh process. Use a separate managed media key and retain the trusted public key independently from the receipt. Keep release pins consistent with the authorized installation release. Where an installation packet records a `guideHash`, it must match `ATS_MEDIA_MANIFEST_SHA256`.

## Shared offline steps and S3 publication

1. Obtain distribution authority and independent review for all thirteen final edits, posters and measured English cues. Use the existing Skill 87 `guides/guide_pipeline.py assemble` workflow to create the approved, versioned library in a new private directory. Retain its original `manifest.json` bytes. Record their digest in the independent release evidence and set `ATS_MEDIA_MANIFEST_SHA256` from that evidence. The original edits directory and draft captions cannot serve as the library.
2. In the offline signing environment, set the independently trusted public key and manifest hash. Use absolute paths for the library, the private Ed25519 PEM file readable only by its owner and a new private receipt. Use an approved private workspace and the central project directory. Use local dependencies. With approval, the explicit offline command is

   ```sh
   ./node_modules/.bin/tsx tools/publish-media.ts sign "$LIBRARY" "$KEY_FILE" "$RECEIPT"
   ```

   This command checks the approved v1 metadata and the 39 deliverable files. It binds each script, the exact manifest and the block hashes into one Ed25519-signed index. It writes only the index digest and detached signature to a new receipt. The private key stays with the signer.
3. For Convert and Flow Go High Level, use the register-ghl instructions above and skip the remaining S3 steps. For S3, in the separate publishing environment, set the publisher variables above, including both values from the receipt. Use the identical approved library and source revision. After explicit upload authorization, the single command from the central directory is

   ```sh
   ./node_modules/.bin/tsx tools/publish-media.ts publish "$LIBRARY"
   ```

   It reconstructs and verifies the signed index before network writes. It creates content-addressed private files under `objects/` and reads each back before placing the index under `indexes/`, both under the library prefix. It uploads only the 39 deliverables and the index. Identical existing objects pass after byte verification. If interrupted, resume with the same release inputs. A conflict with different bytes stops the process. Investigate separately and preserve the previous release.
4. Configure the central server with its read-only credentials and the authorized release pins together. The publisher never changes the app configuration. For rollback, restore the previous approved pins and public key together. To disable video, remove the media release pins and restart the deployment through the normal authorized release process. Leave the written interview available. Never distribute bucket credentials or signing material to client machines.

Future acceptance work should cover unauthorized requests, cross-origin embedding, missing approval, mismatched script or hash, captions, posters, seeking, interrupted reads, all three destination routes, text fallback, and rollback. No acceptance work ran during authoring.
