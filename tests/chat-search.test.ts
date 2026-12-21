import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { validateRoomSearch, searchEndExclusive } from "../src/lib/chat-rooms/search-validation";
import { RoomSearchInputError, type RoomSearchPage, type RoomSearchResult, type RoomSearchWindow } from "../src/lib/chat-rooms/search-types";
import { createRoomSearchController, type SearchTransport } from "../src/components/chat-messages/search-controller";
import { SearchPreview } from "../src/components/chat-messages/search-panel";
import { RoomChatRequestError, type RoomChatClock } from "../src/components/chat-messages/controller";
import { createRoomSearchApi } from "../src/lib/chat-rooms/search-api";
import { createMessagingActorResolver } from "../src/lib/messaging/actor";

test("CHAT-R40 a 30-second cooldown survives clearing criteria",async()=>{
 let calls=0;const c=createRoomSearchController({search:async()=>{calls++;throw new RoomChatRequestError(429,"RATE_LIMITED",30000);},context:async()=>{throw Error();}},()=>undefined,()=>1000);
 try{c.setReady(true);c.open();c.edit({query:"algebra"});await c.submit();assert.equal(c.getSnapshot().cooldownUntil,31000);c.clear();assert.equal(c.getSnapshot().cooldownUntil,31000);c.edit({query:"geometry"});await c.submit();assert.equal(calls,1);}finally{c.dispose();}
});
test("CHAT-R41 invalid criteria release pending context ownership immediately",async()=>{
 const held=deferred<RoomSearchWindow>(),f=fixture({context:()=>held.promise});
 try{const pending=f.c.view(item().id);assert(f.c.getSnapshot().contextBusy);f.c.edit({query:"a"});await f.c.submit();assert.equal(f.c.getSnapshot().contextBusy,false);assert.equal(f.c.getSnapshot().status,"error");held.resolve({targetId:item().id,items:[],olderCursor:null,newerCursor:null});await pending;assert.equal(f.c.getSnapshot().window,null);}finally{f.c.dispose();}
});
test("CHAT-R42 cancellation before context acceptance retains live presentation",async()=>{
 const held=deferred<RoomSearchWindow>(),f=fixture({context:()=>held.promise});
 try{const pending=f.c.view(item().id);f.c.close();assert.equal(f.c.getSnapshot().historical,false);assert.equal(f.c.getSnapshot().selectedId,null);assert(f.c.getSnapshot().readPaused);held.resolve({targetId:item().id,items:[],olderCursor:null,newerCursor:null});await pending;assert.equal(f.c.getSnapshot().window,null);}finally{f.c.dispose();}
});

for(const [name,value] of Object.entries({empty:{query:""},whitespace:{query:" \t\n "},short:{query:"a"},long:{query:"a".repeat(101)},terms:{query:Array(11).fill("word").join(" ")},impossible:{query:"algebra",fromDate:"2026-02-30"},nonleap:{query:"algebra",toDate:"2025-02-29"},format:{query:"algebra",fromDate:"2026-2-01"},reversed:{query:"algebra",fromDate:"2026-12-02",toDate:"2026-12-01"},nullLimit:{query:"algebra",limit:null},limit0:{query:"algebra",limit:0},limit51:{query:"algebra",limit:51},fraction:{query:"algebra",limit:1.5},filter:{query:"algebra",mineOnly:"false"},identity:{query:"algebra",identityId:"private"},unknown:{query:"algebra",role:"admin"},nullDate:{query:"algebra",fromDate:null},cursor:{query:"algebra",cursor:"not-a-cursor"},control:{query:"ab\u0000cd"},symbols:{query:"++ ?!"}}))test(`search rejects ${name} safely`,()=>{assert.throws(()=>validateRoomSearch(value),RoomSearchInputError);});
test("search normalises only spaces/NFC and validates Unicode character and term bounds",()=>{
  assert.deepEqual(validateRoomSearch({query:"  Élodie\t algebra\n homework  "}),{query:"Élodie algebra homework",mineOnly:false,limit:20});
  assert.equal(validateRoomSearch({query:"😀a"}).query,"😀a");assert.equal(validateRoomSearch({query:"a".repeat(100),limit:50,mineOnly:true}).limit,50);
  assert.equal(validateRoomSearch({query:Array(10).fill("term").join(" "),fromDate:"2024-02-29"}).fromDate,"2024-02-29");
});
test("inclusive UTC end dates remain exact across both London daylight-saving boundaries",()=>{
  assert.equal(searchEndExclusive("2026-03-29"),"2026-03-30T00:00:00.000Z");assert.equal(searchEndExclusive("2026-10-25"),"2026-10-26T00:00:00.000Z");
  assert.equal(searchEndExclusive("2024-02-29"),"2024-03-01T00:00:00.000Z");
});
test("highlighting escapes HTML, preserves Unicode and matches whole literal words",()=>{
  const html=renderToStaticMarkup(createElement(SearchPreview,{text:"<script>algebra</script> algebraic α 😀 ALGEBRA",query:"algebra α"}));
  assert(!html.includes("<script>"));assert(html.includes("&lt;script&gt;"));assert(html.includes("algebraic"));assert(html.includes("😀"));assert.equal((html.match(/<mark /g)??[]).length,3);
});
const item=(id="00000000-0000-4000-8000-000000000001"):RoomSearchResult=>({id,preview:"A fictional algebra lesson",displayName:"Fictional tutor",createdAt:"2026-12-01T12:00:00Z",isOwnMessage:false});
function fixture(overrides:Partial<SearchTransport>={}) {
  let searches=0,windows=0;const signals:AbortSignal[]=[];
  const transport:SearchTransport={search:async(_q,s)=>{searches++;signals.push(s);return{items:[item()],cursor:null};},context:async(id,_c,s)=>{windows++;signals.push(s);return{targetId:id,items:[],olderCursor:null,newerCursor:null};},...overrides};
  const c=createRoomSearchController(transport);c.setReady(true);c.open();c.edit({query:"algebra"});return{c,signals,searches:()=>searches,windows:()=>windows};
}
const deferred=<T>()=>{let resolve!:(v:T)=>void,reject!:(e:unknown)=>void;const promise=new Promise<T>((a,b)=>{resolve=a;reject=b;});return{promise,resolve,reject};};
function searchClock(){
 let value=1000,next=0;const pending=new Map<number,{at:number;callback:()=>void}>(),callbacks:(()=>void)[]=[];
 const clock:RoomChatClock={now:()=>value,setTimeout(callback,delay){const id=++next;pending.set(id,{at:value+delay,callback});callbacks.push(callback);return id as unknown as ReturnType<typeof setTimeout>;},clearTimeout(id){pending.delete(id as unknown as number);}};
 return{clock,pending,callbacks,advance(ms:number){const end=value+ms;for(;;){const entry=[...pending].sort((a,b)=>a[1].at-b[1].at)[0];if(!entry||entry[1].at>end)break;pending.delete(entry[0]);value=entry[1].at;entry[1].callback();}value=end;}};
}
for(const action of ["clear","close-reopen","filters","suspend-recover","cancel-navigation","latest"]as const)test(`CHAT-R40 cooldown survives ${action} and blocks every request lane until exactly 30,000ms`,async()=>{
 const time=searchClock();let searches=0,contexts=0;const c=createRoomSearchController({search:async()=>{searches++;throw new RoomChatRequestError(429,"RATE_LIMITED",30000);},context:async id=>{contexts++;return{targetId:id,items:[],olderCursor:null,newerCursor:null};}},()=>undefined,time.clock);
 try{c.setReady(true);c.open();c.edit({query:"algebra"});await c.submit();assert.equal(time.pending.size,1);switch(action){case"clear":c.clear();break;case"close-reopen":c.close();c.open();break;case"filters":c.edit({query:"geometry",fromDate:"2026-01-01",toDate:"2026-12-31",mineOnly:true});break;case"suspend-recover":c.setReady(false);c.setReady(true);break;case"cancel-navigation":c.cancelNavigation();break;case"latest":c.latest();c.open();break;}
  assert.equal(c.getSnapshot().cooldownUntil,31000);assert(c.getSnapshot().limited);c.edit({query:"homework"});for(let n=0;n<3;n++){await c.submit();await c.submit(true);await c.view(item().id);await c.view(item().id,"older");await c.view(item().id,"newer");}assert.equal(searches,1);assert.equal(contexts,0);assert.equal(time.pending.size,1);
  time.advance(29999);await c.submit();assert(c.getSnapshot().limited);assert.equal(searches,1);time.advance(1);assert(!c.getSnapshot().limited);assert.equal(time.pending.size,0);assert.equal(searches,1);await c.submit();assert.equal(searches,2);
 }finally{c.dispose();assert.equal(time.pending.size,0);}
});
test("CHAT-R40 a newer longer cooldown survives obsolete responses and stale timer callbacks",async()=>{
 const time=searchClock(),old=deferred<RoomSearchPage>();let calls=0;const c=createRoomSearchController({search:()=>++calls===1?old.promise:Promise.reject(new RoomChatRequestError(429,"RATE_LIMITED",calls===2?30000:60000)),context:async()=>{throw Error();}},()=>undefined,time.clock);
 c.setReady(true);c.open();c.edit({query:"algebra"});const pending=c.submit();await c.submit();const callback=time.callbacks.at(-1)!;old.reject(new RoomChatRequestError(429,"RATE_LIMITED",1000));await pending;assert.equal(c.getSnapshot().cooldownUntil,31000);time.advance(30000);await c.submit();assert.equal(c.getSnapshot().cooldownUntil,91000);callback();assert.equal(c.getSnapshot().cooldownUntil,91000);assert(c.getSnapshot().limited);assert.equal(time.pending.size,1);c.dispose();callback();assert.equal(time.pending.size,0);assert.equal(c.getSnapshot().cooldownUntil,0);
});
test("CHAT-R40 denial and account replacement erase criteria and cooldown timers",async()=>{
 const time=searchClock(),c=createRoomSearchController({search:async()=>{throw new RoomChatRequestError(429,"RATE_LIMITED",30000);},context:async()=>{throw Error();}},()=>undefined,time.clock);c.setReady(true);c.open();c.edit({query:"fictional private criteria"});await c.submit();c.deny();assert.equal(time.pending.size,0);assert.equal(c.getSnapshot().query,"");assert(!c.getSnapshot().limited);c.dispose();const replacement=fixture();assert.equal(replacement.c.getSnapshot().cooldownUntil,0);assert.equal(replacement.c.getSnapshot().items.length,0);replacement.c.dispose();
});
for(const action of ["invalid","valid","clear","close","latest","invalidate","deny","dispose"]as const)test(`CHAT-R41/R42 pending context followed by ${action} retires busy state and ignores late completion`,async()=>{
 const held=deferred<RoomSearchWindow>(),f=fixture({context:(_id,_cursor,signal)=>{f.signals.push(signal);return held.promise;}});const pending=f.c.view(item().id);
 switch(action){case"invalid":f.c.edit({query:"a"});await f.c.submit();break;case"valid":await f.c.submit();break;default:f.c[action]();}
 assert(f.signals[0].aborted);assert(!f.c.getSnapshot().contextBusy);assert(!f.c.getSnapshot().historical);assert.equal(f.c.getSnapshot().selectedId,null);const before=f.c.getSnapshot();held.resolve({targetId:item().id,items:[],olderCursor:null,newerCursor:null});assert.equal(await pending,false);assert.equal(f.c.getSnapshot(),before);if(action==="invalid")assert.equal(before.status,"error");if(action==="valid")assert.equal(before.status,"results");f.c.dispose();
});
for(const action of ["clear","close","invalid","cancelNavigation"]as const)test(`CHAT-R42 ${action} during historical replacement retains the accepted window, target and cursors`,async()=>{
 const held=deferred<RoomSearchWindow>(),window={targetId:item().id,items:[],olderCursor:"older",newerCursor:"newer"};let calls=0;const f=fixture({context:()=>++calls===1?Promise.resolve(window):held.promise});await f.c.view(item().id);const pending=f.c.view(item("00000000-0000-4000-8000-000000000002").id,"older");assert.equal(f.c.getSnapshot().window,window);
 if(action==="invalid"){f.c.edit({query:"a"});await f.c.submit();}else f.c[action]();assert.equal(f.c.getSnapshot().window,window);assert.equal(f.c.getSnapshot().selectedId,window.targetId);assert(f.c.getSnapshot().historical);assert(f.c.getSnapshot().readPaused);assert(!f.c.getSnapshot().contextBusy);held.resolve({...window,targetId:"obsolete"});await pending;assert.equal(f.c.getSnapshot().window,window);f.c.invalidate();assert.equal(f.c.getSnapshot().window,null);assert.equal(f.c.getSnapshot().selectedId,null);f.c.dispose();
});
test("CHAT-R41 old context finally cannot clear a newer pending context or overwrite its accepted window",async()=>{
 const one=deferred<RoomSearchWindow>(),two=deferred<RoomSearchWindow>();let calls=0;const f=fixture({context:()=>++calls===1?one.promise:two.promise}),a=f.c.view("first"),b=f.c.view("second");one.resolve({targetId:"first",items:[],olderCursor:null,newerCursor:null});assert.equal(await a,false);assert(f.c.getSnapshot().contextBusy);assert.equal(f.c.getSnapshot().window,null);two.resolve({targetId:"second",items:[],olderCursor:null,newerCursor:null});assert.equal(await b,true);assert.equal(f.c.getSnapshot().window?.targetId,"second");assert(!f.c.getSnapshot().contextBusy);f.c.dispose();
});
test("CHAT-R41 obsolete rejection cannot overwrite replacement results or validation feedback",async()=>{
 const held=deferred<RoomSearchWindow>(),f=fixture({context:()=>held.promise});const old=f.c.view("old");await f.c.submit();const before=f.c.getSnapshot();held.reject(new RoomChatRequestError(429,"RATE_LIMITED",30000));await old;assert.equal(f.c.getSnapshot(),before);assert.equal(before.status,"results");assert(!before.limited);f.c.dispose();
});
test("CHAT-R41 never-settling transport relinquishes ownership and pending search/pagination replacements settle independently",async()=>{
 const never=new Promise<RoomSearchWindow>(()=>undefined),page=deferred<RoomSearchPage>();let calls=0;const f=fixture({context:()=>never,search:()=>++calls===2?page.promise:Promise.resolve({items:[item()],cursor:"older"})});void f.c.view("never");f.c.clear();assert(!f.c.getSnapshot().contextBusy);f.c.edit({query:"algebra"});await f.c.submit();const older=f.c.submit(true);assert.equal(f.c.getSnapshot().status,"searching");await f.c.submit();const before=f.c.getSnapshot();page.resolve({items:[item("obsolete")],cursor:null});await older;assert.equal(f.c.getSnapshot(),before);assert.equal(before.status,"results");f.c.dispose();
});
test("CHAT-R41 cancelled ordinary searches release their loading state immediately",async()=>{
 const held=deferred<RoomSearchPage>(),f=fixture({search:()=>held.promise});const pending=f.c.submit();f.c.cancelNavigation();assert.notEqual(f.c.getSnapshot().status,"searching");assert(!f.c.getSnapshot().notice.includes("Searching"));held.resolve({items:[item()],cursor:null});await pending;assert.equal(f.c.getSnapshot().items.length,0);f.c.dispose();
});
test("cooldown from pagination retains its results and prevents both page and context bypass",async()=>{
 const time=searchClock();let searches=0,contexts=0;const c=createRoomSearchController({search:async()=>{if(++searches===1)return{items:[item()],cursor:"older"};throw new RoomChatRequestError(429,"RATE_LIMITED",30000);},context:async()=>{contexts++;throw Error();}},()=>undefined,time.clock);c.setReady(true);c.open();c.edit({query:"algebra"});await c.submit();await c.submit(true);assert.equal(c.getSnapshot().items.length,1);assert.equal(c.getSnapshot().cursor,"older");await c.submit(true);await c.view(item().id);assert.equal(searches,2);assert.equal(contexts,0);c.clear();assert(c.getSnapshot().limited);c.dispose();assert.equal(time.pending.size,0);
});
test("returning to latest closes desktop search, retires context and cannot supersede a newer navigation owner",async()=>{
 const held=deferred<RoomSearchWindow>(),f=fixture({context:()=>held.promise});const pending=f.c.view("older"),owner=f.c.cancelNavigation();assert(f.c.latest(owner));assert(!f.c.getSnapshot().open);assert(!f.c.getSnapshot().readPaused);held.resolve({targetId:"older",items:[],olderCursor:null,newerCursor:null});await pending;f.c.open();const stale=f.c.cancelNavigation();await f.c.submit();assert(!f.c.latest(stale));assert(f.c.getSnapshot().open);assert(f.c.getSnapshot().readPaused);f.c.dispose();
});
test("canonical latest authority rechecking can complete the same user intent, but denial retires it",async()=>{
 const f=fixture();await f.c.view(item().id);const owner=f.c.cancelNavigation();f.c.setReady(false);assert.equal(f.c.getSnapshot().window,null);assert(f.c.getSnapshot().readPaused);f.c.setReady(true);assert(f.c.latest(owner));assert(!f.c.getSnapshot().historical);const denied=f.c.cancelNavigation();f.c.deny();f.c.setReady(true);assert(!f.c.latest(denied));f.c.dispose();
});
for(const error of [new RoomChatRequestError(409,"CONFLICT"),new RoomChatRequestError(503,"UNAVAILABLE"),new RoomChatRequestError(404,"MESSAGE_UNAVAILABLE")])test(`context failure ${error.code} releases busy state and retires the unverified historical projection`,async()=>{
 let calls=0;const f=fixture({context:async id=>{if(calls++)throw error;return{targetId:id,items:[],olderCursor:"older",newerCursor:"newer"};}});await f.c.view(item().id);await f.c.view("unavailable");assert(!f.c.getSnapshot().contextBusy);assert.equal(f.c.getSnapshot().window,null);assert.equal(f.c.getSnapshot().selectedId,null);assert(f.c.getSnapshot().historical);assert(f.c.getSnapshot().readPaused);f.c.dispose();
});
test("typing never searches; explicit submit, clear, close and read resumption are separate",async()=>{
  const f=fixture();f.c.edit({query:"homework",mineOnly:true});assert.equal(f.searches(),0);await f.c.submit();assert.equal(f.searches(),1);assert.equal(f.c.getSnapshot().items.length,1);
  f.c.close();assert.equal(f.c.getSnapshot().items.length,0);assert(f.c.getSnapshot().readPaused);f.c.resumeReading();assert(!f.c.getSnapshot().readPaused);
  f.c.open();f.c.clear();assert.equal(f.c.getSnapshot().query,"");assert(f.c.getSnapshot().open);f.c.dispose();
});
test("out-of-order responses and abort-insensitive transports cannot restore obsolete results",async()=>{
  const first=deferred<RoomSearchPage>(),second=deferred<RoomSearchPage>();let call=0;const f=fixture({search:(_q,s)=>{f.signals.push(s);return++call===1?first.promise:second.promise;}});
  const a=f.c.submit();f.c.edit({query:"geometry"});const b=f.c.submit();assert(f.signals[0].aborted);
  second.resolve({items:[{...item(),preview:"Geometry"}],cursor:null});await b;first.resolve({items:[item()],cursor:null});await a;
  assert.equal(f.c.getSnapshot().items[0].preview,"Geometry");f.c.dispose();
});
for(const action of ["close","invalidate","deny","dispose"] as const)test(`${action} cancels held search work and cannot restore protected text`,async()=>{
  const pending=deferred<RoomSearchPage>();let signal:AbortSignal|undefined;const f=fixture({search:(_q,s)=>{signal=s;return pending.promise;}});const work=f.c.submit();f.c[action]();assert(signal?.aborted);
  pending.resolve({items:[item()],cursor:null});await work;assert.equal(f.c.getSnapshot().items.length,0);if(action==="deny"||action==="dispose")assert.equal(f.c.getSnapshot().query,"");f.c.dispose();
});
test("server cooldown preserves criteria and never automatically repeats a request",async()=>{
  let calls=0,now=100;const c=createRoomSearchController({search:async()=>{calls++;throw new RoomChatRequestError(429,"RATE_LIMITED",5000);},context:async()=>{throw Error();}},()=>undefined,()=>now);
  c.setReady(true);c.open();c.edit({query:"algebra"});await c.submit();assert.equal(c.getSnapshot().status,"limited");assert.equal(c.getSnapshot().query,"algebra");await c.submit();assert.equal(calls,1);
  now=6000;assert.equal(calls,1);await c.submit();assert.equal(calls,2);c.dispose();
});
test("search retention is capped at 100 with deduplication and stable continuation criteria",async()=>{
  let n=0;const queries:unknown[]=[];const f=fixture({search:async q=>{queries.push(q);return{items:Array.from({length:50},()=>item(`00000000-0000-4000-8000-${String(++n).padStart(12,"0")}`)),cursor:"opaque"};}});
  await f.c.submit();f.c.edit({query:"edited but not submitted"});await f.c.submit(true);assert.equal(f.c.getSnapshot().items.length,100);assert.equal(f.c.getSnapshot().cursor,null);await f.c.submit(true);assert.equal(queries.length,2);assert.equal((queries[1]as{query:string}).query,"algebra");f.c.dispose();
});
test("pending context closure keeps live mode; accepted historical closure retains its window until security invalidation",async()=>{
  const d=deferred<RoomSearchWindow>();let aborted:AbortSignal|undefined,calls=0;const window={targetId:item().id,items:[],olderCursor:"older",newerCursor:"newer"};const f=fixture({context:(_id,_c,s)=>{aborted=s;return ++calls===1?d.promise:Promise.resolve(window);}});
  const work=f.c.view(item().id);assert(!f.c.getSnapshot().historical);assert(f.c.getSnapshot().contextBusy);f.c.close();assert(aborted?.aborted);d.resolve(window);await work;assert.equal(f.c.getSnapshot().window,null);assert(!f.c.getSnapshot().historical);
  await f.c.view(item().id);f.c.close();assert(f.c.getSnapshot().historical);assert.equal(f.c.getSnapshot().window,window);f.c.invalidate();assert.equal(f.c.getSnapshot().window,null);assert.equal(f.c.getSnapshot().selectedId,null);assert(f.c.getSnapshot().historical);f.c.latest();assert(!f.c.getSnapshot().historical);f.c.dispose();
});
test("message removal retires in-flight work and removes the matching retained preview",async()=>{const f=fixture();await f.c.submit();f.c.moderated(item().id);assert.equal(f.c.getSnapshot().items.length,0);assert.equal(f.c.getSnapshot().cursor,null);f.c.dispose();});
test("moderation during an in-flight search cancels stale output and permits a new explicit submission",async()=>{
 const held=deferred<RoomSearchPage>();let calls=0;const f=fixture({search:async()=>++calls===1?held.promise:{items:[item()],cursor:null}});
 const pending=f.c.submit();f.c.moderated(item().id);assert.equal(f.c.getSnapshot().status,"stale");held.resolve({items:[item()],cursor:null});await pending;assert.equal(f.c.getSnapshot().items.length,0);assert.equal(calls,1);await f.c.submit();assert.equal(calls,2);assert.equal(f.c.getSnapshot().status,"results");f.c.dispose();
});
test("stale cursors clear protected results and invite an explicit fresh search",async()=>{let n=0;const f=fixture({search:async()=>{if(n++)throw new RoomChatRequestError(409,"CONFLICT");return{items:[item()],cursor:"opaque"};}});await f.c.submit();await f.c.submit(true);assert.equal(f.c.getSnapshot().status,"stale");assert.equal(f.c.getSnapshot().items.length,0);assert.equal(f.c.getSnapshot().query,"algebra");f.c.dispose();});
test("typed access loss clears every protected search copy and invokes room denial",async()=>{let denied=0;const c=createRoomSearchController({search:async()=>{throw new RoomChatRequestError(404,"NOT_AVAILABLE");},context:async()=>{throw Error();}},()=>denied++);c.setReady(true);c.open();c.edit({query:"fictional private term"});await c.submit();assert.equal(denied,1);assert.equal(c.getSnapshot().query,"");assert(!c.getSnapshot().open);c.dispose();});
test("search API enforces origin, method, body bounds, independent budget and private errors",async()=>{
  const actor=await createMessagingActorResolver(async()=>({user:{id:"fictional-user"},session:{id:"fictional-session"}}))(new Headers());let services=0,calls=0;
  const api=createRoomSearchApi({trustedOrigins:()=>["http://localhost:3000"],getService:async()=>{services++;return{actor,repository:{rateLimit:async()=>({allowed:true,retryAfter:1}),search:async()=>{calls++;return{items:[item()],cursor:null};},context:async()=>({targetId:item().id,items:[],olderCursor:null,newerCursor:null})}};}});
  const request=(body:unknown,origin="http://localhost:3000")=>new Request("http://localhost:3000/api/chat-rooms/room/messages/search",{method:"POST",headers:{Origin:origin,"Content-Type":"application/json","X-Chat-Context":"context"},body:JSON.stringify(body)});
  assert.equal((await api.search(request({query:"algebra"},"https://foreign.invalid"),item().id)).status,403);assert.equal(services,0);
  assert.equal((await api.search(new Request("http://localhost:3000"),item().id)).status,405);assert.equal(services,0);
  const response=await api.search(request({query:"algebra"}),item().id);assert.equal(response.status,200);assert.equal(response.headers.get("Cache-Control"),"private, no-store");assert.equal(calls,1);
  assert.equal((await api.search(request({query:"x".repeat(66000)}),item().id)).status,413);
});

test("search API projections and operational metrics never include criteria or private response fields",async()=>{
 const actor=await createMessagingActorResolver(async()=>({user:{id:"fictional-metric-user"},session:{id:"fictional-metric-session"}}))(new Headers()),metrics:unknown[]=[];
 const api=createRoomSearchApi({trustedOrigins:()=>["http://localhost:3000"],observe:(...values)=>metrics.push(values),getService:async()=>({actor,repository:{rateLimit:async()=>({allowed:true,retryAfter:1}),search:async()=>({items:[{...item(),email:"synthetic@example.test",messageSequence:"999",identityId:"protected"}],cursor:null}),context:async()=>({targetId:item().id,items:[],olderCursor:null,newerCursor:null})}})});
 const response=await api.search(new Request("http://localhost:3000/api/search",{method:"POST",headers:{Origin:"http://localhost:3000","Content-Type":"application/json","X-Chat-Context":"private-context-token"},body:JSON.stringify({query:"fictional sensitive criteria"})}),item().id),body=await response.json();
 assert.deepEqual(Object.keys(body.result.items[0]).sort(),["createdAt","displayName","id","isOwnMessage","preview"]);
 const serial=JSON.stringify(metrics);assert(!serial.includes("sensitive"));assert(!serial.includes("private-context-token"));assert(!serial.includes("fictional-metric"));assert.equal((metrics[0]as unknown[])[0],"room-search");assert.equal((metrics[0]as unknown[])[1],200);
});
