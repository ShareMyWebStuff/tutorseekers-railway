import assert from "node:assert/strict";
import {test} from "node:test";
import {randomUUID} from "node:crypto";
import {reactionLimit,reactionRate} from "../src/lib/chat-rooms/reactions";
import {createRoomMessageApi,type RoomMessageApiService} from "../src/lib/chat-rooms/message-api";
import {isReactionCode,reactions} from "../shared/chat-room-reactions";
import {createReactionController,parseReactions} from "../src/components/chat-messages/reaction-controller";
import {createRoomSubscriptionManager} from "../realtime/src/messaging/room-manager";
import type {RoomSubscriptionAcknowledgement} from "../shared/realtime";
import {createDatabaseRealtimeEvent} from "../shared/server/realtime-event-publisher";
import {parseDatabaseRealtimeNotification,realtimeNotificationChannel} from "../shared/realtime/database-events";
import {createEventDispatcher} from "../realtime/src/notifications/dispatcher";
import {createLogger} from "../realtime/src/logger";

const roomId=randomUUID(),messageId=randomUUID(),revision="v1."+"a".repeat(50);
const item={id:messageId,revision,canAdd:true,reactions:[{code:"love",count:1,selected:false}]};
const data={ok:true,items:[item]};
const turn=()=>new Promise<void>(resolve=>setImmediate(resolve));

test("stable positive allowlist and strict opt-in, selection and rate bounds",()=>{
  const env=process.env;
  try{
    process.env={...env};delete process.env.CHAT_MESSAGE_REACTIONS_ENABLED;delete process.env.CHAT_MESSAGE_MAX_REACTIONS_PER_USER;
    assert.equal(reactionLimit(),0);process.env.CHAT_MESSAGE_REACTIONS_ENABLED="true";assert.equal(reactionLimit(),3);
    assert.deepEqual(reactions.map(r=>r.code),["understood","love","celebrate","applause","helpful","thinking"]);
    for(const r of reactions)assert(isReactionCode(r.code));
    for(const bad of ["👍","Love","like","__proto__",{},null])assert(!isReactionCode(bad));
    for(let n=1;n<=6;n++){process.env.CHAT_MESSAGE_MAX_REACTIONS_PER_USER=String(n);assert.equal(reactionLimit(),n);}
    for(const value of ["","0","01"," 1","7","2.5","-1","5x","NaN"]){
      process.env.CHAT_MESSAGE_MAX_REACTIONS_PER_USER=value;assert.equal(reactionLimit(),0);
    }
    for(const raw of ["01","0","301","300 ","","100","1","300"]){
      process.env.CHAT_MESSAGE_REACTION_LIMIT_PER_MINUTE=raw;
      assert.equal(reactionRate(),["100","1","300"].includes(raw)?Number(raw):60);
    }
  }finally{process.env=env;}
});

test("deny hidden, duplicate, unexpected, unsorted or malformed batch fields",()=>{
  const parse=(items:unknown[])=>parseReactions({ok:true,items},[messageId,roomId]);
  assert(parse([item]));
  assert(!parse([item,item]));
  for(const field of [{id:randomUUID()},{identityId:"private"},{canAdd:"yes"},{revision:""},{reactions:null}])assert(!parse([{...item,...field}]));
  const [entry]=item.reactions;
  for(const list of [[entry,entry],[entry,{...entry,code:"understood"}],[{...entry,count:0}],[{...entry,code:"other"}],
    [{...entry,selected:1}],[{...entry,reactor:"private"}]])assert(!parse([{...item,reactions:list}]));
});

test("trusted origin, strict requests, separate mutation allowance and Retry-After",async()=>{
  const origin="http://localhost:3355",lanes:string[]=[];
  const api=createRoomMessageApi({trustedOrigins:()=>[origin],async getService(){
    return {actor:{},repository:{rateLimit:async(_:unknown,{action}:{action:string})=>{
      lanes.push(action);return {allowed:lanes.length<=3,retryAfter:4};
    },setReaction:async()=>true}} as unknown as RoomMessageApiService;
  }});
  const command={messageId,selected:true,code:"helpful",revision};
  const send=(body:unknown,site=origin)=>api.setReaction(new Request(origin+"/reactions/change",{method:"POST",
    headers:{Origin:site,"Content-Type":"application/json","X-Chat-Context":revision},body:JSON.stringify(body)}),roomId);
  assert.equal((await send(command,"https://other.invalid")).status,403);
  assert.equal((await send({...command,code:"❤️"})).status,400);
  assert.equal((await send({...command,actor:roomId})).status,400);
  const ok=await send(command);assert.equal(ok.status,200);assert.match(ok.headers.get("Cache-Control")!,/no-store/);
  const limited=await send(command);assert.equal(limited.status,429);assert.equal(limited.headers.get("Retry-After"),"4");
  assert.deepEqual(lanes,Array(4).fill("reaction-write"));
});

test("bounded reconciliation makes progress under bursts, fences stale reads and ignores duplicate clicks",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const requests:((response:Response)=>void)[]=[],bodies:unknown[]=[];
  const controller=createReactionController(roomId,revision,randomUUID(),(_,init)=>new Promise(resolve=>{
    requests.push(resolve);bodies.push(JSON.parse(String(init?.body)));
  }));
  controller.setWindow([messageId]);controller.changed();assert.equal(requests.length,0);
  void controller.start();
  for(let i=0;i<100;i++)controller.changed();
  requests[0](Response.json(data));await turn();
  assert.equal(controller.getSnapshot().items.length,1);
  t.mock.timers.tick(601);assert.equal(requests.length,2);
  controller.retire();requests[1](Response.json(data));await turn();
  assert.equal(controller.getSnapshot().items.length,0);
  t.mock.timers.tick(151);requests[2](Response.json(data));await turn();
  void controller.choose(messageId,"love");void controller.choose(messageId,"love");
  assert.equal(requests.length,4);assert.deepEqual(bodies[3],{messageId,code:"love",selected:true,revision});
  requests[3](Response.json({ok:true,changed:true}));await turn();
  t.mock.timers.tick(151);requests[4](Response.json({ok:true,items:[{...item,reactions:[{code:"love",count:2,selected:true}]}]}));
  await turn();void controller.choose(messageId,"love");
  assert.deepEqual(bodies[5],{messageId,code:"love",selected:false,revision});
  controller.stop();requests[5](Response.json({ok:true,changed:true}));await turn();
  assert.deepEqual(controller.getSnapshot().items,[]);
});

test("mutation cooldown survives restart, hints coalesce and no rejected command is replayed",async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now:10000});
  let writes=0,reads=0;
  const scope=randomUUID();
  const make=()=>createReactionController(roomId,revision,scope,async(_,init)=>{
    if(JSON.parse(String(init?.body)).ids){reads++;return Response.json(data);}
    writes++;return new Response("",{status:429,headers:{"Retry-After":"2"}});
  });
  const first=make();first.setWindow([messageId]);await first.start();
  await first.choose(messageId,"thinking");first.stop();
  const next=make();next.setWindow([messageId]);await next.start();
  assert(next.getSnapshot().sendBlocked);
  for(let n=0;n<100;n++){next.changed();void next.choose(messageId,"thinking");}
  t.mock.timers.tick(2001);await turn();
  assert.equal(writes,1);assert.equal(reads,3);assert(!next.getSnapshot().sendBlocked);
  next.retire();assert.deepEqual(next.getSnapshot().items,[]);next.stop();
});

test("100 reaction routes for one message produce one in-flight and one unioned follow-up",async()=>{
  const batches:number[]=[];
  const dispatcher=createEventDispatcher({concurrency:2,queueMax:4,logger:createLogger("error"),async reconcile(){assert.fail();},
    handlers:{"session.revoked":async()=>{},"user.access_changed":async()=>{},
      "chat.room.reactions_changed":async(_,routes)=>{batches.push(routes!.length);}}});
  for(let n=0;n<100;n++)assert(dispatcher.dispatch(createDatabaseRealtimeEvent({type:"chat.room.reactions_changed",roomId,messageId,routeId:randomUUID()})));
  assert.equal(dispatcher.getDiagnostics().pending,1);
  await turn();await dispatcher.stop();
  assert.deepEqual(batches,[1,99]);
});

test("R53 eligibility and ordinary routes never replace each other in the bounded dispatcher",async()=>{
  const eligibility=createDatabaseRealtimeEvent({type:"chat.room.reaction_eligibility_changed",roomId,messageId});
  const ordinary=createDatabaseRealtimeEvent({type:"chat.room.reactions_changed",roomId,messageId,routeId:randomUUID()});
  for(const extra of [{routeId:randomUUID()},{caseId:randomUUID()},{reason:"private"},{reactorIdentityId:randomUUID()}])
    assert(!parseDatabaseRealtimeNotification(realtimeNotificationChannel,JSON.stringify({...eligibility,...extra})).ok);
  const calls:string[]=[];
  const dispatcher=createEventDispatcher({concurrency:1,queueMax:3,logger:createLogger("error"),async reconcile(){assert.fail();},
    handlers:{"session.revoked":async()=>{},"user.access_changed":async()=>{},
      "chat.room.reaction_eligibility_changed":async()=>{calls.push("reset");},
      "chat.room.reactions_changed":async()=>{calls.push("ordinary");}}});
  for(const event of [ordinary,ordinary,eligibility,ordinary,eligibility])assert(dispatcher.dispatch(event));
  assert.equal(dispatcher.getDiagnostics().pending,2);
  await turn();await dispatcher.stop();
  assert.deepEqual(calls,["ordinary","reset","ordinary"]);
});

test("strict internal events and batched session routing exclude revoked, expired and replaced grants",async t=>{
  const event=createDatabaseRealtimeEvent({type:"chat.room.reactions_changed",roomId,messageId,routeId:randomUUID()});
  assert.deepEqual(parseDatabaseRealtimeNotification(realtimeNotificationChannel,JSON.stringify(event)),{ok:true,event});
  assert(!parseDatabaseRealtimeNotification(realtimeNotificationChannel,JSON.stringify({...event,body:"Private"})).ok);
  const sent:unknown[]=[];
  const manager=createRoomSubscriptionManager({
    isHealthy:()=>true,async join(){},async leave(){},
    emit(socket,name,value){if(name==="chat:room:reactions-changed")sent.push({socket,value});},
    async lookup(){return {role:"student",fence:"current",sessionExpiresAt:Date.now()+60000,expiresAt:null,visibilityKey:"safe",visibleSequence:"1",canSend:true,relatedUserIds:[]};}
  });
  t.after(()=>manager.stop());
  const viewers=["first","second","revoked","expired","blocked","replaced"].map(userId=>({userId,subscriptionId:randomUUID()}));
  for(const {userId,subscriptionId} of viewers){
    manager.register({userId,socketId:userId,sessionId:userId,role:"student",isCurrent:()=>true});
    assert((await new Promise<RoomSubscriptionAcknowledgement>(resolve=>manager.subscribe(userId,{roomId,subscriptionId},resolve))).ok);
  }
  await manager.pinsChanged(roomId,messageId,async(room,id,sessions)=>{
    assert.equal(room,roomId);assert.equal(id,messageId);assert.equal(sessions.length,6);
    manager.invalidateMembership(roomId,"revoked");
    return sessions.filter(user=>user!=="blocked").map(userId=>({userId,sessionId:userId,role:"student" as const,
      fence:userId==="replaced"?"other":"current",sessionExpiresAt:userId==="expired"?0:Date.now()+60000}));
  },[randomUUID()]);
  assert.deepEqual(sent,viewers.slice(0,2).map(({userId,subscriptionId})=>({socket:userId,value:{version:1,roomId,subscriptionId}})));
});
