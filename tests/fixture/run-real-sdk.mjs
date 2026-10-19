#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { mkdirSync, existsSync, writeFileSync } from 'node:fs';
import { resolve, dirname, relative, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
let repository=dirname(fileURLToPath(import.meta.url));
while(!existsSync(join(repository,'Sunset.slnx'))){const parent=dirname(repository);if(parent===repository)throw Error('repository-root-not-found');repository=parent;}
const args=process.argv.slice(2);const argument=name=>{const i=args.indexOf(name);return i<0?undefined:args[i+1];};
const stage=resolve(argument('--stage')??process.cwd());
const root=resolve(repository,argument('--root')??'');
const rel=relative(repository,root).replaceAll('\\','/');
if(!/^\.tmp\/(cluster-link-capability-model\/(execution|validation)|delegation-user-questions)\/fixture\/real-sdk$/.test(rel))throw Error('isolated-sdk-root-required');
if(!existsSync(join(stage,'sdk-source-manifest.json')))throw Error('verified-public-stage-required');
const image=argument('--image')??'dsh-local:0.1.7-rc.1';
if(!/^[a-zA-Z0-9_.:/-]+$/.test(image))throw Error('invalid-local-sdk-image');
const name='capability-sdk-'+randomUUID();const run=join(root,name);mkdirSync(run,{recursive:true});
const target='/work/'+rel+'/'+name;let result;
try{
 result=spawnSync('docker',['run','--rm','--name',name,'--network','none','--entrypoint','node','--read-only','--tmpfs','/tmp',
 '--mount',`type=bind,source=${stage},target=/fixture,readonly`,'--mount',`type=bind,source=${run},target=${target}`,image,
 '/fixture/tests/fixture/'+(rel.includes('delegation-user-questions')?'real-sdk-questions.mjs':'real-sdk-resume.mjs'),'--root',target],{timeout:30000,maxBuffer:1024*1024,encoding:'utf8'});
 writeFileSync(join(run,'process.log'),(result.stdout??'')+(result.stderr??''));
 writeFileSync(join(root,'latest-run.json'),JSON.stringify({name,run,image,exit:result.status,error:result.error?.code??null,network:'none',noLiveMounts:true},null,2));
 if(result.status!==0)throw Error('real-sdk-fixture-failed: '+join(run,'process.log'));
 console.log(JSON.stringify({run,exit:result.status,network:'none',report:join(run,rel.includes('delegation-user-questions')?'real-sdk-questions.json':'real-sdk-resume.json')}));
}finally{spawnSync('docker',['rm','-f',name],{timeout:10000,stdio:'ignore'});}
