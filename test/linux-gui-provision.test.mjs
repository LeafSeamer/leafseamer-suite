import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {prepareComposeGui} from '../dist/linux-ingress.mjs';

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
test('首次站点核验源清单和所有资产，拒绝重绑并隔离每次输出',{skip:process.platform!=='linux'},t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'suite-gui-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const source=path.join(root,'package'),output=path.join(root,'sites');
  fs.mkdirSync(path.join(source,'assets'),{recursive:true});
  fs.mkdirSync(output);
  const selection={contract_id:'leafseamer.api.v1.product9',contract_digest:'sha256:'+hash('contract')};
  const contents={'index.html':'index','SDK-LICENSE.txt':'license','assets/app.js':'javascript','assets/app.css':'style',
    'site.json':JSON.stringify({format:'leafseamer.gui.site/1',site_label:'Controller',service_id:null,database_instance_id:null,selection})};
  const artifacts={};
  for(const [name,content] of Object.entries(contents)){
    fs.writeFileSync(path.join(source,name),content);
    artifacts[name]=hash(content);
  }
  const bytes=JSON.stringify({format:'leafseamer.gui.build/1',sdk_manifest_sha256:hash('sdk'),selection,artifacts});
  fs.writeFileSync(path.join(source,'gui-manifest.json'),bytes);
  const scope=()=>({service_id:randomUUID(),database_instance_id:randomUUID()});
  const plan={format:'leafseamer.linux-compose-protected/1',management:{host:'studio.example',port:443},
    controller:scope(),seamer:scope(),gui:{directory:source,manifest_sha256:'sha256:'+hash(bytes)}};
  assert.throws(()=>prepareComposeGui({...plan,gui:{...plan.gui,manifest_sha256:'sha256:'+hash('other')}},output),{code:'ingress_gui_manifest'});
  fs.writeFileSync(path.join(source,'assets/app.js'),'changed');
  assert.throws(()=>prepareComposeGui(plan,output),{code:'ingress_gui_digest'});
  assert.deepEqual(fs.readdirSync(output),[]);
  fs.writeFileSync(path.join(source,'assets/app.js'),contents['assets/app.js']);
  const mask=process.umask(0o077);
  let first;
  try{first=prepareComposeGui(plan,output,'主控台');}finally{process.umask(mask);}
  const site=JSON.parse(fs.readFileSync(path.join(first.directory,'site.json')));
  assert.equal(site.site_label,'主控台');
  assert.equal(site.seamer.base_url,'https://studio.example/services/'+plan.seamer.service_id);
  assert.equal(fs.statSync(path.join(first.directory,'assets/app.js')).mode&0o777,0o644);
  assert.equal(fs.statSync(path.join(first.directory,'assets')).mode&0o777,0o755);
  assert.throws(()=>prepareComposeGui({...plan,gui:first},output),{code:'ingress_gui_already_configured'});
  const second=prepareComposeGui(plan,output,'主控台');
  assert.notEqual(first.directory,second.directory);
  assert.equal(first.manifest_sha256,second.manifest_sha256);
  assert.equal(fs.readFileSync(path.join(source,'site.json'),'utf8'),contents['site.json']);
});
