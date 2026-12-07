import { NextRequest, NextResponse } from 'next/server';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { resolveTenantContext, tenantSecretIsFallback, invitationPrerequisites, configuredPublicOrigin } from '@/lib/auth/tenant-context';
import { queryOne } from '@/lib/db';
import { personaCompanyContext } from '@/lib/persona-company';
import { readBuildState } from '@/lib/interview/seam';
import { buildStatePath, resolveWorkspaceDir, updateInterviewStateScript, recordDeptDecisionScript, listCanonicalDepartmentsScript } from '@/lib/interview/paths';
import { hasCanonicalPersonaCatalog, verifyStandardFoundation } from '@/lib/interview/foundation-verification';
import { classifyStateIdentity, stampStateIdentity } from '@/lib/interview/state-identity';
import { resolveOpenClawRuntimeRoot } from '@/lib/openclaw/runtime-root';
import { runtimeRegistryEntries } from '@/lib/openclaw/runtime-registry';
export const runtime='nodejs';
export const dynamic='force-dynamic';
const protocol='interview-launch.v1';
/** Authenticated launch prerequisites, never a claim that a provider accepted a turn. */
export async function GET(req:NextRequest) {
  const headers={'cache-control':'private, no-store'};
  try {
    const context=await resolveTenantContext(req);
    if(context.subject!=='operator:api') return NextResponse.json({ready:false,protocol,error:'operator_required'},{status:403,headers});
    const missing:string[]=[];
    if(context.kind!=='self') missing.push('dedicated_self_registration');
    if(process.env.MC_INSTALLATION_ID!==context.installationId) missing.push('installation_id');
    if(!queryOne('SELECT id FROM companies WHERE id=?',[context.companyId])) missing.push('company_record');
    if(!queryOne('SELECT id FROM workspaces WHERE company_id=? AND archived_at IS NULL',[context.companyId])) missing.push('company_workspace');
    const state=readBuildState();
    const flagged=!!state && typeof state.interviewComplete==='boolean';
    // An interview completed BEFORE the identity stamps existed is COMPLETE, not
    // incomplete. Self-stamp it from the verified context instead of reporting an
    // unknown flag and telling the client her finished interview never happened.
    // A PRESENT stamp that disagrees is still a scope violation and still fails.
    let identity=classifyStateIdentity(state,context);
    if(identity==='unstamped' && flagged && stampStateIdentity(context)) identity='scoped';
    let stateReady=flagged && identity==='scoped';
    if(!stateReady) missing.push(identity==='mismatched'?'interview_state_identity_mismatch':identity==='unstamped'?'interview_state_unstamped':'scoped_interview_state');
    let stateWritable=true;
    try {fs.accessSync(buildStatePath(),fs.constants.R_OK|fs.constants.W_OK);fs.accessSync(path.dirname(buildStatePath()),fs.constants.W_OK);} catch {stateReady=false;stateWritable=false;missing.push('interview_state_access');}
    try {
      const persona=personaCompanyContext(context.companyId);
      if(!hasCanonicalPersonaCatalog(JSON.parse(fs.readFileSync(persona.personaCatalog,'utf8')))) missing.push('canonical_persona_catalog');
    } catch {missing.push('persona_company_context_or_catalog');}
    const prerequisites:string[]=[];
    let scriptsPresent=true;
    for(const file of [updateInterviewStateScript(),recordDeptDecisionScript(),listCanonicalDepartmentsScript()]) {
      try {if(!fs.statSync(file).isFile() || fs.statSync(file).size===0) throw new Error();fs.accessSync(file,fs.constants.R_OK);} catch {scriptsPresent=false;prerequisites.push('local_interview_scripts');break;}
    }
    try {
      const root=resolveOpenClawRuntimeRoot(),configPath=path.join(root,'openclaw.json');
      if(fs.statSync(configPath).size>1024*1024) throw new Error();
      const config=JSON.parse(fs.readFileSync(configPath,'utf8'));
      if(config.gateway?.auth?.mode==='token' && !process.env.OPENCLAW_GATEWAY_TOKEN) prerequisites.push('gateway_token_configuration');
      const entries=runtimeRegistryEntries(config),defaults=entries.filter(entry=>entry.default===true);
      // Interview turns call sessions.create without agentId; inspect the configured
      // ambient owner, not whichever directory happens to be named main.
      // https://docs.openclaw.ai/gateway/config-agents#agentsdefaultssystemagent
      const owner=config.agents?.defaults?.systemAgent?.agentId;
      const selected=typeof owner==='string' ? entries.find(entry=>entry.id===owner)
        : config.agents?.ownership!=='explicit' && defaults.length===1 ? defaults[0]
        : defaults.length===0 && entries.length===1 ? entries[0] : undefined;
      if(!selected || !/^[a-zA-Z0-9_-]+$/.test(selected.id)) throw new Error();
      const modelSetting:unknown=selected.model ?? config.agents?.defaults?.model;
      const model=typeof modelSetting==='string' ? modelSetting
        : modelSetting && typeof modelSetting==='object' ? (modelSetting as {primary?:unknown}).primary : undefined;
      if(typeof model!=='string' || !model.trim()) throw new Error();
      const configuredPath=(value:unknown):string=>{
        if(typeof value!=='string' || !value.trim()) throw new Error();
        const expanded=value.startsWith('~/') ? path.join(os.homedir(),value.slice(2)) : value;
        if(!path.isAbsolute(expanded)) throw new Error();
        return fs.realpathSync(expanded);
      };
      const agentDir=configuredPath(selected.agentDir ?? path.join(root,'agents',selected.id,'agent'));
      if(!fs.statSync(agentDir).isDirectory()) throw new Error();
      fs.accessSync(agentDir,fs.constants.R_OK|fs.constants.W_OK);
      const agentWorkspace=configuredPath(selected.workspace ?? config.agents?.defaults?.workspace ?? path.join(root,'workspace'));
      if(!fs.statSync(agentWorkspace).isDirectory() || agentWorkspace!==configuredPath(resolveWorkspaceDir())) throw new Error();

    } catch {prerequisites.push('interviewer_runtime_configuration');}
    try {const gateway=new URL(process.env.OPENCLAW_GATEWAY_URL||'ws://127.0.0.1:18789');if(!['ws:','wss:'].includes(gateway.protocol))throw new Error();} catch {prerequisites.push('gateway_configuration');}
    missing.push(...prerequisites);
    // Item (2): the MC_API_TOKEN fallback keeps working boxes working, but a
    // box that NEEDS it must say so (see flag below). The key name (not the
    // value) lands in `missing` only when NO secret of any kind is configured.
    const enrollment=!!(process.env.MC_TENANT_SESSION_SECRET||process.env.MC_INTERVIEW_COOKIE_SECRET||process.env.MC_API_TOKEN);
    if(!enrollment) missing.push('enrollment_secret');
    // Item (2): secret-fallback readiness. The fallback still SIGNS (working
    // boxes keep working), so this is additive signal, never a new refusal:
    // when enrollment passes on the MC_API_TOKEN fallback, `missing` carries
    // the key name `enrollment_secret_fallback` (no value, never a secret) so
    // the gap is visible until the operator provisions a dedicated secret.
    // Item (2) + item (9): readiness SIGNAL, never a new wall. The fallback
    // still SIGNS, issuance still gates, and `missing`/`ready`/status keep
    // their exact prior contract (working boxes keep working, existing tests
    // keep passing), so these keys go in an additive `warnings` array the
    // operator can see before a link fails at redemption:
    //   `enrollment_secret_fallback` — signing runs on the MC_API_TOKEN
    //     fallback (no dedicated MC_TENANT_SESSION_SECRET /
    //     MC_INTERVIEW_COOKIE_SECRET). Key name only, never a secret value.
    //   `missing_registry_identity` — the host's registry entry lacks the
    //     Access triple (issuer + audience + subjects), so the box cannot
    //     verify the owner who opens a link. Same refusal `invitation.ts`
    //     already returns as `access_identity_unregistered`; this surfaces it
    //     at readiness instead of after the owner waits for a link.
    const warnings:string[]=[];
    if(enrollment && tenantSecretIsFallback()) warnings.push('enrollment_secret_fallback');
    // Items (9) + 13: this warning stays for the operators and older consumers
    // that read it, but it is no longer the ONLY place the gap appears — the
    // same condition now also fails `ready` below through the shared issuance
    // predicate, so a readiness answer can never authorize an invitation the
    // registry will refuse.
    const invitationGate=invitationPrerequisites(context);
    if(context.kind==='self' && !invitationGate.issuable && invitationGate.reasons.includes('access_identity_unregistered')) warnings.push('missing_registry_identity');
    const foundation=verifyStandardFoundation(state);
    if(state?.buildType==='standard-first' && !foundation.ready) missing.push('standard_foundation_unverified');
    // `runtimeReady` is the whole answer EXCEPT issuance eligibility: legacy
    // consumers keep reading `ready`, `missing` and the existing capability
    // keys unchanged, and can move to `runtimeReady`/`invitationIssuable` on
    // their own schedule. Only the invitation prerequisites flip `ready` to
    // false, because only they make a promised link undeliverable.
    const runtimeReady=missing.length===0;
    for(const reason of invitationGate.reasons) if(!missing.includes(reason)) missing.push(reason);
    // `enrollment` is ISSUANCE capability, not secret presence (item 13): a
    // configured signing secret is not the ability to mint a link the box can
    // verify, so the two are reported separately — `signingSecretConfigured`
    // keeps the diagnostic, `enrollment` tells the truth about issuance.
    // LINK-E: `formReady` is the FORM's own prerequisites — what minting a
    // ticket needs and nothing more: an address registered to this
    // installation, a signing secret present, a state file readable and
    // writable, the three local interview scripts present, and a public
    // address set. It never claims the persona catalog or the interviewer
    // model (runtime setup), so the interview can be issued before the
    // runtime is finished. `ready` and `missing` are unchanged for every
    // older sender.
    // The address clause mirrors the rule issuance applies one line later:
    // production requires the configured public origin (unset there is
    // `public_origin_unconfigured`), while non-production falls back to the
    // request URL. Claiming otherwise would repeat the readiness/issuance
    // disagreement items 07 + 13 removed.
    const addressSet=configuredPublicOrigin()!==null||process.env.NODE_ENV!=='production';
    const formReady=context.kind==='self'&&context.installationId===process.env.MC_INSTALLATION_ID&&enrollment&&stateWritable&&scriptsPresent&&addressSet;
    return NextResponse.json({protocol,stage:'interview',formReady,ready:missing.length===0,tenantId:context.tenantId,companyId:context.companyId,installationId:context.installationId,host:context.host,interviewComplete:flagged&&identity!=='mismatched'?state!.interviewComplete:null,capabilities:{state:stateReady,localInterviewPrerequisites:prerequisites.length===0,enrollment:enrollment&&invitationGate.issuable,signingSecretConfigured:enrollment,providerLiveness:'unverified',runtimeReady,invitationIssuable:invitationGate.issuable},foundation,missing,warnings},{status:missing.length?503:200,headers});
  } catch {return NextResponse.json({ready:false,protocol,error:'tenant_registration_or_identity_unverified'},{status:403,headers});}
}
