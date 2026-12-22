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

for(const latency of [500,2200,7400])test("R55 live appends every 2100 ms with "+latency+" ms batch reads",async t=>{
  const {controller,calls,start,advance,state}=setup(t);
  const ids=[a];
  await start(a);
  let started=0,completed=0,cancelled=0,active=0,peak=0,firstProgress=0;
  const measure=()=>({started,completed,cancelled,peak,displayed:ids.length,loaded:state().items.length});
  const tick=async(ms:number)=>{
    // Step on exact scheduler and response boundaries. Flush promise continuations
    // before advancing the fake clock again, including late responses after abort.
    for(let elapsed=0;elapsed<ms;elapsed+=50){
      advance(50);
      while(started+1<calls.length){
        const call=calls[++started];
        const requested=call.body.ids!;
        assert.deepEqual(requested,ids);
        peak=Math.max(peak,++active);
        call.signal.addEventListener("abort",()=>{cancelled++;active--;},{once:true});
        setTimeout(()=>{
          if(!call.signal.aborted){completed++;active--;}
          call.resolve(Response.json({ok:true,items:requested.map(item)}));
        },latency);
      }
      await turn();
      assert(!state().failed && !state().feedback);
      assert.deepEqual(state().items.map(entry=>entry.id),ids.slice(0,state().items.length));
      if(!firstProgress && state().items.length>1)firstProgress=ids.length;
    }
  };
  for(let i=0;i<25;i++){
    ids.push(randomUUID());
    controller.setWindow(ids);
    await tick(2100);
  }
  const during=measure();
  const progressDuring=firstProgress;
  await tick(2*(latency+600));
  t.diagnostic(JSON.stringify({latency,during,settled:measure(),firstProgress}));
  assert.equal(during.cancelled,0);
  assert.equal(peak,1);
  assert(progressDuring>=2 && progressDuring<=6);
  assert(during.completed>1 && during.started<=25);
  assert.equal(during.displayed,26);
  assert(during.started-during.completed<=1);
  if(latency<=2200)assert(during.loaded>=22);
  assert(started<=during.started+1);
  assert.equal(completed,started);
  assert.equal(state().items.length,26);
  await tick(12000);
  assert.equal(calls.length,started+1);
});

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

test("R54 navigation with trimming preserves overlap and coalesces rapid windows including identical assignments",async t=>{
  const {controller,calls,start,answer,advance,state}=setup(t);
  await start(a,b,c);
  controller.changed();advance();
  controller.setWindow([b,c,d],"historical");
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

test("R54 navigating away from a trimmed 200-message batch uses only its immutable requested IDs",async t=>{
  const {controller,calls,advance,answer,state}=setup(t);
  const ids=Array.from({length:200},()=>randomUUID());
  controller.setWindow(ids);void controller.start();
  ids.shift();ids.push(a);
  controller.setWindow(ids,"historical");advance();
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

test("R55 sliding 200-message batches install only continuously displayed projections",async t=>{
  const {controller,calls,answer,advance,state}=setup(t);
  const ids=Array.from({length:200},()=>randomUUID());
  controller.setWindow(ids);void controller.start();
  for(let n=0;n<8;n++){
    const requested=ids.slice();
    assert.deepEqual(calls[n].body.ids,requested);
    ids.shift();ids.push(randomUUID());
    controller.setWindow(ids);
    assert(!calls[n].signal.aborted);
    await answer(n,...requested);
    assert.deepEqual(state().items.map(entry=>entry.id),ids.slice(0,199));
    assert(!state().failed);
    advance(150);
    assert.equal(calls.length,n+2);
  }
  assert.deepEqual(calls[8].body.ids,ids);
  await answer(8,...ids);advance(30000);
  assert.deepEqual(state().items.map(entry=>entry.id),ids);
  assert.equal(calls.length,9);
});

test("R55 omission withdraws controls and returning IDs need fresh authority",async t=>{
  const {controller,calls,start,answer,advance,state}=setup(t);
  await start(a,b,c);
  controller.changed();advance();
  controller.setWindow([b,c,d]);controller.setWindow([a,b,c,d]);
  await answer(1,a,c);
  assert.deepEqual(state().items,[item(c)]);
  void controller.choose(a,"love");void controller.choose(b,"love");
  advance();
  assert.equal(calls.length,3);assert.deepEqual(calls[2].body.ids,[a,b,c,d]);
  await answer(2,a,c,d);
  assert.deepEqual(state().items,[item(a),item(c),item(d)]);
});

test("R55 ordinary hints and batched arrivals share one fixed deadline and one trailing refresh",async t=>{
  const {controller,calls,start,answer,advance,state}=setup(t);
  await start(a);
  controller.setWindow([a,b]);advance(149);
  controller.setWindow([a,b,c,d]);controller.changed();advance(1);
  assert.equal(calls.length,2);
  const latest=[a,b,c,d];
  for(let n=0;n<100;n++){
    controller.changed();latest.push(randomUUID());controller.setWindow(latest);
  }
  await answer(1,a,b,c,d);
  assert.equal(state().items.length,4);
  advance(599);controller.changed();assert.equal(calls.length,2);advance(1);
  assert.deepEqual(calls[2].body.ids,latest);
  const updated={...item(a),reactions:[{code:"love",count:2,selected:false}]};
  calls[2].resolve(Response.json({ok:true,items:[updated,...latest.slice(1).map(item)]}));
  await turn();advance(30000);
  assert.deepEqual(state().items[0],updated);assert.equal(calls.length,3);
});

test("R55 overlapping navigation including identical IDs fences old generations",async t=>{
  const {controller,calls,start,answer,advance,state}=setup(t);
  await start(a,b);controller.changed();advance();
  controller.setWindow([a,b],"history-1");advance();
  controller.setWindow([a,c],"history-2");advance();
  controller.setWindow([a,b]);advance();
  assert(calls.slice(1,4).every(call=>call.signal.aborted));
  await answer(4,b);await answer(1,a,b);await answer(2,a);
  calls[3].reject(new Error("obsolete"));await turn();
  assert.deepEqual(state().items,[item(b)]);assert(!state().failed);
});

test("R55 response is validated against the original batch even if a foreign ID has since arrived",async t=>{
  const {controller,answer,advance,state}=setup(t);
  controller.setWindow([a]);void controller.start();controller.setWindow([a,b]);
  await answer(0,b);assert(state().failed);assert.deepEqual(state().items,[]);
  advance();await answer(1,a,b);assert(!state().failed);
});

test("R55 live appends preserve mutation ownership and an old read cannot reverse the selection",async t=>{
  const {controller,calls,start,advance,state,answer}=setup(t);
  await start(a);
  controller.changed();advance();
  void controller.choose(a,"love");assert(calls[1].signal.aborted);
  controller.setWindow([a,b]);controller.changed();
  void controller.choose(a,"love");advance();
  assert(state().busy);assert(!calls[2].signal.aborted);assert.equal(calls.length,3);
  calls[2].resolve(Response.json({ok:true,changed:true}));await turn();
  controller.setWindow([a,b,c]);void controller.choose(a,"love");
  assert(state().busy);advance();
  assert.deepEqual(calls[3].body.ids,[a,b,c]);
  const selected={...item(a),reactions:[{code:"love",count:2,selected:true}]};
  calls[3].resolve(Response.json({ok:true,items:[selected,item(b),item(c)]}));
  await turn();await answer(1,a);advance(30000);
  assert.deepEqual(state().items[0],selected);assert(!state().busy);assert.equal(calls.length,4);
});

test("R55 trimming a mutation target retires its acknowledgement without replay",async t=>{
  const {controller,calls,start,advance,state,answer}=setup(t);
  await start(a,b);void controller.choose(a,"love");
  controller.setWindow([b,c]);assert(calls[1].signal.aborted);
  advance();await answer(2,b,c);
  calls[1].resolve(Response.json({ok:true,changed:true}));await turn();advance(30000);
  assert.deepEqual(state().items,[item(b),item(c)]);
  assert(!state().busy && !state().failed);assert.equal(calls.length,3);
});

test("R55 compatible read timeout recovers once and disposal cancels a queued follow-up",async t=>{
  const {controller,calls,answer,advance,state}=setup(t);
  controller.setWindow([a]);void controller.start();
  controller.setWindow([a,b]);advance(10000);
  assert(calls[0].signal.aborted);assert(state().failed);
  advance();controller.setWindow([a,b,c]);await answer(1,b);await answer(0,a);
  assert(!state().failed);assert.deepEqual(state().items,[item(b)]);
  controller.dispose();advance(30000);assert.equal(calls.length,2);
});

test("R55 reconnect during appends fences the previous subscription and its trailing work",async t=>{
  const {controller,calls,answer,advance,state}=setup(t);
  controller.setWindow([]);void controller.start();advance();assert.equal(calls.length,0);
  controller.setWindow([a]);advance();controller.setWindow([a,b]);
  controller.stop();assert(calls[0].signal.aborted);
  void controller.start();controller.setWindow([a,b,c]);
  await answer(1,b);await answer(0,a);
  assert.deepEqual(state().items,[item(b)]);
  advance();assert.deepEqual(calls[2].body.ids,[a,b,c]);
  await answer(2,b,c);advance(30000);assert.equal(calls.length,3);
});

test("R55 read and write deadlines survive extensions independently with no write replay",async t=>{
  const {controller,calls,answer,advance,start,state}=setup(t);
  const limited=async(n:number,seconds:number)=>{
    calls[n].resolve(new Response("",{status:429,headers:{"Retry-After":String(seconds)}}));await turn();
  };
  await start(a);void controller.choose(a,"love");controller.setWindow([a,b]);
  await limited(1,5);advance(150);
  controller.setWindow([a,b,c]);await limited(2,3);
  controller.setWindow([a,b,c,d]);controller.changed();advance(2999);
  assert(state().readBlocked && state().sendBlocked);assert.equal(calls.length,3);
  advance(1);assert.deepEqual(calls[3].body.ids,[a,b,c,d]);
  await answer(3,a,b,c,d);void controller.choose(a,"love");
  assert(!state().readBlocked && state().sendBlocked);advance(1850);
  assert(!state().sendBlocked);advance(30000);assert.equal(calls.length,4);
});
