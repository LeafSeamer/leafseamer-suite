import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import https from 'node:https';
import crypto from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

const load=(root,file)=>import(pathToFileURL(path.join(root,file)).href);
const digest=bytes=>'sha256:'+crypto.createHash('sha256').update(bytes).digest('hex');
const contractHeaders=selection=>({'X-LeafSeamer-Contract':selection.contract_id,'X-LeafSeamer-Contract-Digest':selection.contract_digest});
async function waitFor(read,detail=()=>'',timeout=12000){
 const end=performance.now()+timeout;
 for(;;){const result=read();if(result)return result;assert.ok(performance.now()<end,detail());await delay(35);}
}
function request(origin,ca,route,{method='GET',headers={},body=null,timeout=5000}={}){
 return new Promise((resolve,reject)=>{
  const req=https.request(origin+route,{method,ca,headers,timeout},res=>{
   const chunks=[];res.on('data',chunk=>chunks.push(chunk));res.once('error',reject);
   res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks)}));
  });
  req.on('error',reject);req.on('timeout',()=>req.destroy(new Error('standalone_request_timeout')));req.end(body);
 });
}

export {digest,contractHeaders,waitFor,request};
export async function windowsSite({controller,root,identity,assets}){
 const file=(name,bytes)=>{const target=path.join(root,name);fs.writeFileSync(target,bytes);return target;};
 const guiManifest=fs.readFileSync(path.join(assets,'gui-manifest.json')),pinned=digest(guiManifest),manifest=JSON.parse(guiManifest);
 const {installedCoreDigest}=await load(controller,'dist/process-host.mjs');
 const {openNativeClock}=await load(controller,'dist/native-clock.mjs');
 const {canonical,seal,ref}=await load(controller,'dist/auth-clock-value.mjs');
 const {fixture:clockFixture}=await load(controller,'test/auth-clock-fixture.mjs');
 const {peerCertificates}=await load(controller,'test/fixtures/peer-certificates.mjs');
 const {ca,leaves:[site]}=peerCertificates(),{publicKey,privateKey}=crypto.generateKeyPairSync('ed25519');
 const source=openNativeClock(),issued=clockFixture({service_id:identity.service_id,service_boot_id:crypto.randomUUID()}, {source},
  {sampleWindowPolicy:'authentication-clock-sample/2'}).evidence;
 const reservation=net.createServer();await new Promise((resolve,reject)=>reservation.once('error',reject).listen(0,'127.0.0.1',resolve));
 const port=reservation.address().port;await new Promise(resolve=>reservation.close(resolve));
 const origin='https://127.0.0.1:'+port,evidenceFile=path.join(root,'clock-evidence.json');
 const profile={format:'leafseamer.controller-standalone-profile/1',bootstrap:{format:'leafseamer-core-bootstrap-policy/1',
  service_id:identity.service_id,database_instance_id:identity.database_instance_id,
  artifact_manifest_ref:{manifest_id:'standalone-integration',revision:'1',digest:installedCoreDigest()},
  platform_profile_ref:{profile_id:'synthetic-windows-profile',revision:'1'},policy_revision:'1',bootstrap_timeout_ms:10000,clock_backend_revision:'1'},
  https:{origin,certificate_file:file('site.pem',site.cert),private_key_file:file('site-key.pem',site.key)},
  clock:{policy_digest:issued.policy.digest,evidence_file:evidenceFile,public_key_file:file('clock.pem',publicKey.export({type:'spki',format:'pem'}))},
  gui:{directory:assets,manifest_sha256:pinned}};
 async function answerClock(frames,invalidClock=false){
  const challenge=await waitFor(()=>frames.find(frame=>frame.event==='authentication_clock_challenge'),()=>JSON.stringify(frames));
  assert.equal(challenge.database_instance_id,identity.database_instance_id);
  const {digest:oldRuntime,...runtimeBody}=issued.runtime,{digest:oldHealth,...healthBody}=issued.health;
  const expiry=String(BigInt(challenge.tick_ns)+90000000000n);
  const runtime=seal({...runtimeBody,id:crypto.randomUUID(),service_boot_id:challenge.service_boot_id,
   clock_domain_id:invalidClock?crypto.randomUUID():challenge.clock_domain_id,descriptor_digest:challenge.descriptor_digest,
   continuity:challenge.continuity,valid_before_tick_ns:expiry});
  const health=seal({...healthBody,id:crypto.randomUUID(),service_boot_id:challenge.service_boot_id,clock_domain_id:runtime.clock_domain_id,
   runtime_ref:ref(runtime),valid_before_tick_ns:expiry});
  const format='leafseamer.authentication-clock-evidence/1',evidence={policy:issued.policy,runtime,health};
  const signature=crypto.sign(null,Buffer.from(format+'\0'+canonical(evidence)),privateKey).toString('base64url');
  fs.renameSync(file('clock-next.json',canonical({format,evidence,signature})),evidenceFile);
 }
 return {manifest,ca,site,origin,port,profile,canonical,answerClock};
}
