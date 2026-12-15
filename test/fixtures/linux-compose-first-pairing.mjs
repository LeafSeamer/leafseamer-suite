import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';
import {DatabaseSync} from 'node:sqlite';
import {linuxPairingCertificates} from './linux-first-pairing.mjs';
import {readSimulatorFile,verifyComposeSimulatorSubscription,verifyDurableSimulatorSubscription} from './linux-compose-simulator-subscription.mjs';
import {approveComposeSimulatorRun,composeSimulatorDeviceScope,publishComposeSimulatorDefinition,runApprovalRoute,verifyDurableSimulatorPublication,
  verifyDurableSimulatorRunApproval} from './linux-compose-simulator-publication.mjs';

import {runComposeSimulatorSchedule,schedulePermissions,verifyDurableSimulatorSchedule,verifyDurableSimulatorScheduleStop,
  verifyDurableSimulatorDispatchWithdrawal} from './linux-compose-simulator-schedule.mjs';
import {reconcileComposeSimulatorWrite,verifyMissedScheduleRecovery,recoveryPermissions} from './linux-compose-simulator-recovery.mjs';

const id=()=>crypto.randomUUID();
const sha=bytes=>'sha256:'+crypto.createHash('sha256').update(bytes).digest('hex');
const mount='/etc/leafseamer/pairing/';
const node='/usr/local/bin/node',cli='/opt/leafseamer/dist/cli.mjs',loopback='https://127.0.0.1:8444';
const permissions=['auth.manage','auth.read'];

export async function completeLinuxComposeFirstPairing({root,plan,enrollment,login,clockValues,launch,send,selection,verifyBrowser=null,
  verifyLocalExtension=false,pairedSimulator=false,trustedEventTime=false,eventDispatch=false,scheduledDispatch=false,scheduledReferenceWithdrawal=false,reconcileScheduledWrite=false,restartPairing=false}){
  const {canonical,digest}=clockValues;
  const {controller,seamer}=plan,{principal_id,issuer_id,issuer_epoch}=enrollment;
  const certificates=path.join(root,'pairing-certificates');
  fs.mkdirSync(certificates,{mode:0o700});
  const tls=linuxPairingCertificates(certificates,[controller.address,seamer.address]);
  const ca=fs.readFileSync(tls.caFile),trust=digest([sha(new crypto.X509Certificate(ca).raw)]);
  const roles={
    controller:{...controller,certificate:tls.c,credential_id:id()},
    seamer:{...seamer,certificate:tls.s,credential_id:id()}
  };
  function identity(kind){
    const {service_id,database_instance_id,credential_id}=roles[kind];
    return {service_id,database_instance_id,service_kind:kind,credential_id,issuer_id,issuer_epoch};
  }
  const peerOrigin=role=>'https://'+roles[role].address+':9443';
  const local=role=>({credential_id:roles[role].credential_id,host:roles[role].address,port:9443,network:true,server_name:roles[role].address,
    certificate_file:mount+'member.pem',private_key_file:mount+'member-key.pem',ca_files:[mount+'ca.pem']});
  const peer=role=>({identity:identity(role),origin:peerOrigin(role),server_name:roles[role].address,
    certificate_file:mount+'peer.pem',trust_bundle_digest:trust});
  const loopbackTls={certificate_file:mount+'member.pem',private_key_file:mount+'member-key.pem'};
  function profile(role,other,body,additionalFiles={}){
    const directory=path.join(root,role+'-pairing');
    fs.mkdirSync(directory,{mode:0o755});
    const inputs={'profile.json':Buffer.from(canonical({format:'leafseamer.'+role+'-pairing-profile/2',local:local(role),[other]:peer(other),...body})),
      'ca.pem':ca,'member.pem':fs.readFileSync(roles[role].certificate.certificate_file),
      'member-key.pem':fs.readFileSync(roles[role].certificate.private_key_file),'peer.pem':fs.readFileSync(roles[other].certificate.certificate_file),
      ...additionalFiles};
    for(const [name,bytes] of Object.entries(inputs)){
      const file=path.join(directory,name),secret=name==='member-key.pem';
      fs.writeFileSync(file,bytes,{mode:secret?0o640:0o644});
      if(secret)fs.chownSync(file,0,roles[role].gid);
    }
    return {directory,files:Object.fromEntries(Object.entries(inputs).map(([name,bytes])=>[name,sha(bytes)]))};
  }
  const controllerPairing=profile('controller','seamer',{bootstrap:plan.bootstrap.controller,https:{origin:loopback,...loopbackTls}});
  function execute(container,args,input){
    const child=spawn('docker',['exec','--interactive',container,node,...args],{stdio:['pipe','pipe','pipe'],signal:AbortSignal.timeout(14000)});
    let output='',diagnostic='';
    child.stdout.setEncoding('utf8').on('data',data=>output+=data);
    child.stderr.setEncoding('utf8').on('data',data=>diagnostic+=data);
    child.stdin.on('error',()=>{});child.stdin.end(canonical(input));
    return once(child,'close').then(([status])=>({status,output,diagnostic}));
  }
  async function admin(generation,operation,request,expectedError=null){
    const result=await execute(generation.containers.controller,[cli,'pairing-admin','--origin',loopback,'--ca-file',mount+'ca.pem'],
      {...login,operation,request});
    if(expectedError){
      assert.equal(result.status,1,operation+' '+result.output);
      assert.equal(JSON.parse(result.diagnostic).error,expectedError);
      return;
    }
    assert.equal(result.status,0,operation+' '+result.diagnostic);
    return JSON.parse(result.output);
  }
  async function waitFor(operation,timeout=12000,missing='Compose pairing state did not become available'){
    const deadline=performance.now()+timeout;
    do{
      const result=await operation();
      if(result)return result;
      await delay(100);
    }while(performance.now()<deadline);
    assert.fail(missing);
  }
  async function loginThroughProxy(){
    const request={method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(login)};
    return waitFor(async()=>{
      const response=await send('/auth/sessions',request).catch(()=>null);
      if(!response||[502,503].includes(response.status))return null;
      assert.equal(response.status,201,response.body.toString());
      const cookie=response.headers['set-cookie'][0].split(';')[0],csrf=response.headers['x-csrf-token'];
      return {Cookie:cookie,'X-CSRF-Token':csrf};
    });
  }
  async function issueToken(actor,audience,requested_scopes){
    const token=await send('/auth/service-tokens',{method:'POST',headers:{...actor,'Content-Type':'application/json'},
      body:JSON.stringify({audience,requested_scopes,extension_instance_id:null})});
    assert.equal(token.status,201,token.body.toString());
    return 'Bearer '+JSON.parse(token.body).data.access_token;
  }
  const start=BigInt(Date.now()-5000)*1000000n,end=start+110000000000n;
  function party(role,permissions){
    const {certificate}=roles[role].certificate;
    return {...identity(role),binding_id:id(),permissions,object_scope_digest:digest({devices:[]}),not_before_ns:String(start),expires_ns:String(end),
      certificate_der_sha256:sha(certificate.raw),spki_sha256:sha(certificate.publicKey.export({type:'spki',format:'der'})),
      trust_bundle_digest:trust,endpoint_config_digest:digest({origin:peerOrigin(role),server_name:roles[role].address})};
  }
  const localParty=party('seamer',['auth.introspect']);
  const {service_id,database_instance_id}=seamer;
  const api='/services/'+service_id+'/api/v1';
  const draftPermissions=['definition.edit','definition.read','request.create','request.read'];
  const postDraft=(token,target,body)=>send(api+target,{method:'POST',headers:{Authorization:token,'Content-Type':'application/json'},body:canonical(body)});
  async function draftContext(token,operations){
    const response=await postDraft(token,'/request-contexts',{audience:service_id,selection,operations,ttl_ms:60000,max_unique_requests:1});
    assert.equal(response.status,201,response.body.toString());
    return JSON.parse(response.body).data;
  }
  const verifyPublication=process.env.LEAFSEAMER_TEST_COMPOSE_PUBLICATION==='1';
  const simulatorPublication=process.env.LEAFSEAMER_TEST_COMPOSE_SIMULATOR_PUBLICATION==='1';
  const simulatorRunApproval=process.env.LEAFSEAMER_TEST_COMPOSE_SIMULATOR_RUN_APPROVAL==='1';
  const simulatorArmPreflight=process.env.LEAFSEAMER_TEST_COMPOSE_SIMULATOR_ARM_PREFLIGHT==='1';
  const simulatorArmCompletion=process.env.LEAFSEAMER_TEST_COMPOSE_SIMULATOR_ARM_COMPLETION==='1';
  assert.ok(!simulatorPublication||pairedSimulator&&!verifyPublication);
  assert.ok(!simulatorRunApproval||simulatorPublication);
  assert.ok(!simulatorArmPreflight||simulatorRunApproval);
  assert.ok(!simulatorArmCompletion||simulatorArmPreflight);
  assert.ok(!scheduledDispatch||simulatorArmCompletion);
  assert.ok(!eventDispatch||simulatorArmCompletion&&trustedEventTime&&!scheduledDispatch);
  const verifySourceSubscription=pairedSimulator||process.env.LEAFSEAMER_TEST_COMPOSE_SOURCE_SUBSCRIPTION==='1';
  if(verifySourceSubscription)localParty.permissions.push('event.internal.subscribe');
  if(simulatorPublication)localParty.permissions.push('automation.bindings.read','events.internal.read');
  if(trustedEventTime){
    localParty.permissions.push('clock.internal.read');
    if(!simulatorPublication)localParty.permissions.push('events.internal.read');
  }
  if(simulatorRunApproval)localParty.permissions.push('automation.prepare','automation.prepare.read');
  if(reconcileScheduledWrite)localParty.permissions.push('automation.protect');
  localParty.permissions.sort();
  const policyScope={authority_service_id:service_id,database_instance_id};
  const eventLimits={event_age_limits:[{authority_id:controller.service_id,registration_ref:{id:id(),revision:'1',digest:digest('fixture-registration')},
    capture_semantics:'event_occurrence',max_age_ms:1000}],max_condition_nodes:16};
  const policyRef={kind:'policy',scope:policyScope,object_id:'compose-publication-fixture',revision:'1',
    digest:digest(simulatorPublication?{purpose:'simulator_definition_publication'}:eventLimits)};
  const approvalFile='publication-approval.json';
  const approval=Buffer.from(canonical({format:simulatorPublication?'leafseamer.publication-policy-approval/1':'leafseamer.publication-policy-approval/2',
    policy_ref:policyRef,not_before_ns:String(start),expires_ns:String(end),...(!simulatorPublication&&eventLimits)}));
  const publicationProfile=!eventDispatch&&(verifyPublication||simulatorPublication)?{publication_policy:{approval_file:mount+approvalFile,approval_sha256:sha(approval)}}:{};
  const armFile='arm-admission-approval.json',armScope={authority_service_id:controller.service_id,database_instance_id:controller.database_instance_id};
  const capacity={logical_bytes:'8388608',queue_slots:'64',rows:'4096',work_units:'8192'};
  const required={logical_bytes:'1048576',queue_slots:'8',rows:'512',work_units:'1024'};
  const qualification_ref={id:'compose-simulator-budget-qualification',revision:'1',digest:digest({armScope,capacity,required})};
  const armApproval=Buffer.from(canonical({format:'leafseamer.arm-admission-approval/1',scope:policyScope,
    profile_id:'compose-simulator-budget',revision:'1',qualification_ref,controller_scopes:[armScope],
    limits:{artifact_bytes:65536,controller_targets:1,device_actions:1,preflight_bytes:65536,sources:1},
    capacity,required,not_before_ns:String(start),expires_ns:String(end)}));
  const armProfile=simulatorArmPreflight?{arm_admission_policy:{approval_file:mount+armFile,approval_sha256:sha(armApproval)}}:{};
  const seamerPairing=profile('seamer','controller',{scope:{service_id,database_instance_id},first_pairing_authorization_id:null,
    public_api:{...loopbackTls,host:'127.0.0.1',port:8444,binding_id:localParty.binding_id,allowed_origins:[],local_permissions:true,
      ...(verifySourceSubscription&&{local_source_subscriptions:true}),...(simulatorPublication&&{local_event_bindings:true}),
      ...(simulatorRunApproval&&{local_run_approvals:true}),...(scheduledDispatch&&{local_schedules:true})},
    ...publicationProfile,...armProfile},{...(publicationProfile.publication_policy&&{[approvalFile]:approval}),
      ...(simulatorArmPreflight&&{[armFile]:armApproval})});
  const generation=await launch({controller:controllerPairing,seamer:{...seamerPairing,await_first_pairing:true,
    ...(eventDispatch&&{await_publication_policy:true})}});
  let activated,authorizationId,browserDraft,eventConsumer,simulatorSubscription,publishedSimulator,approvedSimulator,armPreflights,armedSimulator,scheduledSimulator,stoppedSchedule,verifyReadyArmPreflight;
  let originalDraft,oldWrite,secondDraft,freshWrite,postArmDecision;
  let pairingFailure,inspectionClient,controllerClient;
  async function closeInspections(){
    const clients=[inspectionClient,controllerClient].filter(Boolean);
    inspectionClient=controllerClient=null;
    const results=await Promise.allSettled(clients.map(client=>client.close()));
    for(const result of results)if(result.status==='rejected')throw result.reason;
  }
  function draftRequest(context,name){
    return {context:{context_id:context.context_id,idempotency_key:id()},content:{policy_ref:policyRef,selections:[],
      program:{kind:'rule',trigger_binding_id:'fixture-input',condition:{kind:'literal',value:true},groups:[{mode:'sequence',steps:[{
        step_id:'fixture-delay',depends_on:[],required:true,failure_policy:'stop',kind:'delay',delay_ms:0,max_lateness_ms:100
      }]}]}},metadata:{name,description:'',layout:{}}};
  }
  async function createRestartDraft(token,context,name){
    const response=await postDraft(token,'/definitions',draftRequest(context,name));
    assert.equal(response.status,201,response.body.toString());
    return JSON.parse(response.body);
  }
  try{
    // 双设备场景在配对前还要完成来源登记并等待新签名时钟样本。
    const baseline=pairedSimulator?await waitFor(()=>readSimulatorFile(generation.simulator,'ready'),scheduledDispatch||eventDispatch?25000:12000,
      'Compose simulator did not publish its verified baseline'):null;
    if(baseline)localParty.object_scope_digest=digest(composeSimulatorDeviceScope(controller,baseline));
    const actor=await loginThroughProxy();
    const identityToken=await issueToken(actor,controller.service_id,['session.read']);
    const session=await send('/api/v1/session',{headers:{Authorization:identityToken}});
    assert.equal(session.status,200,session.body.toString());
    assert.equal(JSON.parse(session.body).data.principal_id,principal_id);
    assert.equal((await send('/auth/local-pairing/v1',{method:'POST',headers:actor,body:'{}'})).status,404);
    if(verifyLocalExtension){
      assert.equal((await send('/auth/local-extension/v1',{method:'POST',headers:actor,body:'{}'})).status,404);
      const denied=await execute(generation.containers.controller,[cli,'extension-admin','--origin',loopback,'--ca-file',mount+'ca.pem'],
        {...login,operation:'start',request:{}});
      assert.equal(denied.status,1,denied.diagnostic);
      assert.equal(JSON.parse(denied.diagnostic).error,'extension_management_denied');
    }
    const inspection=`const https=require('node:https'),fs=require('node:fs');
      function inspect(input){
      const body=Buffer.from(input.body);
      const req=https.request(${JSON.stringify(loopback)}+input.route,{ca:fs.readFileSync(${JSON.stringify(mount+'ca.pem')}),
        method:'POST',headers:{...(input.headers??{Authorization:input.bearer}),Accept:input.accept,'Content-Type':'application/json','Content-Length':body.length}},res=>{
        const chunks=[];res.on('data',chunk=>chunks.push(chunk));res.on('end',()=>{
          const bytes=Buffer.concat(chunks);
          process.stdout.write(JSON.stringify({id:input.id,status:res.statusCode,data:bytes.toString('utf8'),...(input.accept==='application/octet-stream'&&{
            sha256:require('node:crypto').createHash('sha256').update(bytes).digest('hex'),contentType:res.headers['content-type'],
            approvalDigest:res.headers['x-leafseamer-approval-sha256'],length:res.headers['content-length']})})+'\\n');
        });
      });req.setTimeout(5000,()=>req.destroy());req.end(body);}
      require('node:readline').createInterface({input:process.stdin}).on('line',line=>inspect(JSON.parse(line)));`;
    // 复用容器内的 HTTPS 客户端，按请求编号核对每次独立的回环响应。
    function startInspection(container){
      const child=spawn('docker',['exec','--interactive',container,node,'--disallow-code-generation-from-strings','-e',inspection],
        {stdio:['pipe','pipe','inherit']});
      const lines=createInterface({input:child.stdout}),closed=once(child,'close');
      child.stdin.on('error',()=>{});
      return {async request(input){
        const key=id(),next=once(lines,'line',{signal:AbortSignal.timeout(6000)});
        child.stdin.write(canonical({...input,id:key})+'\n');
        const [line]=await next,reply=JSON.parse(line);
        assert.equal(reply.id,key);
        delete reply.id;
        return reply;
      },async close(){
        child.stdin.end();
        assert.equal((await closed)[0],0);
      }};
    }
    if(eventDispatch){
      inspectionClient=startInspection(generation.containers.seamer);
      controllerClient=startInspection(generation.containers.controller);
    }
    // 现场派发场景沿用已核对身份的人员会话，逐笔提交管理操作。
    async function simulatorAdmin(operation,request){
      if(!controllerClient)return admin(generation,operation,request);
      const headers={...actor,Origin:loopback,'X-LeafSeamer-Contract':selection.contract_id,
        'X-LeafSeamer-Contract-Digest':selection.contract_digest};
      const reply=await controllerClient.request({route:'/auth/local-pairing/v1',headers,accept:'application/json',
        body:canonical({operation,request})});
      assert.equal(reply.status,200,operation+' '+reply.status);
      const result=JSON.parse(reply.data);
      assert.ok(canonical(result)===reply.data);
      return result;
    }
    const controllerPurposes=simulatorRunApproval?['automation.prepare.read']:[];
    if(reconcileScheduledWrite)controllerPurposes.push('automation.protect');
    const staged=await simulatorAdmin('stage',{request_id:id(),transcript:{format:'leafseamer.peer-pairing/1',pair_attempt_id:id(),parties:[party('controller',controllerPurposes),localParty]}});
    const authorization=await simulatorAdmin('export',{binding_id:staged.binding_id,transcript_digest:staged.transcript_digest});
    assert.equal(authorization.authorization.administrator.principal_id,principal_id);
    authorizationId=authorization.authorization.authorization_id;
    await waitFor(async()=>{
      const response=await send('/services/'+service_id+'/api/v1/definitions/'+id()+'/draft').catch(()=>null);
      return response?.status===401;
    });
    assert.deepEqual(fs.readdirSync(generation.inbox),[]);
    assert.equal((await generation.events('seamer')).some(event=>event.event==='first_pairing_staged'),false);
    const temporary=path.join(generation.inbox,'.authorization');
    fs.writeFileSync(temporary,canonical(authorization),{mode:0o640,flag:'wx'});
    fs.chownSync(temporary,0,seamer.gid);
    fs.renameSync(temporary,path.join(generation.inbox,'authorization.json'));
    await waitFor(async()=>(await generation.events('seamer')).some(event=>event.event==='first_pairing_staged'&&event.authorization_id===authorizationId));
    const proof=await simulatorAdmin('prove',{binding_id:staged.binding_id});
    const proved=proof.state==='proved'?proof:await waitFor(async()=>{
      const state=await simulatorAdmin('inspect',{binding_id:staged.binding_id});
      return state.state==='proved'&&state;
    });
    activated=await simulatorAdmin('activate',{request_id:id(),binding_id:staged.binding_id,expected_revision:proved.revision,transcript_digest:proved.transcript_digest});
    assert.equal(activated.state,'activated');
    assert.equal(activated.service_boot_id,staged.service_boot_id);
    if(verifyLocalExtension){
      const request={request_id:id(),display_name:'Compose source consumer'};
      eventConsumer=await admin(generation,'create-event-consumer',request);
      assert.equal(eventConsumer.purpose,'event_consumer');
      assert.equal(eventConsumer.state,'disabled');
      assert.deepEqual(await admin(generation,'create-event-consumer',request),eventConsumer);
      await admin(generation,'approve-event-consumer',{permissions:['event.internal.subscribe','device.command']},'service_identity_input');
      await admin(generation,'approve-event-policy',{permissions:['event.internal.subscribe','device.command']},'service_identity_input');
    }
    const definitions=verifyBrowser||verifyPublication||simulatorPublication||restartPairing?draftPermissions:[];
    const audiencePermissions=[...permissions,...definitions,...(verifyPublication||simulatorPublication?['definition.publish']:[]),
      ...(simulatorPublication?['run.manage','run.read']:[]),...(simulatorRunApproval?['run.approve']:[]),
      ...(simulatorArmPreflight?['run.arm']:[]),...(scheduledDispatch?schedulePermissions:[]),...(reconcileScheduledWrite?recoveryPermissions:scheduledReferenceWithdrawal?['run.resume']:[])].sort();
    await simulatorAdmin('grant-audience',{request_id:id(),principal_id,audience:service_id,expected_revision:null,permissions:audiencePermissions,
      not_before_ns:activated.not_before_ns,expires_ns:activated.expires_ns,pairing_ref:{id:activated.binding_id,revision:activated.revision,digest:activated.digest}});
    const bearer=await issueToken(actor,service_id,permissions);
    assert.equal((await send('/services/'+service_id+'/auth/local-permissions/v1',{method:'POST',headers:{Authorization:bearer},body:'{}'})).status,404);
    if(simulatorRunApproval)assert.equal((await send('/services/'+service_id+runApprovalRoute,{method:'POST',headers:{Authorization:bearer},body:'{}'})).status,404);
    async function localRequest(route,operation,request,authorization=bearer,accept='application/json'){
      const call=async()=>{
        const input={route,bearer:authorization,accept,body:canonical({operation,request})};
        if(inspectionClient)return inspectionClient.request(input);
        const response=await execute(generation.containers.seamer,['-e',inspection],input);
        assert.equal(response.status,0,response.diagnostic);
        const reply=JSON.parse(response.output);
        if(scheduledDispatch&&operation==='inspect'&&reply.status===503&&
          ['WORKER_NOT_READY','CLOCK_UNTRUSTED'].includes(JSON.parse(reply.data).error))return null;
        return reply;
      };
      return scheduledDispatch&&operation==='inspect'?waitFor(call):call();
    }
    const localPermissions=(operation,request)=>localRequest('/auth/local-permissions/v1',operation,request);
    const grant=await waitFor(async()=>{
      const {status,data}=await localPermissions('inspect',{principal_id});
      if(status!==200)return null;
      return JSON.parse(data).result;
    });
    assert.deepEqual(grant.permissions,permissions);
    if(definitions.length){
      const changed=await localPermissions('replace',{request_id:id(),principal_id,principal_kind:'human',expected_revision:grant.revision,
        permissions:audiencePermissions,definition_scope:grant.definition_scope,not_before_ns:grant.not_before_ns,expires_ns:grant.expires_ns});
      assert.equal(changed.status,200,changed.data);
    }
    if(restartPairing){
      const token=await issueToken(actor,service_id,draftPermissions);
      originalDraft=await createRestartDraft(token,await draftContext(token,['createDefinition','getDraft']),'首代 Compose 草稿');
      oldWrite=await draftContext(token,['createDefinition','getDraft']);
    }
    if(pairedSimulator){
      let finishArmPreflights;
      const beforeWrite=simulatorPublication?async()=>{
        const publicationBearer=await issueToken(actor,service_id,audiencePermissions);
        publishedSimulator=await publishComposeSimulatorDefinition({serviceId:service_id,controller,baseline,bindingId:localParty.binding_id,
          policyRef,selection,bearer:publicationBearer,send,localRequest,canonical,digest,
          policyInterval:trustedEventTime?{not_before_ns:String(start),expires_ns:String(end)}:null,
          verifyPolicyDownload:eventDispatch||!simulatorRunApproval,installPolicy:generation.installPolicy});
        if(!simulatorRunApproval)return;
        const approver=await issueToken(actor,service_id,['run.approve','run.read','request.create']);
        const reader=await issueToken(actor,service_id,['run.read','request.create']);
        approvedSimulator=await approveComposeSimulatorRun({run:publishedSimulator.run,baseline,controller,principalId:principal_id,
          bindingId:localParty.binding_id,pairing:activated,admin:simulatorAdmin,
          localRequest,approver,reader});
        if(!simulatorArmPreflight)return;
        assert.ok(baseline.target_device&&baseline.target_device!==baseline.device);
        let armBearer=publicationBearer;
        const contextRequest={ttl_ms:30000,max_unique_requests:2};
        const retryable=(reply,body)=>scheduledDispatch&&reply.status===503&&['WORKER_NOT_READY','CLOCK_UNTRUSTED'].includes(body.error);
        const call=async(operation,request,status=200,authorization=armBearer)=>{
          async function local(){
            const reply=await localRequest(runApprovalRoute,operation,request,authorization);
            const body=JSON.parse(reply.data);
            if(status===200&&['observe-and-arm','complete-arm'].includes(operation)&&retryable(reply,body))return null;
            assert.equal(reply.status,status,operation+' '+reply.data);
            return body;
          }
          return (await (scheduledDispatch?waitFor(local):local())).result;
        };
        await call('create-arm-context',contextRequest,403,reader);
        const {context_id}=await call('create-arm-context',contextRequest);
        const preflightRequest={run_id:publishedSimulator.run.run_id,expected_revision:'2',context_id};
        await call('record-arm-preflight',{...preflightRequest,context_id:null},422);
        if(generation.simulator.postArmWrite)await generation.refreshAuthenticationClocks();
        const pending=await call('record-arm-preflight',preflightRequest);
        assert.equal(pending.preflight.observation.can_arm,false);
        assert.equal(pending.preflight.observation.sources[0].state,'baseline_required');
        assert.equal(pending.preflight.basis.admission,null);
        if(simulatorArmCompletion){
          const rejected={run_id:preflightRequest.run_id,reservation:{context:{context_id,idempotency_key:id()},preflight_ref:pending.preflight_ref}};
          await call('arm',rejected,403,reader);
          await call('arm',rejected,409);
        }
        const budget={profile_ref:{id:'compose-simulator-budget',revision:'1',digest:sha(armApproval)},qualification_ref,capacity,required};
        verifyReadyArmPreflight=preflight=>{
          assert.equal(preflight.observation.can_arm,true);
          assert.deepEqual(preflight.observation.approval_ref,approvedSimulator.approval_ref);
          const [device]=preflight.observation.control_observations[0].devices;
          assert.equal(device.device_id,baseline.target_device);
          assert.equal(device.state,'automatic');
          assert.equal(device.control.gate_state,'protected');
          assert.equal(preflight.observation.sources[0].state,'synchronized');
          assert.deepEqual(preflight.basis.admission,budget);
          assert.equal(preflight.basis.observed_receive_cursor.receive_sequence,'1');
        };
        finishArmPreflights=async waitForPostArmAck=>{
          if(!simulatorArmCompletion){
            const ready=await call('record-arm-preflight',preflightRequest);
            verifyReadyArmPreflight(ready.preflight);
            armPreflights=[pending,ready];
            await call('record-arm-preflight',preflightRequest,429);
            return;
          }
          if(generation.simulator.postArmWrite)await generation.refreshAuthenticationClocks();
          armBearer=await issueToken(actor,service_id,['request.create','run.read','run.arm']);
          const readyContext=await call('create-arm-context',contextRequest);
          const armRequest={run_id:preflightRequest.run_id,reservation:{context:{context_id:readyContext.context_id,idempotency_key:id()},expected_run_revision:'2'}};
          const reserved=await call('observe-and-arm',armRequest);
          const {operation_ref,operation}=reserved;
          assert.equal(operation.state,'reserved');
          assert.equal(operation.dispatch_eligible,false);
          assert.equal(operation.target_arm_generation,'1');
          assert.deepEqual(operation.budget,budget);
          const readRun=async({waitForWorker=false}={})=>{
            const reply=await send('/services/'+service_id+'/api/v1/runs/'+operation.run_id,{headers:{Authorization:armBearer}});
            if(waitForWorker&&reply.status===503&&JSON.parse(reply.body).code==='WORKER_NOT_READY')return null;
            assert.equal(reply.status,200,reply.body.toString());
            return JSON.parse(reply.body);
          };
          const pendingRun=await readRun();
          assert.equal(pendingRun.lifecycle,'disarmed');
          assert.equal(pendingRun.active_operation_id,operation.operation_id);
          let completed;
          try{
            completed=await waitFor(async()=>{
              const reply=await localRequest(runApprovalRoute,'complete-arm',{operation_ref},armBearer);
              const body=JSON.parse(reply.data);
              if(reply.status===409&&body.error==='PREPARATION_PENDING')return null;
              if(retryable(reply,body))return null;
              assert.equal(reply.status,200,reply.data);
              return body.result;
            });
          }catch(error){
            const diagnostics=(await generation.events('controller')).filter(frame=>frame.event==='simulator_preparation_failed');
            throw new Error('布防目标准备未完成 '+JSON.stringify(diagnostics),{cause:error});
          }
          const armed=await readRun();
          assert.equal(armed.lifecycle,'armed');
          assert.equal(armed.dispatch_eligible,false);
          assert.equal(armed.revision,completed.completion.completed_run_revision);
          assert.equal(armed.active_operation_id,null);
          assert.equal(armed.last_receive_seq,'1');
          assert.deepEqual(await call('observe-and-arm',armRequest),reserved);
          assert.deepEqual(await call('complete-arm',{operation_ref}),completed);
          if(generation.simulator.postArmWrite)fs.writeFileSync(generation.simulator.postArmWrite,'',{flag:'wx'});
          if(scheduledDispatch){
            const scheduleBearer=await issueToken(actor,service_id,['request.create',...schedulePermissions]);
            try{
              const result=await runComposeSimulatorSchedule({armed,compiled:publishedSimulator.compiled,
                localRequest,bearer:scheduleBearer,readRun,waitFor,reconcileScheduledWrite,withdrawReference:generation.withdrawSeamerReference,
                readDispatchWithdrawal:generation.scheduledReferenceWithdrawal?async()=>(await generation.events('controller'))
                  .find(frame=>frame.event==='scheduled-reference-withdrawn'):null});
              if(generation.withdrawSeamerReference)stoppedSchedule=result;
              else scheduledSimulator=result;
            }catch(error){
              const failures=(await generation.events('controller')).filter(frame=>['simulator_eligibility_failed','simulator_scheduled_command_failed'].includes(frame.event)).slice(-6);
              throw new Error('定时派发未完成 '+JSON.stringify(failures),{cause:error});
            }
            if(scheduledReferenceWithdrawal){
              const bearer=await issueToken(actor,service_id,['request.create','run.read','run.resume']);
              await verifyMissedScheduleRecovery({scheduled:scheduledSimulator,localRequest,bearer,readRun,waitFor,digest});
            }
            if(reconcileScheduledWrite){
              const recoveryBearer=await issueToken(actor,service_id,['request.create','run.approve','run.read',...recoveryPermissions]);
              scheduledSimulator.recovery=await reconcileComposeSimulatorWrite({scheduled:scheduledSimulator,priorApproval:approvedSimulator,
                bindingId:activated.binding_id,admin:(operation,request)=>admin(generation,operation,request),
                localRequest,bearer:recoveryBearer,readRun,waitFor,digest});
            }
          }
          armedSimulator={reserved,completed};
          if(generation.simulator.postArmWrite){
            // 先等发送端持久确认，再读取执行进度，避免在来源写入时反复请求运行状态。
            if(eventDispatch)await waitForPostArmAck();
            const observed=await waitFor(async()=>{
              readSimulatorFile(generation.simulator,'result');
              const run=await readRun({waitForWorker:true});
              return run?.last_receive_seq==='2'&&run;
            },18000,'布防后的来源事件未出现');
            if(!eventDispatch){
              assert.equal(observed.lifecycle,'armed');
              assert.equal(observed.revision,armed.revision);
              assert.equal(observed.active_execution_id,null);
            }
            assert.equal(observed.dispatch_eligible,false);
            const request={run_id:armed.run_id};
            // 复用本次审批中持有和缺少 run.read 的两枚定向令牌，避免重复签发。
            const decisionReader=eventDispatch?reader:await issueToken(actor,service_id,['run.read']);
            const reply=await localRequest(runApprovalRoute,'inspect-latest-trigger',request,decisionReader);
            assert.equal(reply.status,200,reply.data);
            postArmDecision=JSON.parse(reply.data).result;
            assert.equal(postArmDecision.run_id,armed.run_id);
            assert.equal(postArmDecision.receive_cursor.receive_sequence,observed.last_receive_seq);
            assert.deepEqual(observed.pause_latches,armed.pause_latches);
            if(eventDispatch){
              assert.equal(postArmDecision.disposition,'accepted',JSON.stringify(postArmDecision));
              assert.ok(postArmDecision.execution_id);
              assert.equal(observed.lifecycle,observed.active_execution_id?'running':'armed');
              assert.equal(observed.active_execution_id??observed.last_execution_id,postArmDecision.execution_id);
              const finished=await waitFor(async()=>{
                const run=await readRun({waitForWorker:true});
                return run?.last_execution_id===postArmDecision.execution_id&&!run.active_execution_id&&run;
              },14000,'布防后目标未完成结算');
              assert.equal(finished.lifecycle,'armed');
              armedSimulator.finalRevision=finished.revision;
            }
            const restricted=eventDispatch?bearer:await issueToken(actor,service_id,['request.create']);
            assert.equal((await localRequest(runApprovalRoute,'inspect-latest-trigger',request,restricted)).status,403);
          }
          armPreflights=[pending,{preflight_ref:operation.preflight_ref}];
        };
      }:null;
      const afterWrite=simulatorRunApproval?async waitForPostArmAck=>{
        approvedSimulator.preflight=await approvedSimulator.observePreflight('synchronized');
        await finishArmPreflights?.(waitForPostArmAck);
        // 写入结束信号会让 Controller 退出，须先停掉两端的管理客户端。
        if(eventDispatch)await closeInspections();
      }:null;
      simulatorSubscription=await verifyComposeSimulatorSubscription({plan,simulator:generation.simulator,baseline,pairing:activated,
        admin:simulatorAdmin,localRequest,waitFor,digest,beforeWrite,afterWrite,
        expectedSettlements:eventDispatch?4:generation.simulator.postArmWrite||scheduledDispatch&&!generation.withdrawSeamerReference&&!generation.scheduledReferenceWithdrawal?3:2});
    }else if(verifySourceSubscription){
      const route='/auth/local-source-subscriptions/v1',reference=entity_kind=>({authority_service_id:controller.service_id,
        database_instance_id:controller.database_instance_id,entity_kind,entity_id:id(),entity_epoch:id(),revision:'1',content_digest:'a'.repeat(64)});
      const request={request_id:id(),consumer_id:'compose-unapproved',scope:{scope_id:id(),scope_revision:'1',
        projection_profile_ref:reference('projection_profile'),collections:[{entity_kind:'sources',selector_ref:reference('selector'),
          relation_policy:'authorized_reference',history_policy:'current'}]}};
      assert.equal((await send('/services/'+service_id+route,{method:'POST',headers:{Authorization:bearer},body:'{}'})).status,404);
      assert.equal((await localRequest(route,'connect',request,'')).status,401);
      const denied=await localRequest(route,'connect',request);
      assert.equal(denied.status,403,denied.data);
      assert.deepEqual(JSON.parse(denied.data),{error:'PERMISSION_DENIED'});
    }
    if(verifyBrowser)browserDraft=await verifyBrowser();
    if(verifyPublication){
      const token=await issueToken(actor,service_id,[...definitions,'definition.publish'].sort());
      const api='/services/'+service_id+'/api/v1';
      const post=(target,body,headers={})=>send(api+target,{method:'POST',headers:{Authorization:token,'Content-Type':'application/json',...headers},body:canonical(body)});
      const context=async operations=>{
        const response=await post('/request-contexts',{audience:service_id,selection,operations,ttl_ms:30000,max_unique_requests:1});
        assert.equal(response.status,201,response.body.toString());
        return {id:JSON.parse(response.body).data.context_id,csrf:response.headers['x-csrf-token']};
      };
      const program={kind:'rule',trigger_binding_id:'fixture-input',condition:{kind:'literal',value:true},
        groups:[{mode:'sequence',steps:[{step_id:'fixture-delay',depends_on:[],required:true,failure_policy:'stop',kind:'delay',delay_ms:0,max_lateness_ms:100}]}]};
      const missingSelection={kind:'input',binding_id:'fixture-input',content_ref:{id:id(),revision:'1',digest:digest('unapproved-input')}};
      async function createDraft(policy_ref,selections){
        const create=await context(['createDefinition','getDraft']);
        const draft=await post('/definitions',{context:{context_id:create.id,idempotency_key:id()},content:{program,selections,policy_ref},
          metadata:{name:'Compose 发布保护验收',description:'',layout:{}}});
        assert.equal(draft.status,201,draft.body.toString());
        return JSON.parse(draft.body);
      }
      async function expectBlockedPublication({definition_id,revision,content_digest,selection_digest},expected){
        const publish=await context(['publishDefinition']);
        assert.match(publish.csrf,/^[A-Za-z0-9_-]{43}$/);
        const attempt=await post('/definitions/'+definition_id+'/publish',{context:{context_id:publish.id,idempotency_key:id()},
          expected_draft_revision:revision,expected_content_digest:content_digest,expected_selection_digest:selection_digest},{'X-CSRF-Token':publish.csrf});
        assert.equal(attempt.status,expected,attempt.body.toString());
      }
      const matching=await createDraft(policyRef,[]);
      // 编译器拒绝缺少触发器的规则。错策略及未批准的选择在到达编译器前就拒绝。
      await expectBlockedPublication(matching,503);
      await expectBlockedPublication(await createDraft({...policyRef,revision:'2'},[]),403);
      await expectBlockedPublication(await createDraft(policyRef,[missingSelection]),403);
      const mountedApproval=path.join(seamerPairing.directory,approvalFile);
      try{
        fs.appendFileSync(mountedApproval,'\n');
        await expectBlockedPublication(matching,403);
      }finally{fs.writeFileSync(mountedApproval,approval);}
      await expectBlockedPublication(matching,403);
    }
    await generation.verifyReferenceAnchors?.();
  }catch(error){
    pairingFailure=error;
    if(generation.simulator){
      try{readSimulatorFile(generation.simulator,'result');}
      catch(failure){
        if(failure.message!==error.message)throw new AggregateError([failure,error],'模拟器与配对联测失败');
      }
    }
    throw error;
  }
  finally{
    try{try{await closeInspections();}finally{await generation.stop();}}
    catch(error){
      if(pairingFailure)throw new AggregateError([pairingFailure,error],'Compose pairing and retirement failed');
      throw error;
    }
    // 只在退役后读取首次接收的持久依据，分别定位两侧参考时间缺口。
    if(pairingFailure&&eventDispatch&&armedSimulator&&generation.phase()==='retired'){
      for(const [role,member] of Object.entries({controller,seamer})){
        const db=new DatabaseSync(path.join(member.data_dir,role+'.sqlite'),{readOnly:true});
        try{
          const counts=['time_provider_poll_attempt','time_provider_capture','time_provider_reference_anchor'].map(table=>
            db.prepare('SELECT count(*) AS n FROM '+table).get().n);
          const observations=role==='seamer'?db.prepare(`SELECT receive_sequence,
            json_extract(observation_jcs,'$.age_basis') AS basis,
            json_extract(observation_jcs,'$.disposition.reason_codes') AS reasons,
            json_extract(observation_jcs,'$.age_evidence.upper_age_ms') AS upper_age_ms
            FROM subscription_reconcile_inbox WHERE event_id IS NOT NULL ORDER BY receive_sequence`).all():[];
          const tables=role==='seamer'?['automation_execution','automation_execution_anchor','automation_execution_submission',
            'automation_execution_submission_adjudication','automation_execution_command_terminal','automation_execution_commit']:
            ['automation_command_adjudication','command_settlement','device_source_event','worker_runtime_withdrawal'];
          const execution=Object.fromEntries(tables.map(table=>[table,db.prepare('SELECT count(*) AS n FROM '+table).get().n]));
          console.error('事件时间核对',JSON.stringify({role,counts,observations,execution}));
        }finally{db.close();}
      }
    }
  }
  assert.equal(generation.phase(),'retired');
  if(restartPairing){
    const successor=await launch({controller:controllerPairing,seamer:seamerPairing});
    let successorFailure;
    try{
      assert.equal(fs.existsSync(successor.inbox),false);
      for(const role of ['controller','seamer']){
        const before=generation.admissions[role],after=successor.admissions[role];
        assert.notEqual(successor.containers[role],generation.containers[role]);
        assert.notEqual(after.receipt.member_boot_id,before.receipt.member_boot_id);
        assert.notEqual(after.descriptor.clock_domain_id,before.descriptor.clock_domain_id);
      }
      const actor=await loginThroughProxy();
      const token=await issueToken(actor,service_id,draftPermissions);
      const read=await waitFor(async()=>{
        const response=await send(api+'/definitions/'+originalDraft.definition_id+'/draft',{headers:{Authorization:token}}).catch(()=>null);
        return response&&![502,503].includes(response.status)?response:null;
      });
      assert.equal(read.status,200,read.body.toString());
      assert.deepEqual(JSON.parse(read.body),originalDraft);
      assert.ok(Date.now()<Date.parse(oldWrite.expires_at),'旧写入上下文仍处于原签发期限内');
      const stale=await postDraft(token,'/definitions',draftRequest(oldWrite,'不应写入的草稿'));
      assert.equal(stale.status,403,stale.body.toString());
      assert.equal(JSON.parse(stale.body).code,'PERMISSION_DENIED');
      freshWrite=await draftContext(token,['createDefinition','getDraft']);
      secondDraft=await createRestartDraft(token,freshWrite,'次代 Compose 草稿');
      assert.notEqual(secondDraft.definition_id,originalDraft.definition_id);
      assert.deepEqual(secondDraft.scope,originalDraft.scope);
      assert.equal((await successor.events('seamer')).some(event=>event.event==='first_pairing_staged'),false);
      await successor.verifyReferenceAnchors?.();
    }catch(error){successorFailure=error;throw error;}
    finally{
      try{await successor.stop();}
      catch(error){
        if(successorFailure)throw new AggregateError([successorFailure,error],'Compose restart and retirement failed');
        throw error;
      }
    }
    assert.equal(successor.phase(),'retired');
  }
  const store=new DatabaseSync(path.join(seamer.data_dir,'seamer.sqlite'),{readOnly:true});
  const issuer=new DatabaseSync(path.join(controller.data_dir,'controller.sqlite'),{readOnly:true});
  try{
    assert.equal(store.prepare('SELECT authorization_id FROM first_pairing_completion').get().authorization_id,authorizationId);
    assert.equal(issuer.prepare('SELECT binding_id FROM peer_pairing_head').get().binding_id,activated.binding_id);
    if(restartPairing){
      assert.equal(store.prepare('SELECT count(*) AS n FROM first_pairing_completion').get().n,1);
      const contextBoot=store.prepare('SELECT service_boot_id FROM local_request_context WHERE context_id=?');
      assert.notEqual(contextBoot.get(oldWrite.context_id).service_boot_id,contextBoot.get(freshWrite.context_id).service_boot_id);
      const contextCharges=store.prepare('SELECT count(*) AS n FROM local_context_request WHERE context_id=?');
      assert.equal(contextCharges.get(oldWrite.context_id).n,0);
      assert.equal(contextCharges.get(freshWrite.context_id).n,1);
      const saved=store.prepare("SELECT definition_id FROM definition_metadata WHERE json_extract(metadata_jcs,'$.name') IN (?,?)")
        .all(originalDraft.metadata.name,secondDraft.metadata.name).map(row=>row.definition_id);
      assert.deepEqual(saved.sort(),[originalDraft.definition_id,secondDraft.definition_id].sort());
      assert.equal(store.prepare('SELECT count(*) AS n FROM definition_identity').get().n,2+Number(!!browserDraft)+(verifyPublication?3:0));
    }
    if(simulatorSubscription)verifyDurableSimulatorSubscription({receiver:store,publisher:issuer,...simulatorSubscription,postArmDecision,digest,
      scheduledDispatch,trustedEventTime,eventDispatch,installedPolicy:publishedSimulator?.installedPolicy});
    if(scheduledDispatch){
      if(generation.withdrawSeamerReference)verifyDurableSimulatorScheduleStop(store,issuer,stoppedSchedule,digest);
      else if(generation.scheduledReferenceWithdrawal)verifyDurableSimulatorDispatchWithdrawal(store,issuer,scheduledSimulator,digest);
      else verifyDurableSimulatorSchedule(store,issuer,scheduledSimulator,digest);
    }
    if(simulatorPublication){assert.ok(publishedSimulator);verifyDurableSimulatorPublication(store,publishedSimulator,digest);}
    if(simulatorRunApproval){
      assert.ok(approvedSimulator);
      const recovery=scheduledSimulator?.recovery;
      verifyDurableSimulatorRunApproval(store,issuer,recovery?.approval??approvedSimulator,digest,
        recovery?.completion.body.run_revision_after??scheduledSimulator?.run.revision??armedSimulator?.finalRevision??armedSimulator?.completed.completion.completed_run_revision);
    }
    if(simulatorArmPreflight){
      assert.equal(armPreflights?.length,2);
      const select=store.prepare('SELECT body_jcs,body_digest FROM automation_run_preflight WHERE preflight_id=?');
      for(const {preflight_ref,preflight} of armPreflights){
        const {body_jcs,body_digest}=select.get(preflight_ref.object_id);
        assert.equal(body_digest,preflight_ref.digest);
        const original=JSON.parse(body_jcs);
        assert.equal(digest(original),body_digest);
        if(preflight)assert.deepEqual(original,preflight);
        else{
          verifyReadyArmPreflight(original);
          assert.deepEqual(armedSimulator.completed.completion.ingest_baseline.receive_cursor,original.basis.observed_receive_cursor);
        }
      }
      assert.equal(store.prepare('SELECT count(*) AS n FROM automation_run_preflight').get().n,2);
      const expected=simulatorArmCompletion?1:0;
      assert.equal(store.prepare('SELECT count(*) AS n FROM automation_arm_budget').get().n,expected);
      assert.equal(store.prepare('SELECT count(*) AS n FROM automation_activation_slot').get().n,expected);
      if(simulatorArmCompletion)verifyDurableSimulatorArm(store,issuer,armedSimulator,digest,scheduledSimulator?.recovery);
    }
    if(eventConsumer){
      const stored=issuer.prepare(`SELECT body_jcs FROM service_principal_revision
        WHERE principal_id=? AND revision=1`).get(eventConsumer.id);
      assert.deepEqual(JSON.parse(stored.body_jcs),eventConsumer);
      assert.equal(issuer.prepare('SELECT count(*) AS n FROM service_approval WHERE principal_id=?').get(eventConsumer.id).n,0);
    }
    if(browserDraft&&!verifyPublication&&!restartPairing)assert.deepEqual(store.prepare('SELECT definition_id FROM definition_identity').all().map(row=>row.definition_id),[browserDraft]);
    if(verifyPublication){
      assert.equal(store.prepare('SELECT count(*) AS n FROM definition_version_reservation').get().n,5);
      assert.equal(store.prepare('SELECT count(*) AS n FROM definition_publication').get().n,0);
      assert.equal(store.prepare('SELECT count(*) AS n FROM definition_publication_proof').get().n,0);
    }
  }finally{store.close();issuer.close();}
}

function verifyDurableSimulatorArm(receiver,publisher,{reserved,completed},digest,recovery){
  const {operation,operation_ref}=reserved,{completion,completion_ref}=completed;
  const {operation_id,run_id}=operation,[target]=operation.targets;
  const {preparation_id}=target;
  function original(db,sql,id,expected){
    const {body_jcs,body_digest}=db.prepare(sql).get(id),body=JSON.parse(body_jcs);
    assert.equal(digest(body),body_digest);
    if(expected)assert.equal(body_digest,expected);
    return body;
  }
  assert.deepEqual(original(receiver,'SELECT body_jcs,body_digest FROM automation_run_arm WHERE operation_id=?',operation_id,operation_ref.digest),operation);
  assert.deepEqual(original(receiver,'SELECT body_jcs,body_digest FROM automation_arm_budget WHERE operation_id=?',operation_id),operation.budget);
  assert.deepEqual(original(receiver,'SELECT body_jcs,body_digest FROM automation_arm_completion WHERE operation_id=?',operation_id,completion_ref.digest),completion);
  const adoption=original(receiver,'SELECT body_jcs,body_digest FROM automation_arm_preparation_receipt WHERE preparation_id=?',preparation_id);
  const durable=publisher.prepare('SELECT receipt_jcs,receipt_digest FROM run_preparation_commit WHERE preparation_id=?').get(preparation_id);
  assert.deepEqual(adoption.applied_receipt,JSON.parse(durable.receipt_jcs));
  assert.equal(digest(adoption.applied_receipt),durable.receipt_digest);
  const grant=original(publisher,'SELECT body_jcs,body_digest FROM run_preparation_grant WHERE preparation_id=?',preparation_id,adoption.applied_receipt.grant_ref.digest);
  assert.equal(grant.run_id,run_id);
  assert.equal(grant.arm_generation,'1');
  assert.equal(grant.principal.principal_kind,'service');
  assert.deepEqual(grant.device_actions,target.device_actions);
  assert.equal(publisher.prepare('SELECT count(*) AS n FROM run_preparation WHERE run_id=?').get(run_id).n,recovery?2:1);
  const slot=receiver.prepare('SELECT run_id,operation_id,revision FROM automation_activation_slot WHERE definition_id=?').get(operation.definition_id);
  assert.deepEqual([slot.run_id,slot.operation_id,slot.revision],[run_id,operation_id,operation.committed_slot_revision]);
  assert.deepEqual(publisher.prepare('PRAGMA foreign_key_check').all(),[]);
}
