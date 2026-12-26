import type {Metadata} from 'next'
export const metadata:Metadata={title:'Open Ad to Text',robots:{index:false,follow:false}}
const script=`(function(){
  var h=window.location.hash||'';
  window.history.replaceState(null,'',window.location.pathname+window.location.search);
  var grant='';
  if(h.charAt(0)==='#'){
    var p=new URLSearchParams(h.slice(1));
    if(p.has('grant'))grant=p.get('grant')||'';
  }
  var msg=document.getElementById('handoff-message');
  if(!/^[a-f0-9]{64}$/.test(grant)){
    if(msg)msg.textContent='Go back to your Command Center and open it again.';
    return;
  }
  var form=document.createElement('form');
  form.method='post';
  form.action='/api/enter';
  var input=document.createElement('input');
  input.type='hidden';
  input.name='code';
  input.value=grant;
  form.appendChild(input);
  document.body.appendChild(form);
  form.submit();
})();`
export default function HandoffPage(){
 return <main style={{maxWidth:520,margin:'14vh auto',padding:24}}><h1>Ad to Text</h1>
  <p id="handoff-message" role="status">Opening your private workspace…</p>
  <noscript>Go back to your Command Center and open it again.</noscript>
  <script dangerouslySetInnerHTML={{__html:script}} /></main>
}
