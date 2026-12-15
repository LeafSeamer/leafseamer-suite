import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {canonical,digest} from '../dist/import-input.mjs';
import {verifyLinuxComposePairingInputs} from '../dist/linux-compose.mjs';

test('Compose 在部署前核对已固定的发布批准及其 Seamer 实例',{
  skip:process.platform!=='linux'||process.getuid()!==0
},t=>{
  const root=fs.mkdtempSync('/tmp/leafseamer-pairing-');
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const mount='/etc/leafseamer/pairing/';
  const plan={cgroup:{namespace:'private'},clock_evidence:{},bootstrap:{},pairing:{}};
  const profiles={},credentials={controller:randomUUID(),seamer:randomUUID()};
  for(const [role,address] of [['controller','10.1.0.2'],['seamer','10.1.0.3']]){
    plan[role]={service_id:randomUUID(),database_instance_id:randomUUID(),gid:process.getgid(),address};
    const directory=path.join(root,role);
    fs.mkdirSync(directory);
    plan.pairing[role]={directory,files:{}};
  }
  function pin(role,name,bytes,mode=0o644){
    const {directory,files}=plan.pairing[role];
    const file=path.join(directory,name);
    fs.writeFileSync(file,bytes,{mode});
    fs.chmodSync(file,mode);
    files[name]='sha256:'+createHash('sha256').update(bytes).digest('hex');
    return files[name];
  }
  for(const [role,other] of [['controller','seamer'],['seamer','controller']]){
    const {address,service_id,database_instance_id}=plan[role],peer=plan[other];
    const tls={certificate_file:mount+'member.pem',private_key_file:mount+'member-key.pem'};
    const identity={service_id:peer.service_id,database_instance_id:peer.database_instance_id,service_kind:other,credential_id:credentials[other]};
    const profile={format:'leafseamer.'+role+'-pairing-profile/2',
      local:{...tls,host:address,port:9443,network:true,server_name:address,credential_id:credentials[role],ca_files:[mount+'ca.pem']},
      [other]:{identity,origin:'https://'+peer.address+':9443',server_name:peer.address,certificate_file:mount+'peer.pem',trust_bundle_digest:digest('ca')}};
    if(role==='controller'){
      profile.bootstrap=plan.bootstrap.controller={service_id,database_instance_id};
      profile.https={...tls,origin:'https://127.0.0.1:8444'};
    }else{
      profile.scope={service_id,database_instance_id};
      profile.public_api={...tls,host:'127.0.0.1',port:8444};
    }
    profiles[role]=profile;
    for(const name of ['ca.pem','member.pem','peer.pem','member-key.pem'])pin(role,name,role+'-'+name,name==='member-key.pem'?0o640:0o644);
    pin(role,'profile.json',canonical(profile));
  }
  const check=()=>verifyLinuxComposePairingInputs(plan);
  assert.ok(check().seamer);
  plan.pairing.seamer.await_publication_policy=true;
  assert.throws(check,{code:'compose_publication_policy'});
  profiles.seamer.public_api.local_event_bindings=true;
  pin('seamer','profile.json',canonical(profiles.seamer));
  assert.ok(check().seamer);
  delete plan.pairing.seamer.await_publication_policy;
  plan.pairing.controller.await_publication_policy=true;
  assert.throws(check,{code:'compose_pairing_scope'});
  delete plan.pairing.controller.await_publication_policy;
  function install(bytes){
    const approval_sha256=pin('seamer','publication.json',bytes);
    profiles.seamer.publication_policy={approval_file:mount+'publication.json',approval_sha256};
    pin('seamer','profile.json',canonical(profiles.seamer));
  }
  const scope={authority_service_id:plan.seamer.service_id,database_instance_id:plan.seamer.database_instance_id};
  const limits={max_condition_nodes:8,event_age_limits:[{authority_id:plan.controller.service_id,
    registration_ref:{id:randomUUID(),revision:'1',digest:digest('registration')},capture_semantics:'sampled_observation',max_age_ms:500}]};
  for(const version of [1,2]){
    const policy_ref={kind:'policy',scope,object_id:'publication',revision:'1',digest:digest(version===2?limits:'publication')};
    const approval={format:'leafseamer.publication-policy-approval/'+version,policy_ref,not_before_ns:'1',expires_ns:'2',...(version===2&&limits)};
    install(canonical(approval));
    plan.pairing.seamer.await_publication_policy=true;
    assert.throws(check,{code:'compose_publication_policy'});
    delete plan.pairing.seamer.await_publication_policy;
    assert.ok(check().seamer['publication.json']);
    if(version===2){
      install(canonical({...approval,max_condition_nodes:9}));
      assert.throws(check,{code:'compose_publication_policy'});
      const [limit]=limits.event_age_limits;
      for(const invalid of [{...limits,event_age_limits:[]},{...limits,event_age_limits:[limit,limit]},
        {...limits,max_condition_nodes:1048577},{...limits,event_age_limits:[{...limit,max_age_ms:-1}]},
        {...limits,event_age_limits:[{...limit,capture_semantics:'unknown'}]},
        {...limits,event_age_limits:[{...limit,authority_id:'other'}]},
        ...[{id:' '},{revision:1},{digest:'invalid'}].map(change=>({...limits,event_age_limits:[{
          ...limit,registration_ref:{...limit.registration_ref,...change}}]}))]){
        install(canonical({...approval,...invalid,policy_ref:{...policy_ref,digest:digest(invalid)}}));
        assert.throws(check,{code:'compose_publication_policy'});
      }
    }
    for(const key of Object.keys(scope)){
      install(canonical({...approval,policy_ref:{...policy_ref,scope:{...scope,[key]:randomUUID()}}}));
      assert.throws(check,{code:'compose_publication_policy'});
    }
    install(canonical(approval)+'\n');
    assert.throws(check,{code:'compose_publication_policy'});
  }
  for(const bytes of ['null','{',' '.repeat(16385),canonical({format:'leafseamer.arm-admission-approval/1',scope})]){
    install(bytes);
    assert.throws(check,{code:'compose_publication_policy'});
  }
  fs.writeFileSync(path.join(plan.pairing.seamer.directory,'publication.json'),'{}');
  assert.throws(check,{code:'compose_pairing_digest'});
});
