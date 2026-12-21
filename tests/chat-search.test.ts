import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { validateRoomSearch, searchEndExclusive } from "../src/lib/chat-rooms/search-validation";
import { RoomSearchInputError, type RoomSearchPage, type RoomSearchResult, type RoomSearchWindow } from "../src/lib/chat-rooms/search-types";
import { createRoomSearchController, type SearchTransport } from "../src/components/chat-messages/search-controller";
import { SearchPreview } from "../src/components/chat-messages/search-panel";
import { RoomChatRequestError } from "../src/components/chat-messages/controller";
import { createRoomSearchApi } from "../src/lib/chat-rooms/search-api";
import { createMessagingActorResolver } from "../src/lib/messaging/actor";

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
test("context work preserves historical mode across closure and invalidation and retires replaced windows",async()=>{
  const d=deferred<RoomSearchWindow>();let aborted:AbortSignal|undefined;const f=fixture({context:(id,_c,s)=>{aborted=s;return d.promise;}});const work=f.c.view(item().id);assert(f.c.getSnapshot().historical);f.c.close();assert(aborted?.aborted);d.resolve({targetId:item().id,items:[],olderCursor:null,newerCursor:null});await work;assert.equal(f.c.getSnapshot().window,null);assert(f.c.getSnapshot().historical);f.c.latest();assert(!f.c.getSnapshot().historical);f.c.dispose();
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
