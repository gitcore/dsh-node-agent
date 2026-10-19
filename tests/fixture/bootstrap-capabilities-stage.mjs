#!/usr/bin/env node
// Only installed, public npm packages are read. No profile, sessions, auth or previous stage is an input.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync, cpSync, lstatSync, realpathSync, existsSync, symlinkSync } from 'node:fs';
import { resolve, dirname, join, relative } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const plugin = resolve(repository, '.dsh/dsh-node-agent');
const args = process.argv.slice(2);
const rootIndex = args.indexOf('--root');
if (rootIndex < 0 || !args[rootIndex + 1]) throw new Error('stage-root-required');
const root = resolve(repository, args[rootIndex + 1]);
if (!/^\.tmp\/cluster-link-capability-model\/(execution|validation)\/plugin-stage$/.test(relative(repository, root).replaceAll('\\', '/'))) throw new Error('isolated-stage-root-required');
if (existsSync(root) && readdirSync(root).length) throw new Error('stage-must-be-empty');
const container = args.includes('--container') ? args[args.indexOf('--container') + 1] : 'dsh-local';
if (!/^[a-zA-Z0-9_.-]+$/.test(container ?? '')) throw new Error('invalid-source-container');
const base = '/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules';
const seeds = ['cordis','dsh-agent','dsh-llm','dsh-session','dsh-session-persistence','dsh-typert-protocol','dsh-agent-preset-registry','dsh-agent-default-model','dsh-workspace','dsh-settings','dsh-agent-loop','dsh-session-persistence-jsonl'].map(x => '@deepseek-ai/' + x);
const sourceScript = String.raw`
const {createRequire}=require('node:module'); const fs=require('node:fs'); const path=require('node:path'); const crypto=require('node:crypto');
const base=process.argv[1]; const queue=JSON.parse(process.argv[2]).map(name=>({name,from:path.join(base,'../package.json')}));
const packages=new Map(); const absentOptional=[];
function find(name,from) {
 const req=createRequire(from); let entry;
 try { entry=req.resolve(name+'/package.json'); } catch { entry=req.resolve(name); }
 let dir=fs.statSync(entry).isDirectory()?entry:path.dirname(entry);
 while(true) { const file=path.join(dir,'package.json'); if(fs.existsSync(file)&&JSON.parse(fs.readFileSync(file,'utf8')).name===name)return fs.realpathSync(dir); const parent=path.dirname(dir);if(parent===dir)throw Error('package-manifest-not-found');dir=parent; }
}
while(queue.length) {
 const {name,from,optional}=queue.shift(); let dir;
 try {dir=find(name,from);}catch(error){if(optional){absentOptional.push(name);continue;}throw error;}
 if(!dir.startsWith(base+'/')||name==='dsh-node-agent'||name==='dsh-novel-panel')throw Error('non-public-source-package');
 if(packages.has(dir))continue;
 const manifest=JSON.parse(fs.readFileSync(path.join(dir,'package.json'),'utf8'));
 if(name.startsWith('@deepseek-ai/dsh-')&&manifest.version!=='0.1.7-rc.1')throw Error('sdk-version-mismatch');
 packages.set(dir,{name:manifest.name,version:manifest.version,path:dir,relative:path.relative(base,dir)});
 for(const dep of Object.keys(manifest.dependencies||{}))queue.push({name:dep,from:path.join(dir,'package.json')});
 for(const dep of Object.keys(manifest.peerDependencies||{}))queue.push({name:dep,from:path.join(dir,'package.json'),optional:manifest.peerDependenciesMeta?.[dep]?.optional===true});
 for(const dep of Object.keys(manifest.optionalDependencies||{}))queue.push({name:dep,from:path.join(dir,'package.json'),optional:true});
}
const sdk=new Map();for(const p of packages.values())if(p.name.startsWith('@deepseek-ai/')){if(sdk.has(p.name)&&sdk.get(p.name)!==p.path)throw Error('duplicate-sdk-physical-instance');sdk.set(p.name,p.path);}
const files=[];function walk(dir){for(const e of fs.readdirSync(dir,{withFileTypes:true})){const full=path.join(dir,e.name);if(e.name==='node_modules')continue;if(e.isSymbolicLink())throw Error('public-package-symlink');if(e.isDirectory())walk(full);else if(e.isFile())files.push({path:path.relative(base,full),sha256:crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')});}}
for(const p of packages.values())walk(p.path);
process.stdout.write(JSON.stringify({source:base,node:process.version,packages:[...packages.values()],files,absentOptional}));
`;
function docker(arguments_, options = {}) {
 const result = spawnSync('docker', arguments_, {maxBuffer: 512 * 1024 * 1024, ...options});
 if (result.status !== 0) throw new Error('installed-sdk-read-failed: ' + (result.stderr?.toString() ?? ''));
 return result.stdout;
}
const manifest = JSON.parse(docker(['exec', container, 'node', '-e', sourceScript, base, JSON.stringify(seeds)]).toString());
mkdirSync(join(root,'node_modules'), {recursive:true});
const paths = manifest.packages.map(p => p.relative);
const archive = docker(['exec', container, 'tar', '-C', base, '-cf', '-', ...paths]);
const extraction = spawnSync('tar', ['-xf', '-', '-C', join(root,'node_modules')], {input:archive, maxBuffer:1024*1024});
if (extraction.status !== 0) throw new Error('sdk-extract-failed');
for (const file of manifest.files) {
 const hash = createHash('sha256').update(readFileSync(join(root,'node_modules',file.path))).digest('hex');
 if (hash !== file.sha256) throw new Error('sdk-source-hash-mismatch');
}
// Existing host tooling is copied separately; it is never a substitute SDK source.
for (const entry of readdirSync(join(plugin,'node_modules'))) {
 if (entry === '@deepseek-ai' || entry === '.package-lock.json') continue;
 const path = join(plugin,'node_modules',entry);
 if (lstatSync(path).isSymbolicLink()) continue;
 cpSync(path,join(root,'node_modules',entry),{recursive:true});
}
// Keep platform-specific build tools resolved from the local tooling dependency tree.
mkdirSync(join(root,'node_modules','.bin'),{recursive:true});
for (const name of ['tsc','tsserver','esbuild']) {
 const source = join(plugin,'node_modules','.bin',name);
 if (existsSync(source) && !existsSync(join(root,'node_modules','.bin',name))) symlinkSync(realpathSync(source),join(root,'node_modules','.bin',name));
}
for (const name of ['src','tests','package.json','tsconfig.json','tsconfig.client.json','build-client.mjs']) cpSync(join(plugin,name),join(root,name),{recursive:true});
const npmBase='/usr/local/lib/node_modules/npm';
const npmManifest=JSON.parse(docker(['exec',container,'cat',npmBase+'/package.json']).toString());
if(npmManifest.name!=='npm')throw new Error('public-npm-source-invalid');
const npmArchive=docker(['exec',container,'tar','-C',npmBase,'-cf','-','.']);
mkdirSync(join(root,'node_modules','npm'),{recursive:true});
const npmExtract=spawnSync('tar',['-xf','-','-C',join(root,'node_modules','npm')],{input:npmArchive,maxBuffer:1024*1024});
if(npmExtract.status!==0)throw new Error('npm-extract-failed');
symlinkSync('../npm/bin/npm-cli.js',join(root,'node_modules','.bin','npm'));
const evidence={...manifest,npm:{source:npmBase,version:npmManifest.version,archiveSha256:createHash('sha256').update(npmArchive).digest('hex')},container,sourceKind:'installed-public-container-packages',stage:root,bootstrapSha256:createHash('sha256').update(readFileSync(fileURLToPath(import.meta.url))).digest('hex'),archiveSha256:createHash('sha256').update(archive).digest('hex'),noProfileOrAuth:true};
writeFileSync(join(root,'sdk-source-manifest.json'),JSON.stringify(evidence,null,2));
console.log(JSON.stringify({stage:root,container,packages:manifest.packages.length,files:manifest.files.length,source:evidence.sourceKind}));
