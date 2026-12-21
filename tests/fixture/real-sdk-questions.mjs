import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Context } from '@deepseek-ai/cordis';
import AgentRegistry from '@deepseek-ai/dsh-agent';
import SessionStore from '@deepseek-ai/dsh-session';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import LlmRuntime, { LlmAdapter } from '@deepseek-ai/dsh-llm';
import Tools from '@deepseek-ai/dsh-tools';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import Projections from '@deepseek-ai/dsh-session-projection';
import JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl';
import UserQuestions from '@deepseek-ai/dsh-user-questions';
import * as AskTool from '@deepseek-ai/dsh-tool-ask-user';
import { TaskIntake } from '../../lib/task/task-intake.js';
import { ContextRegistry } from '../../lib/task/context-registry.js';
import { TaskRegistry } from '../../lib/task/task-registry.js';
import { RuntimeContextStore } from '../../lib/task/runtime-context-store.js';
const root=resolve(process.argv[process.argv.indexOf('--root')+1]??'');
if(!root.startsWith('/work/.tmp/delegation-user-questions/'))throw Error('isolated-sdk-root-required');
mkdirSync(root,{recursive:true});const cwd=join(root,'workspace');mkdirSync(cwd,{recursive:true});
let modelCalls=0;
class NoModel extends LlmAdapter { providerInfo(provider){return {id:provider,name:'Fixture'};} async *stream(){modelCalls++;throw Error('model-call-forbidden');} async listModels(){return [];} async resolveModelInfo(provider,id){return {provider,id,name:'Fixture'};} }
const ctx=new Context();let intake;
const log={info(){},warn(){},error(){},debug(){}};const reports=[];
try {
 for(const plugin of [AgentRegistry,SessionStore,LlmRuntime,Tools,Projections,UserQuestions])await ctx.plugin(plugin);
 await ctx.plugin(SystemPrompt,{});await ctx.plugin(JsonlPersistence,{root:join(root,'sessions'),compression:'none'});await ctx.plugin(AgentLoop,{agents:[],maxParallelToolCalls:1});await ctx.plugin(AskTool);await ctx.fiber.await();
 ctx.llm.registerAdapter(['fixture-provider'],new NoModel());
 const selection={provider:'fixture-provider',model:'fixture-model'};
 const facade=new Proxy(ctx,{get(target,key){if(key==='get')return name=>name==='agentPresets'?{async resolve(id){return {id:id??'fixture-preset'};},async mount(){}}:name==='agentDefaultModel'?{currentSelection:()=>selection}:target.get(name);return Reflect.get(target,key);}});
 const contexts=new ContextRegistry(log);const registry=new TaskRegistry();
 const config={contextBindingsFile:join(root,'contexts.json'),hubUrl:'http://isolated',nodeId:'1',maxConcurrency:4,maxIdleContexts:4};
 const bindings=new RuntimeContextStore(config.contextBindingsFile,{hubUrl:config.hubUrl,nodeId:'1',profile:root});
 intake=new TaskIntake(facade,config,registry,contexts,{async reportPayload(value){reports.push(structuredClone(value));}}, {},log,{submittedTasks:0,completedTasks:0,failedTasks:0},bindings);
 async function live(name){const context=contexts.create('context-'+name);const handle=await intake.loadSessionHandle(context.contextId,cwd);const taskId='task-'+name;const correlation='delegation-'+randomUUID().replaceAll('-','');registry.claimDispatch(correlation,name,origin);intake.questions.reserve(correlation,name);registry.bindDispatch(correlation,taskId,context.contextId);registry.begin(taskId,context.contextId,'payload',correlation);registry.transition(taskId,'working');context.activeTaskId=taskId;intake.questions.start(taskId,context.contextId,correlation);return {context,handle,taskId};}
 const origin=[{type:'dsh',key:'1'}];
 const first=await live('one'),second=await live('two');
 async function until(check){const deadline=Date.now()+3000;while(!check()){if(Date.now()>deadline)throw Error('question-fixture-timeout');await new Promise(r=>setTimeout(r,2));}}
 async function ask(target,signal){return await ctx.tools.get('ask_user_question').execute({questions:[{id:'choice',question:'Choose',options:[{label:'Alpha'},{label:'Beta'}],multi_select:true},{id:'text',question:'Explain'}]},{agent:target.handle.agent,signal});}
 const answers=[];let prior;
 for(let round=0;round<2;round++){
  const abort=new AbortController();let done=false;const pending=ask(first,abort.signal).then(value=>{done=true;return value;});
  await until(()=>reports.filter(r=>r.payload.a2a.taskId===first.taskId&&r.payload.a2a.status.state==='TASK_STATE_INPUT_REQUIRED').length===round+1);
  assert.equal(done,false);const waiting=reports.at(-1).payload.a2a.metadata.sunsetDelegation.interaction;assert.notEqual(waiting.id,prior);prior=waiting.id;
  // A second live root can use the same actual SDK while the first tool Promise is pending.
  const other=ctx.userQuestions.ask({agent:second.handle.agent,signal:new AbortController().signal,questions:[{id:'q',question:'other'}]});
  await until(()=>reports.filter(r=>r.payload.a2a.taskId===second.taskId&&r.payload.a2a.status.state==='TASK_STATE_INPUT_REQUIRED').length===round+1);
  const otherQuestion=reports.at(-1).payload.a2a.metadata.sunsetDelegation.interaction;
  intake.onPayloadDispatched({id:randomUUID(),target:structuredClone(origin),payloadType:'dsh.a2a.message',payload:{dsh:{},a2a:{role:'ROLE_USER',messageId:randomUUID(),taskId:second.taskId,contextId:second.context.contextId,parts:[{data:{answers:{q:{values:[],text:'independent'}}}}],metadata:{sunsetDelegation:{version:1,interactionId:otherQuestion.id,responseId:randomUUID()}}}}});
  assert.deepEqual(await Promise.race([other,new Promise((_,reject)=>setTimeout(()=>reject(Error('other context timeout')),3000))]),{answers:[{id:'q',selected:[],custom:'independent'}]}); assert.equal(done,false);
  const responseId=randomUUID();const envelope={id:'answer-'+round,target:structuredClone(origin),payloadType:'dsh.a2a.message',payload:{dsh:{},a2a:{role:'ROLE_USER',messageId:randomUUID(),taskId:first.taskId,contextId:first.context.contextId,parts:[{data:{answers:{choice:{values:['option-0','option-1']},text:{values:[],text:'free text'}}}}],metadata:{sunsetDelegation:{version:1,interactionId:waiting.id,responseId}}}},timestampUtc:new Date().toISOString()};
  intake.onPayloadDispatched(envelope);const result=await Promise.race([pending,new Promise((_,reject)=>setTimeout(()=>reject(Error("native answer timeout")),3000))]);answers.push(result);
  assert.deepEqual(result,{answers:[{id:'choice',selected:['Alpha','Beta']},{id:'text',selected:[],custom:'free text'}]});
  assert.equal(reports.at(-1).payload.a2a.status.state,'TASK_STATE_INPUT_REQUIRED'); // Promise return is not itself a progress event.
 }
 const abort=new AbortController();const pending=ask(first,abort.signal);await until(()=>intake.pendingQuestions.size===1);abort.abort();await assert.rejects(pending,e=>e.code==='ASK_ABORTED');assert.equal(intake.pendingQuestions.size,0);
 await assert.rejects(ctx.userQuestions.ask({agent:{session:first.handle.agent.session},signal:new AbortController().signal,questions:[{id:'q',question:'wrong'}]}),e=>e.code==='CALLER_NOT_LIVE');
 assert.equal(modelCalls,0);
 writeFileSync(join(root,'real-sdk-questions.json'),JSON.stringify({passed:true,sdk:'0.1.7-rc.1',twoRounds:answers.length,originalToolPromise:true,exactLiveRoot:true,concurrentContextAnswered:true,abortSettled:true,zeroModelCalls:modelCalls,network:'none'},null,2));console.log('real-sdk-questions passed');
} finally {if(intake)await intake.disposeAll();await ctx.fiber.dispose();}
