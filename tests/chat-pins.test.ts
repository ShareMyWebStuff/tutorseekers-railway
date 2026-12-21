import assert from "node:assert/strict";
import {test} from "node:test";
import {randomUUID} from "node:crypto";
import {pinLimit} from "../src/lib/chat-rooms/pins";
import {roomReplyPreview} from "../shared/chat-room-replies";
import {isPinList} from "../shared/chat-room-pins";
import {createPinController} from "../src/components/chat-messages/pin-controller";
import {createRoomMessageApi} from "../src/lib/chat-rooms/message-api";
import {MessagingError} from "../src/lib/messaging/types";
import {createRoomSubscriptionManager} from "../realtime/src/messaging/room-manager";
import type {RoomSubscriptionAcknowledgement} from "../shared/realtime";
import {createDatabaseRealtimeEvent} from "../shared/server/realtime-event-publisher";
import {parseDatabaseRealtimeNotification,realtimeNotificationChannel} from "../shared/realtime/database-events";

const roomId=randomUUID(),messageId=randomUUID(),revision="v1."+"a".repeat(50);
const item={id:messageId,preview:"Homework",displayName:"Teacher",createdAt:new Date().toISOString()};

test("pins require explicit opt-in and a strict 1 through 20 limit",()=>{
  const env=process.env;
  try{
    process.env={...env};delete process.env.CHAT_ROOM_PINS_ENABLED;delete process.env.CHAT_ROOM_MAX_PINNED_MESSAGES;
    assert.equal(pinLimit(),0);process.env.CHAT_ROOM_PINS_ENABLED="true";assert.equal(pinLimit(),5);
    for(let n=1;n<=20;n++){process.env.CHAT_ROOM_MAX_PINNED_MESSAGES=String(n);assert.equal(pinLimit(),n);}
    for(const value of ["","0","01"," 1","21","1.5","-1","5x","NaN"]) {
      process.env.CHAT_ROOM_MAX_PINNED_MESSAGES=value;assert.equal(pinLimit(),0);
    }
  }finally{process.env=env;}
});

test("compact previews preserve Unicode and plain text. Private fields, duplicates and oversized responses fail closed",()=>{
  assert.equal(roomReplyPreview("   A\n<B>  "),"A <B>");
  assert.equal(roomReplyPreview("\u{1F4DA}".repeat(161)),"\u{1F4DA}".repeat(160));
  assert(isPinList({items:[item],revision}));
  for(const invalid of [{items:[item,item]},{items:[{...item,identityId:randomUUID()}]},{items:[item],count:2},
    {items:[{...item,preview:"a".repeat(161)}]},{items:Array.from({length:21},()=>({...item,id:randomUUID()}))}])
    assert(!isPinList(invalid));
});

test("HTTP pins require trusted origin, authentication and private responses",async()=>{
  const origin="http://localhost:3355",path=origin+"/api/chat-rooms/"+roomId+"/pins";
  let checks=0;
  const api=createRoomMessageApi({trustedOrigins:()=>[origin],async getService(){checks++;throw new MessagingError("AUTHENTICATION_REQUIRED");}});
  const request=(site:string)=>new Request(path,{method:"POST",headers:{Origin:site,"Content-Type":"application/json"},body:"{}"});
  assert.equal((await api.setPin(request("https://untrusted.invalid"),roomId)).status,403);assert.equal(checks,0);
  for(const response of [await api.pins(new Request(path),roomId),await api.setPin(request(origin),roomId)]){
    assert.equal(response.status,401);assert.match(response.headers.get("Cache-Control")??"",/no-store/);
  }
});

test("duplicate and delayed hints coalesce. Moderation, disconnect and room changes retire stale requests",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const requests:((value:Response)=>void)[]=[];
  const controller=createPinController(roomId,revision,()=>new Promise(resolve=>requests.push(resolve)));
  const answer=async(index:number,items:typeof item[])=>{
    requests[index](Response.json({ok:true,pins:{items,revision}}));
    await new Promise<void>(resolve=>setImmediate(resolve));
  };
  controller.changed();t.mock.timers.tick(200);assert.equal(requests.length,0);
  void controller.start();
  for(let n=0;n<50;n++)controller.changed();
  await answer(0,[item]);assert.deepEqual(controller.getSnapshot().items,[]);
  t.mock.timers.tick(200);assert.equal(requests.length,2);
  await answer(1,[item]);assert.deepEqual(controller.getSnapshot().items,[item]);
  controller.changed();t.mock.timers.tick(200);controller.retire();
  assert.deepEqual(controller.getSnapshot().items,[]);
  t.mock.timers.tick(200);await answer(3,[]);await answer(2,[item]);assert.deepEqual(controller.getSnapshot().items,[]);
  controller.changed();t.mock.timers.tick(200);controller.stop();await answer(4,[item]);
  assert.deepEqual(controller.getSnapshot().items,[]);
  void controller.start();await answer(5,[item]);assert.deepEqual(controller.getSnapshot().items,[item]);
  controller.stop();assert.equal(controller.getSnapshot().revision,undefined);
});

test("strict internal events and batched session routing exclude revoked, expired and replaced grants",async t=>{
  const event=createDatabaseRealtimeEvent({type:"chat.room.pins_changed",roomId,messageId});
  assert.deepEqual(parseDatabaseRealtimeNotification(realtimeNotificationChannel,JSON.stringify(event)),{ok:true,event});
  assert(!parseDatabaseRealtimeNotification(realtimeNotificationChannel,JSON.stringify({...event,body:"Private"})).ok);
  const sent:unknown[]=[];
  const manager=createRoomSubscriptionManager({
    isHealthy:()=>true,async join(){},async leave(){},
    emit(socket,name,value){if(name==="chat:room:pins-changed")sent.push({socket,value});},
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
  });
  assert.deepEqual(sent,viewers.slice(0,2).map(({userId,subscriptionId})=>({socket:userId,value:{version:1,roomId,subscriptionId}})));
});
