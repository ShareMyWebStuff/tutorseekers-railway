import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { postingMuteDurations, type PostingMuteAction, type PostingMuteDuration, type ManagedPostingMuteInput } from "../../shared/chat-room-posting-mutes";
import { removedRoomMessageText } from "../../shared/server/room-message-visibility-sql";
import { createMemberManagementRepository } from "../../src/lib/chat-rooms/member-management-repository";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository";
import { createRoomMessageRepository } from "../../src/lib/chat-rooms/message-repository";
import { createRoomModerationRepository } from "../../src/lib/chat-rooms/moderation-repository";
import { loadPostingMuteLayers, loadPostingMuteStates, postingMuteDurationSeconds } from "../../src/lib/chat-rooms/posting-mutes";
import { createRoomUnreadRepository } from "../../src/lib/chat-rooms/unread-repository";
import { createRoomGroupNotificationStore } from "../../realtime/src/notifications/room-group-store";
import { ChatRoomError, type RoomRestrictionAuthority } from "../../src/lib/chat-rooms/types";
import { chatActorFor, chatFixture, ownChatMembership, rejectedChatTransaction, seedChatMember, waitForChatCondition } from "../chat-test-helpers";

const secret="isolated-posting-mute-manager-fixture-secret";
const denied=(error:unknown)=>error instanceof ChatRoomError && error.message==="The chat room operation could not be completed."
  && (["NOT_AUTHORIZED","AUTHENTICATION_REQUIRED","INVALID_INPUT","CONFLICT","IDEMPOTENCY_CONFLICT","CAPACITY_EXCEEDED"].includes(error.code)
    || error.code==="UNAVAILABLE" && ["ROOM_UNAVAILABLE","MEMBERSHIP_RESTRICTED","AGE_NOT_CONFIRMED","POSTING_RESTRICTED","ROOM_NOT_ACTIVE"].includes(error.reason??""));
const conflict=(error:unknown)=>error instanceof ChatRoomError && error.code==="CONFLICT";
type Manager="admin"|"owner"|"moderator";

test("TS-CHAT-015C posting mute authority, durable expiry, canonical message guards and protected receipts",{timeout:180_000},async t=>{
  const f=await chatFixture(t),core=createChatRoomRepository(f.pool),management=createMemberManagementRepository(f.pool,{cursorSecret:secret,postingMutesEnabled:true});
  const history=createRoomMessageRepository(f.pool,{secret}),unread=createRoomUnreadRepository(f.pool,{secret}),notifications=createRoomGroupNotificationStore(f.pool);
  async function setup(targetModerator=false){
    const admin=await seedChatMember(f.pool,{role:"admin",noProfile:true}),owner=await seedChatMember(f.pool,{role:"tutor",tutorVerificationStatus:"verified"}),moderator=await seedChatMember(f.pool),target=await seedChatMember(f.pool),peer=await seedChatMember(f.pool);
    const people={admin,owner,moderator,target,peer},actors={admin:await chatActorFor(admin),owner:await chatActorFor(owner),moderator:await chatActorFor(moderator),target:await chatActorFor(target),peer:await chatActorFor(peer)};
    await f.pool.query('UPDATE "user" SET name=$2 WHERE id=$1',[target.userId,"Fictional Posting Target"]);
    const room=await core.createTutorRoom(actors.owner,{name:"Fictional posting mute room",status:"active",visibility:"public",maxMembers:8});
    await core.addMember(actors.owner,{roomId:room.id,userId:moderator.userId,membershipRole:"moderator"});
    await core.addMember(actors.owner,{roomId:room.id,userId:target.userId,membershipRole:targetModerator?"moderator":"member"});
    await core.joinRoom(actors.peer,{roomId:room.id});
    const ref=async(manager:Manager="owner")=>(await management.listManagedMembers(actors[manager],{roomId:room.id,search:"Fictional Posting Target"})).items[0].memberRef;
    const review=async(manager:Manager="owner")=>management.reviewManagedPostingMute(actors[manager],{roomId:room.id,memberRef:await ref(manager)});
    const current=async()=>ownChatMembership(await core.getMembership(actors.target,{roomId:room.id}));
    return{room,people,actors,ref,review,current};
  }
  type State=Awaited<ReturnType<typeof setup>>;
  async function prepare(r:State,manager:Manager,action:PostingMuteAction,duration?:PostingMuteDuration,authority?:RoomRestrictionAuthority){
    const review=await r.review(manager),capability=review.actions.find(value=>value.action===action&&(!authority||value.authority===authority));
    assert(capability,`Expected current ${manager} ${action} posting capability.`);
    return{roomId:r.room.id,memberRef:review.detail.memberRef,input:{token:capability.token,clientActionId:randomUUID(),reasonCode:"administrative_correction",notes:"Fictional protected posting reason.",confirmed:true,...(duration?{duration}:{})} as ManagedPostingMuteInput};
  }
  const act=async(r:State,manager:Manager,action:PostingMuteAction,duration?:PostingMuteDuration,authority?:RoomRestrictionAuthority)=>management.actManagedPostingMute(r.actors[manager],await prepare(r,manager,action,duration,authority));
  const state=async(r:State)=>{const client=await f.pool.connect();try{return(await loadPostingMuteStates(client,r.room.id,[r.people.target.identityId])).get(r.people.target.identityId)!;}finally{client.release();}};
  const layers=async(r:State)=>{const client=await f.pool.connect();try{return await loadPostingMuteLayers(client,r.room.id,r.people.target.identityId);}finally{client.release();}};
  // Shorten only this fictional fixture to a future database deadline, then
  // wait for the actual PostgreSQL clock. Every production guard remains on.
  async function expire(r:State){
    assert.match(f.schema,/^chat_test_[a-f0-9]{32}$/);
    const guardEnabled=async()=>assert.equal((await f.pool.query<{enabled:string}>("SELECT tgenabled AS enabled FROM pg_trigger WHERE tgrelid='chat_room_posting_mute'::regclass AND tgname='chat_room_posting_mute_guard'")).rows[0].enabled,"O");
    await guardEnabled();
    const deadlines=(await f.pool.query<{expiresAt:string}>('UPDATE chat_room_posting_mute SET "expiresAt"=clock_timestamp()+interval \'1 second\' WHERE "roomId"=$1 AND "identityId"=$2 RETURNING "expiresAt"::text',[r.room.id,r.people.target.identityId])).rows.map(row=>row.expiresAt);
    assert(deadlines.length>0);
    await waitForChatCondition(async()=>(await f.pool.query<{expired:boolean}>('SELECT clock_timestamp()>=max(expiry::timestamptz) AS expired FROM unnest($1::text[]) AS deadlines(expiry)',[deadlines])).rows[0].expired,"The real database clock did not reach the controlled future mute deadline.");
    await guardEnabled();
  }
  for(const duration of postingMuteDurations)await t.test(`supported ${duration} uses the PostgreSQL clock without changing active admission`,async()=>{
    const r=await setup(),before=await r.current(),result=await act(r,"owner","mute",duration),after=await r.current(),status=await state(r);
    assert.equal(result.outcome,"muted");assert.equal(status.muted,true);assert.deepEqual(after,before);
    assert(!JSON.stringify(result).includes("Fictional protected posting reason"));
    if(duration==="indefinite")assert.equal(status.expiresAt,null);
    else{const remaining=Date.parse(status.expiresAt!)-Date.parse(status.serverNow);assert(remaining>postingMuteDurationSeconds[duration]!*1000-1000&&remaining<=postingMuteDurationSeconds[duration]!*1000);}
  });
  for(const manager of ["admin","owner","moderator"] as const)await t.test(`${manager} imposes an authorised identity-bound layer`,async()=>{
    const r=await setup();await act(r,manager,"mute","15_minutes");
    assert.equal((await layers(r))[0].authority,manager==="admin"?"platform_admin":manager==="owner"?"room_owner":"room_moderator");
  });
  await t.test("ordinary, self, peer moderator, owner and cross-room actions are denied",async()=>{
    const r=await setup(true);assert.deepEqual((await r.review("moderator")).actions,[]);
    await assert.rejects(async()=>management.reviewManagedPostingMute(r.actors.target,{roomId:r.room.id,memberRef:await r.ref()}),denied);
    for(const role of ["owner","moderator"] as const){
      const rows=(await management.listManagedMembers(r.actors[role],{roomId:r.room.id,role})).items;
      for(const row of rows){const review=await management.reviewManagedPostingMute(r.actors[role],{roomId:r.room.id,memberRef:row.memberRef});assert.deepEqual(review.actions,[]);}
    }
    const own=await prepare(r,"owner","mute","5_minutes"),other=await core.createTutorRoom(r.actors.owner,{name:"Unrelated posting room",status:"active",visibility:"public"});
    await assert.rejects(()=>management.actManagedPostingMute(r.actors.owner,{...own,roomId:other.id}),denied);
  });
  await t.test("former moderator and revoked sessions cannot use captured controls",async()=>{
    const r=await setup(),prepared=await prepare(r,"moderator","mute","5_minutes"),mod=await core.getMembershipForManagement(r.actors.owner,{roomId:r.room.id,userId:r.people.moderator.userId});
    await core.changeMembership(r.actors.owner,{roomId:r.room.id,userId:r.people.moderator.userId,expectedGeneration:mod.membershipGeneration,expectedVersion:mod.version,membershipRole:"member"});
    await assert.rejects(()=>management.actManagedPostingMute(r.actors.moderator,prepared),denied);
    const ownerPrepared=await prepare(r,"owner","mute","5_minutes");await f.pool.query('DELETE FROM session WHERE id=$1',[r.people.owner.sessionId]);
    await assert.rejects(()=>management.actManagedPostingMute(r.actors.owner,ownerPrepared),denied);
    assert.equal((await state(r)).muted,false);
  });
  await t.test("duration, arbitrary expiry, protected safeguarding and Other inputs are strictly validated",async()=>{
    const r=await setup(),prepared=await prepare(r,"owner","mute","5_minutes");
    for(const input of [{...prepared.input,duration:"forever"},{...prepared.input,expiresAt:"2099-01-01"},{...prepared.input,reasonCode:"other",notes:undefined},{...prepared.input,reasonCode:"safeguarding_concern"},{...prepared.input,notes:"x".repeat(2001)}])await assert.rejects(()=>management.actManagedPostingMute(r.actors.owner,{...prepared,input:input as ManagedPostingMuteInput}),denied);
    assert.equal((await state(r)).muted,false);
  });
  await t.test("all independent layers survive higher clears, history role changes and current-role demotion",async()=>{
    const r=await setup();await act(r,"moderator","mute","15_minutes");await act(r,"owner","mute","24_hours");await act(r,"admin","mute","indefinite");
    assert.equal((await state(r)).expiresAt,null);
    const lower=await r.review("moderator");assert(lower.higherAuthorityMute);assert.deepEqual(lower.layers.map(value=>value.authority),["room_moderator"]);
    assert(!lower.actions.some(value=>value.authority==="room_owner"||value.authority==="platform_admin"));
    assert(!(await r.review("owner")).actions.some(value=>value.action==="extend"&&value.authority==="room_moderator"));
    await act(r,"admin","revoke",undefined,"platform_admin");assert.equal((await state(r)).expiresAt,(await layers(r)).find(value=>value.authority==="room_owner")!.expiresAt);
    await act(r,"owner","revoke",undefined,"room_owner");assert.equal((await state(r)).muted,true);
    const mod=await core.getMembershipForManagement(r.actors.owner,{roomId:r.room.id,userId:r.people.moderator.userId});
    await core.changeMembership(r.actors.owner,{roomId:r.room.id,userId:r.people.moderator.userId,expectedGeneration:mod.membershipGeneration,expectedVersion:mod.version,membershipRole:"member"});
    assert.equal((await layers(r)).find(value=>value.active)!.authority,"room_moderator");
    await act(r,"owner","revoke",undefined,"room_moderator");assert.equal((await state(r)).muted,false);
  });
  await t.test("extension is explicit, never shortens, and rejects stale competing revocation",async()=>{
    const r=await setup();await act(r,"owner","mute","15_minutes");
    const stale=await prepare(r,"owner","revoke"),before=(await state(r)).expiresAt!;
    await assert.rejects(()=>act(r,"owner","extend","5_minutes"),denied);
    await act(r,"owner","extend","1_hour");assert(Date.parse((await state(r)).expiresAt!)>Date.parse(before));
    await assert.rejects(()=>management.actManagedPostingMute(r.actors.owner,stale),conflict);assert.equal((await state(r)).muted,true);
    await act(r,"owner","extend","indefinite");assert.equal((await state(r)).expiresAt,null);assert(!(await r.review()).actions.some(value=>value.action==="extend"));
  });
  await t.test("exact duplicate operations return one durable receipt; changed duplicate requests conflict",async()=>{
    const r=await setup(),prepared=await prepare(r,"owner","mute","5_minutes");
    const results=await Promise.all([management.actManagedPostingMute(r.actors.owner,prepared),management.actManagedPostingMute(r.actors.owner,prepared)]);
    assert.deepEqual(results.map(value=>value.idempotent).sort(),[false,true]);
    await assert.rejects(()=>management.actManagedPostingMute(r.actors.owner,{...prepared,input:{...prepared.input,duration:"15_minutes"}}),conflict);
    assert.equal((await f.pool.query<{count:number}>('SELECT count(*)::int AS count FROM chat_room_member_moderation_operation WHERE "roomId"=$1',[r.room.id])).rows[0].count,1);
  });
  await t.test("simultaneous extension and revocation commit one current version and reject the stale competitor",async()=>{
    const r=await setup();await act(r,"owner","mute","5_minutes");
    const extension=await prepare(r,"owner","extend","1_hour"),revocation=await prepare(r,"owner","revoke");
    const results=await Promise.allSettled([management.actManagedPostingMute(r.actors.owner,extension),management.actManagedPostingMute(r.actors.owner,revocation)]);
    assert.equal(results.filter(value=>value.status==="fulfilled").length,1);assert.equal(results.filter(value=>value.status==="rejected").length,1);
    const rejected=results.find(value=>value.status==="rejected");assert(rejected?.status==="rejected"&&conflict(rejected.reason));
    const current=(await layers(r))[0];assert.equal(current.version,"1");
    const extensionWon=results[0].status==="fulfilled";
    assert.equal(current.active,extensionWon);assert.equal((await state(r)).muted,extensionWon);
    const receipts=(await f.pool.query<{action:string;postingMuteVersion:string}>('SELECT action,"postingMuteVersion"::text FROM chat_room_member_moderation_operation WHERE "roomId"=$1 ORDER BY "createdAt",id',[r.room.id])).rows;
    assert.equal(receipts.length,2);assert.deepEqual(receipts.map(value=>value.action),["posting_mute_applied",extensionWon?"posting_mute_extended":"posting_mute_revoked"]);
    assert.equal(receipts[1].postingMuteVersion,current.version);
    assert.equal((await f.pool.query<{count:number}>('SELECT count(*)::int AS count FROM chat_room_audit_event WHERE "roomId"=$1 AND "eventType" IN (\'posting_mute_applied\',\'posting_mute_extended\',\'posting_mute_revoked\')',[r.room.id])).rows[0].count,2);
  });
  await t.test("leave/rejoin and authorised reinstatement preserve independent identity mutes and reject old dialogs",async()=>{
    const r=await setup();await act(r,"owner","mute","5_minutes");const old=await prepare(r,"owner","revoke"),member=await r.current();
    await core.leaveRoom(r.actors.target,{roomId:r.room.id,expectedGeneration:member.membershipGeneration,expectedVersion:member.version});
    const departed=await core.getMembershipForManagement(r.actors.owner,{roomId:r.room.id,userId:r.people.target.userId});
    await core.joinRoom(r.actors.target,{roomId:r.room.id,expectedGeneration:departed.membershipGeneration});assert.equal((await state(r)).muted,true);
    await assert.rejects(()=>management.actManagedPostingMute(r.actors.owner,old),conflict);
    const active=await r.current();await core.changeMembership(r.actors.owner,{roomId:r.room.id,userId:r.people.target.userId,expectedGeneration:active.membershipGeneration,expectedVersion:active.version,membershipStatus:"removed"});
    const removed=await core.getMembershipForManagement(r.actors.owner,{roomId:r.room.id,userId:r.people.target.userId}),restriction=(await core.getMembershipRestrictions(r.actors.owner,{roomId:r.room.id,userId:r.people.target.userId}))[0];
    await core.clearMembershipRestriction(r.actors.owner,{roomId:r.room.id,userId:r.people.target.userId,expectedGeneration:removed.membershipGeneration,expectedVersion:removed.version,authority:restriction.authority,expectedRestrictionVersion:restriction.version});
    assert.equal((await state(r)).muted,true);assert.equal((await r.current()).membershipStatus,"active");
  });
  await t.test("database guard rejects direct inserts and uncommitted API retries while safe committed replay stays immutable",async()=>{
    const r=await setup(),member=await r.current(),shell=await history.openShell(r.actors.target,{roomId:r.room.id}),key=randomUUID();
    const sent=await history.send(r.actors.target,{roomId:r.room.id,context:shell.context,body:"Committed before posting mute.",clientMessageId:key});
    await act(r,"owner","mute","indefinite");
    await assert.rejects(()=>history.send(r.actors.target,{roomId:r.room.id,context:shell.context,body:"Uncommitted retry.",clientMessageId:randomUUID()}),denied);
    await assert.rejects(()=>core.persistMessage(r.actors.target,{roomId:r.room.id,expectedGeneration:member.membershipGeneration,body:"Direct canonical bypass."}),denied);
    await rejectedChatTransaction(f.pool,client=>client.query('INSERT INTO chat_room_message ("roomId","senderIdentityId","senderMembershipGeneration",body) VALUES ($1,$2,$3,$4)',[r.room.id,r.people.target.identityId,member.membershipGeneration,"Internal SQL bypass."]));
    const replay=await history.send(r.actors.target,{roomId:r.room.id,context:shell.context,body:"Committed before posting mute.",clientMessageId:key});assert(replay.idempotent);assert.equal(replay.message.id,sent.message.id);
    assert.equal((await f.pool.query<{count:number}>('SELECT count(*)::int AS count FROM chat_room_message WHERE "roomId"=$1',[r.room.id])).rows[0].count,1);
    const readable=await history.read(r.actors.target,{roomId:r.room.id,context:shell.context});assert.equal(readable.items[0].body,"Committed before posting mute.");assert.equal(readable.room.canSend,false);assert.equal(readable.room.postingMute?.muted,true);
    const moderation=createRoomModerationRepository(f.pool,{enabled:true,secret}),peerShell=await history.openShell(r.actors.peer,{roomId:r.room.id});
    await moderation.report(r.actors.peer,{roomId:r.room.id,messageId:sent.message.id,context:peerShell.context,report:{category:"harassment",information:"Fictional independent report.",clientReportId:randomUUID()}});
    const caseId=(await f.pool.query<{id:string}>('SELECT id FROM chat_room_moderation_case WHERE "messageId"=$1',[sent.message.id])).rows[0].id,currentCase=await moderation.getCase(r.actors.owner,{caseId});
    await moderation.act(r.actors.owner,{caseId,input:{action:"remove",revision:currentCase.case.revision,clientActionId:randomUUID(),reason:"Fictional protected removal decision."}});
    const removedReplay=await history.send(r.actors.target,{roomId:r.room.id,context:shell.context,body:"Committed before posting mute.",clientMessageId:key});
    assert(removedReplay.idempotent);assert.equal(removedReplay.message.removed,true);assert.equal(removedReplay.message.body,removedRoomMessageText);
  });
  await t.test("mute-then-send transaction ordering prevents check/insert races without losing prior committed sends",async()=>{
    const r=await setup(),shell=await history.openShell(r.actors.target,{roomId:r.room.id});
    const first=await history.send(r.actors.target,{roomId:r.room.id,context:shell.context,body:"Earlier committed message.",clientMessageId:randomUUID()});
    const prepared=await prepare(r,"owner","mute","5_minutes"),client=await f.pool.connect();
    try{await client.query('BEGIN');await client.query('SELECT id FROM chat_room WHERE id=$1 FOR UPDATE',[r.room.id]);
      const mute=management.actManagedPostingMute(r.actors.owner,prepared);
      const send=history.send(r.actors.target,{roomId:r.room.id,context:shell.context,body:"Concurrent attempted message.",clientMessageId:randomUUID()});
      await client.query('COMMIT');const results=await Promise.allSettled([mute,send]);assert.equal(results[0].status,"fulfilled");
      if(results[1].status==="fulfilled")assert.equal((await f.pool.query<{ordered:boolean}>('SELECT message."createdAt"<=mute."imposedAt" AS ordered FROM chat_room_message message CROSS JOIN chat_room_posting_mute mute WHERE message.id=$1 AND mute."roomId"=$2 AND mute."identityId"=$3',[results[1].value.message.id,r.room.id,r.people.target.identityId])).rows[0].ordered,true,"A concurrently accepted send must precede the committed mute decision.");
      else assert(denied(results[1].reason));
    }finally{await client.query('ROLLBACK').catch(()=>undefined);client.release();}
    assert((await history.read(r.actors.target,{roomId:r.room.id,context:shell.context})).items.some(value=>value.id===first.message.id));
    await assert.rejects(()=>history.send(r.actors.target,{roomId:r.room.id,context:shell.context,body:"After committed mute.",clientMessageId:randomUUID()}),denied);
  });
  await t.test("natural expiry survives new repositories and connections, and never lifts a room lock",async()=>{
    const r=await setup();await act(r,"owner","mute","5_minutes");const replacement=new Pool({connectionString:f.connectionString,max:1});
    try{const client=await replacement.connect();try{assert.equal((await loadPostingMuteStates(client,r.room.id,[r.people.target.identityId])).get(r.people.target.identityId)!.muted,true);}finally{client.release();}}finally{await replacement.end();}
    await expire(r);assert.equal((await state(r)).muted,false);const shell=await history.openShell(r.actors.target,{roomId:r.room.id});
    await history.send(r.actors.target,{roomId:r.room.id,context:shell.context,body:"Authorised after natural expiry.",clientMessageId:randomUUID()});
    const room=await core.getRoom(r.actors.owner,{roomId:r.room.id});await core.changeRoomStatus(r.actors.owner,{roomId:r.room.id,expectedVersion:room.version,status:"locked"});
    assert.equal((await history.read(r.actors.target,{roomId:r.room.id,context:shell.context})).room.canSend,false);
  });
  await t.test("an older repeatable-read SQL sender serializes against the committed posting fence",async()=>{
    const r=await setup(),member=await r.current(),client=await f.pool.connect();
    try{
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');await client.query('SELECT id FROM chat_room WHERE id=$1',[r.room.id]);
      await act(r,"owner","mute","5_minutes");
      await assert.rejects(()=>client.query('INSERT INTO chat_room_message ("roomId","senderIdentityId","senderMembershipGeneration",body) VALUES ($1,$2,$3,$4)',[r.room.id,r.people.target.identityId,member.membershipGeneration,"A stale repeatable-read sender."]),error=>!!error&&typeof error==="object"&&"code" in error&&error.code==="40001");
    }finally{await client.query('ROLLBACK');client.release();}
  });
  await t.test("mute leaves incoming delivery, history, read cursors, unread and group notification eligibility intact",async()=>{
    const r=await setup(),before=await r.current(),shell=await history.openShell(r.actors.target,{roomId:r.room.id});await act(r,"owner","mute","5_minutes");
    const owner=ownChatMembership(await core.getMembership(r.actors.owner,{roomId:r.room.id})),message=await core.persistMessage(r.actors.owner,{roomId:r.room.id,expectedGeneration:owner.membershipGeneration,body:"Incoming while posting muted."});
    assert((await history.read(r.actors.target,{roomId:r.room.id,context:shell.context})).items.some(value=>value.id===message.message.id));
    assert((await notifications.recipients([message.message.id],[r.people.target.userId])).some(value=>value.userId===r.people.target.userId));
    const summary=await unread.summary(r.actors.target,{roomIds:[r.room.id]});assert.equal(summary.rooms[0].count,"1");
    await core.advanceRead(r.actors.target,{roomId:r.room.id,expectedGeneration:before.membershipGeneration,sequence:message.message.messageSequence});
    assert(BigInt((await r.current()).lastReadSequence)>BigInt(before.lastReadSequence));
    const other=await core.createTutorRoom(r.actors.owner,{name:"Independent other room",status:"active",visibility:"public"});await core.joinRoom(r.actors.target,{roomId:other.id});
    const otherShell=await history.openShell(r.actors.target,{roomId:other.id});await history.send(r.actors.target,{roomId:other.id,context:otherShell.context,body:"Unrelated room remains writable.",clientMessageId:randomUUID()});
  });
  for(const table of ["chat_room_audit_event","chat_room_member_moderation_operation"] as const)await t.test(`failed ${table} evidence rolls back the entire posting action`,async()=>{
    const r=await setup(),prepared=await prepare(r,"owner","mute","5_minutes"),before=await r.current();
    const beforeAudit=(await f.pool.query<{count:number}>('SELECT count(*)::int AS count FROM chat_room_audit_event WHERE "roomId"=$1',[r.room.id])).rows[0].count;
    await f.pool.query(`CREATE FUNCTION qa_posting_reject() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Controlled required posting evidence failure.'; END $$; CREATE TRIGGER zz_qa_posting_reject BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION qa_posting_reject()`);
    try{await assert.rejects(()=>management.actManagedPostingMute(r.actors.owner,prepared),denied);}finally{await f.pool.query(`DROP TRIGGER zz_qa_posting_reject ON ${table}; DROP FUNCTION qa_posting_reject()`);}
    assert.equal((await state(r)).muted,false);assert.deepEqual(await r.current(),before);assert.equal((await layers(r)).length,0);
    assert.equal((await f.pool.query<{count:number}>('SELECT count(*)::int AS count FROM chat_room_audit_event WHERE "roomId"=$1',[r.room.id])).rows[0].count,beforeAudit);
    assert.equal((await f.pool.query<{count:number}>('SELECT count(*)::int AS count FROM chat_room_member_moderation_operation WHERE "roomId"=$1',[r.room.id])).rows[0].count,0);
  });
  await t.test("protected receipts link canonical audits and exact minimal transactional posting signals",async()=>{
    const r=await setup(),listener=await f.pool.connect(),events:string[]=[];const receive=(event:{payload?:string})=>{if(event.payload)events.push(event.payload);};
    try{listener.on("notification",receive);await listener.query('LISTEN tutorseekers_realtime');await act(r,"owner","mute","5_minutes");
      await waitForChatCondition(()=>events.some(value=>{const event=JSON.parse(value);return event.type==="chat.room.posting_changed"&&event.roomId===r.room.id&&event.userId===r.people.target.userId;}),"Posting mute did not publish its exact target.");
      const own=events.map(value=>JSON.parse(value)).filter(value=>value.roomId===r.room.id);assert(own.every(value=>value.type==="chat.room.posting_changed"));assert(!JSON.stringify(own).includes("Fictional protected posting reason"));
    }finally{await listener.query('UNLISTEN *');listener.off("notification",receive);listener.release();}
    const receipt=(await f.pool.query<{protectedNotes:string;action:string;auditIds:string[];durationOption:string;postingMuteExpiresAt:Date}>('SELECT "protectedNotes",action,"auditIds","durationOption","postingMuteExpiresAt" FROM chat_room_member_moderation_operation WHERE "roomId"=$1',[r.room.id])).rows[0];
    assert.equal(receipt.action,"posting_mute_applied");assert.equal(receipt.durationOption,"5_minutes");assert.equal(receipt.protectedNotes,"Fictional protected posting reason.");assert.equal(receipt.auditIds.length,1);
    const audit=(await f.pool.query<{metadata:unknown}>('SELECT metadata FROM chat_room_audit_event WHERE id=$1',[receipt.auditIds[0]])).rows[0];assert(!JSON.stringify(audit).includes(receipt.protectedNotes));
    await assert.rejects(()=>f.pool.query('DELETE FROM chat_room_member_moderation_operation WHERE "roomId"=$1',[r.room.id]));
    await assert.rejects(()=>f.pool.query('DELETE FROM chat_room_posting_mute WHERE "roomId"=$1',[r.room.id]));
  });
  await t.test("a dedicated manager principal needs the room sequence fence while retaining private data and history denials",async()=>{
    const r=await setup(),role=`chat_test_posting_${randomUUID().replaceAll("-","")}`;
    assert.match(role,/^chat_test_posting_[a-f0-9]{32}$/);assert.match(f.schema,/^chat_test_[a-f0-9]{32}$/);
    let restricted:Pool|undefined;
    await f.pool.query(`CREATE ROLE "${role}" NOLOGIN NOINHERIT`);
    try{
      await f.pool.query(`GRANT USAGE ON SCHEMA "${f.schema}" TO "${role}";
        GRANT SELECT(id,name,role,banned,"banExpires"),UPDATE(id) ON "user" TO "${role}";
        GRANT SELECT(id,"userId","expiresAt"),UPDATE(id) ON session TO "${role}";
        GRANT SELECT("userId","ageCategory","tutorVerificationStatus","messagingStatus"),UPDATE("userId") ON messaging_profile TO "${role}";
        GRANT SELECT(id,"userId"),INSERT("userId"),UPDATE(id) ON messaging_identity TO "${role}";
        GRANT SELECT("blockerIdentityId","blockedIdentityId") ON user_block TO "${role}";
        GRANT SELECT ON chat_room,chat_room_member,chat_room_restriction TO "${role}";
        GRANT UPDATE(name) ON chat_room TO "${role}";
        GRANT SELECT,INSERT ON chat_room_posting_mute,chat_room_member_moderation_operation TO "${role}";
        GRANT UPDATE("imposedByIdentityId","expiresAt","reasonCode","revokedAt","revokedByIdentityId") ON chat_room_posting_mute TO "${role}";
        GRANT INSERT ON chat_room_audit_event TO "${role}";
        GRANT SELECT(id,"roomId","actorIdentityId","targetIdentityId","eventType") ON chat_room_audit_event TO "${role}";
        GRANT EXECUTE ON FUNCTION messaging_trim(text),chat_room_plain_text(text),chat_room_audit_metadata_valid(jsonb),chat_room_guard_room(),chat_room_guard_audit(),
          chat_room_guard_posting_mute(),chat_room_guard_member_moderation_operation(),chat_room_live_posting_changed(),chat_room_publish_live_change(text,uuid,uuid,text) TO "${role}"`);
      const scoped=new URL(f.connectionString);scoped.searchParams.set("options",`-c search_path=${f.schema} -c role=${role}`);
      restricted=new Pool({connectionString:scoped.toString(),max:2,connectionTimeoutMillis:2_000,statement_timeout:10_000});
      const manager=createMemberManagementRepository(restricted,{cursorSecret:secret,postingMutesEnabled:true});
      const prepareRestricted=async(action:PostingMuteAction,duration?:PostingMuteDuration)=>{
        const row=(await manager.listManagedMembers(r.actors.owner,{roomId:r.room.id,search:"Fictional Posting Target"})).items[0];assert(row);
        const review=await manager.reviewManagedPostingMute(r.actors.owner,{roomId:r.room.id,memberRef:row.memberRef}),capability=review.actions.find(value=>value.action===action&&value.authority==="room_owner");assert(capability);
        return{roomId:r.room.id,memberRef:row.memberRef,input:{token:capability.token,clientActionId:randomUUID(),reasonCode:"administrative_correction",notes:"A fictional protected principal proof.",confirmed:true,...(duration?{duration}:{})} as ManagedPostingMuteInput};
      };
      assert.deepEqual((await restricted.query<{nameUpdate:boolean;sequenceUpdate:boolean}>(`SELECT has_column_privilege(current_user,'chat_room','name','UPDATE') AS "nameUpdate",has_column_privilege(current_user,'chat_room','nextMessageSequence','UPDATE') AS "sequenceUpdate"`)).rows,[{nameUpdate:true,sequenceUpdate:false}]);
      const prepared=await prepareRestricted("mute","5_minutes"),before=await r.current(),beforeAudit=(await f.pool.query<{count:number}>('SELECT count(*)::int AS count FROM chat_room_audit_event WHERE "roomId"=$1',[r.room.id])).rows[0].count;
      await assert.rejects(()=>manager.actManagedPostingMute(r.actors.owner,prepared),error=>error instanceof ChatRoomError&&error.code==="UNAVAILABLE"&&error.reason===undefined);
      assert.equal((await state(r)).muted,false);assert.equal((await layers(r)).length,0);assert.deepEqual(await r.current(),before);
      assert.equal((await f.pool.query<{count:number}>('SELECT count(*)::int AS count FROM chat_room_member_moderation_operation WHERE "roomId"=$1',[r.room.id])).rows[0].count,0);
      assert.equal((await f.pool.query<{count:number}>('SELECT count(*)::int AS count FROM chat_room_audit_event WHERE "roomId"=$1',[r.room.id])).rows[0].count,beforeAudit);
      await f.pool.query(`GRANT UPDATE("nextMessageSequence") ON chat_room TO "${role}"`);
      assert.equal((await manager.actManagedPostingMute(r.actors.owner,prepared)).outcome,"muted");
      assert.equal((await manager.actManagedPostingMute(r.actors.owner,prepared)).idempotent,true);
      const revoked=await manager.actManagedPostingMute(r.actors.owner,await prepareRestricted("revoke"));assert.equal(revoked.outcome,"revoked");assert.equal((await state(r)).muted,false);
      assert.equal((await f.pool.query<{count:number}>('SELECT count(*)::int AS count FROM chat_room_member_moderation_operation WHERE "roomId"=$1',[r.room.id])).rows[0].count,2);
      const deniedSql=(error:unknown)=>!!error&&typeof error==="object"&&"code" in error&&error.code==="42501";
      for(const query of ['SELECT email FROM "user"','SELECT token FROM session','SELECT password FROM account','SELECT body FROM message','SELECT body FROM chat_room_message','SELECT metadata FROM chat_room_audit_event'])await assert.rejects(()=>restricted!.query(query),deniedSql);
      await assert.rejects(()=>restricted!.query('UPDATE chat_room_message SET body=\'Forbidden rewrite\' WHERE "roomId"=$1',[r.room.id]),deniedSql);
      await assert.rejects(()=>restricted!.query('DELETE FROM chat_room_audit_event WHERE "roomId"=$1',[r.room.id]),deniedSql);
      await assert.rejects(()=>restricted!.query('DELETE FROM chat_room_member_moderation_operation WHERE "roomId"=$1',[r.room.id]),deniedSql);
      await assert.rejects(()=>restricted!.query('DELETE FROM chat_room_posting_mute WHERE "roomId"=$1',[r.room.id]),deniedSql);
    }finally{
      await restricted?.end();await f.pool.query(`DROP OWNED BY "${role}"`);await f.pool.query(`DROP ROLE "${role}"`);
    }
    assert.equal((await f.pool.query('SELECT 1 FROM pg_roles WHERE rolname=$1',[role])).rowCount,0);
  });
});
