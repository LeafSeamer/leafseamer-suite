import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import canonicalize from 'canonicalize';
import {artifactFixture,zipFixture,digestValue} from './artifact-package.mjs';
import {releaseRepository,initializeReleaseFixture,openReleaseFixture} from './release-authorization.mjs';

// 同一安装服务下的第二个独立模块，来源 Worker 不取得 OBS 资源或凭据。
export async function installObsTarget({root,store,core,controller,load,business,manager,portable,profile,validationPolicy,holdSession}){
 const artifact=artifactFixture(),{manifest,inventory,payload}=artifact;
 Object.assign(manifest,{extension_id:'extension.isolated-obs',extension_version:'1.0.0',
  roles:[{role_id:'device',kind:'device',minimum:1,maximum:1,purpose:'隔离场景切换'}],
  permission_templates:[{request_id:'device.request',kind:'device_scope',purpose:'切换已确认场景',
   scope:{device_role:'device',action_ids:['obs.program_scene.set'],trigger_ids:[]}}],
  capability_template_file_ids:['capability'],api_versions:['leafseamer-device-module/2','leafseamer-device-primitives/1'],ipc_versions:['device-module/3']});
 const read=name=>fs.readFileSync(path.join(controller,'dist',name));
 payload.set('capability',{path:'payload/capability.json',role:'schema'});
 inventory.files.push({file_id:'capability',path:'payload/capability.json',role:'schema',executable:false});
 const config={type:'object',additionalProperties:false,required:['resource_ref','secret_ref'],properties:{resource_ref:{type:'object'},secret_ref:{type:'object'}}};
 for(const [id,bytes] of Object.entries({worker:read('obs-cut-device-module.mjs'),policy:read('obs-cut-module-policy.json'),
  capability:read('obs-cut-module-capability.json'),config:Buffer.from(JSON.stringify(config))})){
  payload.get(id).bytes=bytes;
  Object.assign(inventory.files.find(f=>f.file_id===id),{size_bytes:String(bytes.length),digest:'sha256:'+createHash('sha256').update(bytes).digest('hex')});
 }
 inventory.files.sort((a,b)=>a.file_id<b.file_id?-1:1);
 manifest.inventory_digest=digestValue(inventory);
 const archive=zipFixture(artifact.entries()).bytes,release=releaseRepository(archive,digestValue(manifest)),domain='release.obs';
 initializeReleaseFixture(store,release.repo,domain);
 const opened=await openReleaseFixture(store,release,{domain});
 holdSession(opened.session);
 const proof=await opened.authorize();
 const identity={host_installation_id:store.identity.host_installation_id,client_registration_id:'client.synthetic',import_request_id:'request.obs'};
 const owner=business.identity.service_id,file=path.join(root,'obs.zip');
 store.recordAcceptedImport({identity,target_authority_service_id:owner,source_attachment_id:'attachment.obs',host_trust_epoch:'1',
  package_digest:proof.body.package_digest,package_bytes:proof.body.package_bytes,expected_manifest_digest:proof.body.expected_manifest_digest,
  release_authorization_ref:proof.reference,validation_policy_ref:validationPolicy.reference});
 fs.writeFileSync(file,archive);
 const fd=fs.openSync(file,'r');try{await store.copyImport(identity,fd);}finally{fs.closeSync(fd);}
 await store.validateImport(identity);
 assert.equal((await store.prepareMaterialization(identity,{reader_sids:[],release_authorization_ref:proof.reference})).status,'prepared');
 assert.equal((await store.sealImport(identity,{platform_profile_ref:profile,release_authorization_ref:proof.reference})).state,'sealed');
 const {intake_ref,receipt}=store.sealedArtifact(identity);
 const installations=business.extensionInstallations;
 const slot=installations.createSlot({request_id:'slot.obs',extension_id:manifest.extension_id});
 const result=await installations.stage({request_id:'stage.obs',slot_id:slot.record.slot_id,expected_slot_revision:'1',intake_ref});
 const {device_id}=business.registerDevice({request_id:'device.obs',device_kind:'obs',display_name:'OBS'});
 const {port,password,collection_name,scene_uuids}=portable;
 await business.registerObsResource({request_id:'resource.obs',device_id,port,password,collection_name,scene_uuids});
 const {windowsSecretDirectory}=await load('windows-secret-files.mjs');
 const {initializeWindowsSecretStore,openWindowsSecretStore}=await load('secret-store.mjs');
 const directory=windowsSecretDirectory(core);
 fs.mkdirSync(directory);initializeWindowsSecretStore({owner,directory});
 const secrets=openWindowsSecretStore({owner,directory});
 let configuration;
 try{configuration=await business.sealObsResourceCredential({device_id,password,version:'1'},secrets);}finally{secrets.close();}
 const {installation_ref}=result;
 const {configuration_ref}=await installations.configurations.configure({request_id:'config.obs',installation_ref,expected_revision:'0',bytes:Buffer.from(canonicalize(configuration))});
 const resolved=await installations.roles.resolve({request_id:'resolve.obs',installation_ref,configuration_ref,expected_revision:'0',
  bindings:[{role_id:'device',kind:'device',values:[installations.roles.deviceReference(device_id)],configuration_ref}]});
 const review=await installations.reviews.review({request_id:'review.obs',installation_ref,configuration_ref,
  role_resolution_ref:resolved.resolution_ref,expected_revision:'0',proposed_permissions:resolved.record.permissions});
 const approved=await manager.sessions.approveExtension(manager.token,{request_id:'approve.obs',installation_ref,
  permission_review_ref:review.review_ref,configuration_ref,approved_permission_ids:['device.request']});
 const lease=await store.acquireMaterialization({intake_id:intake_ref.object_id,target_authority_service_id:owner});
 assert.equal(lease.status,'available');
 try{
  const {content}=lease;
  return {device:device_id,content:installations.content(installation_ref),slot_ref:result.slot.slot_ref,approved,
   binding:{intake_ref,platform_profile_ref:profile,host_installation_id:store.identity.host_installation_id,
    host_trust_epoch:receipt.host_trust_epoch,manifest_digest:receipt.manifest_digest,artifact_set_digest:receipt.artifact_set_digest},
   materials:{format:'leafseamer-worker-load/1',root_path:content.root.path,root_identity:content.root.root_identity,
    manifest:content.manifest,inventory:content.inventory}};
 }finally{await lease.close();}
}
