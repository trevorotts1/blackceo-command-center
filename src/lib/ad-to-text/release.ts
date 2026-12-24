import {createHash,createPublicKey,verify} from 'node:crypto';

const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
// No accepted grant can activate another installation, credential set or build.
export function approvedRelease(pilot:boolean,withGuides:boolean){
 try{
  const e=process.env,raw=e.AD_TO_TEXT_RELEASE||'';
  const key=createPublicKey((e.AD_TO_TEXT_RELEASE_PUBLIC_KEY||'').replace(/\\n/g,'\n'));
  if(key.asymmetricKeyType!=='ed25519'||!verify(null,Buffer.from(raw),key,Buffer.from(e.AD_TO_TEXT_RELEASE_SIGNATURE||'','base64')))return false;
  const grant=JSON.parse(raw);
  return grant.centralOrigin===e.AD_TO_TEXT_CENTRAL_ORIGIN&&/^https:\/\/[a-z0-9.-]+$/.test(grant.centralOrigin)&&grant.schema==='ats.release.v1'&&grant.channel===(pilot?'pilot':'production')&&
    grant.profileHash===hash(e.AD_TO_TEXT_LOCATIONS||'')&&grant.serviceHash===hash(e.AD_TO_TEXT_SERVICE_KEYS||'')&&
    /^[0-9a-f]{40}$/.test(grant.ccRevision)&&grant.ccRevision===e.AD_TO_TEXT_CC_REVISION&&
    /^[0-9a-f]{40}$/.test(grant.onboardingRevision)&&grant.onboardingRevision===e.AD_TO_TEXT_ONBOARDING_REVISION&&
    /^[0-9a-f]{64}$/.test(grant.recordHash)&&(withGuides?/^[0-9a-f]{64}$/.test(grant.guideHash):pilot&&grant.guideHash==='');
 }catch{return false;}
}
