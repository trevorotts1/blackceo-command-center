import {NextResponse} from 'next/server'
import {db,read,open,seal,hash,hex,random,cookie,headers,origin,check} from '@/lib/core'
export async function GET(){
 return new Response('Go back to your Command Center and open it again.',{status:405,headers:{...headers,'Content-Type':'text/plain; charset=utf-8','Allow':'POST'}})
}
export async function POST(req:Request){
 try{
  check(new URL(req.url).origin===origin()&&req.headers.get('origin')===origin()&&req.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded'))
  const code=new URLSearchParams((await read(req,256)).toString()).get('code')
  check(hex(code))
  const id=hash(code)
  // The deletion is the redemption. A concurrent or repeated request gets no row.
  const row=(await db().query("DELETE FROM launches l USING installations i WHERE l.code_hash=$1 AND l.installation=i.id AND i.active AND l.epoch=i.epoch AND l.expires>now() RETURNING l.*",[id])).rows[0]
  check(row)
  const {grant,campaignId,ticket,ownerLaunchAssertion}=JSON.parse(open('launch/'+row.installation+'/'+id,row.sealed).toString())
  const token=random(),tab=random(),session=hash(token),nonce=random()
  const sealed=grant===undefined?undefined:ownerLaunchAssertion===undefined
    ?seal('grant/'+row.installation+'/'+session,grant)
    :seal('grant/'+row.installation+'/'+session,JSON.stringify({grant,ownerLaunchAssertion}))
  await db().query("INSERT INTO sessions VALUES($1,$2,$3,$4,$5,now()+interval '30 minutes')",
    [session,row.installation,row.epoch,hash(tab),sealed])
  const target='/ad-to-text'+(campaignId?'?campaignId='+encodeURIComponent(campaignId):'')+(ticket?'#ticket='+encodeURIComponent(ticket):'')
  const data=JSON.stringify([tab,row.installation,target]).replace(/</g,'\\u003c')
  const res=new NextResponse('<!DOCTYPE html><html lang="en"><meta charset="utf-8"><title>Opening Ad to Text</title><p>Opening your campaign…</p><script nonce="'+nonce+'">const [tab,installation,target]='+data+';sessionStorage.setItem("ats.workspace",tab);sessionStorage.setItem("ats.installation",installation);location.replace(target)</script></html>',
   {headers:{...headers,'Content-Type':'text/html; charset=utf-8','Content-Security-Policy':"default-src 'none'; script-src 'nonce-"+nonce+"'; base-uri 'none'; frame-ancestors 'none'"}})
  res.cookies.set(cookie,token,{httpOnly:true,secure:true,sameSite:'lax',path:'/',maxAge:1800})
  return res
 }catch{
  return new Response('That sign-in link is unavailable or has expired. Reopen Ad to Text in your Command Center.',{status:403,headers})
 }
}