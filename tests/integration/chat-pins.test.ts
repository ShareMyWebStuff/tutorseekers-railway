import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test,type TestContext} from "node:test";
import {replyFixture,replyEnvironment} from "../chat-reply-test-helpers";
import {seedChatMember,chatActorFor} from "../chat-test-helpers";
import {createMessagingRepository} from "../../src/lib/messaging/repository";
import {createRoomNotificationStore} from "../../realtime/src/notifications/room-store";
import {PinCapacityError,orderedPinsSql} from "../../src/lib/chat-rooms/pins";
import {retainedMessagesSql,roomReplyProjectionSql} from "../../src/lib/chat-rooms/message-repository";
import {isPinList} from "../../shared/chat-room-pins";

async function fixture(t:TestContext){
  replyEnvironment(t,{CHAT_ROOM_PINS_ENABLED:"true",CHAT_ROOM_MAX_PINNED_MESSAGES:"5"});
  const f=await replyFixture(t),room=await f.make(),roomId=room.id;
  const scope=async(actor:typeof f.o)=>({roomId,context:(await f.web.openShell(actor,{roomId})).context});
  const owner=await scope(f.o);
  const list=async(actor=f.o)=>f.web.pins(actor,await scope(actor));
  const token=async()=>{const {revision}=await list();assert(revision);return revision;};
  const write=(messageId:string,pinned:boolean,revision:string)=>f.web.setPin(f.o,{...owner,messageId,pinned,revision});
  const send=async(body="Fictional homework")=>(await f.send(f.p,roomId,body)).message.id;
  const audit=async()=> (await f.pool.query('SELECT "eventType" FROM chat_room_audit_event WHERE "pinMessageId" IS NOT NULL ORDER BY "createdAt"')).rows.map(r=>r.eventType);
  return {...f,room,roomId,scope,ownerScope:owner,list,token,write,sendPin:send,audit};
}

test("four pins plus simultaneous distinct requests commit exactly one, with stable ordering and no messaging side effects",async t=>{
  const f=await fixture(t),ids:string[]=[];
  for(let n=0;n<9;n++)ids.push(await f.sendPin("Lesson "+n));
  const snapshot=async()=> (await f.pool.query(`SELECT (SELECT count(*) FROM chat_room_message) messages,
    (SELECT sum(cardinality("mentionRecipients")) FROM chat_room_message) mentions,
    (SELECT jsonb_agg("lastReadSequence" ORDER BY "identityId") FROM chat_room_member) cursors`)).rows;
  const before=await snapshot(),first=await f.token();
  for(const id of ids.slice(0,4))assert.equal(await f.write(id,true,first),true);
  assert.deepEqual((await f.list()).items.map(p=>p.id),ids.slice(0,4).reverse());
  const race=await Promise.allSettled(ids.slice(4).map(id=>f.write(id,true,first)));
  assert.equal(race.filter(r=>r.status==="fulfilled"&&r.value).length,1);
  assert.equal(race.filter(r=>r.status==="rejected"&&r.reason instanceof PinCapacityError&&r.reason.maximum===5).length,4);
  await f.pool.query(`UPDATE chat_room_message_pin SET "createdAt"=statement_timestamp()`);
  const result=await f.list();assert(isPinList(result));assert.equal(result.items.length,5);
  const ordered=result.items.map(p=>p.id);
  assert.deepEqual(ordered,[...ordered].sort().reverse());
  assert.equal((await f.audit()).length,5);assert.deepEqual(await snapshot(),before);
});

test("idempotent transitions, concurrent opposite commands and delayed retries never reverse newer intent",async t=>{
  const f=await fixture(t),id=await f.sendPin(),first=await f.token();
  assert.deepEqual((await Promise.all([f.write(id,true,first),f.write(id,true,first)])).sort(),[false,true]);
  const second=await f.token();
  const results=await Promise.allSettled([f.write(id,false,second),f.write(id,true,second)]);
  assert.equal(results[0].status,"fulfilled");
  assert.equal((await f.list()).items.length,0);
  assert.equal(await f.write(id,false,second),false);
  await assert.rejects(f.write(id,true,first),{code:"CONFLICT"});
  await f.write(id,true,await f.token());
  await assert.rejects(f.write(id,false,second),{code:"CONFLICT"});
  assert.deepEqual(await f.audit(),["message_pinned","message_unpinned","message_pinned"]);
});

test("student, guardian, unrelated tutor and nonmember lack management rights. Cross-room and expired sessions fail closed",async t=>{
  const f=await fixture(t),id=await f.sendPin(),revision=await f.token();
  for(const role of ["parent_guardian","tutor"] as const){
    const actor=await chatActorFor(await seedChatMember(f.pool,{role,tutorVerificationStatus:"verified"}));
    await f.core.joinRoom(actor,{roomId:f.roomId});
    assert.equal((await f.list(actor)).revision,undefined);
    await assert.rejects(f.web.setPin(actor,{...await f.scope(actor),messageId:id,pinned:true,revision}));
  }
  await assert.rejects(f.web.setPin(f.v,{...await f.scope(f.v),messageId:id,pinned:true,revision}));
  for(const actor of [f.x,f.a])await assert.rejects(f.web.pins(actor,f.ownerScope));
  const other=await f.make(),foreign=(await f.send(f.o,other.id,"Foreign room")).message.id;
  await assert.rejects(f.write(foreign,true,revision));
  await assert.rejects(f.pool.query(`INSERT INTO chat_room_message_pin("roomId","messageId","pinnedByIdentityId",revision) VALUES($1,$2,$3,1)`,[f.roomId,foreign,f.owner.identityId]),{code:"23503"});
  await f.pool.query('DELETE FROM "session" WHERE id=$1',[f.owner.sessionId]);
  await assert.rejects(f.web.pins(f.o,f.ownerScope));await assert.rejects(f.write(id,true,revision));
  assert.deepEqual(await f.audit(),[]);
});

test("admission, bilateral blocks, membership and session fences also filter realtime hints",async t=>{
  const f=await fixture(t),id=await f.sendPin("A\n  "+"x".repeat(200));
  await f.write(id,true,await f.token());
  const viewer=await f.scope(f.v),store=createRoomNotificationStore(f.pool);
  const targets=async()=> (await store.pinViewers(f.roomId,id,[f.owner,f.viewer,f.peer,f.outside,f.admin].map(m=>m.sessionId))).map(g=>g.userId).sort();
  const visible=await f.list(f.v);assert(isPinList(visible));assert.equal(visible.items[0].preview.length,160);
  assert.deepEqual(Object.keys(visible),["items"]);
  await f.core.joinRoom(f.x,{roomId:f.roomId});
  assert.deepEqual(await f.list(f.x),{items:[]});
  assert.deepEqual(await targets(),[f.owner.userId,f.viewer.userId,f.peer.userId].sort());
  await createMessagingRepository(f.pool).blockUser(f.p,f.viewer.userId);
  assert.deepEqual(await f.list(f.v),{items:[]});
  assert.deepEqual(await targets(),[f.owner.userId,f.peer.userId].sort());
  await f.pool.query(`UPDATE "session" SET "expiresAt"=clock_timestamp()-interval '1 minute' WHERE id=$1`,[f.peer.sessionId]);
  assert.deepEqual(await targets(),[f.owner.userId]);
  const m=(await f.pool.query('SELECT * FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2',[f.roomId,f.viewer.identityId])).rows[0];
  await f.core.changeMembership(f.o,{roomId:f.roomId,userId:f.viewer.userId,expectedGeneration:m.membershipGeneration,expectedVersion:m.version,membershipStatus:"removed"});
  await assert.rejects(f.web.pins(f.v,viewer));
  assert.equal((await f.list()).items.length,1);
});

test("archived rooms keep existing access only, suspension and feature disablement fence writes",async t=>{
  const f=await fixture(t),id=await f.sendPin();
  await f.write(id,true,await f.token());const revision=await f.token();
  process.env.CHAT_ROOM_PINS_ENABLED="false";
  await assert.rejects(f.list());await assert.rejects(f.write(id,false,revision));
  process.env.CHAT_ROOM_PINS_ENABLED="true";
  const archived=await f.core.changeRoomStatus(f.a,{roomId:f.roomId,expectedVersion:f.room.version,status:"archived"});
  assert.equal((await f.list()).items.length,1);assert.equal((await f.list()).revision,undefined);
  await assert.rejects(f.write(id,false,revision));
  await f.core.changeRoomStatus(f.a,{roomId:f.roomId,expectedVersion:archived.version,status:"suspended"});
  await assert.rejects(f.list());await assert.rejects(f.write(id,false,revision));
});

test("only inspected, unprotected case evidence permits an administrator command",async t=>{
  const f=await fixture(t),messageId=await f.sendPin();
  await f.moderation.report(f.v,{...await f.scope(f.v),messageId,report:{category:"harassment",information:"Fictional case evidence",clientReportId:randomUUID()}});
  const caseId=(await f.pool.query('SELECT id FROM chat_room_moderation_case WHERE "messageId"=$1',[messageId])).rows[0].id;
  const inspect=async()=>f.moderation.inspect(f.a,{caseId,revision:(await f.moderation.getCase(f.a,{caseId})).case.revision,reason:"Review fictional case evidence."});
  const evidence=await inspect();assert(evidence.pin);
  await assert.rejects(f.moderation.setEvidencePin(f.o,{caseId,pinned:true,revision:evidence.pin.revision}));
  await f.moderation.setEvidencePin(f.a,{caseId,pinned:true,revision:evidence.pin.revision});
  assert.equal((await f.list()).items[0].id,messageId);
  const current=await inspect();assert(current.pin?.pinned);
  await f.moderation.setEvidencePin(f.a,{caseId,pinned:false,revision:current.pin.revision});
  assert.equal((await f.list()).items.length,0);assert.deepEqual(await f.audit(),["message_pinned","message_unpinned"]);
  const prior=await inspect();assert(prior.pin);
  await f.moderation.report(f.v,{...await f.scope(f.v),messageId,report:{category:"child_safeguarding",information:"Fictional escalation",clientReportId:randomUUID()}});
  assert.equal((await inspect()).pin,undefined);
  await assert.rejects(f.moderation.setEvidencePin(f.a,{caseId,pinned:true,revision:prior.pin.revision}));
});

test("moderation retires atomically even while disabled. Restoration cannot resurrect a pin",async t=>{
  const f=await fixture(t),id=await f.sendPin(),revision=await f.token();
  await f.write(id,true,revision);process.env.CHAT_ROOM_PINS_ENABLED="false";
  await f.remove(f.roomId,id);process.env.CHAT_ROOM_PINS_ENABLED="true";
  assert.deepEqual((await f.list()).items,[]);await assert.rejects(f.write(id,true,await f.token()));
  await f.remove(f.roomId,id,true);assert.deepEqual((await f.list()).items,[]);
  await assert.rejects(f.write(id,true,revision));
  assert.deepEqual(await f.audit(),["message_pinned","pin_retired"]);
  const second=await f.sendPin(),next=await f.token();
  const race=await Promise.allSettled([f.remove(f.roomId,second),f.write(second,true,next)]);
  assert.equal(race[0].status,"fulfilled");
  assert.equal((await f.list()).items.length,0);
  assert.equal((await f.pool.query("SELECT 1 FROM chat_room_message_pin WHERE active")).rowCount,0);
});

test("pinning a reply with a mention never republishes quote text, labels, credentials or recipient identities",async t=>{
  const f=await fixture(t);
  replyEnvironment(t,{CHAT_MESSAGE_MENTIONS_ENABLED:"true"});
  await f.pool.query(`UPDATE "user" SET name='Fictional Alex' WHERE id=$1`,[f.peer.userId]);
  const parent=await f.sendPin("Private quote parent");
  const [alex]=await f.web.suggest(f.o,{...f.ownerScope,query:"alex",limit:10});
  const {message}=await f.web.send(f.o,{...f.ownerScope,clientMessageId:randomUUID(),body:"@Participant homework",
    mentions:[{start:0,end:12,reference:alex.reference}],replyToMessageId:parent});
  await createMessagingRepository(f.pool).blockUser(f.v,f.peer.userId);
  await f.write(message.id,true,await f.token());
  const list=await f.list(f.v);
  assert.equal(list.items[0].preview,"@Participant homework");
  for(const forbidden of [alex.reference,alex.label,parent,"Private quote parent",f.peer.identityId])
    assert(!JSON.stringify(list).includes(forbidden));
});

test("failed audit inserts roll back the entire command",async t=>{
  const f=await fixture(t),id=await f.sendPin();
  await f.pool.query('ALTER TABLE chat_room_audit_event ADD CONSTRAINT test_rollback CHECK ("pinMessageId" IS NULL)');
  await assert.rejects(f.write(id,true,await f.token()));
  assert.equal((await f.pool.query("SELECT 1 FROM chat_room_message_pin")).rowCount,0);
  assert.deepEqual(await f.audit(),[]);
});



test("bounded production plans on 1001 members, 10000 messages and 9980 retired pins",{timeout:180000},async t=>{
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
  await f.pool.query(`INSERT INTO chat_room_message_pin("roomId","messageId","pinnedByIdentityId",revision,active)
    SELECT $1,id,$2,"messageSequence",row_number() OVER(ORDER BY "messageSequence" DESC)<=20 FROM chat_room_message WHERE "roomId"=$1`,[id,f.admin.identityId]);
  await f.pool.query("ANALYZE chat_room_message_pin; ANALYZE chat_room_message; ANALYZE chat_room_member");
  const input={roomId:id,context:(await f.web.openShell(f.v,{roomId:id})).context};
  const samples:number[]=[];
  for(let n=0;n<11;n++){
    const start=performance.now(),pins=await f.web.pins(f.v,input);
    samples.push(performance.now()-start);assert.equal(pins.items.length,20);
  }
  const ids=(await f.web.pins(f.v,input)).items.map(item=>item.id);
  const plan=async(sql:string,args:unknown[])=>{
    const result=(await f.pool.query("EXPLAIN (ANALYZE,BUFFERS) "+sql,args)).rows.map(row=>row["QUERY PLAN"]).join("\n");
    assert.doesNotMatch(result,/Seq Scan on chat_room_message(?:_pin)?\s/);
    t.diagnostic(result.split("\n").filter((line:string)=>line.includes(" on chat_room_message ")||line.includes(" on chat_room_message_pin ")||line.includes("Execution Time")).join(" "));
    return result;
  };
  assert.match(await plan(orderedPinsSql,[id]),/chat_room_active_pins_idx/);
  await plan(retainedMessagesSql,[id,ids,"1",f.viewer.identityId]);
  await plan(roomReplyProjectionSql,[ids,id,"1",f.viewer.identityId]);
  t.diagnostic("11 full reads, median ms "+samples.sort((a,b)=>a-b)[5].toFixed(2));
});
