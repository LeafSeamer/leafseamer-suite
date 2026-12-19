import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {pathToFileURL} from 'node:url';
import Database from 'better-sqlite3';
import {startInstalledWindowsController} from '../../dist/windows-controller-installation.mjs';
import {captureInstallationPeer} from '../../dist/local-peer.mjs';
import {digest,contractHeaders,request,waitFor,windowsSite} from './windows-controller-site.mjs';

async function provisionEvaluator(controller,core,root,device_id,login){
  const load=file=>import(pathToFileURL(path.join(controller,file)).href);
  const {openStorage}=await load('dist/storage.mjs');
  const {openNativeClock}=await load('dist/native-clock.mjs');
  const {startAuthenticationClock}=await load('dist/auth-clock.mjs');
  const {ref}=await load('dist/auth-clock-value.mjs');
  const {fixture}=await load('test/auth-clock-fixture.mjs');
  const storage=openStorage(core);
  let clock;
  try{
    const sample=fixture(storage.authenticationClock.scope,{source:openNativeClock()},{sampleWindowPolicy:'authentication-clock-sample/2'});
    clock=startAuthenticationClock(sample.source,storage.authenticationClock,sample.provider,{schedule:false});
    const sessions=storage.sessions(clock),logged=await sessions.login(login);
    const auth={credential_id:logged.credential_id,secret:logged.secret,csrf:logged.csrf};
    const {service_id,database_instance_id}=storage.identity,device_ids=[device_id],now=clock.current();
    const id=()=>crypto.randomUUID();
    const principal=sessions.createServicePrincipal(auth,{request_id:id(),display_name:'OBS 本机评估器',purpose:'controller_evaluator'});
    const approved=sessions.approveServicePrincipal(auth,{request_id:id(),principal_id:principal.id,expected_revision:principal.revision,
      audiences:[service_id],permissions:['identity.read'],device_ids,not_before_ns:now.lower_ns,expires_ns:String(BigInt(now.upper_ns)+3600000000000n)});
    const approval_ref=ref(approved.approval);
    const staged=sessions.createServiceCredential(auth,{request_id:id(),principal_id:principal.id,expected_revision:approved.principal.revision,
      approval_ref,expires_ns:String(BigInt(now.upper_ns)+1800000000000n)});
    const credential_id=staged.credential.id,secret=staged.secret;
    const proof=sessions.proveServiceCredential({credential_id,secret,proof_request_id:id()});
    const proven=sessions.getServiceCredential(auth,credential_id);
    sessions.activateServiceCredential(auth,{request_id:id(),credential_id,expected_revision:proven.revision,approval_ref,proof_ref:ref(proof)});
    const policy=sessions.approveDeviceEvaluatorPolicy(auth,{request_id:id(),principal_id:principal.id,
      subject_ref:ref(approved.principal),approval_ref,device_ids,expires_ns:approved.approval.expires_ns});
    const bytes=Buffer.from(JSON.stringify({format:'leafseamer.obs-cut-evaluator/1',service_id,database_instance_id,
      device_id,policy_ref:ref(policy),credential_id,secret}));
    const credential_file=path.join(root,'evaluator.credential');
    fs.writeFileSync(credential_file,bytes,{flag:'wx',mode:0o600});
    return {device_id,credential_file,credential_sha256:digest(bytes)};
  }finally{clock?.stop();storage.close();}
}

export async function verifyInstalledObs({controller,root,core,identity,store,policy,runtime,gui,portable}){
  const {manifest,ca,site,origin,port,profile,canonical,answerClock}=await windowsSite({controller,root,identity,assets:gui.directory});
  profile.bootstrap=policy;
  const operator={login:'role.test',password:'Synthetic-role-password-123'};
  const rebuild=process.env.LEAFSEAMER_OBS_INSTALLED_REBUILD==='1';
  const cut=process.env.LEAFSEAMER_OBS_INSTALLED_CUT==='1';
  if(cut)assert.ok(!rebuild&&!gui.obs.recovery&&!gui.obs.expiry&&portable.directory.length===2);
  if(rebuild||cut)profile.obs_cut_evaluators=[await provisionEvaluator(controller,core,root,runtime.devices[0],operator)];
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
    const session=await post('/auth/sessions',operator,{},201);
    return {Cookie:session.headers['set-cookie'][0].split(';')[0],'X-CSRF-Token':session.headers['x-csrf-token']};
  }
  const launch_id=crypto.randomUUID();
  const withControl=rebuild||cut||process.env.LEAFSEAMER_OBS_INSTALLED_CONTROL==='1';
  let stopped,confirmation,browser,replacement;
  try{
    await answerClock(frames);
    const live=await waitFor(()=>frames.find(frame=>frame.event==='listening'));
    assert.equal(live.service_id,identity.service_id);
    let auth=await login();
    const account=async(operation,input)=>JSON.parse((await post('/auth/local-accounts/v1',{operation,request:input},auth)).body);
    const {principal_id}=await account('lookup-account',{login:'role.test'});
    const grant=await account('read-permissions',{principal_id});
    const permissions=[...new Set([...grant.permissions,'device.read',...(withControl?['control.read','control.acquire','control.release','request.create']:[])])];
    if(rebuild||cut)permissions.push('device.command','device.recover','command.read');
    else assert.ok(!permissions.includes('device.command'));
    if(permissions.length!==grant.permissions.length){
      await account('replace-permissions',{principal_id,request_id:crypto.randomUUID(),expected_revision:grant.revision,
        permissions});
      auth=await login();
    }
    const manage=async(operation,input)=>JSON.parse((await post('/auth/local-extension/v1',{operation,request:input},auth)).body);
    const {installation_ref,configuration_ref}=runtime.approved.record;
    const slot={slot_id:runtime.content.slot_id,expected_slot_revision:runtime.slot_ref.revision};
    const plan=await manage('plan',{...slot,request_id:crypto.randomUUID(),selection:{kind:'activate',source_installation_ref:null,
      target_installation_ref:installation_ref,reuse_content_ref:null,configuration_ref}});
    const activation=await manage('activate',{...slot,request_id:crypto.randomUUID(),target_installation_ref:installation_ref,
      approval_ref:runtime.approved.approval_ref,dependency_plan_ref:plan.plan_ref});
    const acquired=path.join(root,'acquired'),startedFile=path.join(root,'started');
    let failure;
    const marker=file=>waitFor(()=>{if(failure)throw failure;return fs.existsSync(file);},()=>'installed_control_timeout',30000);
    if(withControl){
      const input=path.join(root,'installed-browser.json');
      const spki=crypto.createHash('sha256').update(new crypto.X509Certificate(site.cert).publicKey.export({type:'spki',format:'der'})).digest('base64');
      fs.writeFileSync(input,JSON.stringify({...gui.obs,origin,spki,installed:true,acquired,started:startedFile,expiry:rebuild,rebuild,cut,
        scene:portable.directory.find(scene=>scene.obs_scene_uuid!==portable.program_scene_uuid).display_name,
        artifact_directory:process.env.LEAFSEAMER_BROWSER_ARTIFACTS}));
      browser=promisify(execFile)(process.execPath,[path.join(gui.root,'test/controller-obs-browser-check.mjs'),
        process.env.LEAFSEAMER_PLAYWRIGHT_MODULE,process.env.LEAFSEAMER_BROWSER_EXECUTABLE,input],{windowsHide:true,timeout:60000});
      browser.catch(error=>{failure=error;});
      await marker(acquired);
    }
    hosted.beginMaterialization();
    const generation=crypto.randomUUID();
    const start=id=>manage('start',{activation_ref:activation.operation_ref,launch_id:id,
      containment_ref:{backend:'windows_job',generation,group_id:'group_'+crypto.randomBytes(32).toString('hex')}});
    const started=await start(launch_id);
    assert.equal(started.binding.binding.launch_intent.launch_id,launch_id);
    assert.ok(started.execution);
    const token=await post('/auth/service-tokens',{audience:identity.service_id,requested_scopes:['device.read'],extension_instance_id:null},auth,201);
    const read=await request(origin,ca,'/api/v1/devices/'+runtime.devices[0]+'/scene-catalog',
      {headers:{...contractHeaders(manifest.selection),Authorization:'Bearer '+JSON.parse(token.body).data.access_token}});
    assert.equal(read.status,200);
    const catalog=JSON.parse(read.body).data;
    assert.equal(catalog.status,'unconfirmed');
    assert.deepEqual(catalog.entries.map(({scene_id,...scene})=>scene),portable.directory);
    if(withControl){
      if(rebuild||cut)fs.writeFileSync(gui.obs.ready+'.available','available');
      fs.writeFileSync(startedFile,'started');
      if(rebuild||cut){
        await marker(gui.obs.ready);
        fs.writeFileSync(gui.obs.opened,'opened');
      }
      if(rebuild){
        await marker(acquired+'.again');
        replacement=crypto.randomUUID();
        const next=await start(replacement);
        assert.equal(next.binding.binding.launch_intent.launch_id,replacement);
        fs.writeFileSync(gui.obs.ready+'.rebuilt','available');
      }
      const {stdout}=await browser;
      assert.deepEqual(JSON.parse(stdout),{browser:'Edge',acquired:true,released:true,commands:cut?1:0,...(rebuild&&{rebuilt:true})});
      confirmation=JSON.parse(fs.readFileSync(gui.obs.confirmed));
      assert.equal(confirmation.actor.principal_id,principal_id);
      assert.deepEqual(confirmation.ready,{...catalog,status:'ready',binding_revision:'2'});
      if(cut){
        const {inspectObsCut}=await import(pathToFileURL(path.join(controller,'dist/obs-discovery.mjs')).href);
        const sample=await inspectObsCut({port:portable.port,password:portable.password});
        const target=catalog.entries.find(entry=>entry.obs_scene_uuid!==portable.program_scene_uuid);
        assert.equal(sample.program_scene_uuid,target.obs_scene_uuid);
        const submitted=JSON.parse(fs.readFileSync(gui.obs.submitted));
        assert.equal(submitted.body.parameters.scene_ref.scene_id,target.scene_id);
      }
    }
  }finally{
    stopped=await hosted.close();
    await browser?.catch(()=>{});
  }
  assert.equal(stopped.containment_id,hosted.containment.containment_id);
  assert.ok(stopped.stop_requested&&!stopped.forced&&stopped.active_processes===0&&stopped.exitCode===0,
    JSON.stringify({stopped,events:frames.map(({event,error})=>({event,error}))}));
  const journal=new Database(path.join(core,'supervisor-journal.db'),{readonly:true,fileMustExist:true});
  try{
    const retired=journal.prepare(`SELECT s.state,r.request_jcs,r.observation_jcs,r.evidence_jcs
      FROM worker_retirement r JOIN worker_state s USING(attempt_id,launch_id)
      WHERE r.attempt_id=? AND r.launch_id=? AND s.retirement_evidence=r.evidence_jcs`).raw();
    for(const id of rebuild?[launch_id,replacement]:[launch_id]){
      const row=retired.get(stopped.containment_id,id);
      assert.equal(row?.[0],'retired');
      const [retirement,observation,evidence]=row.slice(1).map(value=>JSON.parse(value));
      assert.equal(retirement.reason,withControl?'revoked':'shutdown');
      assert.equal(observation.launch_id,id);
      assert.equal(observation.active_processes,0);
      assert.ok(observation.total_processes>=1);
      assert.deepEqual(evidence.containment_ref,retirement.containment_ref);
      assert.deepEqual(evidence.os_observation_refs,[observation.observation_id]);
      assert.equal(evidence.result,'confirmed_empty');
    }
  }finally{journal.close();}
  const db=new Database(path.join(core,'controller.sqlite'),{readonly:true,fileMustExist:true});
  try{
    assert.equal(db.prepare('SELECT count(*) FROM worker_launch_preparation').pluck().get(),rebuild?2:1);
    const records=db.prepare('SELECT session_id,request_id,body_jcs FROM obs_scene_confirmation').raw().all();
    assert.equal(records.length,rebuild?2:withControl?1:0);
    if(withControl){
      const [session,requestId,body]=records.find(row=>row[1]===confirmation.actor.request_id);
      assert.equal(session,confirmation.actor.session_id);
      assert.equal(requestId,confirmation.actor.request_id);
      assert.equal(JSON.parse(body).actor.principal_id,confirmation.actor.principal_id);
    }
    if(rebuild){
      assert.equal(db.prepare('SELECT launch_id FROM obs_worker_launch_replacement WHERE previous_launch_id=?').pluck().get(launch_id),replacement);
      for(const [session,,body] of records){
        assert.equal(session,confirmation.actor.session_id);
        assert.equal(JSON.parse(body).actor.principal_id,confirmation.actor.principal_id);
      }
      assert.equal(new Set(records.map(row=>JSON.parse(row[2]).catalog.device_session_id)).size,2);
    }
    assert.equal(db.prepare('SELECT count(*) FROM device_initial_ready').pluck().get(),rebuild?2:cut?1:0);
    assert.equal(db.prepare("SELECT count(*) FROM execution_frame_record WHERE message_type='DISPATCH'").pluck().get(),cut?1:0);
    assert.deepEqual(db.prepare('SELECT charged_bytes FROM command_transmission_issue').pluck().all(),cut?[52]:[]);
    for(const table of ['command_admission_source','ca_command_initial','command_settlement','command_hold_release']){
      assert.equal(db.prepare('SELECT count(*) FROM '+table).pluck().get(),cut?1:0,table);
    }
  }finally{db.close();}
}
