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

const expiry=()=>new RoomChatRequestError(409,"SEARCH_CONTEXT_CURSOR_EXPIRED");
for(const [kind,saved,quoted] of [["saved",true,false],["search",false,false],["reply",false,true]] as const)
for(const cursor of ["earlier","later"])test("authenticated expiry around "+kind+" target "+cursor,async t=>{
  const f=fixture(t);
  f.c.edit({query:"geometry"});
  const first=f.c.view("chosen",undefined,quoted,saved);f.calls[0].resolve();await first;
  const page=f.c.view("chosen","previous",quoted,saved);f.calls[1].resolve();await page;
  const pending=f.c.view("chosen",cursor,quoted,saved);
  const before=f.c.getSnapshot().navigationRevision;
  const intent=f.c.navigationEpoch();
  for(let i=0;i<100;i++)f.c.contentChanged();
  f.calls[2].reject(expiry());await turn();
  assert(f.c.getSnapshot().contextBusy);assert(f.c.getSnapshot().readPaused);
  assert.equal(f.c.getSnapshot().window,null);
  assert.equal(f.calls.length,4);assert.equal(f.calls[3].cursor,undefined);
  assert.equal(f.calls[3].id,"chosen");assert.equal(f.calls[3].saved,saved);
  f.calls[3].resolve();assert(await pending);await turn();
  f.selected();assert(f.c.getSnapshot().contextRefreshed);assert.equal(f.c.getSnapshot().query,"geometry");
  assert.equal(f.c.navigationEpoch(),intent);assert.equal(f.c.getSnapshot().navigationRevision,before+1);
  assert.equal(f.calls.length,4);assert.equal(f.checks(),0);
});

for(const code of [429,503,409])test("failed cursor-free recovery stays cursor-free after "+code,async t=>{
  const f=fixture(t),load=f.saved();f.calls[0].resolve();await load;
  const pending=f.c.view("chosen","earlier",false,true);
  for(let i=0;i<100;i++)f.c.recoverSaved("chosen",true);
  f.calls[1].reject(expiry());await turn();assert.equal(f.calls[2].cursor,undefined);
  f.calls[2].reject(new RoomChatRequestError(code,code===409?"CONFLICT":"UNAVAILABLE",3000));
  assert(!await pending);await turn();assert.equal(f.calls.length,3);
  assert.equal(f.c.getSnapshot().contextAccess,code===409?"withdrawn":code===429?"limited":"temporary");
  if(code===429){
    await f.tick(2999);assert(!await f.c.retryContext());assert.equal(f.calls.length,3);
    await f.tick(1);assert.equal(f.calls.length,3);
  }
  const retry=f.c.retryContext();assert.equal(f.calls[3].cursor,undefined);assert(f.calls[3].saved);
  f.calls[3].resolve();assert(await retry);f.selected();assert(f.c.getSnapshot().contextRefreshed);
});

test("generic conflicts and expiry without a cursor never trigger automatic recovery",async t=>{
  const f=fixture(t);
  for(const cursor of [undefined,"invalid"]){
    f.calls.length=0;
    const pending=f.c.view("chosen",cursor,false,true);
    f.calls[0].reject(cursor?new RoomChatRequestError(409,"CONFLICT"):expiry());
    assert(!await pending);await turn();
    assert.equal(f.calls.length,1);assert.equal(f.c.getSnapshot().window,null);
  }
});

for(const action of ["navigate","latest","withdraw","moderated","deny","dispose"])test("obsolete cursor-free request after "+action,async t=>{
  const f=fixture(t),load=f.saved();f.calls[0].resolve();await load;
  const pending=f.c.view("chosen","later",false,true);f.calls[1].reject(expiry());await turn();
  if(action==="navigate"){
    const next=f.c.view("newer");f.calls[3].resolve();assert(await next);
  }else if(action==="withdraw")f.c.setReady(false);
  else if(action==="moderated")f.c.moderated("chosen");
  else if(action==="latest")f.c.latest();
  else if(action==="deny")f.c.deny();
  else f.c.dispose();
  assert(f.calls[2].signal.aborted);
  const current=f.c.getSnapshot();
  if(action==="navigate")f.calls[2].reject(new RoomChatRequestError(503));
  else f.calls[2].resolve();
  assert(!await pending);assert.equal(f.c.getSnapshot(),current);
  if(action==="navigate")f.selected("newer");else assert.equal(current.window,null);
});

for(const status of [401,403,404])test("saved target or account withdrawn during fallback "+status,async t=>{
  const f=fixture(t),pending=f.c.view("chosen","older",false,true);
  f.calls[0].reject(expiry());await turn();
  f.calls[1].reject(new RoomChatRequestError(status,status===404?"MESSAGE_UNAVAILABLE":"FORBIDDEN"));
  assert(!await pending);await turn();assert.equal(f.calls.length,2);
  assert.equal(f.c.getSnapshot().window,null);assert(!f.c.getSnapshot().contextBusy);
  assert(!["temporary","limited","checking"].includes(f.c.getSnapshot().contextAccess));
});
