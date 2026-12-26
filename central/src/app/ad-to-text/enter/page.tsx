'use client'
import {useEffect,useRef,useState} from 'react'

export default function HandoffPage(){
 const started=useRef(false)
 const [message,setMessage]=useState('Opening your private workspace…')
 useEffect(()=>{
  if(started.current)return
  started.current=true
  const hash=window.location.hash
  window.history.replaceState(null,'',window.location.pathname+window.location.search)
  let grant=''
  if(hash.charAt(0)==='#'){const p=new URLSearchParams(hash.slice(1)); if(p.has('grant'))grant=p.get('grant')||''}
  if(!/^[a-f0-9]{64}$/.test(grant)){setMessage('Go back to your Command Center and open it again.');return}
  const form=document.createElement('form')
  form.method='post'
  form.action='/api/enter'
  const input=document.createElement('input')
  input.type='hidden'
  input.name='code'
  input.value=grant
  form.appendChild(input)
  document.body.appendChild(form)
  form.submit()
 },[])
 return <main style={{maxWidth:520,margin:'14vh auto',padding:24}}><h1>Ad to Text</h1>
  <p id="handoff-message" role="status">{message}</p>
  <noscript>Go back to your Command Center and open it again.</noscript></main>
}
