import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync, symlinkSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { buildDshCapabilities, validateDshCatalog, CapabilityPublisher } from '../lib/capabilities.js';
import { resolveWorkspace } from '../lib/task/workspace.js';
import { readDshA2APayload } from '../lib/protocol.js';
const log = { info() {}, warn() {}, error() {}, debug() {} };
const root = resolve('.tmp/capabilities-node-tests'); mkdirSync(root, { recursive: true });
function harness({ reasoning, broken = false, duplicate = false, defaults, modelInfoError = false } = {}) {
  const path = realpathSync(mkdtempSync(join(root, 'workspace-')));
  const workspace = { id:'workspace-fixture',title:'Fixture workspace',path,async attachSession(){} };
  const selection = defaults ?? { provider:'provider-fixture',model:'model-fixture', ...(reasoning?.defaultEffort ? {reasoningEffort:reasoning.defaultEffort}: {}) };
  let remoteDiscovery = 0;
  const services = {
    workspaceRegistry:{list:()=>duplicate?[workspace,{...workspace,id:'other'}]:[workspace],get:id=>id===workspace.id?workspace:undefined},
    agentPresets:{async list(){return [{id:'preset-fixture',name:'Fixture preset'}, ...(broken?[{id:'broken',name:'Broken',broken:'private-secret-prompt-diagnostic'}]:[])];},async resolve(){return {id:'preset-fixture'};}},
    agentDefaultModel:{currentSelection:()=>selection},
    llm:{listProviders:()=>[{id:'provider-fixture',name:'Fixture provider'}],async listModels(){return [{provider:'provider-fixture',id:'model-fixture',name:'Fixture model'}];},async resolveModelInfo(){if(modelInfoError)throw Error('private-secret-runtime-error');return {provider:'provider-fixture',id:'model-fixture',name:'Fixture model',...(reasoning===undefined?{}:{reasoning})};},discoverModels(){remoteDiscovery++;throw Error('forbidden');},remoteDiscoverModels(){remoteDiscovery++;throw Error('forbidden');}},
  };
  return {ctx:{get:name=>services[name]},config:{workspace:path,workspaceRoots:[path]},services,path,get remoteDiscovery(){return remoteDiscovery;}};
}
test('public SDK directory preserves per-model reasoning unknown/empty/enum and redacts broken diagnostics', async()=>{
  for(const reasoning of [undefined,{efforts:[]},{efforts:[{id:'declared',name:'Declared'}],defaultEffort:'declared'}]) {
    const h=harness({reasoning,broken:true}); const list=await buildDshCapabilities(h.ctx,h.config,()=> 'private-auth-token');
    const dsh=list[0];assert.equal(dsh.state,'ready');
    assert.equal(dsh.catalog.workspaces[0].id,'workspace-fixture'); assert.equal(dsh.catalog.presets[1].available,false); assert.equal(dsh.catalog.presets[1].reasonCode,'preset-unavailable');
    if(reasoning===undefined)assert.equal('reasoning' in dsh.catalog.models[0],false);else assert.deepEqual(dsh.catalog.models[0].reasoning.efforts,reasoning.efforts.map(x=>x.id));
    assert.equal(JSON.stringify(list).includes('private-'),false);assert.equal(JSON.stringify(list).includes(h.path),false);assert.equal(h.remoteDiscovery,0);
  }
});
test('missing defaults or unavailable runtime never manufacture a model/effort',async()=>{
  for(const options of [{defaults:{provider:'wrong',model:'model-fixture'}},{defaults:{provider:'provider-fixture',model:'model-fixture',reasoningEffort:'unsupported'}},{modelInfoError:true}]) {
    const h=harness(options);const list=await buildDshCapabilities(h.ctx,h.config,()=>{throw Error('private-auth');});assert.equal(list[0].state,'unavailable');assert.equal(list[1].state,'unconfigured');assert.equal(JSON.stringify(list).includes('private-auth'),false);
  }
  const h=harness();h.services.llm.listModels=async()=>[];
  assert.equal((await buildDshCapabilities(h.ctx,h.config,()=>''))[0].state,'unconfigured');
});
test('workspace id/title/absolute legacy hint resolve uniquely and missing/outside/ambiguous fail', async()=>{
  const h=harness(); for(const hint of ['workspace-fixture','Fixture workspace',h.path,undefined]) assert.equal((await resolveWorkspace(h.ctx,h.config,hint,log)).path,h.path);
  await assert.rejects(resolveWorkspace(h.ctx,h.config,'unknown',log),/workspace-not-found/);
  await assert.rejects(resolveWorkspace(h.ctx,{...h.config,workspaceRoots:[realpathSync(mkdtempSync(join(root,'other-')))]},'workspace-fixture',log),/workspace-outside-allowed-roots/);
  const ambiguous=harness({duplicate:true}); await assert.rejects(resolveWorkspace(ambiguous.ctx,ambiguous.config,'Fixture workspace',log),/workspace-ambiguous/);
  const alias=join(root,'alias-'+Date.now());symlinkSync(h.path,alias);
  assert.equal((await resolveWorkspace(h.ctx,h.config,resolve(alias),log)).path,h.path);
  const aliasRegistry={get:()=>undefined,list:()=>[{id:'alias-workspace',title:'Alias',path:resolve(alias),async attachSession(){}}]};
  assert.equal((await resolveWorkspace({get:()=>aliasRegistry},h.config,h.path,log)).path,h.path);
  const samePathRegistry={get:()=>undefined,list:()=>[...h.services.workspaceRegistry.list(),...aliasRegistry.list()]};
  await assert.rejects(resolveWorkspace({get:()=>samePathRegistry},h.config,h.path,log),/workspace-ambiguous/);
  await assert.rejects(resolveWorkspace({get:()=>undefined},h.config,undefined,log),/workspace-registry-unavailable/);
});
test('required sibling DSH object rejects missing/null/nonobject/embedded/mixed wrapper',()=>{
  const a2a={kind:'message'};
  for(const payload of [{a2a},{a2a,dsh:null},{a2a,dsh:[]},{a2a,dsh:'bad'},{a2a:{...a2a,dsh:{}},dsh:{}},{a2a,chatgpt:{},dsh:{}},{dsh:{}},{a2a,workspace:'old',dsh:{}}])assert.throws(()=>readDshA2APayload(payload));
  assert.deepEqual(readDshA2APayload({a2a,dsh:{}}),{a2a,dsh:{}});
});
test('build failures retain revision one; lost ack reuses immutable snapshot before new explicit refresh',async()=>{
  let failedBuild=true,failedAck=true;const sent=[],ready=[];
  const publisher=new CapabilityPublisher(async()=>{if(failedBuild)throw Error('build');return [];},async(method,value)=>{if(method==='readyNode'){ready.push(value.capabilityRevision);return;}sent.push(structuredClone(value));if(failedAck){failedAck=false;throw Error('lost-ack');}return {acceptedRevision:value.revision};},()=>true);
  await assert.rejects(publisher.refresh('build'),/build/);assert.equal(publisher.revision,0);assert.equal(sent.length,0);failedBuild=false;
  await assert.rejects(publisher.refresh('one'),/lost-ack/);assert.equal(publisher.revision,0);
  await publisher.refresh('two');assert.deepEqual(sent[0],sent[1]);assert.deepEqual(ready,[1,2]);assert.equal(sent[2].refreshRequestId,'two');
});
test('concurrent refresh requests serialize report/ready and expired generations cannot ready',async()=>{
  let release;const block=new Promise(r=>release=r);let builds=0;const sent=[];let active=true;
  const publisher=new CapabilityPublisher(async()=>{builds++;if(builds===1)await block;return [];},async(method,value)=>{sent.push([method,structuredClone(value)]);return {acceptedRevision:value.revision};},()=>active);
  const one=publisher.refresh('a'),two=publisher.refresh('b');await new Promise(r=>setImmediate(r));assert.equal(builds,1);release();await Promise.all([one,two]);assert.deepEqual(sent.map(x=>x[0]),['reportCapabilities','readyNode','reportCapabilities','readyNode']);assert.equal(sent[0][1].refreshRequestId,'a');assert.equal(sent[2][1].refreshRequestId,'b');
  const expired=new CapabilityPublisher(async()=>[],async(method,value)=>{active=false;return {acceptedRevision:value.revision};},()=>active);
  await assert.rejects(expired.refresh(),/connection-expired/);
});
test('catalog bounds/default pair/reference validation does not truncate or guess efforts',()=>{
  const base={source:'runtime',workspaces:[{id:'w',label:'W'}],presets:[{id:'p',label:'P',available:true}],providers:[{id:'provider',label:'Provider'}],models:[{provider:'provider',id:'m',label:'M',reasoning:{efforts:['declared']}}],defaultSelection:{workspace:'w',agentPreset:'p',provider:'provider',model:'m'}};
  validateDshCatalog(base);
  for(const change of [c=>c.workspaces=Array.from({length:257},(_,i)=>({id:'w'+i,label:'W'})),c=>c.models[0].provider='wrong',c=>c.models[0].reasoning.defaultEffort='wrong',c=>c.defaultSelection.reasoningEffort='high',c=>c.models.push(structuredClone(c.models[0]))]){const c=structuredClone(base);change(c);assert.throws(()=>validateDshCatalog(c));}
});

test('dirty burst coalesces while correlated refreshes retain every request',async()=>{
  let release;const block=new Promise(r=>release=r);let calls=0;const requests=[];
  const publisher=new CapabilityPublisher(async()=>{if(++calls===1)await block;return [];},async(method,value)=>{if(method==='reportCapabilities')requests.push(value.refreshRequestId??null);return {acceptedRevision:value.revision};},()=>true);
  const first=publisher.refresh();await new Promise(r=>setImmediate(r));
  const dirty=Array.from({length:20},()=>publisher.refresh());const a=publisher.refresh('a'),b=publisher.refresh('b');
  release();await Promise.all([first,...dirty,a,b]);assert.equal(calls,4);assert.equal(requests.filter(x=>x===null).length,2);assert.equal(requests.filter(x=>x==='a').length,1);assert.equal(requests.filter(x=>x==='b').length,1);
  await publisher.refresh();assert.equal(calls,5);
});
