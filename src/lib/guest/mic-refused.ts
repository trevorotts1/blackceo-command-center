/**
 * Podcast guest mini app: tell the engine a guest's phone refused the
 * microphone (F24 voice page, F52 answer screen).
 *
 * The event is named mic_refused and is sent the same way answers_saved is
 * sent: through the guest answers door (POST /api/guest/answers, action
 * mic_refused), where the server calls sendEvent with the identity fields
 * from the guest session (job_id, contact_id, invitation_id) and one extra
 * field, screen ('voice' or 'answer'). The engine records it as journey
 * evidence with proof mic_permission_refused and counts it once per guest,
 * screen and day; it never changes the episode state. The guest is shown the
 * same help either way, so this is fire and forget: a failed send never
 * blocks the guest.
 */

export type MicRefusedScreen = 'voice' | 'answer';

/** Report one microphone refusal. Never awaits, never throws, never blocks the guest. */
export function reportMicRefused(screen: MicRefusedScreen): void {
  try {
    void fetch('/api/guest/answers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'mic_refused', screen }),
    }).catch(() => undefined);
  } catch {
    /* the guest is never blocked by this report */
  }
}
