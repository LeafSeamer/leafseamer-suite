import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {composeSimulatorDeviceScope} from './linux-compose-simulator-publication.mjs';

const id=()=>crypto.randomUUID();
const reference=({id,revision,digest})=>({id,revision,digest});
const route='/auth/local-source-subscriptions/v1';

export function readSimulatorFile(files,name){
  const failure=fs.existsSync(files.result)&&fs.statSync(files.result).size?JSON.parse(fs.readFileSync(files.result,'utf8')):null;
  if(failure)assert.equal(failure.ok,true,failure.error);
  return fs.existsSync(files[name])&&fs.statSync(files[name]).size?JSON.parse(fs.readFileSync(files[name],'utf8')):null;
}

export async function verifyComposeSimulatorSubscription({plan,simulator,baseline,pairing,admin,localRequest,waitFor,digest,beforeWrite=null,afterWrite=null,expectedSettlements=2}){
  const {controller,seamer}=plan,{scope}=baseline;
  const pairing_ref={id:pairing.binding_id,revision:pairing.revision,digest:pairing.digest};
  const {not_before_ns,expires_ns}=pairing;
  const consumer_id='canonical-simulator',permissions=['event.internal.subscribe','status.read'];
  const consumer_slots=[{publisher_service_id:controller.service_id,consumer_service_id:seamer.service_id,
    consumer_database_instance_id:seamer.database_instance_id,consumer_id,purpose:'canonical_trigger',max_subscriptions:1,
    allowed_scope_ref:scope.scope_ref,pairing_ref}];
  const principal=await admin('create-event-consumer',{request_id:id(),display_name:'Compose simulator events'});
  const request={request_id:id(),consumer_id,scope:scope.scope};
  const submit=()=>localRequest(route,'connect',request);
  assert.equal((await submit()).status,403);
  const {device_ids}=composeSimulatorDeviceScope(controller,baseline);
  const common={principal_id:principal.id,permissions,device_ids,not_before_ns,expires_ns,consumer_slots};
  const {approval,principal:subject}=await admin('approve-event-consumer',{...common,request_id:id(),expected_revision:principal.revision,audiences:[controller.service_id]});
  assert.equal(approval.format,'local-service-approval/2');
  assert.equal((await submit()).status,403);
  const policy=await admin('approve-event-policy',{...common,request_id:id(),subject_ref:reference(subject),
    approval_ref:reference(approval),audience:controller.service_id});
  assert.equal(policy.format,'local-service-receiver-policy/2');
  const linked=await waitFor(async()=>{
    const {status,data}=await submit();
    if(status===503&&JSON.parse(data).error==='CLOCK_UNTRUSTED')return null;
    assert.equal(status,200,data);
    const {result}=JSON.parse(data);
    return result.transport_ready&&result;
  },12000,'Compose simulator subscription did not become ready with a trusted clock');
  assert.equal(linked.state,'confirmed');
  await beforeWrite?.();
  const interruptAck=simulator.interruptPostArmAck;
  if(interruptAck){assert.ok(simulator.postArmWrite);assert.equal(linked.connection_generation,'1');}
  const publisher=new DatabaseSync(path.join(controller.data_dir,'controller.sqlite'),{readOnly:true,timeout:500});
  let replayGeneration,restoreNetwork;
  try{
    fs.writeFileSync(simulator.proceed,'');
    await waitFor(()=>{
      readSimulatorFile(simulator,'result');
      const event=publisher.prepare(`SELECT d.cursor FROM service_subscription_delivery d
        JOIN service_subscription_delivery_ack a USING(subscription_id,cursor)
        WHERE d.subscription_id=? AND json_extract(d.body_jcs,'$.payload.origin.source_sequence')='2'`).get(linked.subscription_id);
      return event&&publisher.prepare(`SELECT 1 FROM service_subscription_delivery d
        JOIN service_subscription_delivery_ack a USING(subscription_id,cursor)
        WHERE d.subscription_id=? AND d.cursor>? AND json_extract(d.body_jcs,'$.entry_kind')='entity.upsert'`).get(linked.subscription_id,event.cursor);
    });
    const original=publisher.prepare('SELECT origin_jcs,origin_digest FROM device_source_event WHERE source_sequence=?').get('2');
    const event={origin:JSON.parse(original.origin_jcs),origin_digest:original.origin_digest};
    assert.equal(digest(event.origin),event.origin_digest);
    assert.deepEqual(event.origin.payload.value,{value:23,write_sequence:'2'});
    const replay=await submit();
    assert.equal(replay.status,200,replay.data);
    assert.deepEqual(JSON.parse(replay.data).result,linked);
    if(interruptAck)restoreNetwork=await interruptAck(waitFor);
    const waitForPostArmAck=()=>waitFor(()=>{
      readSimulatorFile(simulator,'result');
      return publisher.prepare(`SELECT 1 FROM service_subscription_delivery d
      JOIN service_subscription_delivery_ack a USING(subscription_id,cursor)
      WHERE d.subscription_id=? AND json_extract(d.body_jcs,'$.payload.origin.source_sequence')='3'`).get(linked.subscription_id);
    },18000,'Controller 未持久确认布防后的来源事件');
    await afterWrite?.(waitForPostArmAck);
    if(interruptAck){
      const delivery=await waitFor(()=>publisher.prepare(`SELECT d.cursor,a.connection_generation AS ack_generation FROM service_subscription_delivery d
        JOIN service_subscription_transmitted t USING(subscription_id,cursor)
        LEFT JOIN service_subscription_delivery_ack a USING(subscription_id,cursor)
        WHERE d.subscription_id=? AND t.connection_generation=? AND json_extract(d.body_jcs,'$.payload.origin.source_sequence')='3'`)
        .get(linked.subscription_id,linked.connection_generation),5000,'发布端缺少布防后事件的发送记录');
      assert.equal(delivery.ack_generation,null);
      const change={consumer_id,subscription_id:linked.subscription_id,apply_id:linked.apply_id,expected_connection_generation:linked.connection_generation};
      const replacement=await localRequest(route,'reconnect',change);
      assert.equal(replacement.status,200,replacement.data);
      const pending=JSON.parse(replacement.data).result;
      assert.deepEqual(pending,{...linked,state:'pending',connection_generation:'2',transport_ready:false});
      await waitFor(async()=>{
        const response=await submit();
        assert.equal(response.status,200,response.data);
        const current=JSON.parse(response.data).result;
        assert.equal(current.apply_id,linked.apply_id);
        assert.equal(current.connection_generation,pending.connection_generation);
        return current.transport_ready;
      },12000,'布防后重放未取得新代检查点');
      assert.equal((await localRequest(route,'reconnect',change)).status,409);
      replayGeneration=pending.connection_generation;
    }
    if(simulator.postArmWrite)await waitForPostArmAck();
    fs.writeFileSync(simulator.finish,'');
    const result=await waitFor(()=>readSimulatorFile(simulator,'result'));
    assert.deepEqual(result.simulatorEvent.incremental.event,event);
    assert.match(fs.readFileSync(simulator.groupFile+'/cgroup.events','utf8'),/^populated 0$/m);
    assert.equal(publisher.prepare('SELECT count(*) AS n FROM command_settlement').get().n,expectedSettlements);
    return {linked,event,sourceKey:baseline.baseline.origin.source_key,...(simulator.postArmWrite&&{
      postArm:result.simulatorEvent.postArm,targetDevice:baseline.target_device,replayGeneration})};
  }finally{
    try{restoreNetwork?.();}
    finally{publisher.close();}
  }
}

// Seamer 正常运行时独占文件库，退役后对照两端的原始提交。
export function verifyDurableSimulatorSubscription({receiver,publisher,linked,event,sourceKey,postArm,postArmDecision,targetDevice,replayGeneration,digest,scheduledDispatch=false,trustedEventTime=false,eventDispatch=false,installedPolicy}){
  const snapshot=receiver.prepare('SELECT body_jcs,receipt_jcs FROM snapshot_ingest_apply WHERE apply_id=?').get(linked.apply_id);
  const stored=JSON.parse(snapshot.body_jcs),receipt=JSON.parse(snapshot.receipt_jcs);
  assert.equal(receipt.delivery_binding.subscription_id,linked.subscription_id);
  assert.equal(stored.projection.records.length,1);
  assert.deepEqual(stored.projection.records[0].view.source_key,sourceKey);
  assert.equal(stored.projection.records[0].view.contiguous_sequence,'1');
  const consumed=receiver.prepare(`SELECT body_jcs,body_digest,observation_jcs,receiver_boot_id,
    connection_generation,cursor,receive_sequence FROM subscription_reconcile_inbox WHERE apply_id=? AND event_id=?`).get(linked.apply_id,event.origin.event_id);
  assert.deepEqual(JSON.parse(consumed.body_jcs),{entry_kind:'source.event',payload:event});
  const observation=JSON.parse(consumed.observation_jcs);
  assert.equal(consumed.receiver_boot_id,receipt.service_boot_id);
  assert.equal(consumed.receive_sequence,1);
  assert.equal(observation.delivery_mode,'live');
  if(trustedEventTime){
    assert.equal(observation.age_basis,'trusted_utc',JSON.stringify(observation.disposition.reason_codes));
    const age=observation.age_evidence,source=observation.source_time_evidence;
    const record=publisher.prepare('SELECT body_jcs FROM device_source_event_outbox WHERE record_id=?').get(event.origin.source_time_ref.object_id);
    assert.deepEqual(JSON.parse(record.body_jcs).source_time_evidence,source);
    assert.deepEqual(age.source_time_ref,event.origin.source_time_ref);
    assert.equal(age.origin_digest,event.origin_digest);
    assert.deepEqual(age.source_reference_context_ref,source.reference_context_ref);
    assert.equal(age.source_reference_context_ref.digest,observation.source_reference_bundle.bundle_digest);
    assert.equal(age.receiver_reference_context_ref.digest,observation.receiver_reference.bundle.bundle_digest);
    assert.notDeepEqual(age.receiver_reference_context_ref,age.source_reference_context_ref);
    assert.deepEqual(age.receiver_domain,observation.receiver_reference.bundle.anchor.binding.domain);
    assert.equal(age.receiver_domain.authority_service_id,receipt.scope.authority_service_id);
    assert.equal(age.receiver_domain.database_instance_id,receipt.scope.database_instance_id);
    assert.equal(age.first_receive_tick_ns,observation.received_tick_ns);
    assert.ok(Number.isSafeInteger(age.lower_age_ms)&&Number.isSafeInteger(age.upper_age_ms)&&age.lower_age_ms>=0&&age.upper_age_ms>=age.lower_age_ms);
  }else if(scheduledDispatch)assert.ok(['trusted_utc','unproven'].includes(observation.age_basis));
  else assert.equal(observation.age_basis,'unproven');
  assert.equal(observation.disposition.state,'observed_only');
  const acknowledged=publisher.prepare(`SELECT d.body_digest,a.connection_generation FROM service_subscription_delivery d
    JOIN service_subscription_delivery_ack a USING(subscription_id,cursor) WHERE d.subscription_id=? AND d.cursor=?`)
    .get(linked.subscription_id,consumed.cursor);
  assert.equal(acknowledged.body_digest,consumed.body_digest);
  assert.equal(acknowledged.connection_generation,consumed.connection_generation);
  if(postArm){
    const {origin,origin_digest}=postArm.event;
    assert.deepEqual(origin.source_key,sourceKey);
    assert.equal(origin_digest,digest(origin));
    assert.deepEqual(origin.payload.value,{value:29,write_sequence:'3'});
    const inbox=receiver.prepare('SELECT * FROM subscription_reconcile_inbox WHERE apply_id=? AND event_id=?').get(linked.apply_id,origin.event_id);
    assert.deepEqual(JSON.parse(inbox.body_jcs).payload,postArm.event);
    if(replayGeneration){
      assert.equal(inbox.connection_generation,linked.connection_generation);
      assert.equal(inbox.receive_sequence,2);
      const first=JSON.parse(inbox.observation_jcs);
      assert.equal(first.delivery_mode,'live');
      const decisionSet=receiver.prepare('SELECT body_jcs FROM automation_trigger_decision_set WHERE ingest_epoch=? AND receive_sequence=?')
        .get(inbox.ingest_epoch,inbox.receive_sequence);
      assert.equal(JSON.parse(decisionSet.body_jcs).first_observation_digest,digest(first));
      const sent=publisher.prepare(`SELECT connection_generation FROM service_subscription_transmitted
        WHERE subscription_id=? AND cursor=? ORDER BY CAST(connection_generation AS INTEGER)`).all(linked.subscription_id,inbox.cursor);
      assert.deepEqual(sent.map(row=>row.connection_generation),[linked.connection_generation,replayGeneration]);
      const ack=publisher.prepare(`SELECT a.connection_generation,d.body_digest FROM service_subscription_delivery_ack a
        JOIN service_subscription_delivery d USING(subscription_id,cursor) WHERE a.subscription_id=? AND a.cursor=?`).get(linked.subscription_id,inbox.cursor);
      assert.equal(ack.connection_generation,replayGeneration);
      assert.equal(ack.body_digest,inbox.body_digest);
    }
    const observation=JSON.parse(inbox.observation_jcs);
    assert.equal(observation.age_basis,'trusted_utc',JSON.stringify({source_time:!!observation.source_time_evidence,
      source_reference:!!observation.source_reference_bundle,reason_codes:observation.disposition.reason_codes,trigger_reason:postArmDecision.reason}));
    if(replayGeneration){
      assert.equal(postArm.targetReady,null);
      const opened=publisher.prepare("SELECT count(*) AS n FROM device_initial_ready WHERE json_extract(body_jcs,'$.binding.device_id')=?").get(targetDevice);
      assert.equal(opened.n,0);
    }else{
      const readyRow=publisher.prepare('SELECT body_jcs,body_digest FROM device_initial_ready WHERE ready_id=?').get(postArm.targetReady.id);
      const {digest:readyDigest,...ready}=JSON.parse(readyRow.body_jcs);
      assert.equal(readyRow.body_digest,digest(ready));
      assert.deepEqual(postArm.targetReady,{id:ready.id,revision:ready.revision,digest:readyDigest});
      assert.equal(readyDigest,readyRow.body_digest);
      assert.equal(ready.binding.device_id,targetDevice);
      const {capture_domain,capture_start_tick_ns,capture_end_tick_ns}=observation.source_time_evidence;
      assert.equal(ready.binding.clock_domain_id,capture_domain.clock_domain_id);
      assert.equal(ready.binding.descriptor_digest,capture_domain.descriptor_digest);
      if(eventDispatch)assert.ok(BigInt(capture_end_tick_ns)<BigInt(ready.selected_tick_ns));
      else assert.ok(BigInt(ready.selected_tick_ns)<=BigInt(capture_start_tick_ns)&&BigInt(capture_end_tick_ns)<BigInt(ready.expires_tick_ns),
        '提前开闸场景须在目标的就绪期限内采集来源事件');
      const control=publisher.prepare(`SELECT source_id,body_digest,body_jcs FROM control_state_source
        WHERE device_id=? AND clock_domain_id=? AND observed_tick<=? ORDER BY revision DESC LIMIT 1`)
        .get(targetDevice,ready.binding.clock_domain_id,capture_end_tick_ns.padStart(20,'0'));
      const expected=eventDispatch?ready.control_before_ref:ready.control_after_ref;
      assert.equal(control.source_id,expected.id);
      assert.equal(control.body_digest,expected.digest);
      const {mode,holder,gate_state}=JSON.parse(control.body_jcs);
      assert.deepEqual([mode,holder,gate_state],['automatic',null,eventDispatch?'protected':'ready']);
      const ack=publisher.prepare('SELECT body_jcs,body_digest FROM execution_initial_open_ack WHERE opening_id=?').get(ready.opening_ref.id);
      const confirmed=JSON.parse(ack.body_jcs);
      assert.equal(digest(confirmed),ready.confirmation_ref.digest);
      assert.equal(ack.body_digest,ready.confirmation_ref.digest);
      assert.equal(confirmed.gate_state,'open_observed');
    }
    const saved=receiver.prepare('SELECT body_jcs,body_digest FROM automation_trigger_decision WHERE ingest_epoch=? AND receive_sequence=?')
      .all(inbox.ingest_epoch,inbox.receive_sequence);
    assert.equal(saved.length,1);
    const decision=JSON.parse(saved[0].body_jcs);
    assert.equal(saved[0].body_digest,digest(decision));
    assert.equal(decision.arm_generation,'1');
    const {run_id,decision_id,receive_cursor,disposition,reason,execution_id}=decision;
    assert.deepEqual(postArmDecision,{run_id,decision_id,receive_cursor,disposition,reason,execution_id,decision_digest:saved[0].body_digest});
    assert.deepEqual(decision.pause_latches??[],[]);
    if(eventDispatch){
      assert.equal(disposition,'accepted');
      assert.ok(execution_id);
      const {max_age_ms,approval_digest,policy_ref}=decision.evaluation;
      assert.deepEqual({max_age_ms,approval_digest,policy_ref},installedPolicy);
      assert.ok(observation.age_evidence.upper_age_ms<=max_age_ms);
      const terminal=JSON.parse(receiver.prepare('SELECT body_jcs FROM automation_execution_command_terminal WHERE execution_id=? AND step_id=?')
        .get(execution_id,'set-simulator').body_jcs);
      assert.equal(terminal.state.outcome,'succeeded');
      assert.equal(terminal.completion_achieved,'effect_verified');
      const writes=publisher.prepare(`SELECT w.started_tick,r.body_jcs FROM command_final_admission a
        JOIN command_dispatch_write d USING(permit_id)
        JOIN execution_write_attempt w ON w.attempt_id=d.write_attempt_id
        JOIN command_admission_source s ON s.command_id=a.command_id AND s.binding_id=a.binding_id
        JOIN device_initial_ready r ON r.ready_id=s.ready_id
        WHERE a.command_id=? AND r.ready_id=?`).all(terminal.command_ref.object_id,postArm.targetReady.id);
      assert.equal(writes.length,1);
      const ready=JSON.parse(writes[0].body_jcs),started=BigInt(writes[0].started_tick);
      assert.ok(BigInt(ready.selected_tick_ns)<=started&&started<BigInt(ready.expires_tick_ns));
      const settled=publisher.prepare('SELECT body_jcs,body_digest FROM command_settlement WHERE command_id=?').get(terminal.command_ref.object_id);
      const result=JSON.parse(settled.body_jcs);
      assert.equal(digest(result),settled.body_digest);
      assert.equal(result.record_digest,terminal.record_ref.digest);
      assert.equal(result.state_digest,terminal.state_ref.digest);
      assert.equal(result.module_settlement.module_settled,true);
      const effect=publisher.prepare("SELECT origin_jcs FROM device_source_event WHERE json_extract(origin_jcs,'$.payload.value.value')=31").all();
      assert.equal(effect.length,1);
      const actual=JSON.parse(effect[0].origin_jcs);
      assert.equal(actual.source_key.source_stream_id,targetDevice);
      assert.equal(actual.payload.value.write_sequence,'1');
      const commit=receiver.prepare('SELECT notification_jcs FROM automation_execution_commit WHERE execution_id=?').get(execution_id);
      assert.equal(JSON.parse(commit.notification_jcs).event_id,execution_id+'.completed');
    }else{
      assert.equal(disposition,'protected');
      assert.equal(reason,'event_age_policy_unconfigured');
      assert.equal(decision.run_revision_before,decision.run_revision_after);
      assert.equal(execution_id,null);
    }
    assert.equal(receiver.prepare('SELECT count(*) AS n FROM automation_execution').get().n,eventDispatch?1:0);
    assert.equal(publisher.prepare('SELECT count(*) AS n FROM automation_command_adjudication').get().n,eventDispatch?1:0);
  }
  assert.equal(receiver.prepare('SELECT count(*) AS n FROM subscription_reconcile_inbox WHERE event_id IS NOT NULL').get().n,postArm?2:1);
  assert.deepEqual(receiver.prepare('PRAGMA foreign_key_check').all(),[]);
}
