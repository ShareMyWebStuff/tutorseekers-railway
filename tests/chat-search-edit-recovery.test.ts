import assert from "node:assert/strict";
import {test,type TestContext} from "node:test";
import {createRoomSearchController} from "../src/components/chat-messages/search-controller";
import {createRoomLiveRefresh} from "../src/components/chat-messages/live-refresh";
import {RoomChatRequestError} from "../src/components/chat-messages/controller";
import type {RoomSearchWindow} from "../src/lib/chat-rooms/search-types";
import type {RoomChatRoom} from "../src/lib/chat-rooms/message-types";

const turn=()=>new Promise<void>(done=>setImmediate(done));
function fixture(t:TestContext){
  t.mock.timers.enable({apis:["setTimeout","Date"],now:1000});
  const calls:{id:string;cursor?:string;saved?:boolean;signal:AbortSignal;resolve():void;reject(error:unknown):void}[]=[];
  let checks=0;
  const c=createRoomSearchController({
    search:async()=>({items:[],cursor:null}),
    context:(id,cursor,signal,saved)=>new Promise<RoomSearchWindow>((resolve,reject)=>{
      calls.push({id,cursor,saved,signal,reject,resolve:()=>resolve({targetId:id,items:[],olderCursor:"earlier",newerCursor:"later"})});
    }),
    revalidate:async(_,id)=>{checks++;return {replyTarget:{status:"available",id,displayName:"A",preview:"Current",moderationRevision:"0"},room:{} as RoomChatRoom,visibilityKey:"same",allowedIds:[],updatedMessages:[]};},
  });
  const live=createRoomLiveRefresh(async()=>{c.contentChanged();return false;});
  c.setReady(true);
  t.after(()=>{live.stop();c.dispose();});
  const saved=()=>{c.prepareSaved();return c.view("chosen",undefined,false,true);};
  const selected=(id="chosen")=>{
    const s=c.getSnapshot();
    assert(s.historical&&s.readPaused&&!s.contextBusy);
    assert.equal(s.window?.targetId,id);assert.equal(s.selectedId,id);
  };
  return {c,calls,live,saved,selected,checks:()=>checks,tick:async(ms:number)=>{t.mock.timers.tick(ms);await turn();}};
}

for(const delay of [15,300,500,2200,7400])test("saved navigation survives 100ms live refresh with response at "+delay+"ms",async t=>{
  const f=fixture(t), pending=f.saved();
  f.live.signal();
  await f.tick(delay);
  assert(!f.calls[0].signal.aborted);
  f.calls[0].resolve();assert(await pending);
  await f.tick(Math.max(0,100-delay));
  f.selected();assert.equal(f.calls.length,1);assert.equal(f.checks(),1);
});

for(const cursor of [undefined,"earlier","later","reply"])test("100 invalidations preserve explicit context "+cursor,async t=>{
  const f=fixture(t), pending=f.c.view("other",cursor==="reply"?undefined:cursor,cursor==="reply");
  for(let i=0;i<100;i++)f.c.contentChanged();
  assert(!f.calls[0].signal.aborted);
  f.calls[0].resolve();assert(await pending);await turn();
  f.selected("other");assert.equal(f.calls.length,1);assert.equal(f.checks(),1);
});


for(const first of ["reset","content"])test("saved cursor is checked again once, "+first+" first",async t=>{
  const f=fixture(t);
  const start=f.saved();f.calls[0].resolve();await start;
  const pending=f.c.view("chosen","earlier",false,true);
  if(first==="content")f.c.contentChanged();
  for(let n=0;n<100;n++)f.c.recoverSaved("chosen",true);
  if(first==="reset")f.c.contentChanged();
  assert.equal(f.c.getSnapshot().window,null);
  assert(f.c.getSnapshot().contextBusy);
  assert.equal(f.calls.length,2);
  f.calls[1].resolve();assert.equal(await pending,false);await turn();
  assert.equal(f.c.getSnapshot().window,null);
  assert.equal(f.calls.length,3);assert(f.calls[2].saved);assert.equal(f.calls[2].cursor,"earlier");
  f.calls[2].resolve();await turn();f.selected();assert.equal(f.checks(),0);
});

for(const action of ["latest","new","membership","safeguarding","revoke","retire","reconnect"])test("held saved response after "+action,async t=>{
  const f=fixture(t),pending=f.saved();
  f.c.contentChanged();
  if(action==="new")void f.c.view("other");
  if(action==="latest")f.c.latest(f.c.cancelNavigation());
  if(action==="membership")f.c.setReady(false);
  if(action==="safeguarding")f.c.moderated("chosen");
  if(action==="revoke")f.c.deny();
  if(action==="retire")f.c.dispose();
  if(action==="reconnect"){f.c.setReady(false);f.c.setReady(true);f.c.recoverSaved("chosen");}
  assert(f.calls[0].signal.aborted);
  f.calls[0].resolve();assert.equal(await pending,false);await turn();
  assert.equal(f.c.getSnapshot().window,null);assert.equal(f.checks(),0);
  if(action==="new"||action==="reconnect"){
    assert.equal(f.calls.length,2);assert.equal(f.calls[1].saved,action==="reconnect");
    f.calls[1].resolve();await turn();f.selected(action==="new"?"other":"chosen");
  }else assert.equal(f.calls.length,1);
});

test("saved access cooldown survives resets and needs explicit recovery",async t=>{
  const f=fixture(t),pending=f.saved();f.c.contentChanged();
  f.calls[0].reject(new RoomChatRequestError(429,"RATE_LIMITED",3000));await pending;
  f.c.recoverSaved("chosen",true);f.c.contentChanged();await f.tick(2999);
  assert(f.c.getSnapshot().limited);assert.equal(f.calls.length,1);
  await f.tick(1);assert.equal(f.calls.length,1);
  f.c.recoverSaved("chosen");assert(f.calls[1].saved);
  f.calls[1].resolve();await turn();f.selected();
});

test("an obsolete saved reset cannot pull the reader back after explicit navigation",async t=>{
  const f=fixture(t),first=f.saved();
  f.calls[0].resolve();await first;
  const other=f.c.view("other",undefined,true);
  f.c.recoverSaved("chosen",true);
  f.calls[1].resolve();assert(await other);await turn();
  f.c.recoverSaved("chosen",true);
  assert.equal(f.calls.length,2);f.selected("other");
  f.c.latest();f.c.recoverSaved("chosen",true);
  assert.equal(f.calls.length,2);assert(!f.c.getSnapshot().readPaused);
});

test("a saved reset followed by a generic hint uses one context and one retained-window check",async t=>{
  const f=fixture(t),first=f.saved();f.calls[0].resolve();await first;
  const revision=f.c.getSnapshot().navigationRevision;
  f.c.recoverSaved("chosen",true);
  assert.equal(f.c.getSnapshot().window,null);assert(f.calls[1].saved);
  for(let n=0;n<100;n++)f.c.contentChanged();
  assert(!f.calls[1].signal.aborted);f.calls[1].resolve();await turn();
  f.selected();assert.equal(f.c.getSnapshot().navigationRevision,revision);
  assert.equal(f.calls.length,2);assert.equal(f.checks(),1);
});

test("an access denial during saved recovery retires the outstanding work",async t=>{
  const f=fixture(t),pending=f.saved();
  f.c.recoverSaved("chosen",true);
  f.calls[0].reject(new RoomChatRequestError(403,"FORBIDDEN"));
  assert(!await pending);await turn();
  assert(!f.c.getSnapshot().historical);assert.equal(f.calls.length,1);
});

test("an open search cannot replace its pending context with a background search",async t=>{
  const f=fixture(t);
  f.c.open();f.c.edit({query:"calculus"});await f.c.submit();
  const pending=f.c.view("chosen"),owner=f.c.navigationEpoch();
  f.c.contentChanged();f.calls[0].resolve();
  assert(await pending);assert.equal(f.c.navigationEpoch(),owner);
  f.c.close(true);await turn();f.selected();
  assert.equal(f.c.getSnapshot().query,"calculus");assert.equal(f.checks(),1);
});
