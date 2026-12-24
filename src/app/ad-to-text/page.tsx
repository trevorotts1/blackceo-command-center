'use client'
import {useEffect,useRef,useState} from 'react'
export default function AdToTextPortal(){
 const sent=useRef(false)
 const [failed,setFailed]=useState(false)
 useEffect(()=>{
  if(sent.current)return
  sent.current=true
  const url=new URL(location.href),ticket=new URLSearchParams(url.hash.slice(1)).get('ticket')
  history.replaceState(null,'',url.pathname+url.search)
  const meta=document.createElement('meta')
  meta.name='referrer'
  meta.content='origin'
  document.head.append(meta)
  async function launch(){
   const res=await fetch('/api/ad-to-text/portal-start',{method:'POST',cache:'no-store',redirect:'error',
    headers:{'Content-Type':'application/json'},body:JSON.stringify({campaignId:url.searchParams.get('campaignId'),ticket})})
   if(!res.ok)throw new Error()
   const {endpoint,code}=await res.json()
   const dst=new URL(endpoint)
   if(dst.protocol!=='https:'||dst.pathname!=='/api/enter'||!/^[a-f0-9]{64}$/.test(code))throw new Error()
   const form=document.createElement('form'),field=document.createElement('input')
   form.action=dst.href
   form.method='post'
   field.type='hidden'
   field.name='code'
   field.value=code
   form.append(field)
   document.body.append(form)
   form.submit()
  }
  void launch().catch(()=>setFailed(true))
  const back=(event:PageTransitionEvent)=>{if(event.persisted)setFailed(true)}
  window.addEventListener('pageshow',back)
  return ()=>window.removeEventListener('pageshow',back)
 },[])
 return <main style={{maxWidth:520,margin:'14vh auto',padding:24}}><h1>Ad to Text</h1>
 {failed?<><p>We couldn’t open your workspace. Return to your signed-in Command Center and launch Ad to Text again.</p><a href="/">Return to Command Center</a></>:<p role="status">Opening your private workspace…</p>}</main>
}
