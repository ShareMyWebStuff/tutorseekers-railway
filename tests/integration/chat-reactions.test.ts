import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test,type TestContext} from "node:test";
import {replyEnvironment,replyFixture,replySecret} from "../chat-reply-test-helpers";
import {createMemberManagementRepository} from "../../src/lib/chat-rooms/member-management-repository";
import {createMessagingRepository} from "../../src/lib/messaging/repository";
import {createRoomNotificationStore} from "../../realtime/src/notifications/room-store";
import {ReactionCapacityError,reactionBatchSql} from "../../src/lib/chat-rooms/reactions";
import {parseDatabaseRealtimeNotification,realtimeNotificationChannel} from "../../shared/realtime/database-events";
import {reactions,type ReactionCode} from "../../shared/chat-room-reactions";

async function fixture(t:TestContext){
  replyEnvironment(t,{CHAT_MESSAGE_REACTIONS_ENABLED:"true",CHAT_MESSAGE_MAX_REACTIONS_PER_USER:"3"});
  const f=await replyFixture(t),room=await f.make(),roomId=room.id;
  const messageId=(await f.send(f.p,roomId,"Lesson feedback")).message.id;
  const scope=async(actor:typeof f.v)=>({roomId,context:(await f.web.openShell(actor,{roomId})).context});
  const viewer=await scope(f.v);
  const read=async(actor=f.v,ids=[messageId])=>(await f.web.reactions(actor,{...await scope(actor),ids})).items;
  const token=async(actor=f.v)=>{const revision=(await read(actor))[0]?.revision;assert(revision);return revision;};
  const write=(revision:string,selected=true,code:ReactionCode="helpful")=>f.web.setReaction(f.v,{...viewer,messageId,revision,selected,code});
  const report=async(category:"harassment"|"child_safeguarding",second=false)=>f.moderation.report(second?f.o:f.v,{
    ...second?await scope(f.o):viewer,messageId,report:{category,clientReportId:randomUUID(),information:"Fictional report"}});
  return {...f,room,roomId,messageId,scope,read,write,token,report,original:viewer};
}

test("two tabs and delayed requests respect each code's latest transition, with no chat side effects",async t=>{
  const f=await fixture(t),initial=await f.token();
  const state=async()=>(await f.pool.query(`SELECT (SELECT jsonb_agg(m) FROM chat_room_message m) messages,
    (SELECT jsonb_agg("lastReadSequence" ORDER BY "identityId") FROM chat_room_member) cursors`)).rows;
  const before=await state();
  assert.deepEqual((await Promise.all([f.write(initial),f.write(initial)])).sort(),[false,true]);
  const next=await f.token();
  assert.equal(await f.write(next,false),true);
  assert.equal(await f.write(next,false),false);
  await assert.rejects(f.write(initial),{code:"CONFLICT"});
  assert(await f.write(await f.token()));
  await assert.rejects(f.write(next,false),{code:"CONFLICT"});
  assert.deepEqual((await f.read())[0].reactions,[{code:"helpful",count:1,selected:true}]);
  assert.deepEqual((await f.read(f.p))[0].reactions,[{code:"helpful",count:1,selected:false}]);
  assert.deepEqual(await state(),before);
});

test("six simultaneous distinct choices cannot exceed three, removal frees capacity, custom limit and rollback",async t=>{
  const f=await fixture(t),revision=await f.token();
  const start=performance.now();
  const result=await Promise.allSettled(reactions.map(r=>f.write(revision,true,r.code)));
  t.diagnostic("Six simultaneous choices ms "+(performance.now()-start).toFixed(2));
  assert.equal(result.filter(r=>r.status==="fulfilled"&&r.value).length,3);
  assert.equal(result.filter(r=>r.status==="rejected"&&r.reason instanceof ReactionCapacityError).length,3);
  const active=(await f.read())[0].reactions;
  assert.equal(active.length,3);
  const fourth=reactions.find(r=>!active.some(a=>a.code===r.code))!.code;
  await f.write(await f.token(),false,active[0].code);
  await f.write(await f.token(),true,fourth);
  process.env.CHAT_MESSAGE_MAX_REACTIONS_PER_USER="1";
  await assert.rejects(f.write(await f.token(),true,active[0].code),ReactionCapacityError);
  await f.pool.query("ALTER TABLE chat_room_message_reaction ADD CONSTRAINT reject_change CHECK (active) NOT VALID");
  await assert.rejects(f.write(await f.token(),false,fourth));
  assert.equal((await f.read())[0].reactions.length,3);
});

test("admission, session, own message, actor isolation, cross-room references, strict batch and code",async t=>{
  const f=await fixture(t),revision=await f.token(f.p),scope=await f.scope(f.p);
  const command={...scope,revision,messageId:f.messageId,code:"love" as const,selected:true};
  await f.web.setReaction(f.p,command);
  assert.equal((await f.read(f.p))[0].reactions[0].selected,true);
  await assert.rejects(f.web.setReaction(f.v,{...command,...f.original,selected:false}));
  const own=await f.token();
  assert.throws(()=>f.write(own,true,"👍" as ReactionCode),{code:"INVALID_INPUT"});
  for(const actor of [f.x,f.a]){
    await assert.rejects(f.web.reactions(actor,{...scope,ids:[f.messageId]}));
    await assert.rejects(f.web.setReaction(actor,command));
  }
  const foreign=(await f.send(f.o,(await f.make()).id,"Another room")).message.id;
  assert.equal((await f.read(f.v,[f.messageId,foreign,f.messageId,randomUUID()])).length,1);
  await assert.rejects(f.read(f.v,Array(201).fill(f.messageId)));
  await assert.rejects(f.web.setReaction(f.p,{...command,messageId:foreign}));
  await f.core.joinRoom(f.x,{roomId:f.roomId});
  assert.deepEqual(await f.read(f.x),[]);
  await f.pool.query('DELETE FROM "session" WHERE id=$1',[f.peer.sessionId]);
  await assert.rejects(f.web.setReaction(f.p,command));
});

test("blocked reactor and sender are independently excluded from counts and routed hints",async t=>{
  const f=await fixture(t),store=createRoomNotificationStore(f.pool);
  await f.write(await f.token());
  const route=(await f.pool.query('SELECT "routeId" FROM chat_room_message_reaction')).rows[0].routeId;
  const viewers=async()=>(await store.pinViewers(f.roomId,f.messageId,[f.owner,f.viewer,f.peer,f.admin,f.outside].map(x=>x.sessionId),[route])).map(row=>row.userId).sort();
  assert.deepEqual(await viewers(),[f.owner.userId,f.viewer.userId,f.peer.userId].sort());
  const messaging=createMessagingRepository(f.pool);
  await messaging.blockUser(f.v,f.peer.userId);
  assert.deepEqual(await f.read(),[]);
  assert.deepEqual((await f.read(f.p))[0].reactions,[]);
  assert.equal((await f.read(f.o))[0].reactions.length,1);
  assert.deepEqual(await viewers(),[f.owner.userId]);
});

test("departure retires selections and prior admission commands permanently",async t=>{
  const f=await fixture(t),revision=await f.token();
  await f.write(revision);
  const m=(await f.pool.query('SELECT * FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2',[f.roomId,f.viewer.identityId])).rows[0];
  await f.core.changeMembership(f.o,{roomId:f.roomId,userId:f.viewer.userId,expectedGeneration:m.membershipGeneration,expectedVersion:m.version,membershipStatus:"removed"});
  await assert.rejects(f.write(revision));
  assert.deepEqual((await f.read(f.p))[0].reactions,[]);
  await assert.rejects(f.core.joinRoom(f.v,{roomId:f.roomId}));
  const removed=(await f.pool.query('SELECT * FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2',[f.roomId,f.viewer.identityId])).rows[0];
  const [restriction]=await f.core.getMembershipRestrictions(f.o,{roomId:f.roomId,userId:f.viewer.userId});
  await f.core.clearMembershipRestriction(f.o,{roomId:f.roomId,userId:f.viewer.userId,authority:"room_owner",
    expectedRestrictionVersion:restriction.version,expectedGeneration:removed.membershipGeneration,expectedVersion:removed.version});
  await assert.rejects(f.write(revision));
  assert.deepEqual(await f.read(),[]);
  assert.equal((await f.pool.query("SELECT FROM chat_room_message_reaction WHERE active")).rowCount,0);
});

test("posting mute allows withdrawal only",async t=>{
  const f=await fixture(t),room=f.room;
  await f.write(await f.token());
  await f.pool.query(`UPDATE "user" SET name='Fictional Reply Mute Target' WHERE id=$1`,[f.viewer.userId]);
  const management=createMemberManagementRepository(f.pool,{cursorSecret:replySecret,postingMutesEnabled:true}),ref=(await management.listManagedMembers(f.o,{roomId:room.id,search:"Fictional Reply Mute Target"})).items[0].memberRef,review=await management.reviewManagedPostingMute(f.o,{roomId:room.id,memberRef:ref}),capability=review.actions.find(a=>a.action==="mute")!;assert(capability);await management.actManagedPostingMute(f.o,{roomId:room.id,memberRef:ref,input:{token:capability.token,clientActionId:randomUUID(),reasonCode:"administrative_correction",notes:"Fictional reply posting restriction.",confirmed:true,duration:"5_minutes"}});
  assert.equal((await f.read())[0].canAdd,false);
  await assert.rejects(f.write(await f.token(),true,"love"));
  assert(await f.write(await f.token(),false));
});

test("disabled, archived and suspended rooms fail closed for commands",async t=>{
  const f=await fixture(t),revision=await f.token();
  await f.write(revision);
  process.env.CHAT_MESSAGE_REACTIONS_ENABLED="false";
  await assert.rejects(f.read());await assert.rejects(f.write(revision,false));
  process.env.CHAT_MESSAGE_REACTIONS_ENABLED="true";
  const archived=await f.core.changeRoomStatus(f.a,{roomId:f.roomId,expectedVersion:f.room.version,status:"archived"});
  const [item]=await f.read();
  assert.equal(item.reactions.length,1);assert.equal(item.revision,undefined);
  await assert.rejects(f.write(revision,true,"love"));
  await f.core.changeRoomStatus(f.a,{roomId:f.roomId,expectedVersion:archived.version,status:"suspended"});
  await assert.rejects(f.read());await assert.rejects(f.write(revision,false));
});

for(const mode of ["moderate","protect","upgrade","escalate"] as const){
  test(mode+" retires active reactions even with creation disabled",async t=>{
    const f=await fixture(t),revision=await f.token();
    await f.write(revision);
    if(mode==="upgrade"||mode==="escalate"){
      await f.report("harassment");
      assert.equal((await f.read())[0].reactions.length,1);
    }
    process.env.CHAT_MESSAGE_REACTIONS_ENABLED="false";
    if(mode==="moderate")await f.remove(f.roomId,f.messageId);
    else if(mode==="escalate"){
      const row=(await f.pool.query('SELECT id,revision FROM chat_room_moderation_case WHERE "messageId"=$1',[f.messageId])).rows[0];
      await f.moderation.act(f.a,{caseId:row.id,input:{action:"escalate",revision:row.revision,clientActionId:randomUUID(),reason:"Fictional manual review"}});
    }else await f.report("child_safeguarding",mode==="upgrade");
    process.env.CHAT_MESSAGE_REACTIONS_ENABLED="true";
    assert.equal((await f.pool.query("SELECT FROM chat_room_message_reaction WHERE active")).rowCount,0);
    assert.deepEqual(await f.read(),[]);
    await assert.rejects(f.pool.query("UPDATE chat_room_message_reaction SET active=true"),{code:"23514"});
    if(mode==="moderate"){
      await f.remove(f.roomId,f.messageId,true);
      assert.deepEqual((await f.read())[0].reactions,[]);
    }
    await assert.rejects(f.write(revision,true,"thinking"));
  });
}

for(const protect of [true,false])test("concurrent reaction and "+(protect?"protection":"removal"),async t=>{
  const f=await fixture(t),revision=await f.token();
  const [decision]=await Promise.allSettled([protect?f.report("child_safeguarding"):f.remove(f.roomId,f.messageId),f.write(revision)]);
  assert.equal(decision.status,"fulfilled");
  assert.deepEqual(await f.read(),[]);
  assert.equal((await f.pool.query("SELECT FROM chat_room_message_reaction WHERE active")).rowCount,0);
});

test("reaction throttling is a durable user budget separate from message sending",async t=>{
  const f=await fixture(t);
  replyEnvironment(t,{CHAT_MESSAGE_REACTION_LIMIT_PER_MINUTE:"1"});
  const limit=()=>f.web.rateLimit(f.v,{action:"reaction-write"});
  assert((await limit()).allowed);
  const retry=await limit();assert(!retry.allowed&&retry.retryAfter>0&&retry.retryAfter<=60);
  assert((await f.web.rateLimit(f.v,{action:"message-send"})).allowed);
  assert((await f.web.rateLimit(f.p,{action:"reaction-write"})).allowed);
});

test("commit-only hints exclude retries and a rolled back protection transition",{timeout:30000},async t=>{
  const f=await fixture(t),observer=await f.pool.connect(),events:unknown[]=[];
  try{
    await observer.query("LISTEN tutorseekers_realtime");
    observer.on("notification",({payload})=>{
      const parsed=parseDatabaseRealtimeNotification(realtimeNotificationChannel,payload??"");
      if(parsed.ok&&parsed.event.type==="chat.room.reactions_changed"&&parsed.event.roomId===f.roomId)events.push(parsed.event);
    });
    const marker=randomUUID();
    const flushed=new Promise<void>(resolve=>observer.on("notification",({payload})=>{if(payload===marker)resolve();}));
    const revision=await f.token();
    assert(await f.write(revision));
    assert(!await f.write(revision));
    await f.pool.query("ALTER TABLE chat_room_message_report ADD CONSTRAINT fail_report CHECK (false)");
    await assert.rejects(f.report("child_safeguarding"));
    await f.pool.query("SELECT pg_notify('tutorseekers_realtime',$1)",[marker]);
    await flushed;
    assert.equal(events.length,1);
    assert.deepEqual(Object.keys(events[0] as object).sort(),["eventId","messageId","occurredAt","roomId","routeId","type","version"]);
    assert.equal((await f.read())[0].reactions.length,1);
  }finally{await observer.query("UNLISTEN *");observer.release(true);}
});

test("indexed production projection with 1001 members, 10000 messages and 50000 reactions",{timeout:180000},async t=>{
  const f=await fixture(t);
  const {id}=await f.core.createPlatformRoom(f.a,{name:"Fictional large room",maxMembers:1500,status:"active",visibility:"public"});
  await f.core.joinRoom(f.v,{roomId:id});
  for(let offset=0;offset<1000;offset+=100)await f.pool.query(`INSERT INTO "user"(id,name,email,"emailVerified",role)
    SELECT 'member-'||n,'Fictional Member '||n,n||'@example.test',true,'student' FROM generate_series(${offset+1},${offset+100}) n;
    INSERT INTO messaging_profile("userId","ageCategory","messagingStatus")
    SELECT id,'adult','enabled' FROM "user" WHERE id LIKE 'member-%' AND id NOT IN (SELECT "userId" FROM messaging_profile);
    INSERT INTO messaging_identity("userId") SELECT id FROM "user" WHERE id LIKE 'member-%' AND id NOT IN (SELECT "userId" FROM messaging_identity WHERE "userId" IS NOT NULL)`);
  await f.pool.query(`INSERT INTO chat_room_member("roomId","identityId")
    SELECT $1,id FROM messaging_identity WHERE "userId" LIKE 'member-%'`,[id]);
  for(let n=0;n<10000;n+=500)await f.pool.query(`INSERT INTO chat_room_message("roomId","senderIdentityId","senderMembershipGeneration",body)
    SELECT $1,$2,0,'Long history '||n FROM generate_series($3::int,$4::int) n`,[id,f.viewer.identityId,n,n+499]);

  for(let offset=0;offset<50;offset+=5)await f.pool.query(`INSERT INTO chat_room_message_reaction("roomId","messageId","reactorIdentityId","admissionAt","reactionCode",revision)
    SELECT $1,m.id,rm."identityId",rm."joinedAt",'helpful',1 FROM
      (SELECT id FROM chat_room_message WHERE "roomId"=$1 ORDER BY "messageSequence" DESC LIMIT 5 OFFSET $3) m
    CROSS JOIN chat_room_member rm WHERE rm."roomId"=$1 AND rm."identityId"<>$2`,[id,f.viewer.identityId,offset]);
  await f.pool.query("ANALYZE chat_room_message_reaction; ANALYZE chat_room_message; ANALYZE chat_room_member");
  const input={roomId:id,context:(await f.web.openShell(f.v,{roomId:id})).context};
  const ids=(await f.web.read(f.v,input)).items.map(m=>m.id);
  assert.equal(ids.length,50);
  for(const batch of [ids.slice(0,1),ids]){
    const plan=(await f.pool.query("EXPLAIN (ANALYZE,BUFFERS) "+reactionBatchSql,[id,batch,"1",f.viewer.identityId])).rows.map(row=>row["QUERY PLAN"]).join("\n");
    assert.doesNotMatch(plan,/Seq Scan on chat_room_message_reaction /);
    t.diagnostic(plan.split("\n").filter((line:string)=>line.includes(" on chat_room_message_reaction ")||line.includes("Execution Time")).join(" "));
  }
  for(const mode of ["off","on","aggregate"]){
    process.env.CHAT_MESSAGE_REACTIONS_ENABLED=mode==="off"?"false":"true";
    const times:number[]=[];
    for(let n=0;n<7;n++){
      const start=performance.now();
      if(mode==="aggregate"){
        const batch=await f.web.reactions(f.v,{...input,ids});
        assert.equal(batch.items.length,50);assert(batch.items.every(item=>item.reactions[0].count===1000));
      }else assert.equal((await f.web.read(f.v,input)).items.length,50);
      times.push(performance.now()-start);
    }
    t.diagnostic(mode+" median ms "+times.sort((a,b)=>a-b)[3].toFixed(2));
  }
});
