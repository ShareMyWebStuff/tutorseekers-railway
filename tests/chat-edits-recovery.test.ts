import {test} from "node:test";
import assert from "node:assert/strict";
import {createEditProjection,currentEditProjection,editDeadline,editPresentation,watchEditDeadline} from "../src/components/chat-messages/edit-projection";
import type {RoomChatMessage} from "../src/lib/chat-rooms/message-types";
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
  const present=(m?:RoomChatMessage,canSend=true,waiting=false)=>editPresentation("edit",original,m,generation,canSend,waiting);
  assert.equal(present(original),"checking");assert.equal(present(old),"checking");
  assert.equal(present(undefined,true,true),"checking");
  assert.equal(editPresentation("history",original,original,generation,true,false),"withdraw");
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
