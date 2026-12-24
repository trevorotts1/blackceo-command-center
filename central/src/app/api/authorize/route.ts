import {db,random,hash,seal,signed,refuse,check,headers,hex,cleanup} from '@/lib/core'
export async function POST(req:Request){
 try{
  const {a,b}=await signed(req,'authorize')
  check(hex(b.grant)&&typeof b.ticket==='string'&&b.ticket.length<=256&&typeof b.campaignId==='string'&&
   (!b.campaignId||/^[a-f0-9-]{36}$/.test(b.campaignId)))
  await cleanup()
  const code=random(),id=hash(code)
  const box=seal('launch/'+a.id+'/'+id,JSON.stringify({grant:b.grant,ticket:b.ticket,campaignId:b.campaignId}))
  await db().query("INSERT INTO launches VALUES($1,$2,$3,$4,now()+interval '60 seconds')",[id,a.id,a.epoch,box])
  return Response.json({code},{headers})
 }catch(e){return refuse(e)}
}
