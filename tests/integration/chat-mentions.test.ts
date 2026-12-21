import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import {replyEnvironment,replyFixture,replySecret} from "../chat-reply-test-helpers";
import {ownChatMembership} from "../chat-test-helpers";
import {createRoomGroupNotificationStore} from "../../realtime/src/notifications/room-group-store";
import {createRoomNotificationPreferenceRepository} from "../../src/lib/chat-rooms/notification-repository";
import {createMessagingRepository} from "../../src/lib/messaging/repository";
import {createRoomSearchRepository} from "../../src/lib/chat-rooms/search-repository";
import {createRoomUnreadRepository} from "../../src/lib/chat-rooms/unread-repository";
import {withChatRoomTransaction} from "../../src/lib/chat-rooms/transactions";
import {mentionCodec} from "../../src/lib/chat-rooms/mentions";

test("structured room mentions",async t=>{
  const f=await replyFixture(t);
  replyEnvironment(t,{CHAT_MESSAGE_MENTIONS_ENABLED:"true"});
  const blocks=createMessagingRepository(f.pool),store=createRoomGroupNotificationStore(f.pool);
  const prefs=createRoomNotificationPreferenceRepository(f.pool,{secret:replySecret});
  const targets=(id:string)=>store.recipients([id],[f.peer.userId]);
  const unread=createRoomUnreadRepository(f.pool,{secret:replySecret});
  await f.pool.query(`UPDATE "user" SET name=CASE WHEN id=$1 THEN 'Fictional Alex' ELSE 'Fictional Rowan' END WHERE id=ANY($2::text[])`,[f.peer.userId,[f.peer.userId,f.viewer.userId]]);
  const make=async()=>{
    const roomId=(await f.make()).id;
    const parent=(await f.send(f.p,roomId,"Original")).message;
    await f.send(f.v,roomId,"Other author");
    const context=(await f.web.openShell(f.o,{roomId})).context;
    const suggest=(query="")=>f.web.suggest(f.o,{roomId,context,query,limit:10});
    const [alex]=await suggest("alex");
    assert.equal(alex.label,"Fictional Alex");
    const input={roomId,context,body:"\u{1f600} @Participant @Participant",mentions:[{start:3,end:15,reference:alex.reference},{start:16,end:28,reference:alex.reference}],clientMessageId:randomUUID(),replyToMessageId:parent.id};
    const send=()=>f.web.send(f.o,{...input,clientMessageId:randomUUID()});
    const update=async(mode:"mentions"|"enabled"|"muted",muteFor?:3600)=>{
      const current=await prefs.getRoom(f.p,{roomId});
      return prefs.updateRoom(f.p,{roomId,context:current.context,preferences:{revision:current.revision,mode,muteFor}});
    };
    return {input,suggest,send,update,roomId};
  };
  await t.test("R48 room authority reports the static cap and enforces it without exposing remaining allowance",async sub=>{
    replyEnvironment(sub,{CHAT_MESSAGE_MAX_MENTIONS:"3",CHAT_MENTION_RECIPIENT_LIMIT:"30"});
    const {roomId,input,suggest}=await make();
    const view=async()=>(await f.web.open(f.o,{roomId})).page.room;
    assert.equal((await view()).mentionRecipientLimit,3);
    const [rowan]=await suggest("Rowan"),[alex]=await suggest("Alex");
    assert.notEqual(alex.reference,input.mentions[0].reference);
    process.env.CHAT_MENTION_RECIPIENT_LIMIT="1";
    assert.equal((await view()).mentionRecipientLimit,1);
    const withSecond=(reference:string)=>({...input,mentions:[input.mentions[0],{...input.mentions[1],reference}]});
    await assert.rejects(f.web.send(f.o,withSecond(rowan.reference)),{code:"MENTION_UNAVAILABLE"});
    assert.equal((await f.web.open(f.o,{roomId})).page.items.length,2);
    const message=(await f.web.send(f.o,withSecond(alex.reference))).message;
    assert.equal(message.mentions?.length,2);
    const alerts=await targets(message.id);
    assert.equal(alerts.length,1);assert.equal(alerts[0].payload.kind,"mention");
    assert.equal((await view()).mentionRecipientLimit,1);
    process.env.CHAT_MESSAGE_MAX_MENTIONS="invalid";
    const disabled=await view();
    assert.equal(disabled.mentionsEnabled,undefined);
    assert.equal(disabled.mentionRecipientLimit,undefined);
  });
  await t.test("room and actor scoping, canonical replay, repeated mentions and atomic replies",async()=>{
    const {input,suggest,roomId}=await make();
    assert.equal((await suggest()).length,2);
    await assert.rejects(f.web.suggest(f.x,{...{roomId,context:input.context},query:"",limit:10}),{code:"UNAVAILABLE"});
    const other=await make();
    await assert.rejects(async()=>f.web.send(f.o,{...input,roomId:other.roomId,context:other.input.context}),{code:"MENTION_UNAVAILABLE"});
    const message=(await f.web.send(f.o,input)).message;
    assert.equal(message.mentions?.length,2);assert.equal(message.replyTo?.status,"available");
    const alert=await targets(message.id);
    assert.equal(alert.length,1);assert.equal(alert[0].payload.kind,"mention");
    const read=async()=> (await f.web.open(f.p,{roomId})).page.items.find(m=>m.id===message.id)!;
    assert((await read()).mentions?.every(m=>m.isCurrentUser));
    const fresh=(await suggest("Alex"))[0].reference;
    assert((await f.web.send(f.o,{...input,mentions:input.mentions.map(m=>({...m,reference:fresh}))})).idempotent);
    for(const mentions of [[],input.mentions.slice(1),input.mentions.map(m=>({...m,reference:""}))]){
      if(mentions.length===2)mentions[0].reference=mentions[1].reference=(await suggest("Rowan"))[0].reference;
      await assert.rejects(f.web.send(f.o,{...input,mentions}),{code:"IDEMPOTENCY_CONFLICT"});
    }
    const stored=await f.pool.query('SELECT "mentionRecipients",body FROM chat_room_message WHERE "clientMessageId"=$1',[input.clientMessageId]);
    assert.deepEqual(stored.rows,[{mentionRecipients:[f.peer.identityId],body:input.body}]);
    const quote=(await f.send(f.o,roomId,"A plain reply",message.id)).message;
    assert(!JSON.stringify(quote).includes("Fictional Alex"));
    assert.equal((await targets(quote.id))[0].payload.kind,undefined);
    await blocks.blockUser(f.v,f.peer.userId);
    try{
      const hidden=(await f.web.open(f.v,{roomId})).page.items.find(m=>m.id===message.id)!;
      assert.equal(hidden.mentions?.[0].label,"Participant");
      assert(!JSON.stringify(hidden).includes("Fictional Alex"));
      const search=createRoomSearchRepository(f.pool,{secret:replySecret}),context=(await f.web.openShell(f.v,{roomId})).context;
      const results=await search.search(f.v,{roomId,context,criteria:{query:"Alex"}});
      assert.equal(results.items.length,0);
      const window=await search.context(f.v,{roomId,context,messageId:message.id});
      assert(!JSON.stringify(window).includes("Fictional Alex"));
    }finally{await blocks.unblockUser(f.v,f.peer.userId);}
    await f.remove(roomId,message.id);
    assert.equal((await read()).mentions,undefined);assert.deepEqual(await targets(message.id),[]);
  });
  await t.test("mentions only, temporary and permanent mute, global veto and no quoted contribution",async()=>{
    const {update,send,roomId}=await make();
    await update("mentions");
    const context=(await f.web.openShell(f.p,{roomId})).context;
    const before=BigInt((await unread.get(f.p,{roomId,context})).count);
    const direct=(await send()).message;
    assert.equal(BigInt((await unread.get(f.p,{roomId,context})).count),before+BigInt(1));
    assert.equal((await targets(direct.id)).length,1);
    assert.equal((await targets((await f.send(f.o,roomId,"@Fictional Alex",direct.id)).message.id)).length,0);
    const timed=await update("muted",3600);assert(timed.muted);assert.equal(timed.mode,"mentions");
    assert.equal((await targets((await send()).message.id)).length,0);
    await f.pool.query(`UPDATE chat_room_notification_preference SET "muteUntil"=clock_timestamp()-interval '1 second' WHERE "roomId"=$1`,[roomId]);
    assert.equal((await targets((await send()).message.id)).length,1);
    await update("muted");assert.equal((await targets((await send()).message.id)).length,0);
    await update("enabled");
    const global=await prefs.getGlobal(f.p);
    const off=await prefs.updateGlobal(f.p,{revision:global.revision,enabled:false,content:"generic",sound:false});
    assert.equal((await targets((await send()).message.id)).length,0);
    await prefs.updateGlobal(f.p,{revision:off.revision,enabled:true,content:"generic",sound:false});

  });
  await t.test("expiry and departure reject new sends but never duplicate a committed submission",async()=>{
    const {roomId,input,send}=await make();
    await f.web.send(f.o,input);
    const expired=await withChatRoomTransaction(f.pool,f.o,{roomId},async tx=>mentionCodec(replySecret,f.o,roomId).suggest({...tx,context:{...tx.context,now:tx.context.now-700000}},"Alex",1));
    const stale={...input,mentions:input.mentions.map(m=>({...m,reference:expired[0].reference}))};
    assert((await f.web.send(f.o,stale)).idempotent);
    await assert.rejects(f.web.send(f.o,{...stale,clientMessageId:randomUUID()}),{code:"MENTION_UNAVAILABLE"});
    const member=ownChatMembership(await f.core.getMembership(f.p,{roomId}));
    const [left,sent]=await Promise.allSettled([f.core.leaveRoom(f.p,{roomId,expectedGeneration:member.membershipGeneration,expectedVersion:member.version}),send()]);
    assert.equal(left.status,"fulfilled");
    if(sent.status==="rejected")assert.equal(sent.reason.code,"MENTION_UNAVAILABLE");
    await assert.rejects(send(),{code:"MENTION_UNAVAILABLE"});
    const replay=await f.web.send(f.o,input);
    assert(replay.idempotent);assert.equal(replay.message.mentions?.[0].label,"Participant");
    const former=ownChatMembership(await f.core.getMembership(f.p,{roomId}));
    await f.core.joinRoom(f.p,{roomId,expectedGeneration:former.membershipGeneration});
    assert.equal((await targets(replay.message.id)).length,0);
    await assert.rejects(send(),{code:"MENTION_UNAVAILABLE"});
  });
  await t.test("ambiguous names, account restrictions and disabled creation fail closed",async()=>{
    const {roomId,input,send,suggest}=await make();
    const saved=await send();
    await f.pool.query(`UPDATE "user" SET name='Fictional Alex' WHERE id=$1`,[f.viewer.userId]);
    assert.deepEqual(await suggest(),[]);await assert.rejects(send(),{code:"MENTION_UNAVAILABLE"});
    await f.pool.query(`UPDATE "user" SET name='Fictional Rowan' WHERE id=$1`,[f.viewer.userId]);
    await f.pool.query('UPDATE "user" SET banned=true WHERE id=$1',[f.peer.userId]);
    assert.deepEqual(await suggest("Alex"),[]);await assert.rejects(send(),{code:"MENTION_UNAVAILABLE"});
    await f.pool.query('UPDATE "user" SET banned=false WHERE id=$1',[f.peer.userId]);
    process.env.CHAT_MESSAGE_MENTIONS_ENABLED="false";
    try{
      await assert.rejects(send(),{code:"MENTION_UNAVAILABLE"});
      assert((await f.web.open(f.o,{roomId})).page.items.find(m=>m.id===saved.message.id)?.mentions);
      await f.web.send(f.o,{...input,mentions:undefined});
    }finally{process.env.CHAT_MESSAGE_MENTIONS_ENABLED="true";}
  });
  await t.test("forged references, hard recipient cap, and a durable independent suggestion budget",async sub=>{
    const {input,roomId,suggest}=await make();
    const reference=input.mentions[0].reference;
    const forged=(reference[0]==="b"?"a":"b")+reference.slice(1);
    await assert.rejects(async()=>f.web.send(f.o,{...input,mentions:[{...input.mentions[0],reference:forged}]}),{code:"MENTION_UNAVAILABLE"});
    const [{reference:second}]=await suggest("Rowan");
    replyEnvironment(sub,{CHAT_MESSAGE_MENTIONS_ENABLED:"true",CHAT_MESSAGE_MAX_MENTIONS:"1",CHAT_MENTION_SEARCH_REQUEST_LIMIT:"1"});
    await assert.rejects(f.web.send(f.o,{...input,mentions:[input.mentions[0],{...input.mentions[1],reference:second}]}),{code:"MENTION_UNAVAILABLE"});
    assert.equal((await f.web.open(f.o,{roomId})).room.mentionRecipientLimit,1);
    const limits=await Promise.all([1,2].map(()=>f.web.rateLimit(f.o,{action:"mention-search"})));
    assert.equal(limits.filter(r=>r.allowed).length,1);
    assert(limits.some(r=>!r.allowed&&r.retryAfter>0));
    assert((await f.web.rateLimit(f.o,{action:"message-send"})).allowed);
    assert.equal((await f.web.open(f.o,{roomId})).page.items.length,2);
  });
  await t.test("both block directions reject new sends and serialize concurrent creation",async()=>{
    const room=await f.make(),roomId=room.id;
    await f.send(f.p,roomId,"Participant");
    const context=(await f.web.openShell(f.v,{roomId})).context;
    const suggest=()=>f.web.suggest(f.v,{roomId,context,query:"Alex",limit:1});
    const [{reference}]=await suggest();
    const send=()=>f.web.send(f.v,{roomId,context,body:"@Participant",mentions:[{start:0,end:12,reference}],clientMessageId:randomUUID()});
    for(const [actor,userId] of [[f.p,f.viewer.userId],[f.v,f.peer.userId]] as const){
      const [block,sent]=await Promise.allSettled([blocks.blockUser(actor,userId),send()]);
      assert.equal(block.status,"fulfilled");
      try{
        if(sent.status==="rejected")assert.equal(sent.reason.code,"MENTION_UNAVAILABLE");
        else assert.deepEqual(await targets(sent.value.message.id),[]);
        assert.deepEqual(await suggest(),[]);await assert.rejects(send(),{code:"MENTION_UNAVAILABLE"});
      }finally{await blocks.unblockUser(actor,userId);}
    }
  });
  await t.test("content cannot be fragmented with a selected token or consume accepted allowance",async sub=>{
    const {input,roomId}=await make();
    replyEnvironment(sub,{CHAT_MESSAGE_MENTIONS_ENABLED:"true",CHAT_CONTENT_CONTROLS_ENABLED:"true",CHAT_CONTENT_PROHIBITED_PHRASES_JSON:'["forbidden"]'});
    const before=await f.pool.query('SELECT "nextMessageSequence" FROM chat_room WHERE id=$1',[roomId]);
    await assert.rejects(f.web.send(f.o,{...input,body:"for@Participantbidden",mentions:[input.mentions[0]]}),error=>error instanceof Error && "decision" in error && (error.decision as {reason:string}).reason==="CONTENT_PHRASE");
    assert.deepEqual((await f.pool.query('SELECT "nextMessageSequence" FROM chat_room WHERE id=$1',[roomId])).rows,before.rows);
    assert.equal((await f.pool.query('SELECT 1 FROM chat_room_content_acceptance WHERE "roomId"=$1',[roomId])).rowCount,0);
  });
  await t.test("direct SQL rejects overlapping or unrelated positions without advancing sequence",async()=>{
    const {roomId}=await make();
    const sequence=async()=> (await f.pool.query('SELECT "nextMessageSequence" FROM chat_room WHERE id=$1',[roomId])).rows[0];
    const before=await sequence();
    const admission=ownChatMembership(await f.core.getMembership(f.p,{roomId})).joinedAt;
    const span={at:0,id:f.peer.identityId,admission};
    for(const spans of [[span,span],[{...span,at:2}],[{...span,id:f.outside.identityId}]]){
      await assert.rejects(f.pool.query(`INSERT INTO chat_room_message ("roomId","senderIdentityId","senderMembershipGeneration",body,"mentionSpans") VALUES ($1,$2,0,'@Participant',$3)`,[roomId,f.owner.identityId,JSON.stringify(spans)]),{code:"23514"});
    }
    assert.deepEqual(await sequence(),before);
  });
});

test("concurrent contributions across rooms share one durable allowance",async t=>{
  const f=await replyFixture(t);
  replyEnvironment(t,{CHAT_MESSAGE_MENTIONS_ENABLED:"true",CHAT_MENTION_RECIPIENT_LIMIT:"2"});
  await f.pool.query(`UPDATE "user" SET name='Fictional Peer' WHERE id=$1`,[f.peer.userId]);
  const rooms=await Promise.all([f.make(),f.make()]);
  const inputs=await Promise.all(rooms.map(async({id:roomId})=>{
    await f.send(f.p,roomId,"Source");
    const context=(await f.web.openShell(f.o,{roomId})).context;
    const [{reference}]=await f.web.suggest(f.o,{roomId,context,limit:1,query:""});
    return {roomId,context,body:"@Participant",mentions:[{start:0,end:12,reference}]};
  }));
  const outcomes=await Promise.allSettled(Array.from({length:6},(_,i)=>f.web.send(f.o,{...inputs[i%2],clientMessageId:randomUUID()})));
  for(const outcome of outcomes)if(outcome.status==="rejected")assert.equal(outcome.reason.code,"MENTION_LIMIT");
  assert.equal(outcomes.filter(o=>o.status==="fulfilled").length,2);
});
