import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import {startInstalledWindowsController} from '../../dist/windows-controller-installation.mjs';
import {captureInstallationPeer} from '../../dist/local-peer.mjs';
import {digest,contractHeaders,request,waitFor,windowsSite} from './windows-controller-site.mjs';

export async function verifyInstalledObs({controller,root,core,identity,store,policy,runtime,gui,portable}){
  const {manifest,ca,origin,port,profile,canonical,answerClock}=await windowsSite({controller,root,identity,assets:gui.directory});
  profile.bootstrap=policy;
  const client={role:'launch_coordinator',user_sid:captureInstallationPeer(process.pid).descriptor.user_sid,
    target_authority_service_ids:[identity.service_id],approval_reference:'approval.synthetic'};
  store.registerClient({...client,client_registration_id:'core.intake',permissions:['intake.query']});
  store.registerClient({...client,client_registration_id:'supervisor.verify',permissions:['intake.query','materialization.verify']});
  const directory=path.join(controller,'dist'),frames=[];
  let pending='';
  const hosted=await startInstalledWindowsController({store,distribution:{directory,manifest_sha256:digest(fs.readFileSync(path.join(directory,'build-manifest.json')))},
    dataDir:core,generationDirectory:path.join(root,'host'),profile,port,intake_refs:[runtime.content.intake_ref],
    readerRegistration:'core.intake',coordinatorRegistration:'supervisor.verify',onCoreOutput(chunk){
      pending+=chunk;
      for(let at;(at=pending.indexOf('\n'))>=0;){
        frames.push(JSON.parse(pending.slice(0,at)));pending=pending.slice(at+1);
      }
    }});
  const headers={...contractHeaders(manifest.selection),Origin:origin,'Content-Type':'application/json'};
  async function post(route,body,auth={},status=200){
    const response=await request(origin,ca,route,{method:'POST',headers:{...headers,...auth},body:canonical(body),timeout:20000});
    assert.equal(response.status,status,route+' '+(body.operation??'')+' '+response.status+' '+(response.status>=400?response.body.toString().slice(0,160):''));
    return response;
  }
  async function login(){
    const session=await post('/auth/sessions',{login:'role.test',password:'Synthetic-role-password-123'},{},201);
    return {Cookie:session.headers['set-cookie'][0].split(';')[0],'X-CSRF-Token':session.headers['x-csrf-token']};
  }
  const launch_id=crypto.randomUUID();
  let stopped;
  try{
    await answerClock(frames);
    const live=await waitFor(()=>frames.find(frame=>frame.event==='listening'));
    assert.equal(live.service_id,identity.service_id);
    let auth=await login();
    const account=async(operation,input)=>JSON.parse((await post('/auth/local-accounts/v1',{operation,request:input},auth)).body);
    const {principal_id}=await account('lookup-account',{login:'role.test'});
    const grant=await account('read-permissions',{principal_id});
    if(!grant.permissions.includes('device.read')){
      await account('replace-permissions',{principal_id,request_id:crypto.randomUUID(),expected_revision:grant.revision,
        permissions:[...grant.permissions,'device.read']});
      auth=await login();
    }
    const manage=async(operation,input)=>JSON.parse((await post('/auth/local-extension/v1',{operation,request:input},auth)).body);
    const {installation_ref,configuration_ref}=runtime.approved.record;
    const slot={slot_id:runtime.content.slot_id,expected_slot_revision:runtime.slot_ref.revision};
    const plan=await manage('plan',{...slot,request_id:crypto.randomUUID(),selection:{kind:'activate',source_installation_ref:null,
      target_installation_ref:installation_ref,reuse_content_ref:null,configuration_ref}});
    const activation=await manage('activate',{...slot,request_id:crypto.randomUUID(),target_installation_ref:installation_ref,
      approval_ref:runtime.approved.approval_ref,dependency_plan_ref:plan.plan_ref});
    hosted.beginMaterialization();
    const started=await manage('start',{activation_ref:activation.operation_ref,launch_id,
      containment_ref:{backend:'windows_job',generation:crypto.randomUUID(),group_id:'group_'+crypto.randomBytes(32).toString('hex')}});
    assert.equal(started.binding.binding.launch_intent.launch_id,launch_id);
    assert.ok(started.execution);
    const token=await post('/auth/service-tokens',{audience:identity.service_id,requested_scopes:['device.read'],extension_instance_id:null},auth,201);
    const read=await request(origin,ca,'/api/v1/devices/'+runtime.devices[0]+'/scene-catalog',
      {headers:{...contractHeaders(manifest.selection),Authorization:'Bearer '+JSON.parse(token.body).data.access_token}});
    assert.equal(read.status,200);
    const catalog=JSON.parse(read.body).data;
    assert.equal(catalog.status,'unconfirmed');
    assert.deepEqual(catalog.entries.map(({scene_id,...scene})=>scene),portable.directory);
  }finally{
    stopped=await hosted.close();
  }
  assert.equal(stopped.containment_id,hosted.containment.containment_id);
  assert.ok(stopped.stop_requested&&!stopped.forced&&stopped.active_processes===0&&stopped.exitCode===0,
    JSON.stringify({stopped,events:frames.map(({event,error})=>({event,error}))}));
  const journal=new Database(path.join(core,'supervisor-journal.db'),{readonly:true,fileMustExist:true});
  try{
    const row=journal.prepare(`SELECT s.state,r.request_jcs,r.observation_jcs,r.evidence_jcs
      FROM worker_retirement r JOIN worker_state s USING(attempt_id,launch_id)
      WHERE r.attempt_id=? AND r.launch_id=? AND s.retirement_evidence=r.evidence_jcs`).raw().get(stopped.containment_id,launch_id);
    assert.equal(row?.[0],'retired');
    const [retirement,observation,evidence]=row.slice(1).map(value=>JSON.parse(value));
    assert.equal(retirement.reason,'shutdown');
    assert.equal(observation.launch_id,launch_id);
    assert.equal(observation.active_processes,0);
    assert.ok(observation.total_processes>=1);
    assert.deepEqual(evidence.containment_ref,retirement.containment_ref);
    assert.deepEqual(evidence.os_observation_refs,[observation.observation_id]);
    assert.equal(evidence.result,'confirmed_empty');
  }finally{journal.close();}
  const db=new Database(path.join(core,'controller.sqlite'),{readonly:true,fileMustExist:true});
  try{
    assert.equal(db.prepare('SELECT count(*) FROM worker_launch_preparation').pluck().get(),1);
    assert.equal(db.prepare('SELECT count(*) FROM command_admission_source').pluck().get(),0);
    assert.equal(db.prepare("SELECT count(*) FROM execution_frame_record WHERE message_type='DISPATCH'").pluck().get(),0);
    assert.equal(db.prepare('SELECT count(*) FROM command_transmission_issue').pluck().get(),0);
  }finally{db.close();}
}
