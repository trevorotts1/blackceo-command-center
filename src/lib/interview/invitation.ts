import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'crypto';
import { resolveTenantContext, signTenantGrant, invitationPrerequisites, configuredPublicOrigin } from '@/lib/auth/tenant-context';
import { GET as readiness } from '@/app/api/auth/interview-ready/route';
import { INTERVIEW_INVITATION_TTL_SECONDS, INTERVIEW_INVITATION_VALID_UNTIL, INTERVIEW_INVITATION_REDEEMABLE, INTERVIEW_COMPLETION_GRACE_SECONDS } from './session-policy';


/** Operator-authorized issuance. Redemption, and the completion check that is
 *  the only thing which ends a link, stay in interview-session. */
export async function createInterviewInvitation(req: NextRequest, recipientHash: string) {
  const headers = { 'cache-control': 'private, no-store' };
  try {
    const context = await resolveTenantContext(req);
    if (
      context.subject !== 'operator:api' || context.kind !== 'self' ||
      context.installationId !== process.env.MC_INSTALLATION_ID
    ) {
      return NextResponse.json({ error: 'operator_required' }, { status: 403, headers });
    }
    if (typeof recipientHash !== 'string' || !/^[a-f0-9]{64}$/.test(recipientHash)) {
      return NextResponse.json({ error: 'recipient_binding_required' }, { status: 400, headers });
    }

    // A reverse proxy may give Next an internal HTTP URL. Use this installation's
    // configured public origin, never an unverified forwarded-host/proto header.
    // Item (4): resolved through the shared CC_PUBLIC_URL-first resolver, so
    // issuance can never disagree with the delivery fence or the implicit-self
    // check about which host is "self". No MC_TENANT_PUBLIC_URL special case.
    const configuredOrigin = configuredPublicOrigin()?.origin ?? '';
    if (!configuredOrigin && process.env.NODE_ENV === 'production') {
      return NextResponse.json({ error: 'public_origin_unconfigured' }, { status: 409, headers });
    }
    const publicUrl = new URL(configuredOrigin || req.url);
    if (
      publicUrl.hostname !== context.host || publicUrl.username || publicUrl.password ||
      (configuredOrigin && (publicUrl.pathname !== '/' || publicUrl.search || publicUrl.hash)) ||
      (process.env.NODE_ENV === 'production' && publicUrl.protocol !== 'https:') ||
      !['http:', 'https:'].includes(publicUrl.protocol)
    ) {
      return NextResponse.json({ error: 'public_origin_mismatch' }, { status: 409, headers });
    }

    // Registration gate (ISR-001). ROW H5 (Trevor): a missing registration no
    // longer blocks sending the link on a `self` box, so
    // `access_identity_unregistered` can no longer appear in `gate.reasons`
    // here; the gate still refuses for every other blocking reason
    // (non-self kind, foreign installation). A `client` host that somehow
    // reaches this point with no Access triple still refuses by name.
    //
    // This gate is a PROVISIONING PREREQUISITE, not a verification of whoever
    // opens the link (item 11 — the earlier wording here overclaimed). The
    // invitation URL is a short same-origin path that works WITHOUT a prior
    // tenant cookie (the exchange route sets the HttpOnly session cookie).
    // Redemption in `interview-session` authenticates a SIGNED ENROLLMENT GRANT
    // produced by signTenantGrant below — a bearer capability, verified
    // in-process — and `middleware` exempts that route before the generic
    // outer-edge Access check, so no Access identity is re-proven inside the
    // redemption route itself. The registered triple (issuer + audience +
    // exact subjects, the same triple verifyAccessJwt enforces) exists so that
    // grant is ANCHORED to this host's real Access login and so an owner login
    // can be verified where one is offered. The full-host Cloudflare Access
    // application (with this client's own service-token policy) supplies the
    // additional owner login at the EDGE; the private signed ticket grants the
    // app SESSION.
    //
    // `recipientHash` binds the ticket to the intended DELIVERY DESTINATION (a
    // hash of the resolved owner chat). It is NOT independent proof that the
    // human opening the link is that Telegram user — anyone holding the ticket
    // text can redeem it through the interview completion grace. This forwarding
    // exposure explains why delivery is an acknowledged gateway send to the resolved
    // owner rather than a claim about the opener.
    //
    // Boxes without a registered identity now PROCEED on a `self` box (ROW
    // H5): the ticket is signed and anchored by `signTenantGrant` below, so a
    // missing registry triple is a signal the operator sees in readiness, not
    // a refusal that leaves the owner without a link. Any other blocking
    // reason still refuses; this gate changes no secret.
    const gate = invitationPrerequisites(context);
    if (!gate.issuable) {
      const error = gate.reasons.includes('access_identity_unregistered') ? 'access_identity_unregistered' : 'interview_not_ready';
      return NextResponse.json({ error }, { status: 409, headers });
    }
    const ready = await readiness(req);
    const receipt = await ready.json();
    // LINK-E: a ticket is a FORM artifact. Issue it on the form's own
    // prerequisites (`formReady`), not on full runtime readiness — a missing
    // persona catalog or interviewer model must not stop the client receiving
    // an interview link. Completion still closes issuance, and an older
    // readiness body without `formReady` is not trusted to issue.
    if (receipt.formReady !== true || receipt.interviewComplete !== false) {
      return NextResponse.json({ error: 'interview_not_ready' }, { status: 409, headers });
    }
    const expiresAt = Math.floor(Date.now() / 1000) + INTERVIEW_INVITATION_TTL_SECONDS;
    const ticket = await signTenantGrant({
      purpose: 'enrollment',
      tenantId: context.tenantId,
      companyId: context.companyId,
      installationId: context.installationId,
      host: context.host,
      subject: 'invited-owner:' + recipientHash,
      exp: expiresAt,
      nonce: randomUUID(),
    });
    return NextResponse.json({
      protocol: 'interview-invitation.v1',
      tenantId: context.tenantId,
      companyId: context.companyId,
      installationId: context.installationId,
      host: context.host,
      expiresAt,
      validUntil: INTERVIEW_INVITATION_VALID_UNTIL,
      redeemable: INTERVIEW_INVITATION_REDEEMABLE,
      completionGraceSeconds: INTERVIEW_COMPLETION_GRACE_SECONDS,
      // LEGACY WIRE CONSTANT, not a description of behaviour. Onboarding
      // validators already deployed across the fleet refuse any receipt whose
      // `oneUse` is not exactly true, so dropping it would stop those boxes
      // delivering links at all. Redemption is no longer single-use: the link
      // is re-openable through completion plus completionGraceSeconds, which
      // extends the legacy `redeemable` marker. Remove this only once no fleet
      // box runs a validator that requires it.
      oneUse: true,
      url: `${publicUrl.origin}/interview?enroll=${encodeURIComponent(ticket)}`,
    }, { headers });
  } catch {
    return NextResponse.json({ error: 'invitation_unavailable' }, { status: 403, headers });
  }
}
