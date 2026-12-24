'use client';

import {useEffect,useState} from 'react';
import {write} from './api';

let temporary:string|undefined;
export function deviceKey(){
 try{
  const key=localStorage.getItem('ats-device')||crypto.randomUUID();
  localStorage.setItem('ats-device',key);
  return key;
 }catch{return temporary??=crypto.randomUUID();}
}

export function Pair({csrf,id,safe}:{csrf:string;id:string;safe:boolean}){
 const [paired,setPaired]=useState(false);
 const [message,setMessage]=useState('');
 useEffect(()=>{
  let mounted=true,busy=false;
  async function receive(){
   if(busy||document.visibilityState!=='visible')return;
   busy=true;
   try{
    const next=await write<{paired:boolean;ticket?:string}>('/pending',csrf,{device:deviceKey()});
    if(!mounted)return;
    setPaired(next.paired);
    if(!next.ticket||!safe||document.querySelector('dialog[open]')||document.activeElement?.matches('input,textarea,select'))return;
    const url=new URL('/ad-to-text',location.origin);
    url.hash=new URLSearchParams({ticket:next.ticket}).toString();
    window.location.replace(url.href);
    if(location.pathname==='/ad-to-text'&&!location.search)location.reload();
   }catch{/* A link in the owner's private chat remains available. */}
   finally{busy=false;}
  }
  if(safe)void receive();
  const timer=paired&&safe?setInterval(()=>void receive(),5000):undefined;
  return ()=>{mounted=false;clearInterval(timer);};
 },[csrf,id,safe,paired]);
 return <><button type="button" onClick={async()=>{
  try{await write('/pair',csrf,{enabled:!paired,device:deviceKey()});setPaired(!paired);setMessage(paired?'Device unlinked.':'Keep this page open to receive campaigns from your assistant.');}
  catch{setMessage('Private links are unavailable. Use your campaign list.');}
 }}>{paired?'Unlink this device':'Link this device'}</button><span role="status">{message}</span></>;
}
