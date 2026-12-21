import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test,type TestContext} from "node:test";
import {createReactionController} from "../src/components/chat-messages/reaction-controller";

const [a,b,c,d]=Array.from({length:4},()=>randomUUID());
const item=(id:string)=>({id,canAdd:true,revision:"revision-"+id,reactions:[{code:"love",count:1,selected:false}]});
const turn=()=>new Promise<void>(resolve=>setImmediate(resolve));

function setup(t:TestContext){
  t.mock.timers.enable({apis:["Date","setTimeout"],now:10000});
  const calls:{signal:AbortSignal;body:{ids?:string[];messageId?:string};resolve:(r:Response)=>void;reject:(e:Error)=>void}[]=[];
  const controller=createReactionController(randomUUID(),"context",randomUUID(),(_,init)=>new Promise((resolve,reject)=>{
    calls.push({signal:init!.signal!,body:JSON.parse(String(init!.body)),resolve,reject});
  }));
  const answer=async(n:number,...ids:string[])=>{
    calls[n].resolve(Response.json({ok:true,items:ids.map(item)}));await turn();
  };
  const advance=(ms=610)=>t.mock.timers.tick(ms);
  const start=async(...ids:string[])=>{
    controller.setWindow(ids);void controller.start();await answer(0,...ids);
  };
  t.after(()=>controller.dispose());
  return {controller,calls,answer,start,advance,state:controller.getSnapshot};
}

test("R54 a delayed valid refresh for A cannot fail or restore A while B is loading",async t=>{
  const {controller,calls,start,answer,advance,state}=setup(t);
  await start(a);
  controller.changed();advance();
  assert.deepEqual(calls[1].body.ids,[a]);
  controller.setWindow([b]);
  await answer(1,a);
  assert.equal(state().failed,false);
  assert.equal(state().feedback,"");
  assert.deepEqual(state().items,[]);
  advance();assert.equal(calls.length,3);assert.deepEqual(calls[2].body.ids,[b]);
  await answer(2,b);assert.deepEqual(state().items,[item(b)]);
});

test("R54 trimming preserves overlap and coalesces rapid windows including identical assignments",async t=>{
  const {controller,calls,start,answer,advance,state}=setup(t);
  await start(a,b,c);
  controller.changed();advance();
  controller.setWindow([b,c,d]);
  assert(calls[1].signal.aborted);
  assert.deepEqual(state().items,[item(b),item(c)]);
  controller.choose(a,"love");
  controller.setWindow([c,d]);controller.setWindow([c,d]);advance();
  assert.equal(calls.length,3);
  assert.deepEqual(calls[2].body.ids,[c,d]);
  await answer(2,c,d);await answer(1,a,b,c);
  assert.deepEqual(state().items,[item(c),item(d)]);
  controller.setWindow([c,d]);advance();assert.equal(calls.length,3);
  controller.setWindow([]);advance();assert.deepEqual(state().items,[]);
  controller.setWindow([a]);advance();
  assert.equal(calls.length,4);await answer(3,a);
  assert.deepEqual(state().items,[item(a)]);
});

test("R54 A to B to C and back to A fences the earlier A generation",async t=>{
  const {controller,calls,start,answer,advance,state}=setup(t);
  await start(a);controller.changed();advance();
  controller.setWindow([b]);controller.setWindow([c]);advance();
  assert.equal(calls.length,3);assert.deepEqual(calls[2].body.ids,[c]);
  await answer(2,c);assert.deepEqual(state().items,[item(c)]);
  controller.setWindow([a]);advance();
  await answer(3);await answer(1,a);
  assert.deepEqual(state().items,[]);assert(!state().failed);assert.equal(calls.length,4);
});

test("R54 a trimmed 200-message batch uses only its immutable requested IDs",async t=>{
  const {controller,calls,advance,answer,state}=setup(t);
  const ids=Array.from({length:200},()=>randomUUID());
  controller.setWindow(ids);void controller.start();
  ids.shift();ids.push(a);
  controller.setWindow(ids);advance();
  assert.equal(calls.length,2);
  assert.equal(calls[0].body.ids!.length,200);
  assert(!calls[0].body.ids!.includes(a));
  assert.deepEqual(calls[1].body.ids,ids);
  await answer(1,a);await answer(0,calls[0].body.ids![0]);
  assert.deepEqual(state().items,[item(a)]);
});

test("R54 obsolete errors are silent, current errors fail closed and retry fetches the current window",async t=>{
  const {controller,calls,start,answer,advance,state}=setup(t);
  await start(a);controller.changed();advance();
  controller.setWindow([b]);advance();
  calls[1].reject(new Error("retired"));await turn();assert(!state().failed);
  await answer(2,a);assert(state().failed);assert.deepEqual(state().items,[]);
  controller.retry();advance();
  calls[3].reject(new Error("offline"));await turn();assert(state().failed);
  controller.retry();advance();await answer(4,b);
  assert(!state().failed);assert.deepEqual(state().items,[item(b)]);
  assert.equal(calls.length,5);
});

test("R54 room and subscription replacement fence late decoding and disposal cancels work",async t=>{
  const {controller,calls,start,answer,advance,state}=setup(t);
  await start(a);controller.changed();advance();
  let finish!:(data:unknown)=>void;
  const response=Response.json({});
  response.json=()=>new Promise(resolve=>{finish=resolve;});
  calls[1].resolve(response);await turn();
  controller.stop();assert.deepEqual(state().items,[]);
  void controller.start();await answer(2);
  finish({ok:true,items:[item(a)]});await turn();assert.deepEqual(state().items,[]);
  controller.changed();advance();controller.dispose();await answer(3,a);
  controller.setWindow([b]);void controller.start();controller.changed();advance(20000);
  assert.deepEqual(state().items,[]);assert.equal(calls.length,4);
});

for(const result of ["success","network","conflict"])test("R54 navigation during mutation ignores obsolete "+result+" without replay",async t=>{
  const {controller,calls,start,answer,advance,state}=setup(t);
  await start(a);void controller.choose(a,"love");assert(state().busy);
  controller.setWindow([b]);advance();await answer(2,b);
  void controller.choose(b,"love");
  if(result==="network")calls[1].reject(new Error("lost"));
  else calls[1].resolve(Response.json({ok:result==="success",changed:true},{status:result==="success"?200:409}));
  await turn();assert(state().busy);assert(!state().failed);assert.deepEqual(state().items,[item(b)]);
  calls[3].resolve(Response.json({ok:true,changed:true}));await turn();advance();
  await answer(4,b);controller.setWindow([a]);advance();await answer(5,a);
  assert.equal(calls.length,6);assert.deepEqual(calls.filter(x=>x.body.messageId).map(x=>x.body.messageId),[a,b]);
});

test("R53 retirement outranks window continuity and late responses, including during read cooldown",async t=>{
  const {controller,calls,start,answer,advance,state}=setup(t);
  await start(a,b);controller.changed();advance();
  controller.retire();await answer(1,a,b);
  assert.deepEqual(state().items,[]);advance();
  calls[2].resolve(new Response("",{status:429,headers:{"Retry-After":"3"}}));await turn();
  assert(state().readBlocked);
  controller.retire();controller.setWindow([b,c]);
  for(let i=0;i<100;i++)controller.changed();
  void controller.choose(b,"helpful");advance(2999);
  assert.equal(calls.length,3);assert.deepEqual(state().items,[]);assert(state().readBlocked);
  advance(1);assert.equal(calls.length,4);await answer(3,c);advance(10000);
  assert.equal(calls.length,4);assert.deepEqual(state().items,[item(c)]);
});

test("R54 account replacement discards a delayed read without disturbing the next account",async t=>{
  const {controller,answer,state}=setup(t);
  controller.setWindow([a]);void controller.start();controller.dispose();
  const other=createReactionController(randomUUID(),"other-context",randomUUID(),async()=>Response.json({ok:true,items:[item(b)]}));
  t.after(()=>other.dispose());
  other.setWindow([b]);await other.start();
  await answer(0,a);
  assert.deepEqual(state().items,[]);assert.deepEqual(other.getSnapshot().items,[item(b)]);
});

test("R53 a mutation in flight cannot restore protected selections or replay",async t=>{
  const {controller,calls,start,answer,advance,state}=setup(t);
  await start(a);void controller.choose(a,"love");
  controller.retire();assert(calls[1].signal.aborted);
  calls[1].resolve(Response.json({ok:true,changed:true}));await turn();
  assert.deepEqual(state().items,[]);assert(!state().busy);
  advance();await answer(2);advance(30000);assert.equal(calls.length,3);
});
