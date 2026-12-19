import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {canonical,digest,requireValue as need} from './import-input.mjs';
import {captureInstallationPeer,createInstallationChannel} from './local-peer.mjs';
import {serveInstallationClient} from './local-import.mjs';

const hash=bytes=>'sha256:'+crypto.createHash('sha256').update(bytes).digest('hex');
const endpoint=()=>({pipe_suffix:crypto.randomUUID(),channel_id:crypto.randomUUID()});

// 每个启动代际单独生成，注册和审批由安装服务管理员预先完成。
export async function prepareWindowsControllerInstallation({store,service_id,database_instance_id,intake_refs,binding_file}){
  const invalid='windows_controller_installation';
  need(process.platform==='win32'&&path.isAbsolute(binding_file)&&Array.isArray(intake_refs)&&
    intake_refs.length>0&&intake_refs.length<=4&&new Set(intake_refs.map(ref=>ref.object_id)).size===intake_refs.length,invalid);
  const peer=captureInstallationPeer(process.pid).descriptor,clock=store.materializationClock();
  const coordinator={format:'leafseamer-installation-peer/1',...endpoint(),
    host_installation_id:store.identity.host_installation_id,authority_service_id:store.identity.authority_service_id,
    database_instance_id:store.identity.database_instance_id,server_pid:String(peer.pid),server_creation_time:peer.creation_time,
    session_id:String(peer.session_id),user_sid:peer.user_sid,authentication_id:peer.authentication_id,
    observer_domain:{clock_domain_id:clock.clock_domain_id,descriptor_digest:digest(clock)}};
  const reader=endpoint(),entries=[];
  for(const ref of structuredClone(intake_refs)){
    const lease=await store.acquireMaterialization({intake_id:ref.object_id,target_authority_service_id:service_id});
    need(lease.status==='available',invalid);
    try{
      const {intake_ref,receipt,manifest,inventory,root}=lease.content;
      need(canonical(intake_ref)===canonical(ref)&&receipt.target_authority_service_id===service_id,invalid);
      entries.push(structuredClone({content:{format:'leafseamer-intake-content/1',intake_ref,receipt,manifest,inventory},
        root:{path:root.path,root_identity:root.root_identity}}));
    }finally{await lease.close();}
  }
  const bytes=Buffer.from(canonical({format:'leafseamer.windows-controller-installation/1',service_id,
    database_instance_id,coordinator,reader,entries}));
  need(bytes.length<=36*1024*1024,invalid);
  const peer_binary=fs.realpathSync.native(fileURLToPath(new URL('./native/leafseamer_installation_peer.node',import.meta.url)));
  const manifest=JSON.parse(fs.readFileSync(new URL('./native/installation-peer-manifest.json',import.meta.url)));
  const peer_sha256=hash(fs.readFileSync(peer_binary));
  need(peer_sha256==='sha256:'+manifest.binary_sha256,invalid);
  fs.writeFileSync(binding_file,bytes,{flag:'wx',mode:0o600,flush:true});
  const windows_installation=Object.freeze({binding_file:fs.realpathSync.native(binding_file),binding_sha256:hash(bytes),peer_binary,peer_sha256});
  const used=new Set();
  function serve(config,pid,registration_id){
    need(!used.has(config)&&Number.isSafeInteger(pid)&&pid>0&&pid!==process.pid&&typeof registration_id==='string',invalid);
    used.add(config);
    const channel=createInstallationChannel({name:'\\\\.\\pipe\\LeafSeamer.Install.'+config.pipe_suffix,
      peer:captureInstallationPeer(pid),server:true});
    try{return serveInstallationClient({store,registration_id,channel_id:config.channel_id,channel,request_idle_ms:90000});}
    catch(error){channel.close();throw error;}
  }
  return Object.freeze({windows_installation,coordinator:Object.freeze(coordinator),
    serveReader:(corePid,registration)=>serve(reader,corePid,registration),
    serveCoordinator:(supervisorPid,registration)=>serve(coordinator,supervisorPid,registration)});
}
