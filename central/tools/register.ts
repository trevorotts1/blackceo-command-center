// Run on the trusted release workstation only. Do not upload a server packet.
import {readFileSync,realpathSync,lstatSync} from 'node:fs'
import {createPublicKey,verify} from 'node:crypto'
import {isDeepStrictEqual} from 'node:util'
import {dirname} from 'node:path'
import {check,db,hash,hex,origin,seal,validatePortal} from '../src/lib/core'

function portalSecret(mode:string,scope:Record<string,string>,secret:string,pilot:boolean){
 const pinned=process.env.AD_TO_TEXT_PILOT_CENTRAL_ORIGIN
 const path=process.env.ATS_PORTAL_ACCESS_FILE
 // Require the independent pin for a pilot and whenever registration would
 // otherwise omit portal access. Nonpilot suspension remains unchanged.
 if(pilot||(mode!=='suspend'&&!path))check(pinned)
 if(pinned){
  const pin=new URL(pinned)
  check(pin.protocol==='https:'&&pin.origin===pinned&&!pin.username&&!pin.password&&!pin.port)
 }
 check(!pilot||origin()===pinned)
 if(mode==='suspend')return secret
 if(!path){
  check(!pilot&&origin()!==pinned)
  return secret
 }
 const info=lstatSync(path),parent=lstatSync(dirname(path))
 check(path===realpathSync(path)&&info.isFile()&&info.nlink===1&&info.size<=8192&&parent.isDirectory()&&
  [parent,info].every(x=>x.uid===process.getuid?.()&&!(x.mode&0o077)))
 const edge=validatePortal(JSON.parse(readFileSync(path,'utf8')),scope,secret)
 check(edge.tokenId===process.env.ATS_VERIFIED_PORTAL_TOKEN_ID)
 return JSON.stringify({secret,edge})
}
function release(path:string,mode:string){
 const stat=lstatSync(path)
 check(path===realpathSync(path)&&stat.isFile()&&stat.uid===process.getuid?.()&&!(stat.mode&0o077))
 const packet=JSON.parse(readFileSync(path,'utf8'))
 const trusted=createPublicKey((process.env.AD_TO_TEXT_RELEASE_PUBLIC_KEY||'').replace(/\\n/g,'\n'))
 const raw=packet.AD_TO_TEXT_RELEASE
 check(trusted.asymmetricKeyType==='ed25519'&&verify(null,Buffer.from(raw),trusted,Buffer.from(packet.AD_TO_TEXT_RELEASE_SIGNATURE,'base64')))
 const g=JSON.parse(raw)
 check(g.schema==='ats.release.v1'&&g.centralOrigin===origin()&&g.centralOrigin===packet.AD_TO_TEXT_CENTRAL_ORIGIN&&
  hash(packet.AD_TO_TEXT_LOCATIONS)===g.profileHash&&hash(packet.AD_TO_TEXT_SERVICE_KEYS)===g.serviceHash)
 const profiles=JSON.parse(packet.AD_TO_TEXT_LOCATIONS),services=JSON.parse(packet.AD_TO_TEXT_SERVICE_KEYS)
 check(profiles.length===1&&services.length===1)
 const p=profiles[0],{scope,keys}=services[0]
 check(p.pilotOnly===undefined||typeof p.pilotOnly==='boolean')
 check(p.enabled===true&&p.ownerSubject&&p.ownerSubject!=='operator:api'&&p.companyName&&hex(keys.PORTAL))
 check(typeof g.guideHash==='string'&&g.channel===(p.pilotOnly?'pilot':'production')&&(g.guideHash?hex(g.guideHash)&&g.guideHash===process.env.ATS_MEDIA_MANIFEST_SHA256:p.pilotOnly))
 const {installationId:id,companyId,locationId,tenantId,workspaceId,permissionRevision,commandOrigin:cc}=p
 check(mode==='suspend'||(typeof permissionRevision==='string'&&!permissionRevision.startsWith('setup-')))
 check(isDeepStrictEqual(scope,{installationId:id,companyId,tenantId,locationId,workspaceId,permissionRevision,origin:cc}))
 check(Object.values(scope).every(x=>typeof x==='string'&&x.trim()&&x.length<=256))
 const url=new URL(cc)
 check(url.origin===cc&&url.protocol==='https:'&&!url.port&&cc!==origin()&&/^[a-z0-9.-]+\.[a-z]{2,}$/.test(url.hostname))
 return [id,scope,p.companyName,hash(p.ownerSubject),hash(raw),g.guideHash,seal('portal/'+id,portalSecret(mode,scope,keys.PORTAL,p.pilotOnly===true)),hash(keys.PORTAL)]
}
async function main(){
 const [mode,path,previous]=process.argv.slice(2)
 check(mode==='add'||mode==='rotate'||mode==='suspend')
 const values=release(path,mode)
 const c=await db().connect()
 try{
  await c.query('BEGIN')
  if(mode==='add'){
   await c.query('INSERT INTO installations (id,scope,business,owner_hash,release_hash,media_hash,key_box,key_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',values)
  }else{
   const old=(await c.query('SELECT * FROM installations WHERE id=$1 FOR UPDATE',[values[0]])).rows[0]
   check(old&&['origin','locationId','tenantId','companyId','workspaceId'].every(k=>old.scope[k]===values[1][k]))
   if(mode==='suspend'){
    check(old.release_hash===values[4])
    await c.query('UPDATE installations SET active=false,epoch=epoch+1 WHERE id=$1',[old.id])
   }else{
    check(hex(previous)&&old.release_hash===previous&&old.key_hash!==values[7]&&old.release_hash!==values[4])
    await c.query('UPDATE installations SET scope=$2,business=$3,owner_hash=$4,release_hash=$5,media_hash=$6,key_box=$7,key_hash=$8,epoch=epoch+1,active=true WHERE id=$1',values)
   }
   await c.query('DELETE FROM launches WHERE installation=$1',[old.id])
   await c.query('DELETE FROM sessions WHERE installation=$1',[old.id])
  }
  await c.query('COMMIT')
  console.log('Registration saved. Release digest',values[4])
 }catch(e){await c.query('ROLLBACK');throw e}
 finally{c.release()}
}
main().catch(()=>{console.error('Registration refused. Review the signed release, exact account, origin and current revision.');process.exitCode=1})
 .finally(async()=>{if(process.env.DATABASE_URL)await db().end()}).catch(()=>{process.exitCode=1})
