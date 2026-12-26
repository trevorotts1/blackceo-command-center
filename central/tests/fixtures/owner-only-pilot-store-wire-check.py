import os, subprocess, sys, time, json, socket, pathlib
import tempfile, shutil
HERE=pathlib.Path(__file__).resolve().parent
CENTRAL=HERE.parents[1]
READY=HERE/'owner-only-pilot-actual-shape'
STATE=READY/'signed-state-v3.json'; OP_PUB=(READY/'operator-public-key-v3.pem').read_text()
sys.path.insert(0,str(CENTRAL/'tools'))
import owner_only_pilot_store_operator as sop
os.environ[sop.ENV_ENABLE]='1'
import base64, copy, hashlib
from datetime import datetime, timezone
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
PRIV = Ed25519PrivateKey.from_private_bytes(hashlib.sha256(b"synthetic operator signing seed v3").digest())
AUTH_PRIV = Ed25519PrivateKey.generate()
AUTH_PUB = AUTH_PRIV.public_key().public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo).decode()
def iso(t):
  return datetime.fromtimestamp(t, timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
def make_decision(ident, state_sha, checked, expires, label):
  payload={'schema':'ats.owner-only-pilot-media-observation-decision.v1','installationId':ident[0],'installationEpoch':ident[1],'activeReleaseDigest':ident[2],'stateSha256':state_sha,'revoked':False,'checkedAt':iso(checked),'expiresAt':iso(expires),'source':label}
  msg=json.dumps(payload,sort_keys=True,ensure_ascii=False,separators=(',',':'),allow_nan=False).encode('utf-8')
  der=AUTH_PRIV.public_key().public_bytes(serialization.Encoding.DER,serialization.PublicFormat.SubjectPublicKeyInfo)
  payload['decisionSignature']={'algorithm':'Ed25519','keyId':hashlib.sha256(der).hexdigest(),'signature':base64.b64encode(AUTH_PRIV.sign(msg)).decode('ascii')}
  return json.dumps(payload,ensure_ascii=False,separators=(',',':'),allow_nan=False).encode('utf-8')
def reissue(raw, issued_str, auth_ref):
  doc=json.loads(raw); doc.pop('operatorSignature', None)
  doc['authorization']['issuedAt']=issued_str; doc['authorization']['authorizationRef']=auth_ref
  doc['authorization']['issuanceId']=hashlib.sha256(('wire-issuance|'+issued_str+'|'+auth_ref).encode()).hexdigest()
  base={k:v for k,v in doc.items() if k not in ('operatorSignature','revocation')}
  msg=json.dumps(base,sort_keys=True,ensure_ascii=False,separators=(',',':'),allow_nan=False).encode('utf-8')
  der=PRIV.public_key().public_bytes(serialization.Encoding.DER,serialization.PublicFormat.SubjectPublicKeyInfo)
  doc['operatorSignature']={'algorithm':'Ed25519','keyId':hashlib.sha256(der).hexdigest(),'signature':base64.b64encode(PRIV.sign(msg)).decode('ascii')}
  return json.dumps(doc,ensure_ascii=False,separators=(',',':')).encode('utf-8')
s=socket.socket(); s.bind(('127.0.0.1',0)); PORT=s.getsockname()[1]; s.close()
TMP=tempfile.TemporaryDirectory(prefix='owner-only-pilot-wire-'); ready=pathlib.Path(TMP.name)/'ready'
p=subprocess.Popen(['node',str(HERE/'owner-only-pilot-store-wire-server.mjs'),str(CENTRAL),str(STATE),str(PORT),str(ready)],stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True,cwd=str(HERE))
passed=0
def ok(m):
 global passed; passed+=1; print('PASS '+m, flush=True)
try:
  for _ in range(120):
    if ready.exists(): break
    time.sleep(.2)
  assert ready.exists(), 'wire server did not start'
  os.environ[sop.ENV_DB]=f'postgresql://postgres:any@127.0.0.1:{PORT}/postgres'
  os.environ[sop.ENV_EXPECTED_TARGET]=f'127.0.0.1:{PORT}/postgres'
  os.environ[sop.ENV_ALLOW_LOCAL_INSECURE]='1'
  conn, own_conn = sop._conn_for(None)
  cur=conn.cursor()
  cur.execute('SET ROLE ats_owner_only_operator_login'); conn.commit()
  ok('operator connection uses pinned local test target and SET ROLE login')
  def role(name):
    cur.execute('RESET ROLE'); cur.execute('SET ROLE '+name); conn.commit()
  role('ats_owner_only_operator_login')
  cur.execute('select current_user, has_table_privilege(current_user, %s, %s)',('public.installations','UPDATE')); cu,upd=cur.fetchone(); assert cu=='ats_owner_only_operator_login' and upd is False; ok('wire operator login is restricted (no installations UPDATE)')
  raw=STATE.read_bytes(); st=json.loads(raw); sc=st['authorization']['scope']; ident=(sc['installationId'],sc['installationEpoch'],sc['activeReleaseDigest'])
  out=sop.rotate(conn, now_epoch=time.time(), operator_public_key_pem=OP_PUB, state_bytes=raw); assert out['ok']; ok('wire rotate commit + state insert')
  role('ats_owner_only_login')
  cur.execute('SELECT * FROM owner_only_pilot_runtime_read(%s::text,%s::bigint,%s::text)',ident); r=cur.fetchall(); assert len(r)==1; ok('reader login reads rotated state via SECURITY DEFINER function')
  role('ats_owner_only_operator_login')
  # decision-bound refresh replaces the retired blind refresh
  raw_sha=sop.state_digests(raw)[0]
  t1=time.time(); dec1=make_decision(ident, raw_sha, int(t1)-1, int(t1)+298, "wire-refresh-1")
  out=sop.refresh_from_decision(conn=conn, now_epoch=t1, authority_public_key_pem=AUTH_PUB, operator_public_key_pem=OP_PUB, decision_bytes=dec1); assert out["ok"] and out["action"]=="refresh_from_decision"
  ok("wire decision-bound refresh commits from fresh signed decision")
  try: sop.refresh_from_decision(conn=conn, now_epoch=time.time(), authority_public_key_pem=AUTH_PUB, operator_public_key_pem=OP_PUB, decision_bytes=dec1); raise AssertionError("decision replay allowed")
  except Exception as e: assert "already consumed" in str(e), str(e); ok("same observation decision replay refused (single-use ledger)")
  try: sop.refresh(conn, now_epoch=time.time(), operator_public_key_pem=OP_PUB, installation_id=ident[0]); raise AssertionError("legacy refresh allowed")
  except sop.OperatorError as e: assert "retired" in str(e); ok("legacy blind refresh is unreachable")
  cur.execute("UPDATE owner_only_pilot_observation SET observed_at=now()-interval '10 seconds', fresh_until=now()-interval '1 second' WHERE installation_id=%s",(ident[0],)); conn.commit()
  t2=time.time(); dec2=make_decision(ident, raw_sha, int(t2)-1, int(t2)+298, "wire-refresh-2")
  out=sop.refresh_from_decision(conn=conn, now_epoch=t2, authority_public_key_pem=AUTH_PUB, operator_public_key_pem=OP_PUB, decision_bytes=dec2); assert out["ok"]; ok("stale observation renewed by fresh signed decision")
  role("ats_owner_only_login")
  cur.execute("SELECT has_table_privilege(current_user,%s,%s)",("owner_only_pilot_observation_decision","SELECT")); assert cur.fetchone()[0] is False; ok("reader has no observation-decision ledger privilege")
  role("ats_owner_only_operator_login")
  out=sop.revoke(conn, now_epoch=time.time(), installation_id=ident[0], reason="wire fixture revoke"); assert out["ok"]; ok("wire revoke sets revoked observation")
  role("ats_owner_only_login")
  cur.execute("SELECT * FROM owner_only_pilot_runtime_read(%s::text,%s::bigint,%s::text)",ident); assert len(cur.fetchall())==0; ok("reader sees zero rows after revoke")
  role("ats_owner_only_operator_login")
  try: sop.rotate(conn, now_epoch=time.time(), operator_public_key_pem=OP_PUB, state_bytes=raw); raise AssertionError("replay allowed")
  except sop.OperatorError as e: assert "replayed" in str(e).lower() or "already exists" in str(e).lower(); ok("same revoked state digest replay rejected")
  t3=time.time(); dec3=make_decision(ident, raw_sha, int(t3)-1, int(t3)+298, "wire-refresh-3")
  try: sop.refresh_from_decision(conn=conn, now_epoch=t3, authority_public_key_pem=AUTH_PUB, operator_public_key_pem=OP_PUB, decision_bytes=dec3); raise AssertionError("revoked decision refresh allowed")
  except Exception as e: assert "revoked" in str(e), str(e); ok("revoked observation cannot be refreshed by decision")
  # --- recovery path: rotate lock-out on revoked/stale state, distinct recovery,
  # --- non-destructive disable, no replay, and a second distinct recovery.
  now0=time.time()
  orig_ref=st['authorization']['authorizationRef']
  new1=reissue(raw, iso(now0-120), orig_ref)
  cur.execute("UPDATE owner_only_pilot_observation SET revoked=false, revoked_at=NULL, reason=NULL, observed_at=now()-interval '10 seconds', fresh_until=now()-interval '1 second' WHERE installation_id=%s",(ident[0],)); conn.commit()
  try: sop.rotate(conn, now_epoch=time.time(), operator_public_key_pem=OP_PUB, state_bytes=new1); raise AssertionError('rotate allowed over stale current')
  except sop.OperatorError as e: assert 'stale' in str(e); ok('missed five-minute check makes strict rotate refuse (lock-out reproduced)')
  rec=sop.recover(conn, operator_public_key_pem=OP_PUB, state_bytes=new1); assert rec['ok'] and rec['action']=='recover'; ok('recover renews from same original approval (same authorizationRef) after stale lock-out')
  role('ats_owner_only_login')
  cur.execute('SELECT * FROM owner_only_pilot_runtime_read(%s::text,%s::bigint,%s::text)',ident); assert len(cur.fetchall())==1; ok('reader sees recovered state')
  role('ats_owner_only_operator_login')
  cur.execute('SELECT count(*) FROM owner_only_pilot_state'); assert cur.fetchone()[0]==2; ok('prior state is retained and inert; state count 2')
  cur.execute('SELECT state_bytes FROM owner_only_pilot_state WHERE state_sha256=%s',(sop.state_digests(raw)[0],)); assert bytes(cur.fetchone()[0])==raw; ok('prior state bytes unchanged')
  cur.execute('SELECT state_sha256,state_bytes FROM owner_only_pilot_state ORDER BY state_sha256'); before_disable=[(r[0],bytes(r[1])) for r in cur.fetchall()]
  dis=sop.disable(conn, now_epoch=time.time(), installation_id=ident[0], reason='wire non-destructive disable'); assert dis['ok'] and dis['action']=='disable'; ok('disable command revokes observation')
  cur.execute('SELECT state_sha256,state_bytes FROM owner_only_pilot_state ORDER BY state_sha256'); after_disable=[(r[0],bytes(r[1])) for r in cur.fetchall()]; assert after_disable==before_disable; ok('disable leaves all state bytes/count untouched (non-destructive)')
  role('ats_owner_only_login')
  cur.execute('SELECT * FROM owner_only_pilot_runtime_read(%s::text,%s::bigint,%s::text)',ident); assert len(cur.fetchall())==0; ok('reader sees zero after disable')
  role('ats_owner_only_operator_login')
  try: sop.recover(conn, operator_public_key_pem=OP_PUB, state_bytes=new1); raise AssertionError('same disabled digest recovered')
  except sop.OperatorError as e: assert 'already exists' in str(e); ok('same digest recover after disable rejected as replay')
  new2=reissue(raw, iso(time.time()-60), orig_ref)
  rec2=sop.recover(conn, operator_public_key_pem=OP_PUB, state_bytes=new2); assert rec2['ok']; ok('fresh same-approval renewal recovers after disable')
  role('ats_owner_only_login')
  cur.execute('SELECT * FROM owner_only_pilot_runtime_read(%s::text,%s::bigint,%s::text)',ident); assert len(cur.fetchall())==1; ok('reader sees recovered state after second recovery')
  role('ats_owner_only_operator_login')
  cur.execute('SELECT count(*) FROM owner_only_pilot_state'); assert cur.fetchone()[0]==3; ok('all prior states retained after second recovery')
  print('WIRE_OPERATOR_SQL_PASSED',passed)
except Exception as e:
  import traceback; traceback.print_exc(); print('WIRE_OPERATOR_SQL_FAIL',type(e).__name__,str(e)[:500]); raise SystemExit(1)
finally:
  try: p.terminate(); p.wait(timeout=5)
  except Exception: p.kill()
  try:
    out=p.stdout.read() if p.stdout else ''
    print('server-log tail:',out.replace(chr(10),' | ')[-300:])
  except Exception: pass
  try: TMP.cleanup()
  except Exception: pass