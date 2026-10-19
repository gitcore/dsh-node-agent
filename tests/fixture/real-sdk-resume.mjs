import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Context } from '@deepseek-ai/cordis';
import AgentRegistry from '@deepseek-ai/dsh-agent';
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import LlmRuntime, { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm';
import Tools from '@deepseek-ai/dsh-tools';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import Projections from '@deepseek-ai/dsh-session-projection';
import JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl';
import { SessionPersistenceNotFoundError, SessionAlreadyOwnedError } from '@deepseek-ai/dsh-session-persistence';
const root=resolve(process.argv[process.argv.indexOf('--root')+1]??'');
if(!root.startsWith('/work/.tmp/cluster-link-capability-model/'))throw Error('isolated-sdk-root-required');
mkdirSync(root,{recursive:true});const cwd=join(root,'workspace');mkdirSync(cwd,{recursive:true});
let modelCalls=0;
class NoModel extends LlmAdapter { providerInfo(provider){return {id:provider,name:'Fixture provider'};} async *stream(){modelCalls++;throw Error('model-call-forbidden');} async listModels(){return [];} async resolveModelInfo(provider,id){return {provider,id,name:'Fixture model'};} }
async function runtime(){
 const ctx=new Context();
 await ctx.plugin(AgentRegistry);await ctx.plugin(SessionStore);await ctx.plugin(LlmRuntime);await ctx.plugin(Tools);await ctx.plugin(SystemPrompt,{});await ctx.plugin(Projections);await ctx.plugin(JsonlPersistence,{root:join(root,'sessions'),compression:'none'});await ctx.plugin(AgentLoop,{agents:[],maxParallelToolCalls:1});
 await ctx.fiber.await();
 for(const name of ['agents','sessions','llm','tools','systemPrompt','sessionProjections','sessionPersistence','agentLoop'])assert.ok(ctx.get(name),'SDK service '+name+' missing');
 ctx.llm.registerAdapter(['fixture-provider'],new NoModel());
 return ctx;
}
const identity=SessionId(randomUUID());let ctx=await runtime();let handle;
try {
 handle=await ctx.agents.create({sessionId:identity,meta:{cwd,agentPreset:'fixture-preset'},agentOptions:{provider:'fixture-provider',model:'fixture-model'}});
 handle.agent.session.append('user/message',createUserMessage({content:[{type:'text',text:'isolated native history'}],source:{kind:'user'}}),{surfaceOp:'append'});
 assert.equal(await ctx.sessions.flush(handle.agent.session),true);
 await assert.rejects(ctx.sessionPersistence.open(identity,'write'),SessionAlreadyOwnedError);
 await handle.dispose();handle=undefined;await ctx.fiber.dispose();
 ctx=await runtime();
 handle=await ctx.agents.resume({resumeSessionId:identity,agentOptions:{provider:'fixture-provider',model:'fixture-model'}});
 assert.equal(handle.agent.session.id,identity);assert.equal(handle.agent.session.header.cwd,cwd);assert.equal(handle.agent.session.header.agentPreset,'fixture-preset');
 const restored=handle.agent.session.snapshotEvents();assert.ok(JSON.stringify(restored).includes('isolated native history'));
 await assert.rejects(ctx.agents.resume({resumeSessionId:SessionId('missing-exact-fixture'),agentOptions:{provider:'fixture-provider',model:'fixture-model'}}),SessionPersistenceNotFoundError);
 assert.equal(modelCalls,0);
 writeFileSync(join(root,'real-sdk-resume.json'),JSON.stringify({sdkVersion:'0.1.7-rc.1',source:'installed-public-packages',nativeSessionId:identity,cwd,historyPreserved:true,busyRejected:true,notFoundExact:true,modelCalls,network:'none',passed:true},null,2));
 console.log('real-sdk-resume passed; modelCalls=0');
} finally {if(handle)await handle.dispose();await ctx.fiber.dispose();}
