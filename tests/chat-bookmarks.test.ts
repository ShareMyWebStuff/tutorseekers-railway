import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test,type TestContext} from "node:test";
import {createBookmarkController,createSavedController} from "../src/components/chat-messages/bookmark-controller";
import {bookmarkSettings,savedCriteria} from "../src/lib/chat-rooms/bookmarks";
import {createRoomMessageApi,type RoomMessageApiService} from "../src/lib/chat-rooms/message-api";
import {createDatabaseRealtimeEvent} from "../shared/server/realtime-event-publisher";
import {parseDatabaseRealtimeNotification,realtimeNotificationChannel} from "../shared/realtime/database-events";
import {createEventDispatcher} from "../realtime/src/notifications/dispatcher";
import {createLogger} from "../realtime/src/logger";

const [a,b,c,d]=Array.from({length:4},()=>randomUUID());
const revision="v1."+"a".repeat(50);
const item=(id:string)=>({id,saved:true,revision});
const turn=()=>new Promise<void>(resolve=>setImmediate(resolve));

function setup(t:TestContext){
  t.mock.timers.enable({apis:["Date","setTimeout"],now:10000});
  const calls:{signal:AbortSignal;body:{ids?:string[];messageId?:string};resolve:(r:Response)=>void;reject:(e:Error)=>void}[]=[];
  const controller=createBookmarkController(randomUUID(),"context",randomUUID(),(_,init)=>new Promise((resolve,reject)=>{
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

test("bounded settings, search terms, filter and owner fields",t=>{
  const env=process.env;t.after(()=>{process.env=env;});
  process.env={...env};
  delete process.env.CHAT_MESSAGE_BOOKMARKS_ENABLED;
  delete process.env.CHAT_MESSAGE_BOOKMARK_LIMIT;
  delete process.env.CHAT_MESSAGE_BOOKMARK_LIMIT_PER_MINUTE;
  assert.equal(bookmarkSettings(),null);
  process.env.CHAT_MESSAGE_BOOKMARKS_ENABLED="true";
  assert.deepEqual(bookmarkSettings(),{limit:1000,rate:60});
  for(const limit of ["-1","1.1","01","0","1001","15 "]){
    process.env.CHAT_MESSAGE_BOOKMARK_LIMIT=limit;assert.equal(bookmarkSettings(),null);
  }
  process.env.CHAT_MESSAGE_BOOKMARK_LIMIT="5";process.env.CHAT_MESSAGE_BOOKMARK_LIMIT_PER_MINUTE="301";
  assert.equal(bookmarkSettings(),null);
  assert.equal(savedCriteria({query:"  revision ",roomId:a}).query,"revision");
  for(const data of [{owner:a},{userId:a},{roomId:"invalid"},{cursor:12},{query:"x"},{query:"x".repeat(101)}])
    assert.throws(()=>savedCriteria({query:"",...data}));
});

test("post only, trusted origin, no-store, owner forbidden, strict batch size and mutation lane",async t=>{
  const env=process.env;t.after(()=>{process.env=env;});
  process.env={...env,CHAT_MESSAGE_BOOKMARKS_ENABLED:"false"};
  const origin="http://localhost:3355",lanes:string[]=[];
  const api=createRoomMessageApi({trustedOrigins:()=>[origin],async getService(){
    return {actor:{},repository:{rateLimit:async(_:unknown,{action}:{action:string})=>{
      lanes.push(action);return {allowed:lanes.length<=5,retryAfter:4};
    },setBookmark:async()=>true}} as unknown as RoomMessageApiService;
  }});
  const command={messageId:a,saved:true,revision};
  const request=(body:unknown,site=origin)=>new Request(origin+"/bookmarks/change",{method:"POST",
    headers:{Origin:site,"Content-Type":"application/json","X-Chat-Context":revision},body:JSON.stringify(body)});
  assert.equal((await api.setBookmark(request(command),b)).status,404);
  process.env.CHAT_MESSAGE_BOOKMARKS_ENABLED="true";
  assert.equal((await api.setBookmark(request(command,"https://other.invalid"),b)).status,403);
  assert.equal((await api.bookmarks(request({ids:[a,a]}),b)).status,400);
  assert.equal((await api.bookmarks(request({ids:Array.from({length:201},()=>randomUUID())}),b)).status,400);
  assert.equal((await api.setBookmark(request({...command,userId:c}),b)).status,400);
  assert.equal((await api.setBookmark(request({...command,saved:1}),b)).status,400);
  const ok=await api.setBookmark(request(command),b);assert.equal(ok.status,200);
  assert.match(ok.headers.get("Cache-Control")!,/no-store/);
  const limited=await api.setBookmark(request(command),b);assert.equal(limited.status,429);
  assert.equal(limited.headers.get("Retry-After"),"4");
  assert.deepEqual(lanes,["bookmark-read","bookmark-read",...Array(4).fill("bookmark-write")]);
});

test("R51 read cooldown survives a reconnect, policy withdrawal and repeated hints",async t=>{
  const {controller,calls,start,advance,state}=setup(t);
  await start(a);controller.changed();advance();
  calls[1].resolve(new Response(null,{status:429,headers:{"Retry-After":"4"}}));await turn();
  controller.stop();void controller.start();controller.retry();controller.retire();
  for(let i=0;i<100;i++)controller.changed();
  advance(3999);assert.equal(calls.length,2);assert.deepEqual(state().items,[]);
  advance(1);assert.equal(calls.length,3);
});

test("unconfirmed mutations are never replayed, old admission cannot restore state",async t=>{
  const {controller,calls,start,advance,state,answer}=setup(t);
  await start(a,b);
  void controller.submit({messageId:a,revision,saved:false});
  controller.setWindow([a,b,c]);assert(!calls[1].signal.aborted);
  calls[1].reject(new Error());await turn();advance();
  assert.deepEqual(calls[2].body.ids,[a,b,c]);controller.retire();assert(calls[2].signal.aborted);
  advance();await answer(3,b);await answer(2,a,b,c);
  assert.deepEqual(state().items,[item(b)]);
  controller.stop();controller.changed();advance();assert.equal(calls.length,4);
  assert.equal(calls.filter(x=>x.body.messageId).length,1);
});

test("capacity feedback uses configured maximum and invalid indicators are rejected",async t=>{
  const {controller,calls,start,advance,state}=setup(t);
  await start(d);void controller.submit({messageId:d,revision,saved:false});
  calls[1].resolve(Response.json({error:{code:"BOOKMARK_LIMIT",maximum:8}},{status:409}));
  await turn();assert.match(state().feedback,/8 saved messages/);
  advance();calls[2].resolve(Response.json({ok:true,items:[item(a)]}));await turn();
  assert(state().failed);assert.deepEqual(state().items,[]);
});

test("search supersession fences delayed previews, owner change and retirement clear the page",async t=>{
  t.mock.timers.enable({apis:["setTimeout","Date"],now:10000});
  const calls:((response:Response)=>void)[]=[];
  const controller=createSavedController(randomUUID(),()=>new Promise(resolve=>calls.push(resolve)));
  t.after(()=>controller.dispose());
  const response=(id:string)=>Response.json({ok:true,rooms:[{id:b,name:"Room"}],cleanup:revision,cursor:null,serverNow:new Date().toISOString(),expiresAt:null,
    items:[{id,roomId:b,roomName:"Room",preview:"Example",displayName:"Author",reply:false,
      createdAt:new Date().toISOString(),savedAt:new Date().toISOString(),revision}]});
  void controller.start();controller.search({query:"Exam"});t.mock.timers.tick(610);
  calls[1](response(a));await turn();calls[0](response(c));await turn();
  assert.equal(controller.getSnapshot().items[0].id,a);
  controller.retire();assert.deepEqual(controller.getSnapshot().rooms,[]);
  t.mock.timers.tick(610);controller.stop();calls[2](response(b));await turn();
  assert.deepEqual(controller.getSnapshot().items,[]);
});

test("100 private owner hints need at most one trailing reconciliation, routing stays internal",async()=>{
  const owners:string[]=[];
  const dispatcher=createEventDispatcher({concurrency:2,queueMax:4,logger:createLogger("error"),async reconcile(){assert.fail();},
    handlers:{"session.revoked":async()=>{},"user.access_changed":async()=>{},
      "chat.bookmarks.changed":async event=>{owners.push(event.userId);}}});
  const event=createDatabaseRealtimeEvent({type:"chat.bookmarks.changed",userId:a});
  assert(!parseDatabaseRealtimeNotification(realtimeNotificationChannel,JSON.stringify({...event,messageId:d})).ok);
  for(let i=0;i<100;i++)assert(dispatcher.dispatch(event));
  assert.equal(dispatcher.getDiagnostics().pending,1);
  await turn();await dispatcher.stop();assert.deepEqual(owners,[a,a]);
});
