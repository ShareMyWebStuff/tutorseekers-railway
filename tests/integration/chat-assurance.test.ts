import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test,type TestContext} from "node:test";
import {replyEnvironment,replyFixture,replySecret} from "../chat-reply-test-helpers";
import {createMemberManagementRepository} from "../../src/lib/chat-rooms/member-management-repository";
import {createRoomSearchRepository} from "../../src/lib/chat-rooms/search-repository";
import {createRoomUnreadRepository} from "../../src/lib/chat-rooms/unread-repository";
import {savedScope} from "../../src/lib/chat-rooms/bookmarks";
import {ChatRoomError} from "../../src/lib/chat-rooms/types";
import {createRoomGroupNotificationStore} from "../../realtime/src/notifications/room-group-store";
import type {RoomModerationActionInput} from "../../shared/chat-room-moderation";

// Use real session, admission, transaction, trigger and visibility paths.
// Test failures identify the surface, never dump a response or session.
function privateFieldsAbsent(value:unknown,extra:readonly string[]=[]){
  const data=JSON.stringify(value);
  assert(!/example\.test|reporterIdentityId|protectedText|sessionId|requestFingerprint|PrivateExplanation|InvestigatorNote|chat\/v1\//i.test(data));
  for(const marker of extra)assert(!data.includes(marker),"Unexpected confidential field");
}

async function journey(t:TestContext){
  const f=await replyFixture(t);
  replyEnvironment(t,{CHAT_ROOM_PINS_ENABLED:"true",CHAT_MESSAGE_BOOKMARKS_ENABLED:"true",
    CHAT_MESSAGE_REACTIONS_ENABLED:"true",CHAT_MESSAGE_MENTIONS_ENABLED:"true",CHAT_MESSAGE_EDITING_ENABLED:"true",
    CHAT_MESSAGE_EDIT_WINDOW_MINUTES:"15",CHAT_MESSAGE_EDIT_MAX_REVISIONS:"5",CHAT_MESSAGE_EDIT_LIMIT_PER_MINUTE:"20"});
  const roomId=(await f.make()).id;
  const scope=async(actor:typeof f.v,id=roomId)=>({roomId:id,context:(await f.web.openShell(actor,{roomId:id})).context});
  const viewer=await scope(f.v),author=await scope(f.p),owner=await scope(f.o);
  const search=createRoomSearchRepository(f.pool,{secret:replySecret});
  const unread=createRoomUnreadRepository(f.pool,{secret:replySecret});
  const reports=async(messageId:string,messageRevision=0)=>{
    const report={category:"child_safeguarding" as const,clientReportId:randomUUID(),messageRevision,
      information:"PrivateExplanation for fictional review"};
    const submit=()=>f.moderation.report(f.v,{...viewer,messageId,report});
    const receipt=await submit(),retry=await submit();
    assert.equal(receipt.id,retry.id);
    assert(retry.idempotent);
    privateFieldsAbsent(receipt,[f.viewer.identityId,f.peer.identityId]);
    const queue=await f.moderation.queue(f.a,{view:"safeguarding",roomId});
    assert.equal(queue.total,"1");
    const caseId=queue.items[0].id;
    const detail=()=>f.moderation.getCase(f.a,{caseId});
    const act=async(input:Omit<RoomModerationActionInput,"revision"|"clientActionId">)=>
      f.moderation.act(f.a,{caseId,input:{...input,revision:(await detail()).case.revision,clientActionId:randomUUID()}});
    const audit=async()=>(await f.pool.query<{
      kind:string;reasonCode:string;authority:string;actorIdentityId:string;createdAt:Date;messageId:string;roomId:string;
    }>(`SELECT kind,"reasonCode",authority,"actorIdentityId","createdAt","messageId","roomId"
      FROM chat_room_moderation_action WHERE "caseId"=$1 ORDER BY "createdAt",id`,[caseId])).rows;
    return {caseId,queue,detail,act,audit};
  };
  return {...f,roomId,scope,viewerScope:viewer,authorScope:author,ownerScope:owner,search,unread,reports};
}

test("A and G: student report, audited investigation, resolution, reopening and administrator demotion",async t=>{
  const f=await journey(t);
  const {message}=await f.send(f.p,f.roomId,"OriginalAssuranceText");
  assert(message.editToken);
  await f.web.edit(f.p,{...f.authorScope,messageId:message.id,body:"RevisedAssuranceText",
    revision:message.editToken,clientEditId:randomUUID()});
  const c=await f.reports(message.id,1);
  const summary=()=>f.moderation.safeguardingSummary(f.a);
  assert.equal((await summary()).outstanding,"1");
  const initial=await c.detail();
  assert(initial.case.protected);
  assert.equal(initial.case.reportCount,"1");
  privateFieldsAbsent([initial,c.queue,await summary()],["OriginalAssuranceText","RevisedAssuranceText",f.viewer.identityId]);
  for(const actor of [f.p,f.v,f.o,f.x]){
    await assert.rejects(f.moderation.getCase(actor,{caseId:c.caseId}),ChatRoomError);
    await assert.rejects(f.moderation.safeguardingSummary(actor),ChatRoomError);
  }
  await c.act({action:"assign",assigneeIdentityId:f.admin.identityId});
  await c.act({action:"start_review"});
  await c.act({action:"note",text:"InvestigatorNote for fictional review"});
  const inspect={caseId:c.caseId,revision:(await c.detail()).case.revision,reason:"Fictional case review"};
  const evidence=await f.moderation.inspect(f.a,inspect);
  assert.equal(evidence.message.body,message.body);
  assert.equal(evidence.versions?.length,2);
  assert(evidence.versions?.at(-1)?.reported);
  assert(!JSON.stringify(evidence).includes("PrivateExplanation"));
  const reporter=await f.moderation.reporterDetails(f.a,inspect);
  assert.equal(reporter.reports[0].reporterIdentityId,f.viewer.identityId);
  assert(reporter.reports[0].information.includes("PrivateExplanation"));
  await c.act({action:"resolve_no_action",reason:"Fictional resolution"});
  assert.equal((await summary()).outstanding,"0");
  await c.act({action:"reopen",reason:"Fictional additional context"});
  assert.equal((await summary()).outstanding,"1");
  const fresh={...inspect,revision:(await c.detail()).case.revision};
  assert((await c.detail()).case.protected);
  const log=await c.audit();
  assert.deepEqual(log.map(row=>row.kind).sort(),["report_submitted","report_assigned","review_started",
    "note_added","evidence_inspected","reporter_details_accessed","resolved_no_action","reopened"].sort());
  for(const action of log){
    assert(action.reasonCode&&Number.isFinite(action.createdAt.getTime()));
    assert.equal(action.roomId,f.roomId);
    assert.equal(action.messageId,message.id);
    const submission=action.kind==="report_submitted";
    assert.equal(action.actorIdentityId,submission?f.viewer.identityId:f.admin.identityId);
    assert.equal(action.authority,submission?"room_member":"platform_admin");
  }
  await f.pool.query(`UPDATE "user" SET role='student' WHERE id=$1`,[f.admin.userId]);
  await assert.rejects(summary(),ChatRoomError);
  await assert.rejects(c.detail(),ChatRoomError);
  await assert.rejects(f.moderation.inspect(f.a,fresh),ChatRoomError);
  await assert.rejects(f.moderation.reporterDetails(f.a,fresh),ChatRoomError);
  assert.deepEqual(await c.audit(),log);
  privateFieldsAbsent(await f.web.read(f.v,f.viewerScope),[c.caseId]);
});

test("B: removal revokes a reader's projections only in the affected room",async t=>{
  const f=await journey(t);
  const other=(await f.make()).id;
  const keep=await f.scope(f.v,other);
  const {message}=await f.send(f.p,f.roomId,"AlgebraExample");
  const retained=(await f.send(f.p,other,"GeometryExample")).message;
  const read=()=>f.web.read(f.v,f.viewerScope);
  const search=()=>f.search.search(f.v,{...f.viewerScope,criteria:{query:"AlgebraExample",mineOnly:false}});
  assert.equal((await read()).items[0].id,message.id);
  assert.equal((await search()).items[0].id,message.id);
  const management=createMemberManagementRepository(f.pool,{cursorSecret:replySecret});
  await f.pool.query('UPDATE "user" SET name=$1 WHERE id=$2',["Fictional Algebra Student",f.viewer.userId]);
  const page=await management.listManagedMembers(f.o,{roomId:f.roomId,search:"Algebra Student"});
  privateFieldsAbsent(page,[f.viewer.userId,f.viewer.sessionId,f.viewer.identityId]);
  const memberRef=page.items[0].memberRef;
  const review=await management.reviewManagedMember(f.o,{roomId:f.roomId,memberRef});
  const action=review.actions.find(item=>item.action==="remove");
  assert(action);
  const result=await management.actManagedMember(f.o,{roomId:f.roomId,memberRef:review.detail.memberRef,
    input:{token:action.token,clientActionId:randomUUID(),reasonCode:"administrative_correction",notes:"InvestigatorNote",confirmed:true}});
  assert.equal(result.outcome,"removed");
  privateFieldsAbsent(result);
  await assert.rejects(read(),ChatRoomError);
  await assert.rejects(search(),ChatRoomError);
  await assert.rejects(f.web.pins(f.v,f.viewerScope),ChatRoomError);
  await assert.rejects(f.unread.get(f.v,f.viewerScope),ChatRoomError);
  await assert.rejects(f.core.joinRoom(f.v,{roomId:f.roomId}),ChatRoomError);
  assert.equal((await f.web.read(f.v,keep)).items[0].id,retained.id);
  assert.equal((await f.send(f.v,other,"Fictional answer")).message.body,"Fictional answer");
});

test("C: protected placement retirement, removal, restoration and rollback keep one evidence trail",async t=>{
  const f=await journey(t);
  await f.pool.query('UPDATE "user" SET name=$1 WHERE id=$2',["Fictional Robin",f.viewer.userId]);
  await f.send(f.v,f.roomId,"Fictional introduction");
  const targets=await f.web.suggest(f.p,{...f.authorScope,query:"Robin",limit:10});
  privateFieldsAbsent(targets,[f.viewer.identityId,f.viewer.userId]);
  const {message}=await f.web.send(f.p,{...f.authorScope,body:"@Participant IllustrativeAlgebra",clientMessageId:randomUUID(),
    mentions:[{start:0,end:12,reference:targets[0].reference}]});
  const messageId=message.id,batch={...f.viewerScope,ids:[messageId]};
  const reply=await f.send(f.v,f.roomId,"Fictional reply",messageId);
  const bookmark=(await f.web.bookmarks(f.v,batch)).items[0];
  await f.web.setBookmark(f.v,{...f.viewerScope,messageId,saved:true,revision:bookmark.revision});
  const reaction=(await f.web.reactions(f.v,batch)).items[0];
  await f.web.setReaction(f.v,{...f.viewerScope,messageId,selected:true,code:"helpful",revision:reaction.revision!});
  const pin=await f.web.pins(f.o,f.ownerScope);
  await f.web.setPin(f.o,{...f.ownerScope,messageId,pinned:true,revision:pin.revision!});
  const history=async()=>{
    const page=await f.web.read(f.v,f.viewerScope);
    return {page,target:page.items.find(item=>item.id===messageId)!,quote:page.items.find(item=>item.id===reply.message.id)!.replyTo};
  };
  const search=()=>f.search.search(f.v,{...f.viewerScope,criteria:{query:"IllustrativeAlgebra",mineOnly:false}});
  const saved=()=>f.web.saved(f.v,savedScope(f.v),{query:"IllustrativeAlgebra"});
  const pins=()=>f.web.pins(f.v,f.viewerScope);
  const reactions=()=>f.web.reactions(f.v,batch);
  const unread=()=>f.unread.get(f.v,f.viewerScope);
  const recipients=()=>createRoomGroupNotificationStore(f.pool).recipients([messageId],[f.viewer.userId]);
  for(const read of [saved,pins,reactions,search])assert.equal((await read()).items.length,1);
  assert((await history()).target.mentions?.[0].isCurrentUser);
  assert.equal((await history()).quote?.status,"available");
  assert.equal((await unread()).count,"1");
  const checkMention=async()=>{
    const targets=await recipients();
    assert.equal(targets.length,1);
    const {userId,payload}=targets[0];
    assert.equal(userId,f.viewer.userId);
    assert.equal(payload.kind,"mention");
    assert.equal(payload.messageId,messageId);
    assert(payload.expiresAt>payload.issuedAt&&payload.authorityExpiresAt>=payload.expiresAt);
    privateFieldsAbsent(payload,["IllustrativeAlgebra"]);
  };
  await checkMention();
  const c=await f.reports(messageId);
  const retired=async()=>{
    for(const read of [saved,pins,reactions])assert.equal((await read()).items.length,0);
  };
  await retired();
  const protectedView=await history();
  assert.equal(protectedView.target.body,message.body);
  assert.equal(protectedView.quote?.status,"available");
  assert.equal((await search()).items[0].id,messageId);
  assert.equal((await unread()).count,"1");
  assert(protectedView.target.mentions?.[0].isCurrentUser);
  await checkMention();
  privateFieldsAbsent([protectedView.page,await search(),await unread()],[c.caseId]);
  const removal={action:"remove" as const,reason:"Fictional safety review"};
  const original=await c.audit(),revision=(await c.detail()).case.revision;
  // Fail the transaction after the moderation action insert.
  await f.pool.query(`ALTER TABLE chat_room_message_moderation ADD CONSTRAINT fixture_no_removal CHECK (NOT removed) NOT VALID`);
  try{await assert.rejects(c.act(removal),{name:"ChatRoomError",code:"CONFLICT"});}
  finally{await f.pool.query("ALTER TABLE chat_room_message_moderation DROP CONSTRAINT fixture_no_removal");}
  assert.deepEqual(await c.audit(),original);
  assert.equal((await c.detail()).case.revision,revision);
  assert.equal((await history()).target.body,message.body);
  await c.act(removal);
  await assert.rejects(f.moderation.inspect(f.a,{caseId:c.caseId,revision,reason:"Stale fictional inspection"}),
    {name:"ChatRoomError",code:"CONFLICT"});
  const removed=await history();
  assert(removed.target.removed);
  assert(!removed.target.mentions?.length);
  assert.equal(removed.quote?.status,"unavailable");
  assert.equal((await search()).items.length,0);
  assert.equal((await unread()).count,"0");
  assert.equal((await recipients()).length,0);
  assert(!JSON.stringify(removed.page).includes("IllustrativeAlgebra"));
  await retired();
  await c.act({action:"restore",reason:"Fictional authorised restoration"});
  assert.equal((await history()).target.body,message.body);
  assert((await c.detail()).case.protected);
  await retired();
  assert.deepEqual((await c.audit()).map(row=>row.kind),["report_submitted","message_removed","message_restored"]);
});

test("E: sign-out and expiry retire session-bound contexts across a change of reader",async t=>{
  const f=await journey(t);
  await f.send(f.p,f.roomId,"Fictional sequence");
  await f.pool.query("DELETE FROM session WHERE id=$1",[f.viewer.sessionId]);
  await assert.rejects(f.web.read(f.v,f.viewerScope),ChatRoomError);
  await assert.rejects(f.web.read(f.p,f.viewerScope),ChatRoomError);
  const page=await f.web.read(f.p,f.authorScope);
  assert.equal(page.items[0].body,"Fictional sequence");
  privateFieldsAbsent(page,[f.viewer.sessionId,f.peer.sessionId]);
  await f.pool.query(`UPDATE session SET "expiresAt"=now()-interval '1 second' WHERE id=$1`,[f.peer.sessionId]);
  await assert.rejects(f.web.read(f.p,f.authorScope),ChatRoomError);
});
