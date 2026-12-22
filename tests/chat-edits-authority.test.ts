import assert from "node:assert/strict";
import {test,type TestContext} from "node:test";
import {RoomChatRequestError} from "../src/components/chat-messages/controller";
import {createEditProjection,editPresentation} from "../src/components/chat-messages/edit-projection";
import {createRoomSearchController} from "../src/components/chat-messages/search-controller";
import {createRoomSearchTransport} from "../src/components/chat-messages/search-transport";
import {createRoomChatTransport} from "../src/components/chat-messages/transport";

const base = Date.UTC(2026,0,1);
const statusCodes = {401:"AUTHENTICATION_REQUIRED",403:"FORBIDDEN",429:"RATE_LIMITED"};
const authority = () => createRoomChatTransport("room","context").authority(["edited"],new AbortController().signal);
const response = (status:number,body:string|null=null,after?:string) =>
  new Response(body,{status,headers:after===undefined?{}:{"Retry-After":after}});

for(const status of [401,403,429] as const){
  const code = statusCodes[status];
  for(const [format,body] of Object.entries({
    empty:null,invalid:"{",html:"<html>Proxy details</html>",text:"Proxy details",object:"{}",
    unexpected:'{"ok":true,"result":{}}',missing:'{"ok":false,"error":{}}',
    application:JSON.stringify({ok:false,error:{code,message:"Proxy details"}}),
  })){
    test("authority preserves "+status+" with "+format+" body",async t=>{
      t.mock.method(globalThis,"fetch",async()=>response(status,body,"30"));
      await assert.rejects(authority(),error=>{
        assert(error instanceof RoomChatRequestError);
        assert.equal(error.status,status);
        assert.equal(error.code,code);
        assert(!error.message.includes("Proxy details"));
        if(status===429)assert.equal(error.retryAfterMs,30000);
        return true;
      });
    });
  }
}

for(const [header,ms] of [["30",30000],["1",1000],[new Date(base+12000).toUTCString(),12000],
  [undefined,5000],["invalid",5000],["999999999",300000],["-5",5000]] as const){
  test("authority Retry-After "+header,async t=>{
    t.mock.timers.enable({apis:["Date"],now:base});
    t.mock.method(globalThis,"fetch",async()=>response(429,null,header));
    await assert.rejects(authority(),{status:429,code:"RATE_LIMITED",retryAfterMs:ms});
  });
}

const target = "00000000-0000-4000-8000-000000000001";
const edited = "00000000-0000-4000-8000-000000000002";
const cursor = "v1."+"a".repeat(60);
const original = {id:edited,body:"Original",displayName:"Author",isOwnMessage:true,
  createdAt:new Date(base).toISOString(),editToken:"b".repeat(43),
  editUntil:new Date(base+900000).toISOString(),editServerNow:new Date(base).toISOString()};
const room = {id:"room",name:"Learning",status:"active",canSend:true,canLeave:true,canManage:false,
  activeMembers:2,maxMembers:10,readOnlyMessage:null};
const fresh = {...original,editToken:"c".repeat(43),editRevision:1,body:"New version"};
const projection = {room,visibilityKey:"key",allowedIds:[edited],updatedMessages:[fresh],replyTarget:{status:"unavailable"}};
const approved = ()=>Response.json({ok:true,result:projection});
const turn = ()=>new Promise<void>(done=>setImmediate(done));

// Run the production transports, including JSON validation, with a saved page
// whose editable row falls outside the replacement window.
async function offPage(t:TestContext,firstCheck:()=>Promise<Response>){
  t.mock.timers.enable({apis:["Date","setTimeout"],now:base});
  const edits=createEditProjection(()=>Date.now()-base);
  const contexts:unknown[]=[], checks:unknown[]=[], other:string[]=[];
  let denials=0, signal:AbortSignal|undefined;
  t.mock.method(globalThis,"fetch",async(url:string,init:RequestInit)=>{
    const body=JSON.parse(String(init.body));
    if(url.endsWith("/search-context")){
      contexts.push(body);
      if(contexts.length===2)return Response.json({ok:false,error:{code:"SEARCH_CONTEXT_CURSOR_EXPIRED"}},{status:409});
      return Response.json({ok:true,result:{targetId:body.messageId,olderCursor:null,newerCursor:null,
        items:[contexts.length===1?original:{...original,id:body.messageId}]}});
    }
    if(url.endsWith("/authority")){
      checks.push(body);
      if(checks.length===1){signal=init.signal!;return firstCheck();}
      return approved();
    }
    other.push(url);
    throw Error("Unexpected mutation");
  });
  const c=createRoomSearchController(createRoomSearchTransport("room","context",edits),()=>{denials++;});
  t.after(()=>{c.dispose();assert.deepEqual(other,[]);});
  c.setReady(true);
  assert(await c.view(target,cursor,false,true));
  c.trackEditor(edited);
  let generation=0;
  const presentation=()=>{
    const s=c.getSnapshot();
    return editPresentation("edit",original,s.window?.items.find(m=>m.id===edited)??s.detachedEdit??undefined,
      generation,true,s.contextAccess);
  };
  assert.equal(presentation(),"show");
  generation=edits.invalidate();
  c.recoverSaved(target,true);
  assert.equal(presentation(),"checking");
  await turn();
  const saved={messageId:target,saved:true};
  assert.deepEqual(contexts,[{...saved,cursor},{...saved,cursor},saved]);
  const check={ids:[edited],replyTargetId:edited};
  assert.deepEqual(checks,[check]);
  const counts=()=>[contexts.length,checks.length,other.length];
  const recover=async()=>{
    assert(await c.retryContext());
    assert.deepEqual(counts(),[4,2,0]);
    assert.deepEqual(contexts[3],saved);
    assert.deepEqual(checks[1],check);
    assert.equal(presentation(),"show");
    assert.equal(c.getSnapshot().detachedEdit?.editToken,fresh.editToken);
    assert(c.getSnapshot().historical&&c.getSnapshot().readPaused);
  };
  return {c,presentation,counts,denials:()=>denials,signal,recover};
}

test("empty authority 429 keeps the cursor retired and blocks all retries for 30 seconds",async t=>{
  const {c,presentation,counts,recover}=await offPage(t,async()=>response(429,null,"30"));
  assert.equal(c.getSnapshot().contextAccess,"limited");
  assert.equal(c.getSnapshot().cooldownUntil,base+30000);
  assert.equal(presentation(),"checking");
  assert(!await c.retryContext());
  for(let i=0;i<100;i++){
    c.recoverSaved(target,true);c.contentChanged();assert(!await c.retryContext());
  }
  t.mock.timers.tick(29999);
  assert(!await c.retryContext());assert(c.getSnapshot().limited);
  t.mock.timers.tick(1);await turn();
  assert(!c.getSnapshot().limited);assert.equal(presentation(),"checking");
  assert.deepEqual(counts(),[3,1,0]);
  await recover();
});

for(const status of [401,403])test("empty authority "+status+" retires the saved operation",async t=>{
  const {c,presentation,counts,denials}=await offPage(t,async()=>response(status));
  assert.equal(denials(),1);
  assert.equal(presentation(),"withdraw");
  assert(!c.getSnapshot().historical);assert.equal(c.getSnapshot().window,null);
  assert(!await c.retryContext());
  c.setReady(true);
  assert(!await c.retryContext());
  assert.deepEqual(counts(),[3,1,0]);
});

for(const [name,fault] of Object.entries({
  "500":async()=>response(500),"502":async()=>response(502,"<html>Unavailable</html>"),
  "503":async()=>response(503),"504":async()=>response(504),
  network:async()=>{throw new TypeError("offline");},
  timeout:async()=>{throw new DOMException("timeout","TimeoutError");},
  malformed:async()=>response(200,"{"),
  missing:async()=>Response.json({ok:true,result:{...projection,updatedMessages:undefined}}),
  incomplete:async()=>Response.json({ok:true,result:{...projection,updatedMessages:[]}}),
})){
  test("off-page authority remains concealed and manually recoverable after "+name,async t=>{
    const {c,counts,presentation,recover,denials}=await offPage(t,fault);
    assert.equal(c.getSnapshot().contextAccess,"temporary");
    assert.equal(presentation(),"checking");assert.equal(denials(),0);
    assert.deepEqual(counts(),[3,1,0]);
    await recover();
  });
}

for(const action of ["deny","latest","navigate","dispose","shorter"] as const)
test("stale authority response cannot change state after "+action,async t=>{
  let release!:(result:Response)=>void;
  const pending=new Promise<Response>(resolve=>{release=resolve;});
  const {c,signal}=await offPage(t,()=>pending);
  if(action==="deny")c.deny();
  if(action==="latest")c.latest();
  if(action==="dispose")c.dispose();
  if(action==="navigate")assert(await c.view("other"));
  if(action==="shorter"){
    t.mock.method(globalThis,"fetch",async()=>response(429,null,"60"));
    assert(!await c.view("other"));
    assert.equal(c.getSnapshot().cooldownUntil,base+60000);
  }
  assert(signal?.aborted);
  const snapshot=c.getSnapshot();
  release(action==="shorter"?response(429,null,"1"):approved());
  await turn();assert.equal(c.getSnapshot(),snapshot);
});
