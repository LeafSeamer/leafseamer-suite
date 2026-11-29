import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {canonical,digest,requireValue as need} from './import-input.mjs';
import {readDeploymentFile} from './linux-ingress.mjs';
import {renderLinuxCompose} from './linux-compose.mjs';
import {publishLinuxRecoveryStorage,inspectLinuxRecoveryStorage,reopenLinuxRecoveryStorage} from './linux-recovery-storage.mjs';
import {verifyProtectedRecoveryCandidate} from './recovery-site-review.mjs';

const same=(left,right)=>canonical(left)===canonical(right);
const fields=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).sort().join(',')===keys;
const identity=stat=>({device:String(stat.dev),inode:String(stat.ino)});
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$(?![\s\S])/;
const fileDigest=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');

export async function prepareLinuxComposeRecovery({installation,installationDirectory,planFile,recoveryPlan,selectionDigest,authorize,
  restart:restartRequest,pinRuntimeRoot,pinLegacyDirectory}){
  const selection=installation.currentRecoverySelection();
  need(selection?.phase==='activated_protected'&&selection.selection_digest===selectionDigest&&
    typeof authorize==='function'&&process.geteuid()===0,'compose_recovery_selection');
  const {deployment,activation}=selection,record=installation.backupMaintenance().getRecoveryPlan(activation.plan_ref.restore_id);
  need(record?.phase==='activated_protected'&&same(record.activation,selection)&&
    record.retirement.evidence.format==='leafseamer-linux-deployment-retirement/1','compose_recovery_platform');
  const approval=structuredClone(recoveryPlan);
  need(fields(approval,'configuration_refs,deployment_plan_ref,format,generation_id,release_manifest_digest,runtime_root')&&
    approval.format==='leafseamer.linux-compose-recovery/1'&&digest(approval)===deployment.deployment_plan_digest&&
    approval.deployment_plan_ref===deployment.deployment_plan_ref&&approval.generation_id===deployment.generation_id&&
    approval.release_manifest_digest===deployment.release_manifest_digest&&fields(approval.configuration_refs,'controller,seamer')&&
    deployment.services.length===2,'compose_recovery_plan');
  const {runtime_root}=approval,root=pinRuntimeRoot(runtime_root),destination=path.join(runtime_root,deployment.generation_id);
  const bytes=readDeploymentFile(planFile,65536),basePlan=JSON.parse(bytes),configuration_digest=fileDigest(bytes);
  need(fields(basePlan.bootstrap,'controller,seamer')&&basePlan.cgroup?.namespace==='private'&&
    basePlan.cgroup.generation_id===deployment.generation_id&&!basePlan.worker_control&&!basePlan.worker_runtime,'compose_recovery_plan');
  const members=deployment.services.map((service,index)=>{
    const {authority}=service.scope,configuration=basePlan[authority],member=record.preparation.services[index];
    need(service.configuration_ref===approval.configuration_refs[authority]&&configuration_digest===service.configuration_digest&&
      same(service.scope,member.next_scope)&&service.data_ref.attempt_id===record.preparation.attempt_id&&
      service.data_ref.directory_name===member.directory_name&&service.data_ref.bytes===member.bytes&&service.data_ref.sha256===member.sha256&&
      configuration?.data_dir===path.join(destination,member.directory_name)&&configuration.service_id===service.scope.service_id&&
      configuration.database_instance_id===service.scope.database_instance_id&&
      [configuration.uid,configuration.gid].every(id=>Number.isInteger(id)&&id>0&&id<4294967295),'compose_recovery_plan');
    return {member,spec:{role:authority,uid:configuration.uid,gid:configuration.gid,launch_id:service.scope.database_instance_id}};
  });
  need(members[0].spec.role!==members[1].spec.role&&members[0].spec.uid!==members[1].spec.uid,'compose_recovery_plan');
  const secret_bindings_digest=digest(deployment.services.map(({scope,secret_binding_ref,secret_binding_digest,secret_policy_ref})=>
    ({scope,secret_binding_ref,secret_binding_digest,secret_policy_ref})));
  const preparation_distributions_digest=record.preparation_intent.distributions_digest;
  const restart=structuredClone(restartRequest);
  let plan=basePlan,priorRetirement=null,priorBinding=null;
  if(restart){
    need(fields(restart,'previousGenerationId,runtimeGenerationId')||
      fields(restart,'previousGenerationDirectory,previousGenerationId,runtimeGenerationId'),'compose_recovery_restart');
    const {previousGenerationId,runtimeGenerationId}=restart;
    need([previousGenerationId,runtimeGenerationId].every(id=>typeof id==='string'&&uuid.test(id))&&
      runtimeGenerationId!==deployment.generation_id,'compose_recovery_restart');
    plan={...basePlan,cgroup:{...basePlan.cgroup,generation_id:runtimeGenerationId}};
  }else need(restart===null,'compose_recovery_restart');
  const generationId=plan.cgroup.generation_id;
  function verifyRetirement(journal){
    const previous=restart?.previousGenerationId??record.retirement.evidence.generation_id;
    const evidence=journal.recoveryRetirement(previous,generationId);
    if(!restart){
      need(same(evidence,record.retirement.evidence),'compose_recovery_retirement');
      return;
    }
    const retired=journal.lookup(previous),bound=retired.detail.runtime_binding?.recovery;
    need(retired.intent.driver===basePlan.cgroup.driver&&evidence.members.length===members.length&&
      deployment.services.every(({scope})=>evidence.members.some(member=>member.authority===scope.authority&&
        member.service_id===scope.service_id&&member.database_instance_id===scope.database_instance_id)),'compose_recovery_restart');
    if(bound){
      need(bound.selection_digest===selectionDigest&&bound.deployment_generation_id===deployment.generation_id&&
        bound.configuration_digest===configuration_digest,'compose_recovery_restart');
    }else{
      const directory=restart.previousGenerationDirectory;
      need(previous===deployment.generation_id&&typeof directory==='string'&&
        journal.lookup(previous,1)?.detail.predecessor===record.retirement.evidence.generation_id,'compose_recovery_restart');
      pinLegacyDirectory(directory);
      need(retired.intent.compose_digest===fileDigest(renderLinuxCompose(basePlan,directory)['compose.json']),'compose_recovery_restart');
    }
    need(priorRetirement===null||same(priorRetirement,evidence),'compose_recovery_restart');
    priorRetirement=evidence;
    priorBinding=bound??null;
  }
  const journal=installation.openLinuxDeploymentJournal(null);
  try{verifyRetirement(journal);}finally{journal.close();}
  const retirement_digest=priorRetirement===null?null:digest(priorRetirement);
  function assertCurrent(){
    need(installation.currentRecoverySelection()?.selection_digest===selectionDigest&&
      same(root,pinRuntimeRoot(runtime_root))&&bytes.equals(readDeploymentFile(planFile,65536)),'compose_recovery_selection');
    const decision=authorize(structuredClone({selection,configuration_digest,preparation_distributions_digest,secret_bindings_digest,
      ...(restart&&{restart,retirement_digest})}));
    need(decision?.allowed===true&&decision.selection_digest===selectionDigest&&decision.configuration_digest===configuration_digest&&
      decision.release_manifest_digest===deployment.release_manifest_digest&&decision.secret_bindings_digest===secret_bindings_digest&&
      decision.preparation_distributions_digest===preparation_distributions_digest,'compose_recovery_authority');
    if(restart)need(decision.runtime_generation_id===generationId&&decision.retirement_digest===retirement_digest,'compose_recovery_authority');
  }
  assertCurrent();
  const content=path.join(installationDirectory,'content'),preparation=record.preparation;
  let storage;
  if(restart){
    storage=await reopenLinuxRecoveryStorage({destination,selectionDigest,members,legacy:false,assertCurrent});
    need(!priorBinding||priorBinding.storage_digest===storage.storageDigest,'compose_recovery_data');
    storage.pins=new Map(members.map(entry=>[entry.spec.launch_id,inspectLinuxRecoveryStorage(destination,entry,true).stat]));
  }else{
    await verifyProtectedRecoveryCandidate(content,preparation,performance.now()+1800000);
    storage=await publishLinuxRecoveryStorage({destination,source:path.join(content,preparation.attempt_id),members,selectionDigest,assertCurrent});
  }
  const binding={deployment_generation_id:deployment.generation_id,selection_digest:selectionDigest,configuration_digest,
    storage_digest:storage.storageDigest};

  return {plan,binding,assertCurrent,verifyRetirement,assertStorage(){
    need(same(identity(fs.lstatSync(destination,{bigint:true})),storage.layout.root),'compose_recovery_data');
    for(const entry of members){
      const {binding,stat}=inspectLinuxRecoveryStorage(destination,entry,!!restart),{role,launch_id}=entry.spec;
      const expected=storage.layout.services.find(service=>service.role===role),pin=storage.pins.get(launch_id);
      need(same({role,...binding},expected)&&['size','mtimeNs','ctimeNs'].every(key=>stat[key]===pin[key]),'compose_recovery_data');
    }
  },assertMount(role,pid){
    const expected=storage.layout.services.find(service=>service.role===role);
    const mounted=fs.statSync('/proc/'+pid+'/root/var/lib/leafseamer',{bigint:true});
    need(mounted.isDirectory()&&same(identity(mounted),expected.directory),'compose_recovery_mount');
  }};
}
