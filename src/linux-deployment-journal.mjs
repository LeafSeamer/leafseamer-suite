import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {InstallationError,canonical,digest,requireValue as need} from './import-input.mjs';
import {linuxContainerCgroup,linuxReferenceCgroupPaths,openLinuxCgroupRetirement,readLinuxCgroupHost,readLinuxCgroupLeader} from './linux-cgroup-retirement.mjs';

const sql=fs.readFileSync(new URL('./linux-deployment-journal.sql',import.meta.url),'utf8');
const admissionSql=fs.readFileSync(new URL('./linux-deployment-admission.sql',import.meta.url),'utf8');
const referenceSql=fs.readFileSync(new URL('./linux-deployment-reference.sql',import.meta.url),'utf8');
const admissionSchema=sql+'\n'+admissionSql;
const currentSql=admissionSchema+'\n'+referenceSql;
const currentVersion=3;
const applicationId=0x4c53444c;
const schemaDigest='sha256:'+crypto.createHash('sha256').update(sql).digest('hex');
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$(?![\s\S])/;
const hash=/^sha256:[a-f0-9]{64}$(?![\s\S])/;
const roles=['controller','seamer'];
const fields=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).sort().join(',')===keys;
const matches=(value,pattern)=>typeof value==='string'&&pattern.test(value);
const fileIdentity=file=>{
  const stat=fs.lstatSync(file,{bigint:true});
  need(stat.isFile()&&stat.nlink===1n,'linux_deployment_file');
  return stat.dev+':'+stat.ino;
};
function intent(value){
  const reference=value?.reference_digest!==undefined;
  need(fields(value,'compose_digest,controller,driver,generation_id,'+(reference?'reference_digest,':'')+'seamer')&&
    matches(value.compose_digest,hash)&&(!reference||matches(value.reference_digest,hash)),'linux_deployment_intent');
  for(const role of roles){
    const member=value[role];
    need(fields(member,'database_instance_id,service_id')&&Object.values(member).every(id=>matches(id,uuid)),'linux_deployment_intent');
    linuxContainerCgroup({driver:value.driver,generationId:value.generation_id,role});
  }
  need(value.controller.service_id!==value.seamer.service_id&&value.controller.database_instance_id!==value.seamer.database_instance_id,'linux_deployment_intent');
  return JSON.parse(canonical(value));
}
function ledgerIdentity(installation,filename){
  return {format:'leafseamer.linux-deployment-journal/1',host_installation_id:installation.host_installation_id,
    database_instance_id:installation.database_instance_id,installation_epoch:installation.installation_epoch,
    file_identity:fileIdentity(filename),schema_digest:schemaDigest};
}

export function linuxDeploymentJournal({root,installation,available,database,pragma,checkSchema,create,upgrade=false,runtime,onClose}){
  need(process.platform==='linux','linux_deployment_platform');
  const filename=path.join(root,'linux-deployment.db'),marker=path.join(root,'linux-deployment.marker');
  available();
  let db;
  try{
    if(create){
      need(!fs.existsSync(marker)&&!fs.existsSync(filename),'linux_deployment_initialized');
      fs.closeSync(fs.openSync(filename,'wx',0o600));
    }
    const identity=ledgerIdentity(installation,filename),identityText=canonical(identity);
    db=database(filename);
    if(create){
      need(pragma(db,'journal_mode=WAL')==='wal','linux_deployment_journal_mode');
      db.transaction(()=>{
        db.exec(currentSql);
        pragma(db,'application_id='+applicationId);
        pragma(db,'user_version='+currentVersion);
        db.prepare('INSERT INTO linux_deployment_identity VALUES(1,?)').run(identityText);
      }).immediate();
      const fd=fs.openSync(marker,'wx',0o600);
      try{fs.writeFileSync(fd,identityText);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
      const directory=fs.openSync(root,'r');
      try{fs.fsyncSync(directory);}finally{fs.closeSync(directory);}
      db.close();
      return Object.freeze(identity);
    }
    const markerIdentity=fileIdentity(marker);
    need(fs.statSync(marker).size<=4096,'linux_deployment_identity');
    const version=pragma(db,'user_version');
    need(pragma(db,'application_id')===applicationId&&[1,2,currentVersion].includes(version)&&pragma(db,'journal_mode')==='wal'&&
      pragma(db,'quick_check')==='ok','linux_deployment_integrity');
    checkSchema(db,version===1?sql:version===2?admissionSchema:currentSql);
    need(fs.readFileSync(marker).equals(Buffer.from(identityText))&&
      db.prepare('SELECT body FROM linux_deployment_identity WHERE singleton=1').pluck().get()===identityText,'linux_deployment_identity');
    db.exec('BEGIN EXCLUSIVE; COMMIT;');
    if(upgrade){
      if(version<currentVersion)db.transaction(()=>{
        need(pragma(db,'user_version')===version&&fileIdentity(filename)===identity.file_identity&&fileIdentity(marker)===markerIdentity,
          'linux_deployment_file');
        if(version===1)db.exec(admissionSql);
        db.exec(referenceSql);
        pragma(db,'user_version='+currentVersion);
        checkSchema(db,currentSql);
      }).exclusive();
      db.close();
      return Object.freeze({schema_revision:currentVersion,changed:version<currentVersion});
    }
    need(runtime===null||fields(runtime,'endpointClosure,launch')&&
      typeof runtime.launch==='function'&&typeof runtime.endpointClosure==='function','linux_deployment_runtime');
    const {launch,endpointClosure}=runtime??{};

    let closed=false,busy=false,poisoned=false,readers=null;
    function currentFile(){
      available();
      need(!closed&&!poisoned&&db.open,'linux_deployment_unavailable');
      try{need(fileIdentity(filename)===identity.file_identity&&fileIdentity(marker)===markerIdentity,'linux_deployment_file');}
      catch(error){poisoned=true;throw new InstallationError('linux_deployment_file',{cause:error});}
    }
    function operation(run){
      currentFile();need(!busy,'linux_deployment_busy');busy=true;
      try{return run();}finally{busy=false;}
    }
    function transaction(run){
      currentFile();
      try{return db.transaction(run).immediate();}
      catch(error){
        if(error instanceof InstallationError)throw error;
        poisoned=true;
        throw new InstallationError('linux_deployment_storage_unknown',{cause:error});
      }
    }
    function lookup(generationId,expectedRevision){
      currentFile();
      const projection='SELECT generation_id,revision,phase,body,digest FROM linux_deployment_event ';
      const row=expectedRevision!==undefined?db.prepare(projection+'WHERE generation_id=? AND revision=?').raw().get(generationId,expectedRevision):
        generationId===undefined?db.prepare(projection+'ORDER BY serial DESC LIMIT 1').raw().get():
          db.prepare(projection+'WHERE generation_id=? ORDER BY revision DESC LIMIT 1').raw().get(generationId);
      if(!row)return null;
      const [id,revision,phase,body,hashValue]=row,record=JSON.parse(body);
      need(canonical(record)===body&&digest(record)===hashValue&&record.intent.generation_id===id&&
        record.phase===phase&&record.revision===revision,'linux_deployment_integrity');
      return record;
    }
    function append(spec,revision,phase,detail){
      const record={intent:spec,revision,phase,detail};
      need(db.prepare('INSERT INTO linux_deployment_event(generation_id,revision,phase,body,digest) VALUES(?,?,?,?,?)')
        .run(spec.generation_id,revision,phase,canonical(record),digest(record)).changes===1,'linux_deployment_write');
      return record;
    }
    function unbind(){
      if(!readers)return;
      const prior=readers;readers=null;
      try{prior.controller?.close();}finally{prior.seamer?.close();}
    }
    function close(){
      if(closed)return;
      need(!busy,'linux_deployment_busy');closed=true;
      try{unbind();}finally{try{db.close();}finally{onClose();}}
    }
    function bind(spec,host,leaders,expected=null,containment=null){
      const next={};
      try{
        for(const role of roles){
          const previousGroup=containment?.[role]?.format==='leafseamer.compose-core-containment/1'&&
            same(containment[role].leader,leaders[role])?expected[role].group:null;
          next[role]=openLinuxCgroupRetirement({driver:spec.driver,generationId:spec.generation_id,role,host,leader:leaders[role],previousGroup});
          need(expected===null||canonical(expected[role])===canonical(next[role].scope),'linux_deployment_observation_changed');
        }
      }catch(error){
        try{next.controller?.close();}finally{next.seamer?.close();}
        throw new InstallationError('linux_deployment_observation_lost',{cause:error});
      }
      readers=next;
      return Object.fromEntries(roles.map(role=>[role,next[role].scope]));
    }
    const active=(id,phase)=>{
      const prior=lookup();
      need(prior?.intent.generation_id===id&&prior.phase===phase,'linux_deployment_phase');
      return prior;
    };
    function record(table,id,role){
      const row=db.prepare('SELECT body,digest FROM '+table+' WHERE generation_id=? AND role=?').raw().get(id,role);
      if(!row)return null;
      const value=JSON.parse(row[0]);
      need(canonical(value)===row[0]&&digest(value)===row[1],'linux_deployment_integrity');
      return value;
    }
    function insert(table,id,role,value){
      const body=canonical(value);
      need(db.prepare('INSERT INTO '+table+' VALUES(?,?,?,?)').run(id,role,body,digest(value)).changes===1,'linux_deployment_write');
      return JSON.parse(body);
    }
    const coreTable='linux_deployment_admission',launchTable='linux_deployment_reference_launch',referenceTable='linux_deployment_reference_admission';
    const same=(left,right)=>canonical(left)===canonical(right);
    function referenceScope(id,role){
      currentFile();need(version===currentVersion&&matches(id,uuid)&&roles.includes(role),'linux_deployment_reference');
    }

    function referenceRetirement(id,role){
      referenceScope(id,role);
      const retired=lookup(id),evidence=retired?.detail.reference_retirement?.[role];
      if(retired?.phase!=='retired'||!evidence)return null;
      const launch=record(launchTable,id,role),admission=record(referenceTable,id,role);
      need(launch&&admission&&same(launch.intent,admission.intent)&&
        same(evidence.group,launch.group)&&evidence.group_path===launch.group_path&&
        evidence.provider_pid===admission.process_observation.provider_pid&&
        evidence.start_ticks===admission.process_observation.start_ticks,'linux_deployment_reference_binding');
      return {format:'leafseamer-linux-reference-retired/1',core_receipt_id:launch.core_receipt_id,
        launch_intent:launch.intent,admission_receipt:admission.receipt,process_observation:admission.process_observation,
        generation_id:id,evidence,provider_exit:{active_processes:0},core_exit:{active_processes:0},
        endpoint_evidence_digest:retired.detail.endpoint_evidence_digest,retirement_digest:digest(retired)};
    }

    function recoveryRetirement(id,nextId){
      const code='recovery_linux_retirement_unproven';
      need(matches(id,uuid)&&matches(nextId,uuid)&&id!==nextId,code);
      const retired=lookup();
      need(retired?.intent.generation_id===id&&retired.phase==='retired'&&retired.revision===4&&
        matches(retired.detail?.endpoint_evidence_digest,hash)&&!lookup(nextId),code);
      const spec=intent(retired.intent),started=lookup(id,1),running=lookup(id,2),closing=lookup(id,3);
      const {endpoint_evidence_digest,reference_retirement,...closed}=retired.detail;
      need(started?.phase==='launching'&&running?.phase==='running'&&closing?.phase==='closing'&&
        [started,running,closing].every(original=>same(original.intent,spec))&&
        same(closed,closing.detail)&&same(closed,running.detail)&&fields(closed.members,'controller,seamer'),code);
      if(spec.reference_digest)need(version===currentVersion&&fields(reference_retirement,'controller,seamer'),code);
      else need(reference_retirement===undefined,code);
      const members=roles.map(role=>{
        const member=closed.members[role];
        const {groupPath}=linuxContainerCgroup({driver:spec.driver,generationId:id,role});
        need(member?.driver===spec.driver&&member.generation_id===id&&member.role===role&&member.group_path===groupPath&&
          member.leader?.group_path?.startsWith(groupPath+'/')&&member.group&&same(member.host,started.detail.host),code);
        if(spec.reference_digest){
          const admission=record(referenceTable,id,role);
          need(admission?referenceRetirement(id,role)!==null:reference_retirement[role]===null,code);
        }
        return {authority:role,...spec[role],containment_digest:digest(member)};
      });
      return {format:'leafseamer-linux-deployment-retirement/1',generation_id:id,members,endpoint_evidence_digest,
        journal_identity_digest:digest(identity),retirement_digest:digest(retired)};
    }

    const observations={
      schemaRevision:version,
      current:()=>lookup(),
      lookup(id,revision){
        need(matches(id,uuid)&&(revision===undefined||Number.isInteger(revision)&&revision>=1&&revision<=4),'linux_deployment_generation');
        return lookup(id,revision);
      },
      recoveryRetirement,close
    };
    if(runtime===null)return Object.freeze(observations);
    return Object.freeze({
      ...observations,
      admission(id,role){
        currentFile();need(version>=2&&matches(id,uuid)&&roles.includes(role),'linux_deployment_admission');
        return record(coreTable,id,role);
      },
      recordAdmission(id,role,value){return operation(()=>transaction(()=>{
        need(version>=2&&roles.includes(role),'linux_deployment_admission');
        const prior=active(id,'running'),scope=prior.intent[role];
        need(value?.descriptor?.runtime_generation===id&&value.descriptor.authority_service_id===scope.service_id&&
          value.policy?.service_id===scope.service_id&&value.policy?.database_instance_id===scope.database_instance_id&&
          value.receipt?.gate_state==='closed'&&prior.detail.runtime_binding?.core_containment?.[role],
          'linux_deployment_admission');
        need(!record(coreTable,id,role),'linux_deployment_admission_used');
        return insert(coreTable,id,role,value);
      }));},
      referenceLaunch(id,role){referenceScope(id,role);return record(launchTable,id,role);},
      referenceAdmission(id,role){referenceScope(id,role);return record(referenceTable,id,role);},
      referenceRetirement,
      reserveReference(id,role,settings,value){
        referenceScope(id,role);
        return operation(()=>transaction(()=>{
          need(fields(value,'descriptor,group,group_path,image,intent')&&settings?.image&&value.intent&&
            fields(value.group,'device,inode')&&fields(value.image,'device,inode'),'linux_deployment_reference_binding');
          const prior=active(id,'running'),core=record(coreTable,id,role),{intent,descriptor,group_path,group,image}=value;
          const paths=linuxReferenceCgroupPaths({driver:prior.intent.driver,generationId:id,role});
          const assigned=prior.detail.runtime_binding?.reference_groups?.[role];
          need(core&&prior.intent.reference_digest===digest(settings)&&same(core.descriptor,descriptor)&&
            intent.role==='time_provider'&&Array.isArray(intent.device_ids)&&intent.device_ids.length===0&&intent.runtime_generation===id&&
            intent.service_id===core.policy.service_id&&intent.artifact_manifest_ref?.digest===settings.image.sha256&&paths.includes(group_path)&&
            group_path===assigned?.group_path&&same(group,assigned.group),
          'linux_deployment_reference_binding');
          need(!record(launchTable,id,role),'linux_deployment_reference_used');
          return insert(launchTable,id,role,{intent,descriptor,group_path,group,image,core_receipt_id:core.receipt.receipt_id});
        }));
      },
      recordReferenceAdmission(id,role,value){
        referenceScope(id,role);
        return operation(()=>transaction(()=>{
          need(fields(value,'descriptor,intent,policy,process_observation,receipt')&&value.receipt&&value.process_observation,
            'linux_deployment_reference_binding');
          active(id,'running');
          const reserved=record(launchTable,id,role),core=record(coreTable,id,role),{intent,descriptor,receipt,policy,process_observation:observed}=value;
          need(reserved&&same(reserved.intent,intent)&&same(reserved.descriptor,descriptor)&&same(core.policy,policy)&&
            receipt.role==='time_provider'&&receipt.gate_state==='closed'&&receipt.launch_id===intent.launch_id&&
            receipt.launch_intent_digest===digest(intent)&&same(receipt.domain_ref,core.receipt.domain_ref)&&
            same(receipt.containment_ref,intent.containment_ref)&&observed.observation_id===receipt.os_observation_ref&&
            observed.image_device===reserved.image.device&&observed.image_inode===reserved.image.inode,
          'linux_deployment_reference_binding');
          need(!record(referenceTable,id,role),'linux_deployment_reference_used');
          return insert(referenceTable,id,role,value);
        }));
      },
      start(input){return operation(()=>{
        const spec=intent(input),host=readLinuxCgroupHost();
        need(!spec.reference_digest||version===currentVersion,'linux_deployment_reference');
        transaction(()=>{
          const prior=lookup();
          need(!prior||prior.phase==='retired','linux_deployment_previous_open');
          need(!lookup(spec.generation_id),'linux_deployment_generation_used');
          append(spec,1,'launching',{host,predecessor:prior?.intent.generation_id??null});
        });
        try{
          const pids=launch(JSON.parse(canonical(spec)));
          need((fields(pids,'controller,seamer')||fields(pids,'controller,runtime_binding,seamer'))&&
            pids.controller!==pids.seamer,'linux_deployment_runtime');
          const leaders=Object.fromEntries(roles.map(role=>[role,readLinuxCgroupLeader(pids[role])]));
          const members=bind(spec,host,leaders);
          const detail={members,...(Object.hasOwn(pids,'runtime_binding')&&{runtime_binding:JSON.parse(canonical(pids.runtime_binding))})};
          return transaction(()=>append(active(spec.generation_id,'launching').intent,2,'running',detail));
        }catch(error){unbind();throw new InstallationError('linux_deployment_launch_unproven',{cause:error});}
      });},
      closeIntake(id){return operation(()=>transaction(()=>{
        const prior=lookup();
        need(prior?.intent.generation_id===id&&['running','closing'].includes(prior.phase),'linux_deployment_phase');
        return prior.phase==='closing'?prior:append(prior.intent,3,'closing',prior.detail);
      }));},
      observeRetirement(id){return operation(()=>{
        const result=transaction(()=>{
          const prior=active(id,'closing'),{members}=prior.detail;
          if(!readers){
            try{bind(prior.intent,members.controller.host,Object.fromEntries(roles.map(role=>[role,members[role].leader])),members,
              prior.detail.runtime_binding?.core_containment);}
            catch{return append(prior.intent,4,'indeterminate',{...prior.detail,reason:'linux_deployment_observation_lost'});}
          }
          const observe=()=>roles.map(role=>readers[role].observe().result);
          const lost=()=>append(prior.intent,4,'indeterminate',{...prior.detail,reason:'linux_deployment_observation_lost'});
          const before=observe();
          if(before.includes('indeterminate'))return lost();
          if(before.includes('populated'))return prior;
          let closure;
          try{closure=endpointClosure(JSON.parse(canonical(prior)));}
          catch(error){throw new InstallationError('linux_deployment_endpoints_unavailable',{cause:error});}
          if(closure===null)return prior;
          const projected=fields(closure,'digest,reference_retirement');
          const endpointDigest=projected?closure.digest:closure;
          need(matches(endpointDigest,hash)&&(!projected||prior.intent.reference_digest&&fields(closure.reference_retirement,'controller,seamer')),
            'linux_deployment_endpoints');
          const after=observe();
          if(after.includes('indeterminate'))return lost();
          if(after.includes('populated'))return prior;
          return append(prior.intent,4,'retired',{...prior.detail,endpoint_evidence_digest:endpointDigest,
            ...(projected&&{reference_retirement:closure.reference_retirement})});
        });
        if(result.phase!=='closing')unbind();
        return result;
      });}
    });
  }catch(error){
    if(db?.open)db.close();
    if(error instanceof InstallationError)throw error;
    throw new InstallationError(create?'linux_deployment_initialization_incomplete':'linux_deployment_unavailable',{cause:error});
  }
}
