import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { QuestionJournal,question,answer } from '../lib/task/user-questions.js';
function fixture(){const base=resolve('.tmp/delegation-user-questions/journal-tests');mkdirSync(base,{recursive:true});return join(mkdtempSync(join(base,'case-')),'journal.json');}
function response(q){return {responseId:randomUUID(),interactionId:q.id,input:{answers:{q:{values:[],text:'reply'}}}};}
test('durable dispatch signature forbids restart reexecution and replays stable failed identity',()=>{
 const path=fixture();let journal=new QuestionJournal(path);assert.equal(journal.reserve('dispatch','signature').duplicate,false);journal.start('task','context','dispatch');
 const q=question({questions:[{id:'q',question:'Question?'}]});journal.waiting('task',q);const r=response(q);journal.accept('task',r);
 journal=new QuestionJournal(path);const replay=journal.reserve('dispatch','signature');assert.equal(replay.duplicate,true);assert.equal(replay.event.taskId,'task');assert.equal(replay.event.contextId,'context');assert.equal(replay.event.status.state,'TASK_STATE_FAILED');assert.equal(replay.event.metadata.sunsetDelegation.responseId,r.responseId);
 assert.equal(journal.accept('task',r),false);assert.throws(()=>journal.reserve('dispatch','changed'));
 const same=new QuestionJournal(path).reserve('dispatch','signature');assert.deepEqual(same,replay);
});
test('two rounds retain accepted answers and duplicate-response identities',()=>{
 const path=fixture(),journal=new QuestionJournal(path);journal.reserve('dispatch','signature');journal.start('task','context','dispatch');
 let old;for(let i=0;i<2;i++){const q=question({questions:[{id:'q',question:'Question?'}]});journal.waiting('task',q);const r=response(q);journal.accept('task',r);old??=r;}
 assert.equal(journal.accept('task',old),false);assert.throws(()=>journal.accept('task',{...old,input:{answers:{q:{values:[],text:'changed'}}}}));
});
test('invalid nested journal and duplicate JSON never rewrite source evidence',()=>{
 for(const mutate of [s=>s.replace('"sequence":0','"sequence":-1'),s=>s.replace('"taskId":"task"','"taskId":"wrong"'),s=>s.replace('"version":3','"version":3,"version":3'),s=>s.replace('"responses":{}','"responses":{"bad":{}}')]){
  const path=fixture(),journal=new QuestionJournal(path);journal.reserve('dispatch','signature');journal.start('task','context','dispatch');const corrupted=mutate(readFileSync(path,'utf8'));writeFileSync(path,corrupted);assert.throws(()=>new QuestionJournal(path));assert.equal(readFileSync(path,'utf8'),corrupted);
 }
});
test('question boundaries reject intent, duplicate labels, multi-answer on single choice',()=>{
 assert.throws(()=>question({questions:[{id:'q',question:'approval',intent:{kind:'approval'}}]}));
 assert.throws(()=>question({questions:[{id:'q',question:'q',options:[{label:'same'},{label:'same'}]}]}));
 const q=question({questions:[{id:'q',question:'q',options:[{label:'one'},{label:'two'}]}]});assert.throws(()=>answer(q,{...response(q),input:{answers:{q:{values:['option-0','option-1']}}}}));
});

test('rejection-only admission has durable metadata and corrupt last event cannot overwrite journal',()=>{
 const path=fixture(),journal=new QuestionJournal(path);journal.reserve('dispatch','signature');
 const event=journal.rejection('task','context','dispatch',(taskId,contextId)=>({taskId,contextId,status:{state:'TASK_STATE_FAILED'}}));
 assert.equal(event.metadata.sunsetDelegation.eventSequence,1);assert.deepEqual(new QuestionJournal(path).reserve('dispatch','signature').event,event);
 const original=readFileSync(path,'utf8');for(const mutate of [s=>s.replace('TASK_STATE_FAILED','WRONG'),s=>s.replace('"eventSequence":1','"eventSequence":2'),s=>s.replace('"version":1','"version":99')]) {const bad=mutate(original);writeFileSync(path,bad);assert.throws(()=>new QuestionJournal(path));assert.equal(readFileSync(path,'utf8'),bad);}
});

function historyFixture(path,task='task',terminal=true) {
 const journal=new QuestionJournal(path);journal.reserve('dispatch-'+task,'signature-'+task);journal.start(task,'context-'+task,'dispatch-'+task);
 const first=question({questions:[
  {id:'route',question:'Choose route',options:[{label:'North'},{label:'South'}]},
  {id:'tools',question:'Choose tools',multiSelect:true,options:[{label:'Map'},{label:'Compass'},{label:'Rope'}]}
 ]});
 journal.waiting(task,first);
 const a={responseId:randomUUID(),interactionId:first.id,input:{answers:{route:{values:['option-1']},tools:{values:['option-0','option-1'],text:'spare'}}}};
 journal.accept(task,a);
 const second=question({questions:[{id:'delivery',question:'Choose delivery',options:[{label:'Tomorrow'}]}]});journal.waiting(task,second);
 const b={responseId:randomUUID(),interactionId:second.id,input:{answers:{delivery:{values:[],text:'next week'}}}};journal.accept(task,b);
 journal.event(task,{taskId:task,contextId:'context-'+task,status:{state:terminal?'TASK_STATE_COMPLETED':'TASK_STATE_WORKING'}},false,terminal);
 return {journal,first,second,a,b};
}
const historyDamage=[
 ['null old answers',e=>e.responses[e.interactions[0].responseId].input.answers=null],
 ['array old answers',e=>e.responses[e.interactions[0].responseId].input.answers=[]],
 ['missing question',e=>delete e.responses[e.interactions[0].responseId].input.answers.tools],
 ['unknown question',e=>e.responses[e.interactions[0].responseId].input.answers.extra={values:[],text:'x'}],
 ['answers from current round',e=>e.responses[e.interactions[0].responseId].input.answers=structuredClone(e.response.input.answers)],
 ['unknown input field',e=>e.responses[e.interactions[0].responseId].input.extra=true],
 ['unknown response field',e=>e.responses[e.interactions[0].responseId].extra=true],
 ['unknown answer field',e=>e.responses[e.interactions[0].responseId].input.answers.route.extra=true],
 ['option from another question',e=>e.responses[e.interactions[0].responseId].input.answers.route.values=['option-2']],
 ['unknown option',e=>e.responses[e.interactions[0].responseId].input.answers.route.values=['option-9']],
 ['option wrong type',e=>e.responses[e.interactions[0].responseId].input.answers.route.values=[1]],
 ['duplicate option',e=>e.responses[e.interactions[0].responseId].input.answers.tools.values=['option-0','option-0']],
 ['single choice multiple options',e=>e.responses[e.interactions[0].responseId].input.answers.route.values=['option-0','option-1']],
 ['single choice option and text',e=>e.responses[e.interactions[0].responseId].input.answers.route.text='also'],
 ['empty answer',e=>e.responses[e.interactions[0].responseId].input.answers.route.values=[]],
 ['blank text',e=>e.responses[e.interactions[0].responseId].input.answers.tools.text='   '],
 ['oversized text',e=>e.responses[e.interactions[0].responseId].input.answers.tools.text='x'.repeat(10001)],
 ['wrong interaction',e=>e.responses[e.interactions[0].responseId].interactionId=e.interaction.id],
 ['response key mismatch',e=>e.responses[e.interactions[0].responseId].responseId=randomUUID()],
 ['second answer for old interaction',e=>{const r=structuredClone(e.responses[e.interactions[0].responseId]);r.responseId=randomUUID();e.responses[r.responseId]=r;}],
 ['conflicting answer for old interaction',e=>{const r=structuredClone(e.responses[e.interactions[0].responseId]);r.responseId=randomUUID();r.input.answers.route.values=['option-0'];e.responses[r.responseId]=r;}],
 ['missing history',e=>delete e.interactions],
 ['missing historical question',e=>e.interactions.shift()],
 ['duplicate historical interaction',e=>e.interactions.splice(1,0,structuredClone(e.interactions[0]))],
 ['unanswered historical interaction',e=>e.interactions[0].responseId=null],
 ['wrong historical kind',e=>e.interactions[0].kind='unknown'],
 ['wrong historical version',e=>e.interactions[0].version=2],
 ['unknown question field',e=>e.interactions[0].payload.questions[0].extra=true],
 ['wrong historical option mapping',e=>e.interactions[0].payload.questions[0].options[0].id='foreign'],
 ['duplicate question identity',e=>e.interactions[0].payload.questions[1].questionId='route'],
 ['invalid historical single-select',e=>e.interactions[0].payload.questions[1].multiSelect=false],
 ['last event wrong interaction',e=>e.lastEvent.metadata.sunsetDelegation.interactionId=randomUUID()],
 ['last event old response on current interaction',e=>e.lastEvent.metadata.sunsetDelegation.responseId=e.interactions[0].responseId],
 ['last event wrong context',e=>e.lastEvent.contextId='foreign'],
 ['correlation mismatch',e=>e.correlationId='foreign'],
];
for(const terminal of [true,false])for(const [name,damage] of historyDamage) {
 test(`history reader rejects ${name} in ${terminal?'terminal':'running'} task without any write`,()=>{
  const path=fixture();historyFixture(path,'task',terminal);const state=JSON.parse(readFileSync(path,'utf8'));damage(state.entries.task);
  const bytes=JSON.stringify(state);writeFileSync(path,bytes);assert.throws(()=>new QuestionJournal(path),undefined,name);assert.equal(readFileSync(path,'utf8'),bytes);assert.equal(createHash('sha256').update(readFileSync(path)).digest('hex'),createHash('sha256').update(bytes).digest('hex'));
 });
}
test('all entries and dispatches validate before recovering the first unfinished task',()=>{
 const path=fixture();historyFixture(path,'first',false);historyFixture(path,'second',true);
 // Opening between fixture writes legitimately recovered first; reopen its status
 // as running to reproduce recovery-before-validation of a later invalid entry.
 const original=JSON.parse(readFileSync(path,'utf8'));original.entries.first.terminal=false;original.entries.first.lastEvent.status.state='TASK_STATE_WORKING';
 for(const corrupt of [s=>s.entries.second.responses[s.entries.second.interactions[0].responseId].input.answers=null,s=>s.dispatches['dispatch-second'].taskId='missing']) {
  const state=structuredClone(original);corrupt(state);const bytes=JSON.stringify(state);writeFileSync(path,bytes);assert.throws(()=>new QuestionJournal(path));assert.equal(readFileSync(path,'utf8'),bytes);assert.equal(createHash('sha256').update(readFileSync(path)).digest('hex'),createHash('sha256').update(bytes).digest('hex'));
 }
});
test('normal different question rounds survive restart and replay each accepted answer once',()=>{
 const path=fixture();const {a,b}=historyFixture(path,'task',false);const journal=new QuestionJournal(path);
 assert.equal(journal.get('task').interactions.length,2);assert.equal(journal.get('task').lastEvent.status.state,'TASK_STATE_FAILED');
 assert.equal(journal.accept('task',a),false);assert.equal(journal.accept('task',b),false);const bytes=readFileSync(path,'utf8');
 assert.deepEqual(new QuestionJournal(path).reserve('dispatch-task','signature-task'),journal.reserve('dispatch-task','signature-task'));assert.equal(readFileSync(path,'utf8'),bytes);assert.equal(createHash('sha256').update(readFileSync(path)).digest('hex'),createHash('sha256').update(bytes).digest('hex'));
});
test('accepted answer and next question pre-publication crash windows retain valid history',()=>{
 for(const next of [false,true]) {
  const path=fixture(),journal=new QuestionJournal(path);journal.reserve('dispatch','signature');journal.start('task','context','dispatch');
  const q=question({questions:[{id:'q',question:'First'}]});journal.waiting('task',q);
  journal.event('task',{taskId:'task',contextId:'context',status:{state:'TASK_STATE_INPUT_REQUIRED'}},true,false);journal.accept('task',response(q));
  if(next)journal.waiting('task',question({questions:[{id:'next',question:'Next'}]}));
  assert.equal(new QuestionJournal(path).get('task').lastEvent.status.state,'TASK_STATE_FAILED');
 }
});
test('old schema lacking history is explicitly unsupported and never upgraded on open',()=>{
 const path=fixture();historyFixture(path);const state=JSON.parse(readFileSync(path,'utf8'));state.version=2;delete state.entries.task.interactions;
 const bytes=JSON.stringify(state);writeFileSync(path,bytes);assert.throws(()=>new QuestionJournal(path),/unsupported-question-journal-version/);assert.equal(readFileSync(path,'utf8'),bytes);assert.equal(createHash('sha256').update(readFileSync(path)).digest('hex'),createHash('sha256').update(bytes).digest('hex'));
});
test('interaction and response identities are unique within a task, not globally across tasks',()=>{
 const path=fixture(),journal=new QuestionJournal(path);const q=question({questions:[{id:'q',question:'shared question id across tasks'}]});const r=response(q);
 for(const task of ['one','two']) {
  journal.reserve('dispatch-'+task,'signature-'+task);journal.start(task,'context-'+task,'dispatch-'+task);journal.waiting(task,q);journal.accept(task,r);
  journal.event(task,{taskId:task,contextId:'context-'+task,status:{state:'TASK_STATE_COMPLETED'}},false,true);
 }
 const reopened=new QuestionJournal(path);for(const task of ['one','two'])assert.equal(reopened.accept(task,r),false);
});
