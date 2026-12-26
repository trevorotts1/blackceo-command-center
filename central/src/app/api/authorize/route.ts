import {db,random,hash,seal,signed,refuse,check,headers,hex,cleanup} from '@/lib/core'
import {validateOwnerLaunchAssertion} from '@/lib/owner-launch-assertion'
// CC signs exactly these 10 claim fields; central adds installationEpoch only after validation.
const OWNER_LAUNCH_CLAIM_KEYS=['schema','version','ownerActorSha256','sessionKind','ownerSubject','grantSha256','installationId','activeReleaseDigest','issuedAt','expiresAt'].sort().join(',')
export async function POST(req:Request){
 try{
  const {a,b}=await signed(req,'authorize')
  check(hex(b.grant)&&typeof b.ticket==='string'&&b.ticket.length<=256&&typeof b.campaignId==='string'&&
   (!b.campaignId||/^[a-f0-9-]{36}$/.test(b.campaignId)))
  // v1 owner-launch provenance assertion. CC portal-start (after the #1117 owner
  // gate) signs this into the existing HMAC authorize envelope. Missing means a
  // legacy unmarked launch: allowed for text, never for owner-only guide media.
  let ownerLaunchAssertion:any=undefined
  if(Object.prototype.hasOwnProperty.call(b,'ownerLaunchAssertion')){
   check(b.ownerLaunchAssertion&&typeof b.ownerLaunchAssertion==='object'&&!Array.isArray(b.ownerLaunchAssertion))
   // The CC claim has exactly 10 fields and must NOT carry installationEpoch:
   // central rejects any extra epoch before adding the DB epoch itself.
   check(Object.keys(b.ownerLaunchAssertion).sort().join(',')===OWNER_LAUNCH_CLAIM_KEYS)
   check(!Object.prototype.hasOwnProperty.call(b.ownerLaunchAssertion,'installationEpoch'))
   try{
    ownerLaunchAssertion=validateOwnerLaunchAssertion(
     {...b.ownerLaunchAssertion,installationEpoch:Number(a.epoch)},
     {installationId:a.id,installationEpoch:Number(a.epoch),activeReleaseDigest:a.release_hash,ownerSubject:a.owner_hash},
     Date.now())
   }catch{check(false,403)}
   check(ownerLaunchAssertion.grantSha256===hash(b.grant))
   check(ownerLaunchAssertion.ownerSubject===a.owner_hash)
   check(ownerLaunchAssertion.installationId===a.id)
   check(ownerLaunchAssertion.activeReleaseDigest===a.release_hash)
   check(Math.abs(Date.parse(ownerLaunchAssertion.issuedAt)-b.at)<=60000)
  }
  await cleanup()
  const code=random(),id=hash(code)
  const sealed={grant:b.grant,ticket:b.ticket,campaignId:b.campaignId,...(ownerLaunchAssertion?{ownerLaunchAssertion}:{})}
  const box=seal('launch/'+a.id+'/'+id,JSON.stringify(sealed))
  await db().query("INSERT INTO launches VALUES($1,$2,$3,$4,now()+interval '60 seconds')",[id,a.id,a.epoch,box])
  return Response.json({code},{headers})
 }catch(e){return refuse(e)}
}