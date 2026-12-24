# Central mobile pages

The central app maintains the gallery and native landing page in `src/templates/hero.ts` and `src/templates/styles.ts`. Keep the style identifiers 1 through 10 and `custom` stable. Change the shared files to update the gallery and future renders in the same release. The private gallery uses a button to open the sample draft. It has no SMS link or visit script.

The Node renderer in `src/lib/render.ts` adds the public SMS anchor, inline browser helper from `src/templates/browser.ts` and desktop QR images. The server dependency is `qrcode` with `@types/qrcode` for development. The renderer embeds the stylesheet, script and QR images in the returned HTML. No local page template directory, runtime template download, QR service or CRM credential is needed to render. A central app release does not rewrite published native pages. Use an approved campaign revision to replace a saved page.

## Installation flow

1. Skill 87 claims the approved installation from its own Command Center and checks the CRM scope. On designs 3 and 6 the worker uploads the approved photo through the existing location-specific journal. Design 7 can use an approved image or the illustrated book. Other designs use an empty photo URL. A custom layout uses the approved colors, copy and placement controls only.
2. The writer signs the `render` action using the existing service envelope. The application fields are `runId`, `fence` and `photoUrl`. The URL must be a permanent, credential-free HTTPS URL without a query or fragment. The worker records its digest with the approved plan in the private run folder. A change on retry requires reconciliation.
3. Command Center authorizes the active writer and projects the frozen run into a page request. The central service calls `render(job, photoUrl)` after authenticating the installation. The output is `{fragment: string}`. Never forward the full job, private asset or reference image, contact records, original text messages, credentials, AI instructions, or approval and billing records. Do not log request or response bodies.
4. The writer reports the exact fragment as a run binding. Skill 6 installs those bytes in the client’s native Code element and retains its independent saved-page and publication controls. An imported installation uses the original saved fragment. A missing response or failed authorization blocks installation. There is no fallback to a local template or another provider.

The accepted job fields are `visitScope`, `prefix`, `number`, `publicBase`, `revision`, `companyName` and `answers`. Only the page fields declared in `answerKeys` are accepted. Trim the approved facts to the lines used by the layout when projecting them. The draft is the business-approved customer message template. It can appear on a public page. It must never contain an actual inbound message.

The live page uses the configured public visit relay. The desktop QR opens the approved page at its revision and selected creative. An absent, repeated or unrecognized creative maps to U. The phone generates the Priority Code and prepares the editable text. Only the visitor presses Send. The manual fallback exposes the receiving line and text even if the script is blocked.

## Deferred acceptance

Keep these checks for the independent final phase after assembly.

- **A5–A6** exercise cross-business requests, wrong role, lost lease, changed photo URL, forged mockup references, extra job fields and private content. Confirm the signed request carries only the expected projection. Confirm rejection before installation.
- **B3–B5** compare all ten templates and custom controls in the phone preview, exported fragment and saved native page. Include missing assets, long text, hostile HTML delimiters, Unicode, keyboard navigation, 200% zoom, short screens, safe areas, failed images and a disconnected template service.
- **C3–C4** inspect QR destinations for A through D and U. Confirm desktop scans leave code generation to the phone, then compare the anchor, fallback and manual Send on supported devices. Check reloads, blocked storage, blocked registration and disabled scripts.
- **D2 and D5** interrupt a render and resume the same run across a central release. Require the saved bytes and hosted photo to stay unchanged. Exercise an approved new revision, failed upload readback, transfer reconciliation and rollback separately. Record independent results before enabling traffic.
