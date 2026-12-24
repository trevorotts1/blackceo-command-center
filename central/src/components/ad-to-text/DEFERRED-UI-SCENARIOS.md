# Ad to Text browser scenarios

Run in the owner-authorized final phase after both repositories are assembled. Use a fictional business, authorized session fixtures and non-production data. Capture the campaign, revision, result and failure evidence for each scenario.

| Scenario | Exercise | Expected result |
| --- | --- | --- |
| Private launch | Open a ticket link, then reload, then reopen the same campaign on a second authorized device. Attempt a foreign campaign and an expired ticket. | The hash is removed, the scoped saved campaign opens and the rendered step is acknowledged. Foreign data is inaccessible and expired links offer renewal. |
| Draft persistence | Type quickly, save immediately, navigate back, reload and reopen. Change the same draft in a second window. | The latest typed text and step survive. A conflict preserves the local fields and applying edits to the latest draft preserves unrelated remote fields. |
| Known answers | Open a chat-prefilled draft. Continue from the saved step and revisit a completed question via the step bar. | The server starts at the saved step. Continuing skips fulfilled questions. Revisited answers are editable. |
| Transcript and video | Turn the guide off mid-clip while an answer is selected, reload and switch campaigns. Turn it on, use captions and replay, then test missing MP4. | Playback stops, disabled clips make no requests, text and cursor survive, preference is scoped, and missing media keeps all fields usable. |
| Message preview | Generate and restore a draft, edit the AI reply and open the page’s Text Me Now preview. | The customer message, sample code and AI reply are distinct. Preview opens a local representation of the message with no send action. |
| Four goals | Switch amongst booking, qualification, guidance and closing, including a change after review. | Each goal collects its own fields. The build payload discards obsolete destination fields and clears old approvals. |
| Design selection | Open all ten thumbnails by keyboard and touch, close without selection, select a style, and upload approved raster. Try oversized or non-raster uploads. | Each preview differs. Selection changes only after confirmation. A saved mockup survives reopening, and invalid files are rejected. |
| Required content | Submit the photo layout with no image and quote layout without attribution, then supply approved content. | Review points back to missing content. The build remains blocked until complete. |
| Explicit approval | Save review without approvals, approve each scope, change an answer, then approve again. Exercise both zero-paid authorization and a bounded paid authorization with mocked generation. | Draft saves cause no build. Changes clear approvals. The cap and scopes bind to a single submitted revision. |
| Progress and kit | Observe a run enter Building, Testing, Published, Needs attention and Verified. Let one of the four manifest items be incomplete. | The stage list follows the run. Distribution and copy controls appear only for a verified run with a complete kit. |
| Management | Duplicate, edit, pause, resume, archive, restore and roll back a disposable campaign. Export before and after deployment. | Commands describe their effect and use the current revision. The same campaign’s results remain visible as applicable. |
| Transfer | Transfer a disposable installation, download its package, import a JSON return, cancel a separate transfer, and accept a reviewed transfer. | UI shows the current reconciliation state. Acceptance becomes available after review. Invalid receipts produce actionable errors. |
| Reporting | Compare all creatives with a single creative and date range. Include unmatched traffic, repeated contacts and a refund. | Reports display server totals, never add per-ad unique leads, distinguish unknown traffic and expose last sync. |
| Accessibility | Navigate without a mouse, use a screen reader, test 200 percent text enlargement and a narrow viewport. | Questions and controls have meaningful labels, focus moves to the next question, dialogs support Escape and result tables scroll. |

## Central portal scenarios for final acceptance

| Scenario | Exercise | Expected result |
| --- | --- | --- |
| Tabs and account changes | Open two signed installations with matching local workspace names. Pair one, disable its guide, then switch the active browser cookie. | The second installation has its own device and preference. The old tab cannot read or mutate the new installation. Only the verified company, line and Command Center links appear. |
| Follow-up navigation | Start from prefilled answers, change the goal, choose a quote or custom mockup, reload mid-stage, then use Back and Edit an answer. | Each prompt has one answer. Known answers can be revisited. Draft step and goal-specific fields survive a reload. Obsolete fields are absent on submit. |
| Sign out | Change a draft, sign out, navigate back and try a stale submission. Separately expire the session while editing. | Changes save before sign out and return goes to the signed Command Center. The expired page directs the owner there without silently overwriting the draft. |
| Asset purpose | Upload photos, private mockups and ad images at and above 3 MiB. Interrupt one upload, then try a partial or mismatched finalization or a swapped workspace. | Small images use multipart. Larger images use 2 MiB chunks and an authorized final request. No private mockup can become a publishable photo. Failed uploads preserve previous selections. |
| Missing media | Toggle the guide, play and replay it, change prompts, then simulate denied captions or clip access. | No audio continues after dismissal. Written prompts and guide text remain usable with the video unavailable. |
