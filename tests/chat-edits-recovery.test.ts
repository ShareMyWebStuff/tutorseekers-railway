import {test} from "node:test";
import assert from "node:assert/strict";
import {createEditProjection,currentEditProjection,editDeadline,editPresentation,watchEditDeadline} from "../src/components/chat-messages/edit-projection";
import {RoomChatRequestError} from "../src/components/chat-messages/controller";
import type {RoomChatMessage,RoomChatRoom} from "../src/lib/chat-rooms/message-types";
import {createRoomSearchController} from "../src/components/chat-messages/search-controller";
import {createRoomSearchTransport} from "../src/components/chat-messages/search-transport";

const base=Date.UTC(2026,0,1);
const iso=(ms:number)=>new Date(base+ms).toISOString();
const own=(extra:Partial<RoomChatMessage>={}):RoomChatMessage=>({
  id:"00000000-0000-4000-8000-000000000001",displayName:"Participant",isOwnMessage:true,
  body:"Study",editToken:"a".repeat(43),createdAt:iso(0),editServerNow:iso(50000),editUntil:iso(60000),...extra,
});

for(const offset of [-86400000,0,86400000])test("menu, editor and reopen with device offset "+offset,t=>{
  t.mock.timers.enable({apis:["setTimeout","Date"],now:base+offset});
  let elapsed=0,expired=0;
  const now=()=>elapsed,edits=createEditProjection(now),stamp=edits.begin(),message=own();
  elapsed=500;stamp(message);
  const deadline=editDeadline(message);
  assert.equal(deadline,9999);
  const close=watchEditDeadline(deadline,()=>expired++,now);
  t.mock.timers.setTime(base+86400000*2);
  elapsed=1000;t.mock.timers.tick(500);close();
  assert.equal(expired,0);assert.equal(editDeadline({...message}),deadline);
  // Reopening uses the response's deadline. A device clock correction
  // does not extend the lifetime, even after a newer revision arrives.
  t.mock.timers.setTime(base-86400000*2);
  const updated=own({editServerNow:iso(51000),editRevision:1});
  edits.begin()(updated);assert.equal(editDeadline(updated),deadline);
  const stop=watchEditDeadline(deadline,()=>expired++,now);
  elapsed=9999;t.mock.timers.tick(8999);
  assert.equal(expired,1);stop();
  watchEditDeadline(deadline,()=>expired++,now)();
  assert.equal(expired,2);t.mock.timers.tick(1000000);assert.equal(expired,2);
});

test("late decode, background resume and reconnect cannot start a new lifetime",t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  let now=0,fired=0;
  const edits=createEditProjection(()=>now),stamp=edits.begin(),m=own();
  now=12000;stamp(m);
  watchEditDeadline(editDeadline(m),()=>fired++,()=>now)();
  assert.equal(fired,1);
  const generation=edits.invalidate();assert(!currentEditProjection(m,generation));
  const fresh=own({editServerNow:iso(63000)});edits.begin()(fresh);
  assert.equal(editDeadline(fresh),0);
  const resume=own({editServerNow:iso(55000)});edits.begin()(resume);
  watchEditDeadline(editDeadline(resume),()=>fired++,()=>now);
  now+=60000;t.mock.timers.tick(5000);assert.equal(fired,2);
});

test("Strict Mode rehearsal and projection replacement retire all obsolete timers",t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  let now=0,calls=0;
  for(let i=0;i<100;i++){
    const cleanup=watchEditDeadline(500,()=>calls++,()=>now);cleanup();cleanup();
  }
  now=1000;t.mock.timers.tick(1000);assert.equal(calls,0);
});

test("malformed or absent server timing fails closed",()=>{
  for(const patch of [{editServerNow:undefined},{editServerNow:"bad"},{editUntil:"bad"},{editUntil:iso(3600001)},
    {editServerNow:iso(60000)},{editUntil:iso(30000)},{editUntil:undefined}]){
    const m=own(patch);createEditProjection(()=>10).begin()(m);
    assert.equal(editDeadline(m),0);
  }
});

test("100 resets fence delayed rights until a fresh response for the same message",()=>{
  const edits=createEditProjection(),original=own({editRevision:1,canViewEdits:true});
  edits.begin()(original);
  const stale=edits.begin();
  let generation=0;
  for(let i=0;i<100;i++)generation=edits.invalidate();
  const old=own();stale(old);
  const present=(m?:RoomChatMessage,canSend=true,waiting=false)=>editPresentation("edit",original,m,generation,canSend,waiting?"checking":"verified");
  assert.equal(present(original),"checking");assert.equal(present(old),"checking");
  assert.equal(present(undefined,true,true),"checking");
  assert.equal(editPresentation("history",original,original,generation,true,"verified"),"withdraw");
  for(const extra of [{id:"other"},{isOwnMessage:false},{removed:true},{editToken:undefined},{editToken:undefined,canViewEdits:true as const}]){
    const withdrawn=own(extra);edits.begin()(withdrawn);assert.equal(present(withdrawn),"withdraw");
  }
  const next=own({editRevision:2,editToken:"b".repeat(43)});edits.begin()(next);
  assert.equal(present(next),"show");assert.notEqual(next.editToken,original.editToken);
  assert.equal(present(next,false),"withdraw");assert.equal(present(),"withdraw");
});

test("a saved context cancelled during JSON decoding cannot publish or stamp a message",async t=>{
  let release!:(data:unknown)=>void;
  const pending=new Promise(resolve=>{release=resolve;});
  const original=own(),abort=new AbortController();
  t.mock.method(globalThis,"fetch",async()=>({ok:true,json:()=>pending}));
  const read=createRoomSearchTransport("room","admission").context(original.id,undefined,abort.signal,true);
  await Promise.resolve();abort.abort();
  release({ok:true,result:{targetId:original.id,items:[original],olderCursor:null,newerCursor:null}});
  await assert.rejects(read);assert.equal(editDeadline(original),0);
});

for(const fault of [429,500,502,503,504,"network","timeout","decode","malformed","empty"] as const)
test("saved editor remains concealed until a manual retry after "+fault,async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now:base});
  const requests:{messageId:string;saved?:boolean;cursor?:string}[]=[];
  const initial=own(),edits=createEditProjection(()=>Date.now()-base);
  const success=(message:RoomChatMessage)=>Response.json({ok:true,result:{
    targetId:initial.id,items:[message],olderCursor:null,newerCursor:null}});
  t.mock.method(globalThis,"fetch",async (url:string,init:RequestInit)=>{
    assert(url.endsWith("/search-context"));requests.push(JSON.parse(String(init.body)));
    if(requests.length===1)return success(initial);
    if(requests.length===3)return success(own({editRevision:1,editToken:"b".repeat(43),body:"Remote version"}));
    if(fault==="network")throw new TypeError("Network unavailable");
    if(fault==="timeout")throw new DOMException("Timeout","TimeoutError");
    if(fault==="decode")return new Response("{");
    if(fault==="empty")return Response.json({ok:true,result:{targetId:initial.id,items:[],olderCursor:null,newerCursor:null}});
    if(fault==="malformed")return Response.json({ok:true,result:{items:[]}});
    return new Response("",{status:fault,headers:{"Retry-After":"4"}});
  });
  const c=createRoomSearchController(createRoomSearchTransport("room","admission",edits));
  t.after(()=>c.dispose());c.setReady(true);
  assert(await c.view(initial.id,undefined,false,true));
  c.trackEditor(initial.id);
  let generation=0;
  const present=()=>editPresentation("edit",initial,c.getSnapshot().window?.items[0],generation,true,c.getSnapshot().contextAccess);
  assert.equal(present(),"show");
  generation=edits.invalidate();c.recoverSaved(initial.id,true);
  assert.equal(present(),"checking");assert(c.getSnapshot().contextBusy);
  await new Promise<void>(resolve=>setImmediate(resolve));
  assert(!c.getSnapshot().contextBusy);
  assert.equal(c.getSnapshot().contextAccess,fault===429?"limited":"temporary");
  assert.equal(present(),"checking");
  for(let i=0;i<100;i++){c.recoverSaved(initial.id,true);c.contentChanged();}
  if(fault===429){
    t.mock.timers.tick(3999);assert(!await c.retryContext());assert(c.getSnapshot().limited);
    t.mock.timers.tick(1);assert(!c.getSnapshot().limited);assert.equal(present(),"checking");
  }
  assert.equal(requests.length,2);
  assert(await c.retryContext());assert.equal(present(),"show");
  assert.notEqual(c.getSnapshot().window!.items[0].editToken,initial.editToken);
  assert.deepEqual(requests,Array(3).fill({messageId:initial.id,saved:true}));
  assert(c.getSnapshot().historical&&c.getSnapshot().readPaused);
});

for(const outcome of ["visible","protected","removed","denied","cancel","dispose","posting","missing"])test("independent authority for an off-page draft: "+outcome,async t=>{
  const edits=createEditProjection(()=>0),original=own(),target=own({id:"target"});
  const calls:(string|undefined)[]=[];
  let checks=0,release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const c=createRoomSearchController({
    search:async()=>assert.fail("Unexpected search"),
    context:async(id,cursor,_signal,saved)=>{
      calls.push(cursor);assert.equal(id,target.id);assert(saved);
      if(calls.length===2)throw new RoomChatRequestError(409,"SEARCH_CONTEXT_CURSOR_EXPIRED");
      if(calls.length===3||calls.length===4)throw new RoomChatRequestError(503);
      const item=calls.length===1?original:target;
      edits.begin()(item);return {targetId:id,items:[item],olderCursor:null,newerCursor:null};
    },
    revalidate:async(ids,id)=>{
      assert.deepEqual(ids,[original.id]);assert.equal(id,original.id);
      checks++;await gate;
      if(outcome==="denied")throw new RoomChatRequestError(403);
      const fresh=own(outcome==="protected"?{editToken:undefined}:outcome==="removed"?{removed:true}:{editToken:"c".repeat(43),editRevision:2});
      edits.begin()(fresh);
      return {room:{canSend:outcome!=="posting"} as RoomChatRoom,
        allowedIds:outcome==="missing"?[]:ids,updatedMessages:[fresh],visibilityKey:"current"};
    },
  });
  c.setReady(true);t.after(()=>c.dispose());
  assert(await c.view(target.id,"earlier",false,true));c.trackEditor(original.id);
  const generation=edits.invalidate();
  c.recoverSaved(target.id,true);await new Promise<void>(resolve=>setImmediate(resolve));
  assert.equal(c.getSnapshot().contextAccess,"temporary");
  assert(!await c.retryContext());assert.equal(c.getSnapshot().contextAccess,"temporary");
  const pending=c.retryContext();await new Promise<void>(resolve=>setImmediate(resolve));
  assert.equal(c.getSnapshot().detachedEdit,null);assert.equal(c.getSnapshot().contextAccess,"checking");
  if(outcome==="cancel")c.trackEditor(null);
  if(outcome==="dispose")c.dispose();
  release();await pending;
  assert.equal(checks,1);assert.deepEqual(calls,["earlier","earlier",undefined,undefined,undefined]);
  const s=c.getSnapshot();
  assert.equal(editPresentation("edit",original,s.detachedEdit??undefined,generation,true,s.contextAccess),
    outcome==="visible"?"show":"withdraw");
  if(outcome==="visible")assert.notEqual(s.detachedEdit!.editToken,original.editToken);
});

for(const cause of ["deadline","session","admission","removal","membership"] as const)
test("concealed draft retirement after a temporary failure: "+cause,async t=>{
  t.mock.timers.enable({apis:["setTimeout","Date"],now:base});
  const now=()=>Date.now()-base,edits=createEditProjection(now),message=own();
  let reads=0,expirations=0;
  const c=createRoomSearchController({
    search:async()=>assert.fail("Unexpected search"),
    context:async id=>{
      if(++reads>1)throw new RoomChatRequestError(503);
      edits.begin()(message);
      return {targetId:id,items:[message],olderCursor:null,newerCursor:null};
    },
  });
  t.after(()=>c.dispose());c.setReady(true);
  assert(await c.view(message.id,undefined,false,true));c.trackEditor(message.id);
  const stop=watchEditDeadline(editDeadline(message),()=>{expirations++;c.trackEditor(null);},now);
  c.recoverSaved(message.id,true);await new Promise<void>(resolve=>setImmediate(resolve));
  assert.equal(c.getSnapshot().contextAccess,"temporary");
  if(cause==="deadline"){
    t.mock.timers.tick(9998);assert.equal(expirations,0);
    t.mock.timers.tick(1);assert.equal(expirations,1);
  }else{
    if(cause==="removal")c.moderated(message.id);
    else if(cause==="admission")c.setReady(false);
    else c.deny();
    assert.equal(editPresentation("edit",message,undefined,0,true,c.getSnapshot().contextAccess),"withdraw");
  }
  stop();t.mock.timers.tick(60000);
  assert.equal(expirations,cause==="deadline"?1:0);assert.equal(reads,2);
});
