import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test,type TestContext} from "node:test";
import {createBookmarkController,createSavedController} from "../src/components/chat-messages/bookmark-controller";

const base=Date.UTC(2026,0,1);
const iso=(ms:number)=>new Date(base+ms).toISOString();
const roomId=randomUUID(),id=randomUUID();
const token=(value:string)=>"v1."+value.repeat(50);
const card={id,roomId,roomName:"Room",displayName:"Author",preview:"Study",reply:false,
  createdAt:iso(-10000),savedAt:iso(-1000),revision:token("a")};
const page={ok:true,serverNow:iso(0),expiresAt:null,cursor:token("b"),cleanup:token("c"),
  rooms:[{id:roomId,name:"Room"}],items:[card]};
const expired={ok:false,error:{code:"SAVED_CURSOR_EXPIRED"}};
const turn=()=>new Promise<void>(resolve=>setImmediate(resolve));

function fixture(t:TestContext,offset=0){
  t.mock.timers.enable({apis:["Date","setTimeout"],now:base+offset});
  let elapsed=0;
  const calls:{signal:AbortSignal;body:Record<string,unknown>;resolve:(response:Response)=>void}[]=[];
  const request:typeof fetch=(_,init)=>new Promise(resolve=>{
    calls.push({signal:init!.signal!,body:JSON.parse(String(init!.body)),resolve});
  });
  const controller=createSavedController(randomUUID(),request,()=>elapsed);
  t.after(()=>controller.dispose());
  const tick=(ms=155)=>{elapsed+=ms;t.mock.timers.tick(ms);};
  const reply=async(data:unknown=page,status=200,index=calls.length-1)=>{
    calls[index].resolve(Response.json(data,{status,headers:{"Retry-After":"2"}}));
    await turn();
  };
  const state=controller.getSnapshot;
  const start=async(data:unknown=page)=>{void controller.start();await reply(data);};
  const second=async(filters:{query:string;roomId?:string}={query:""})=>{
    await start();
    if(filters.query||filters.roomId){controller.search(filters);tick();await reply();}
    controller.next();tick();await reply({...page,cursor:token("d")});
    assert.equal(state().pageNumber,2);
  };
  return {controller,tick,calls,state,reply,start,second,request,suspend:(ms:number)=>{elapsed+=ms;}};
}

for(const hours of [-24,0,24])test("R56 server-relative lifetime with browser skew "+hours+"h",async t=>{
  const f=fixture(t,hours*3600000);
  await f.start({...page,expiresAt:iso(3000)});
  f.tick(1100);assert.equal(f.calls.length,1);assert.equal(f.state().items.length,1);
  t.mock.timers.setTime(base+48*3600000);
  f.tick(1900);assert.equal(f.state().items.length,0);
  f.tick();assert.equal(f.calls.length,2);
  await f.reply();f.tick(60000);assert.equal(f.calls.length,2);
});

test("R56 late or unusably short responses are concealed with just one automatic recovery",async t=>{
  const f=fixture(t);void f.controller.start();f.tick(1700);
  await f.reply({...page,expiresAt:iso(1000)});
  assert.equal(f.state().items.length,0);f.tick();assert.equal(f.calls.length,2);
  await f.reply({...page,expiresAt:iso(-1000)});
  assert.equal(f.state().items.length,0);assert(f.state().failed);
  f.tick(60000);assert.equal(f.calls.length,2);
  f.controller.retry();f.tick();await f.reply({...page,expiresAt:iso(5)});
  assert.equal(f.state().items.length,0);
});

test("R56 expired timer cannot revive the same deadline, null expiry needs no timer",async t=>{
  const f=fixture(t);
  await f.start();f.tick(60000);assert.equal(f.calls.length,1);
  f.controller.retry();f.tick();await f.reply({...page,expiresAt:iso(1000)});
  f.tick(1000);f.tick();assert.equal(f.calls.length,3);
  await f.reply({...page,expiresAt:iso(1000)});
  f.tick(30000);assert.equal(f.calls.length,3);assert.equal(f.state().items.length,0);
});

test("R56 malformed timestamps fail closed without a loop",async t=>{
  const f=fixture(t);
  for(const invalid of [{expiresAt:"bad"},{serverNow:null},{serverNow:"2026-02-31T10:00:00.000Z"},{expiresAt:42}]){
    await f.start({...page,...invalid});assert(f.state().failed);assert.equal(f.state().items.length,0);
  }
  f.tick(30000);assert.equal(f.calls.length,4);
});

test("R56 deadline replacement, delayed timers on resume, stale response and stop",async t=>{
  const f=fixture(t);
  await f.start({...page,expiresAt:iso(1000)});
  f.controller.retry();f.tick();await f.reply({...page,expiresAt:iso(3000)});
  f.tick(1000);assert.equal(f.calls.length,2);assert.equal(f.state().items.length,1);
  f.controller.retry();f.tick();f.suspend(5000);f.controller.checkExpiry();
  assert(f.calls[2].signal.aborted);assert.equal(f.state().items.length,0);
  await f.reply();assert.equal(f.state().items.length,0);
  f.tick();await f.reply({...page,expiresAt:iso(6000)});
  f.controller.stop();f.tick(20000);assert.equal(f.calls.length,4);assert.deepEqual(f.state().items,[]);
});

test("R56 rate-limited expiry cannot bypass the read deadline via hints or Retry",async t=>{
  const f=fixture(t);await f.start({...page,expiresAt:iso(1000)});
  f.tick(1000);f.tick();await f.reply({},429);
  t.mock.timers.setTime(base+86400000);
  f.controller.retry();f.controller.changed();f.controller.retire();
  f.tick(1999);assert.equal(f.calls.length,2);assert.deepEqual(f.state().items,[]);
  f.tick(1);assert.equal(f.calls.length,3);await f.reply();f.tick(60000);assert.equal(f.calls.length,3);
});

test("R58 old removal acknowledged changed false leaves the newer save without false success",async t=>{
  const f=fixture(t);await f.start();
  void f.controller.submit({messageId:id,revision:card.revision});
  await f.reply({ok:true,changed:false});
  assert.doesNotMatch(f.state().feedback,/Removed from saved/);
  f.tick();await f.reply({...page,items:[{...card,revision:token("z")}]});
  assert.equal(f.state().items[0].revision,token("z"));assert.match(f.state().feedback,/still saved/i);
  assert.equal(f.calls.length,3);
});

test("R57 typed cursor expiry recovers the first page once",async t=>{
  const f=fixture(t);await f.start();
  f.controller.search({query:"study",roomId});f.tick();await f.reply();
  f.controller.next();f.tick();
  await f.reply(expired,409);f.tick();
  assert.equal(f.calls.length,4);assert.deepEqual(f.calls[3].body,{query:"study",roomId});
  await f.reply();assert.equal(f.state().pageNumber,1);
  assert.match(f.state().feedback,/first page/);
});

for(const filters of [{query:""},{query:"study"},{roomId,query:""},{roomId,query:"study"}]){
  test("R57 expired Previous on page three, preserved "+JSON.stringify(filters),async t=>{
    const f=fixture(t);await f.second(filters);
    f.controller.next();f.tick();await f.reply({...page,cursor:null});
    assert.equal(f.state().pageNumber,3);
    const before=f.calls.length;
    f.controller.previous();f.tick();
    assert.equal(f.calls.at(-1)?.body.cursor,page.cursor);
    await f.reply(expired,409);assert.deepEqual(f.state().items,[]);assert.equal(f.state().pageNumber,1);
    f.tick();assert.deepEqual(f.calls.at(-1)?.body,filters);await f.reply();
    f.controller.previous();f.tick(30000);assert.equal(f.calls.length,before+2);
    assert.equal(f.state().pageNumber,1);assert.match(f.state().feedback,/first page/);
  });
}

for(const source of ["retry","hints","reset","removal","reconnect"]){
  test("R57 expired page three from "+source+" has only one first-page follow-up",async t=>{
    const f=fixture(t);await f.second({query:"study",roomId});
    f.controller.next();f.tick();await f.reply();
    if(source==="removal"){
      void f.controller.submit({messageId:id,revision:card.revision});await f.reply({ok:true,changed:true});
    }
    const before=f.calls.length;
    if(source==="retry")f.controller.retry();
    if(source==="hints")for(let n=0;n<100;n++)f.controller.changed();
    if(source==="reset")f.controller.retire();
    if(source==="reconnect"){f.controller.stop();void f.controller.start();}
    f.tick(610);
    assert.equal(f.calls.at(-1)?.body.cursor,token("d"));
    await f.reply(expired,409);f.tick(610);
    assert.deepEqual(f.calls.at(-1)?.body,{query:"study",roomId});
    await f.reply();assert.equal(f.state().pageNumber,1);
    f.tick(30000);assert.equal(f.calls.length,before+2);
  });
}

test("R57 failed recovery keeps corrected criteria for manual retry, even on another 409",async t=>{
  const f=fixture(t);await f.second({query:"study"});
  const before=f.calls.length;
  f.controller.retry();f.tick();await f.reply(expired,409);f.tick();
  await f.reply(expired,409);f.tick(60000);
  assert(f.state().failed);assert.equal(f.calls.length,before+2);
  f.controller.retry();f.tick();assert.deepEqual(f.calls.at(-1)?.body,{query:"study"});
  await f.reply();assert.equal(f.state().pageNumber,1);assert.equal(f.calls.length,before+3);
});

test("R57 Retry-After applies to the corrected first page",async t=>{
  const f=fixture(t);await f.second();
  f.controller.retry();f.tick();await f.reply(expired,409);f.tick();await f.reply({},429);
  const before=f.calls.length;
  f.controller.retry();f.controller.changed();f.tick(1999);assert.equal(f.calls.length,before);
  f.tick(1);assert.equal(f.calls.length,before+1);assert.deepEqual(f.calls.at(-1)?.body,{query:""});
  await f.reply();assert.equal(f.state().pageNumber,1);assert.match(f.state().feedback,/first page/);
});

test("R57 generic conflict and malformed error never trigger expiry recovery",async t=>{
  const f=fixture(t);await f.second();
  for(const error of [{ok:false,error:{code:"CONFLICT"}},{ok:false,error:{code:"SEARCH_CONTEXT_CURSOR_EXPIRED"}},{ok:true,error:expired.error}]){
    f.controller.retry();f.tick();assert.equal(f.calls.at(-1)?.body.cursor,page.cursor);
    const count=f.calls.length;await f.reply(error,409);f.tick(30000);
    assert.equal(f.calls.length,count);assert(f.state().failed);
  }
});

test("R57 a superseded decode cannot put the earlier page back",async t=>{
  const f=fixture(t);await f.second();
  f.controller.retry();f.tick();
  let release!:(value:unknown)=>void;
  const data=new Promise(resolve=>{release=resolve;});
  f.calls.at(-1)!.resolve({status:200,ok:true,json:()=>data} as Response);await turn();
  f.controller.retire();f.tick();await f.reply(expired,409);f.tick();await f.reply();
  release({...page,items:[{...card,preview:"obsolete"}]});await turn();
  assert.deepEqual(f.state().items,[card]);assert.equal(f.state().pageNumber,1);
});

for(const action of ["stop","retire","401","403","dispose"] as const){
  test("R57 no data restored after recovery interrupted by "+action,async t=>{
    const f=fixture(t);await f.second();
    f.controller.retry();f.tick();await f.reply(expired,409);f.tick();
    if(action==="401"||action==="403")await f.reply({},Number(action));
    else {f.controller[action]();assert(f.calls.at(-1)?.signal.aborted);await f.reply();}
    assert.deepEqual(f.state().items,[]);assert.deepEqual(f.state().rooms,[]);
  });
}

for(const saved of [true,false])for(const changed of [true,false]){
  test("R58 room desired saved="+saved+" changed="+changed,async t=>{
    const f=fixture(t);
    const room=createBookmarkController(roomId,"context",randomUUID(),f.request);
    t.after(()=>room.dispose());room.setWindow([id]);void room.start();
    const batch=(value:boolean)=>({ok:true,items:[{id,revision:card.revision,saved:value}]});
    await f.reply(batch(!saved));void room.submit({messageId:id,saved,revision:card.revision});
    await f.reply({ok:true,changed});
    const success=saved?"Message saved.":"Removed from saved.";
    assert.equal(room.getSnapshot().feedback,changed?success:"");
    f.tick();await f.reply(batch(saved));
    assert.equal(room.getSnapshot().items[0].saved,saved);
    if(changed)assert.equal(room.getSnapshot().feedback,success);
    else assert.match(room.getSnapshot().feedback,/already saved|no longer saved/);
    assert.equal(f.calls.length,3);
  });
}

test("R58 stale room save conflicts, reconciles the newer removal and never replays",async t=>{
  const f=fixture(t),room=createBookmarkController(roomId,"context",randomUUID(),f.request);
  t.after(()=>room.dispose());room.setWindow([id]);void room.start();
  const batch={ok:true,items:[{id,revision:card.revision,saved:false}]};
  await f.reply(batch);void room.submit({messageId:id,saved:true,revision:card.revision});
  await f.reply({ok:false,error:{code:"CONFLICT"}},409);f.tick();
  await f.reply(batch);f.tick(60000);
  assert.equal(f.calls.length,3);assert(!room.getSnapshot().items[0].saved);
  assert.doesNotMatch(room.getSnapshot().feedback,/Message saved/);
});

test("R58 cleanup feedback reveals no hidden association and filtered absence is neutral",async t=>{
  const f=fixture(t);await f.second({query:"study",roomId});
  void f.controller.submit({messageId:id,revision:card.revision});
  await f.reply({ok:true,changed:false});f.tick();await f.reply({...page,items:[]});
  assert.equal(f.state().feedback,"Your saved messages have been refreshed.");
  const outcomes:string[]=[];
  for(const changed of [true,false]){
    void f.controller.submit({revision:page.cleanup});await f.reply({ok:true,changed});
    f.tick();await f.reply();outcomes.push(f.state().feedback);
  }
  assert.equal(outcomes[0],outcomes[1]);
});

for(const status of [429,503]){
  test("R58 changed removal and failed reconciliation "+status+" never replay writes",async t=>{
    const f=fixture(t);await f.start();void f.controller.submit({messageId:id,revision:card.revision});
    await f.reply({ok:true,changed:true});assert.equal(f.state().feedback,"Removed from saved.");
    f.tick();await f.reply({},status);assert(f.state().failed);assert.deepEqual(f.state().items,[]);
    assert.doesNotMatch(f.state().feedback,/Removed from saved/);
    if(status===429){f.tick(1999);assert.equal(f.calls.length,3);f.tick(1);}
    else {f.controller.retry();f.tick();}
    assert.equal(f.calls.length,4);assert.deepEqual(f.calls[3].body,{query:""});
    await f.reply();f.tick(30000);assert.equal(f.calls.length,4);
  });
}

test("R58 hints during reconciliation require one trailing read and no stale success",async t=>{
  const f=fixture(t);await f.start();
  void f.controller.submit({messageId:id,revision:card.revision});
  await f.reply({ok:true,changed:false});f.tick();
  for(let i=0;i<100;i++)f.controller.changed();
  await f.reply({...page,items:[]});assert.equal(f.state().feedback,"");
  f.tick(610);await f.reply({...page,items:[{...card,revision:token("z")}]});
  assert.match(f.state().feedback,/still saved/);f.tick(30000);assert.equal(f.calls.length,4);
});

test("R58 timeout is uncertain, a retired owner cannot accept a delayed mutation",async t=>{
  const f=fixture(t);await f.start();
  void f.controller.submit({messageId:id,revision:card.revision});
  f.tick(10000);assert.match(f.state().feedback,/Could not confirm/);f.tick();
  assert.deepEqual(f.calls[2].body,{query:""});await f.reply();
  void f.controller.submit({messageId:id,revision:card.revision});f.controller.stop();
  await f.reply({ok:true,changed:true});f.tick(60000);
  assert.equal(f.state().feedback,"");assert.equal(f.calls.length,4);
});

test("R56 pause and restart discard old owners, including an aborted decode",async t=>{
  const f=fixture(t);
  await f.start({...page,expiresAt:iso(1000)});
  f.controller.stop();assert.equal(f.state().items.length,0);
  f.suspend(5000);f.tick(5000);assert.equal(f.calls.length,1);
  void f.controller.start();
  let release!:(data:unknown)=>void;
  const data=new Promise(resolve=>{release=resolve;});
  f.calls[1].resolve({ok:true,status:200,json:()=>data} as Response);await turn();
  f.controller.stop();void f.controller.start();
  await f.reply({...page,items:[],rooms:[]});
  release({...page,expiresAt:iso(30000)});await turn();
  f.tick(35000);assert.deepEqual(f.state().items,[]);assert.equal(f.calls.length,3);
});

test("R56 a deadline during an outstanding read fences its response and replaces only once",async t=>{
  const f=fixture(t);
  await f.start({...page,expiresAt:iso(2000)});
  f.controller.changed();f.tick(610);
  assert.equal(f.calls.length,2);
  f.tick(1390);assert(f.calls[1].signal.aborted);
  assert.equal(f.state().items.length,0);
  f.tick();await f.reply({...page,items:[],rooms:[]});await f.reply(page,200,1);
  f.tick(60000);assert.equal(f.calls.length,3);assert.deepEqual(f.state().items,[]);
});

test("R58 two sessions racing to save reconcile the same state with distinct feedback",async t=>{
  const f=fixture(t);
  const sessions=[0,1].map(()=>createBookmarkController(roomId,"context",randomUUID(),f.request));
  t.after(()=>sessions.forEach(session=>session.dispose()));
  const batch=(saved:boolean)=>({ok:true,items:[{id,revision:card.revision,saved}]});
  for(const session of sessions){session.setWindow([id]);void session.start();await f.reply(batch(false));}
  for(const session of sessions)void session.submit({messageId:id,saved:true,revision:card.revision});
  await f.reply({ok:true,changed:false},200,3);
  await f.reply({ok:true,changed:true},200,2);
  f.tick();await f.reply(batch(true),200,4);await f.reply(batch(true),200,5);
  assert.deepEqual(sessions.map(s=>s.getSnapshot().feedback),["Message saved.","This message is already saved."]);
  assert(sessions.every(s=>s.getSnapshot().items[0].saved));
  f.tick(60000);assert.equal(f.calls.length,6);
});
