import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {buildTuf} from './build-tuf.mjs';
import {backupCryptoExecutable, buildBackupCrypto} from './build-backup-crypto.mjs';
import {snapshotExecutable, buildSQLiteSnapshot} from './build-sqlite-snapshot.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const options=process.argv.slice(2);
const linuxMember=options.includes('--linux-member');
const backupCrypto=options.includes('--backup-crypto');
const sqliteSnapshot=options.includes('--sqlite-snapshot');
if(new Set(options).size!==options.length||options.length!==Number(linuxMember)+Number(backupCrypto)+Number(sqliteSnapshot)||
  (linuxMember&&process.platform!=='linux'))throw new Error('suite_build_arguments');
const names = ['installation-store.mjs', 'installation.sql', 'import-input.mjs', 'archive-verifier.mjs', 'trust-metadata.mjs', 'trust-metadata.sql', 'tuf-input.mjs', 'release-transport.mjs', 'release-authorization.mjs', 'local-peer.mjs', 'local-import.mjs', 'validation-policy.mjs', 'linux-ingress.mjs', 'linux-compose.mjs', 'linux-cgroup-retirement.mjs'];
names.push('maintenance-backup.mjs','maintenance-backup.sql','maintenance-backup-archive.mjs','maintenance-backup-publication.sql','backup-domain-verification.mjs');
names.push('maintenance-restore.mjs','maintenance-restore.sql','restore-command-review.mjs');
names.push('maintenance-recovery-plan.mjs','maintenance-recovery-plan.sql','maintenance-recovery-retirement.sql','windows-recovery-retirement.mjs');
names.push('maintenance-recovery-windows-fence.sql');
names.push('maintenance-recovery-preparation.sql','recovery-storage-preparation.mjs');
names.push('maintenance-recovery-site-review.sql','recovery-site-review.mjs');
names.push('maintenance-recovery-activation.sql','recovery-activation.mjs');
names.push('linux-recovery-storage.mjs');
names.push('windows-native-host.mjs','windows-recovery-storage.mjs','windows-controller-installation.mjs');
names.push('linux-compose-recovery.mjs');
const files = await Promise.all(names.map(async name => [name, await fs.readFile(path.join(root, 'src', name))]));
for(const name of ['linux-deployment-journal.mjs','linux-deployment-journal.sql','linux-deployment-admission.sql','linux-deployment-reference.sql','linux-compose-host.mjs','linux-compose-admin.mjs'])files.push([name,await fs.readFile(path.join(root,'src',name))]);
for(const name of ['linux-member-journal.mjs','linux-member-journal.sql','linux-member-bootstrap.mjs','linux-member-retirement.sql','linux-native-host.mjs','linux-worker-control.mjs'])files.push([name,await fs.readFile(path.join(root,'src',name))]);
for(const name of ['linux-compose-channel.mjs','linux-native-artifact.mjs','linux-installation-read.mjs'])files.push([name,await fs.readFile(path.join(root,'src',name))]);
files.push(['content-preparation.mjs',await fs.readFile(path.join(root,'src/content-preparation.mjs'))]);
for(const name of ['prepared-content.mjs','linux-prepared-content.mjs','platform-qualification.mjs','installation-sealing.mjs','installation-sealing.sql','materialization.mjs'])files.push([name,await fs.readFile(path.join(root,'src',name))]);
files.push(...await buildTuf());
if(backupCrypto)files.push(...await buildBackupCrypto());
files.push(['sqlite-snapshot.mjs',await fs.readFile(path.join(root,'src/sqlite-snapshot.mjs'))]);
if(sqliteSnapshot)files.push(...await buildSQLiteSnapshot());
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const memberTools=['linux-member','linux-compose-channel'];
const executablePath=name=>'native/leafseamer_'+name.replaceAll('-','_');
if(linuxMember)for(const tool of memberTools){
  const source=path.join(root,'native',tool+'.c');
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'leafseamer-linux-member-'));
  try{
    const executable=path.join(directory,'leafseamer_linux_member');
    const sourceHash=hash(await fs.readFile(source));
    const result=spawnSync('cc',['-std=gnu17','-O2','-Wall','-Wextra','-Werror','-D_FORTIFY_SOURCE=2',
      '-fstack-protector-strong','-fPIE','-pie','-Wl,-z,relro,-z,now','-o',executable,source],{stdio:'inherit'});
    if(result.error||result.status!==0)throw new Error('linux_member_build',{cause:result.error});
    if(hash(await fs.readFile(source))!==sourceHash)throw new Error('linux_member_source_changed');
    const bytes=await fs.readFile(executable);
    files.push([executablePath(tool),bytes],['native/'+tool+'-manifest.json',Buffer.from(JSON.stringify({
      format:'leafseamer-'+tool+'/1',platform:process.platform,arch:process.arch,
      source_sha256:sourceHash,binary_sha256:hash(bytes)
    },null,2)+'\n')]);
  }finally{
    await fs.rm(directory,{recursive:true,force:true});
  }
}
if(process.platform==='win32'){
  const location=path.join(root,'logs/installation-peer/artifacts'),bytes=await fs.readFile(path.join(location,'leafseamer_installation_peer.node'));
  const manifestBytes=await fs.readFile(path.join(location,'manifest.json')),manifest=JSON.parse(manifestBytes);
  if(manifest.binary_sha256!==hash(bytes)||manifest.source_sha256!==hash(await fs.readFile(path.join(root,'native/installation-peer.cc')))||
    manifest.inputs_sha256!==hash(await fs.readFile(path.join(root,'native-inputs.json')))||manifest.cmake_sha256!==hash(await fs.readFile(path.join(root,'native/CMakeLists.txt'))))throw new Error('peer_native_build_drift');
  for(const name of ['content-root.h','content-preparation.h'])if(manifest.local_headers?.[name]!==hash(await fs.readFile(path.join(root,'native',name))))throw new Error('peer_native_build_drift');
  files.push(['native/leafseamer_installation_peer.node',bytes],['native/installation-peer-manifest.json',manifestBytes]);
}
const sdkRoot = new URL('./', import.meta.resolve('@leafseamer/sdk'));
const sdkLock = JSON.parse(await fs.readFile(path.join(root, 'sdk-runtime.json'), 'utf8'));
const sdkManifestBytes = await fs.readFile(new URL('build-manifest.json', sdkRoot));
if (hash(sdkManifestBytes) !== sdkLock.manifest_sha256) throw new Error('sdk_manifest_drift');
const sdkManifest = JSON.parse(sdkManifestBytes);
if (JSON.stringify(sdkManifest.selection) !== JSON.stringify(sdkLock.selection)) throw new Error('sdk_selection_drift');
for (const [name, expected] of Object.entries(sdkManifest.artifacts)) {
  if (!/^[a-zA-Z0-9/_.-]+$/.test(name) || name.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('sdk_artifact_path');
  const bytes = await fs.readFile(new URL(name, sdkRoot)); if (hash(bytes) !== expected) throw new Error('sdk_artifact_drift');
  files.push(['sdk/' + name, bytes]);
}
const sdkLicense = await fs.readFile(new URL('../LICENSE', sdkRoot));
if (hash(sdkLicense) !== sdkLock.license_sha256) throw new Error('sdk_license_drift');
files.push(['sdk/build-manifest.json', sdkManifestBytes], ['sdk/LICENSE', sdkLicense]);
const output = path.resolve(root, 'dist');
if (path.dirname(output) !== path.resolve(root)) throw new Error('output_path');
await fs.rm(output, {recursive: true, force: true}); await fs.mkdir(output);
for (const [name, bytes] of files) { await fs.mkdir(path.dirname(path.join(output, name)), {recursive: true}); await fs.writeFile(path.join(output, name), bytes); }
if(linuxMember)for(const tool of memberTools)await fs.chmod(path.join(output,executablePath(tool)),0o755);
if(backupCrypto&&process.platform!=='win32')await fs.chmod(path.join(output,backupCryptoExecutable),0o755);
if(sqliteSnapshot&&process.platform!=='win32')await fs.chmod(path.join(output,snapshotExecutable),0o755);
if(process.platform==='linux')await fs.chmod(path.join(output,'linux-compose-admin.mjs'),0o755);
await fs.writeFile(path.join(output, 'build-manifest.json'), JSON.stringify({format: 'leafseamer-suite-build/1',
  artifacts: Object.fromEntries(files.map(([name, bytes]) => [name, crypto.createHash('sha256').update(bytes).digest('hex')]))}, null, 2) + '\n');
console.log(JSON.stringify({artifacts: files.length, runtime_ready: false}));
