import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test,type TestContext} from "node:test";
import {replyFixture,replySecret,replyEnvironment} from "../chat-reply-test-helpers";
import {createRoomWorkflowTokenCodec} from "../../src/lib/chat-rooms/invitation-token";
import {createRoomSearchApi} from "../../src/lib/chat-rooms/search-api";
import {expiredContextCode,RoomSearchContextExpiredError,RoomSearchTargetError} from "../../src/lib/chat-rooms/search-types";
import {createMessagingRepository} from "../../src/lib/messaging/repository";
import {ChatRoomError} from "../../src/lib/chat-rooms/types";
import {chatActorFor,chatFixture,waitForChatCondition} from "../chat-test-helpers";
import {createRoomSearchRepository} from "../../src/lib/chat-rooms/search-repository";
import {createRoomMessageApi} from "../../src/lib/chat-rooms/message-api";
import {savedScope} from "../../src/lib/chat-rooms/bookmarks";
import {EditError} from "../../src/lib/chat-rooms/edits";

async function fixture(t:TestContext){
  const f=await replyFixture(t);
  replyEnvironment(t,{CHAT_MESSAGE_EDITING_ENABLED:"true",CHAT_MESSAGE_EDIT_WINDOW_MINUTES:"15",CHAT_MESSAGE_EDIT_MAX_REVISIONS:"5",
    CHAT_MESSAGE_EDIT_LIMIT_PER_MINUTE:"20",CHAT_ROOM_PINS_ENABLED:"true",CHAT_MESSAGE_BOOKMARKS_ENABLED:"true",
    CHAT_MESSAGE_MENTIONS_ENABLED:"true",CHAT_MESSAGE_REACTIONS_ENABLED:"true"});
  const roomId=(await f.make()).id,key=randomUUID(),original="Original algebra";
  const scope=async(actor=f.v)=>({roomId,context:(await f.web.openShell(actor,{roomId})).context});
  const own=await scope(),peer=await scope(f.p),owner=await scope(f.o);
  const message=(await f.send(f.v,roomId,original,undefined,key)).message,messageId=message.id;
  assert(message.editToken);
  assert(message.editServerNow&&Date.parse(message.editServerNow)<Date.parse(message.editUntil!));
  const target={...own,messageId};
  const read=async()=>(await f.web.read(f.v,own)).items.find(m=>m.id===messageId)!;
  const command=(body="Revised geometry",revision=message.editToken!)=>({...target,revision,body,clientEditId:randomUUID()});
  const report=(messageRevision:number,category:"harassment"|"child_safeguarding"="harassment")=>
    f.moderation.report(f.p,{...peer,messageId,report:{messageRevision,category,information:"Fictional evidence",clientReportId:randomUUID()}});
  return {...f,peerAccount:f.peer,ownerAccount:f.owner,key,original,roomId,messageId,message,own,peer,owner,target,read,command,report};
}

test("044 upgrades without rewriting messages, 045 grants no public evidence access",async t=>{
  const f=await chatFixture(t,{throughMigration:"044_chat_room_message_bookmarks.sql"});
  const before=(await f.pool.query("SELECT oid FROM pg_class WHERE oid='chat_room_message'::regclass")).rows;
  await f.applyMigration("045_chat_room_message_edits.sql");
  assert.deepEqual((await f.pool.query("SELECT oid FROM pg_class WHERE oid='chat_room_message'::regclass")).rows,before);
  assert.equal((await f.pool.query("SELECT has_table_privilege('public','chat_room_message_revision','SELECT') AS allowed")).rows[0].allowed,false);
});

test("identity, idempotency, current projections, notifications and evidence",async t=>{
  const f=await fixture(t),{web,v,p,o,own,peer,owner,roomId,messageId,target}=f;
  const search=createRoomSearchRepository(f.pool,{secret:replySecret});
  const query=async(query:string)=>(await search.search(p,{...peer,criteria:{query}})).items;
  const reply=await f.send(p,roomId,"Child reply",messageId);
  const bookmark=(await web.bookmarks(p,{...peer,ids:[messageId]})).items[0];
  await web.setBookmark(p,{...peer,messageId,revision:bookmark.revision,saved:true});
  const saved=(query:string)=>web.saved(p,savedScope(p),{query});
  const card=(await saved("algebra")).items[0];
  const pin=await web.pins(o,owner);
  await web.setPin(o,{...owner,messageId,revision:pin.revision!,pinned:true});
  const reaction=(await web.reactions(p,{...peer,ids:[messageId]})).items[0];
  await web.setReaction(p,{...peer,messageId,revision:reaction.revision!,code:"love",selected:true});
  const state=async()=>(await f.pool.query(`SELECT (SELECT jsonb_agg(m ORDER BY m.id) FROM chat_room_message m) AS originals,
    (SELECT jsonb_agg("lastReadSequence" ORDER BY "identityId") FROM chat_room_member) AS reads,
    (SELECT "nextMessageSequence" FROM chat_room WHERE id=$1) AS sequence`,[roomId])).rows;
  const before=await state(),command=f.command(),listener=await f.pool.connect(),events:string[]=[],barrier=randomUUID();
  try{
    listener.on("notification",e=>events.push(e.payload!));await listener.query("LISTEN tutorseekers_realtime");
    assert.deepEqual(await web.edit(v,f.command(f.original)),{changed:false,idempotent:false});
    const accepted=await Promise.all([web.edit(v,command),web.edit(v,command)]);
    assert.equal(accepted.filter(r=>r.changed).length,1);assert.equal(accepted.filter(r=>r.idempotent).length,1);
    await assert.rejects(web.edit(v,{...command,body:"Another payload"}));
    const retry=await f.send(v,roomId,f.original,undefined,f.key);
    assert(retry.idempotent);assert.equal(retry.message.body,command.body);assert.equal(retry.message.id,messageId);
    await assert.rejects(f.send(v,roomId,"Different",undefined,f.key));
    await f.pool.query("SELECT pg_notify('tutorseekers_realtime',$1)",[barrier]);
    await waitForChatCondition(()=>events.includes(barrier),"No event barrier");
    const actual=events.filter(e=>e!==barrier).map(e=>JSON.parse(e));
    assert.deepEqual(actual.map(e=>e.type),["chat.room.message_edited"]);
    assert.deepEqual(Object.keys(actual[0]).sort(),["eventId","messageId","occurredAt","roomId","type","version"]);
  }finally{await listener.query("UNLISTEN *");listener.removeAllListeners("notification");listener.release();}
  assert.deepEqual(await state(),before);
  const current=await f.read();assert.equal(current.editRevision,1);assert.equal(current.createdAt,f.message.createdAt);
  const other=await web.read(p,peer),visible=other.items.find(m=>m.id===messageId)!;
  assert(!visible.editToken&&!visible.canViewEdits);assert.equal(visible.editServerNow,undefined);assert(!JSON.stringify(other).includes(f.original));
  const quote=other.items.find(m=>m.id===reply.message.id)?.replyTo;
  assert(quote?.status==="available"&&quote.preview===command.body&&quote.id===messageId);
  assert.equal((await query("geometry"))[0].id,messageId);assert.deepEqual(await query("algebra"),[]);
  assert.equal((await search.context(p,{...peer,messageId})).items.find(m=>m.id===messageId)?.body,command.body);
  assert.equal((await web.pins(v,own)).items[0].preview,command.body);
  assert.deepEqual((await saved("algebra")).items,[]);assert.equal((await saved("geometry")).items[0].savedAt,card.savedAt);
  assert.equal((await web.reactions(p,{...peer,ids:[messageId]})).items[0].reactions[0].count,1);
  assert.deepEqual((await web.history(v,target)).map(item=>item.body),[f.original,command.body]);
  for(const actor of [p,o])await assert.rejects(web.history(actor,{...target,...(actor===p?peer:owner)}));
  for(const sql of ["UPDATE chat_room_message_revision SET body='changed'","DELETE FROM chat_room_message_revision"])await assert.rejects(f.pool.query(sql));
  process.env.CHAT_MESSAGE_EDITING_ENABLED="false";
  const disabled=await f.read();assert(!disabled.editToken&&!disabled.canViewEdits);assert.equal(disabled.body,command.body);assert.equal(disabled.editRevision,1);
  await assert.rejects(web.edit(v,f.command("Forbidden",current.editToken)));
});

test("competing sessions, content safety, revision budget and no extension",async t=>{
  const f=await fixture(t),edit=(body:string)=>f.web.edit(f.v,f.command(body));
  for(const body of ["","   ","x".repeat(10001),"bad\u0000body"])await assert.rejects(async()=>edit(body));
  process.env.CHAT_CONTENT_CONTROLS_ENABLED="true";process.env.CHAT_CONTENT_PROHIBITED_PHRASES_JSON='["forbidden example"]';
  try{await assert.rejects(edit("Forbidden example"));}finally{process.env.CHAT_CONTENT_CONTROLS_ENABLED="false";delete process.env.CHAT_CONTENT_PROHIBITED_PHRASES_JSON;}
  const outcomes=await Promise.allSettled([edit("A"),edit("B")]);
  assert.equal(outcomes.filter(o=>o.status==="fulfilled").length,1);
  assert(outcomes.some(o=>o.status==="rejected"&&o.reason instanceof EditError&&o.reason.outcome==="EDIT_CONFLICT"));
  for(let n=2;n<=5;n++){const m=await f.read();assert.equal(m.editUntil,f.message.editUntil);await f.web.edit(f.v,f.command("Version "+n,m.editToken));}
  assert.equal((await f.read()).editToken,undefined);
  await assert.rejects(edit("Six"),e=>e instanceof EditError&&e.outcome==="EDIT_LIMIT_REACHED");
  assert.equal((await f.web.history(f.v,f.target)).length,6);
});

test("report/edit serialisation, protected evidence and case-specific inspection",async t=>{
  const f=await fixture(t);
  await f.web.edit(f.v,f.command());
  await assert.rejects(f.report(0));
  const next=f.command("Further edit",(await f.read()).editToken);
  const results=await Promise.allSettled([f.report(1,"child_safeguarding"),f.web.edit(f.v,next)]);
  assert.equal(results.filter(r=>r.status==="fulfilled").length,1);
  if(results[1].status==="fulfilled")await f.report(2,"child_safeguarding");
  const reports=(await f.pool.query('SELECT "caseId","messageRevision" FROM chat_room_message_report')).rows;
  assert.equal(reports.length,1);
  const {caseId,messageRevision}=reports[0];
  assert.equal(messageRevision,results[1].status==="fulfilled"?2:1);
  await assert.rejects(f.pool.query('UPDATE chat_room_message_report SET "messageRevision"=0'));
  await assert.rejects(f.web.history(f.v,f.target));await assert.rejects(f.web.edit(f.v,next));
  const detail=await f.moderation.getCase(f.a,{caseId});
  const inspection={caseId,revision:detail.case.revision,reason:"Fictional investigation evidence"};
  await assert.rejects(f.moderation.inspect(f.o,inspection));
  await assert.rejects(f.moderation.inspect(f.p,inspection));
  process.env.CHAT_MESSAGE_EDITING_ENABLED="false";
  const evidence=await f.moderation.inspect(f.a,inspection);
  assert.equal(evidence.message.body,f.original);assert.equal(evidence.versions?.length,messageRevision+1);
  assert.equal(evidence.versions?.at(-1)?.reported,true);
  assert.equal(evidence.versions?.[0].reported,false);
  assert.equal((await f.moderation.reporterDetails(f.a,inspection)).reports[0].messageRevision,messageRevision);
});

test("author, admission, room, session and independent HTTP rate lanes",async t=>{
  const f=await fixture(t);
  for(const [actor,scope] of [[f.p,f.peer],[f.o,f.owner],[f.a,f.own],[f.x,f.own]] as const)
    await assert.rejects(f.web.edit(actor,{...f.command(),...scope}));
  const other=(await f.make()).id;
  await assert.rejects(f.web.edit(f.v,{...f.command(),roomId:other,context:(await f.web.openShell(f.v,{roomId:other})).context}));
  const origin="http://localhost:3000";
  const api=createRoomMessageApi({getService:async()=>({actor:f.v,repository:f.web}),trustedOrigins:()=>[origin]});
  const request=(body:unknown,source=origin)=>new Request(origin+"/api/edit",{method:"POST",headers:{"Content-Type":"application/json",Origin:source,"X-Chat-Context":f.own.context},body:JSON.stringify(body)});
  const call=(body:unknown,source?:string)=>api.edit(request(body,source),f.roomId,f.messageId);
  const body={body:"New text",revision:f.message.editToken,clientEditId:randomUUID()};
  assert.equal((await call(body,"http://untrusted.example")).status,403);
  process.env.CHAT_MESSAGE_EDIT_LIMIT_PER_MINUTE="2";
  assert.equal((await call({...body,actor:"fake"})).status,400);
  assert.equal((await call(body)).status,200);
  const limited=await call(body);assert.equal(limited.status,429);assert(Number(limited.headers.get("Retry-After"))>0);
  const history=await api.history(request({}),f.roomId,f.messageId);assert.equal(history.status,200);assert.match(history.headers.get("Cache-Control")!,/no-store/);
  const member=(await f.pool.query('SELECT "membershipGeneration",version FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2',[f.roomId,f.viewer.identityId])).rows[0];
  const left=await f.core.leaveRoom(f.v,{roomId:f.roomId,expectedGeneration:member.membershipGeneration,expectedVersion:member.version});
  await assert.rejects(f.web.history(f.v,f.target));await f.core.joinRoom(f.v,{roomId:f.roomId,expectedGeneration:left.membershipGeneration});
  const context=(await f.web.openShell(f.v,{roomId:f.roomId})).context;
  await assert.rejects(f.web.history(f.v,{...f.target,context}));await assert.rejects(f.web.edit(f.v,{...f.command(),context}));
});

test("mentions keep trusted identities and Unicode offsets, cannot be added or resurrected",async t=>{
  const f=await fixture(t);
  await f.pool.query(`UPDATE "user" SET name=CASE WHEN id=$1 THEN 'Fictional Alex' ELSE 'Fictional Rowan' END WHERE id=ANY($2::text[])`,[f.peerAccount.userId,[f.peerAccount.userId,f.viewer.userId]]);
  await f.send(f.p,f.roomId,"Recent participant");
  const [option]=await f.web.suggest(f.v,{...f.own,query:"alex",limit:10});
  assert.equal(option.label,"Fictional Alex");
  const sent=await f.web.send(f.v,{...f.own,clientMessageId:randomUUID(),body:"@Participant hello",mentions:[{start:0,end:12,reference:option.reference}]});
  const messageId=sent.message.id;
  const edit=(body:string,revision=sent.message.editToken!)=>f.web.edit(f.v,{...f.command(body,revision),messageId});
  const read=async()=>(await f.web.read(f.v,f.own)).items.find(m=>m.id===messageId)!;
  await assert.rejects(edit("@Participant @Participant"));
  await edit("📚\n@Participant π lesson");
  const updated=await read();assert.equal(updated.mentions?.[0].start,3);assert.equal(updated.mentions?.[0].label,option.label);
  await edit("No recipients",(await read()).editToken);assert.equal((await read()).mentions,undefined);
  await edit("@Participant plain text",(await read()).editToken);assert.equal((await read()).mentions,undefined);
});

test("expiry after waiting for the canonical lock is checked against database time",{timeout:90000},async t=>{
  const f=await fixture(t);
  process.env.CHAT_MESSAGE_EDIT_WINDOW_MINUTES="1";
  const gate=await f.pool.connect();
  // Synchronise to the actual one-minute clock boundary, without rewriting
  // original evidence, substituting Date.now or bypassing message guards.
  const remaining=async()=>Number((await gate.query(`SELECT extract(epoch FROM ("createdAt"+interval '1 minute'-clock_timestamp()))*1000 AS ms
    FROM chat_room_message WHERE id=$1`,[f.messageId])).rows[0].ms);
  try{
    await gate.query("BEGIN");
    const pid=(await gate.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    await gate.query("SELECT 1 FROM chat_room WHERE id=$1 FOR UPDATE",[f.roomId]);
    const untilGate=(await remaining())-1100;
    if(untilGate>0)await new Promise(resolve=>setTimeout(resolve,untilGate));
    assert((await remaining())>0);
    const waiting=f.web.edit(f.v,f.command()).then(()=>null,e=>e);
    await waitForChatCondition(async()=>(await f.pool.query("SELECT EXISTS(SELECT FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS waiting",[pid])).rows[0].waiting,"Edit did not reach the room lock");
    await waitForChatCondition(async()=>await remaining()<=0,"Deadline did not elapse");
    await gate.query("COMMIT");
    const failure=await waiting;
    assert(failure instanceof EditError&&failure.outcome==="EDIT_WINDOW_EXPIRED");
    assert.equal((await f.read()).editToken,undefined);
    await assert.rejects(f.web.edit(f.v,f.command()),e=>e instanceof EditError&&e.outcome==="EDIT_WINDOW_EXPIRED");
  }finally{await gate.query("ROLLBACK");gate.release();}
});

test("waiting edits cannot cross a committed room or membership restriction",async t=>{
  const f=await fixture(t);
  for(const [label,change] of [
    ["lock","UPDATE chat_room SET status='locked' WHERE id=$1"],
    ["archive","UPDATE chat_room SET status='archived' WHERE id=$1"],
    ["suspension","UPDATE chat_room SET status='suspended' WHERE id=$1"],
    ["restricted posting",`UPDATE chat_room SET "postingMode"='owner_only' WHERE id=$1`],
    ["mute",`INSERT INTO chat_room_posting_mute("roomId","identityId",authority,"imposedByIdentityId","reasonCode")
      VALUES($1,$2,'room_owner',$3,'administrative_correction')`],
    ["membership removal",`INSERT INTO chat_room_restriction("roomId","identityId",authority,"restrictionStatus","imposedByIdentityId",source)
      VALUES($1,$2,'room_owner','removed',$3,'canonical')`],
    ["role",`UPDATE chat_room_member SET "membershipRole"='moderator' WHERE "roomId"=$1 AND "identityId"=$2`]
  ] as const)await t.test(label,async()=>{
    const roomId=(await f.make()).id,context=(await f.web.openShell(f.v,{roomId})).context;
    const m=(await f.send(f.v,roomId,"Original")).message;
    const gate=await f.pool.connect();
    try{
      await gate.query("BEGIN");
      const pid=(await gate.query("SELECT pg_backend_pid() AS pid FROM chat_room WHERE id=$1 FOR UPDATE",[roomId])).rows[0].pid;
      const waiting=f.web.edit(f.v,{...f.command("Changed",m.editToken),messageId:m.id,roomId,context}).then(()=>null,e=>e);
      await waitForChatCondition(async()=>(await f.pool.query("SELECT EXISTS(SELECT FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS waiting",[pid])).rows[0].waiting,"Edit did not queue");
      await gate.query(change,[roomId,f.viewer.identityId,f.ownerAccount.identityId].slice(0,change.includes("$3")?3:change.includes("$2")?2:1));
      await gate.query("COMMIT");
      assert(await waiting);
      assert.equal((await gate.query('SELECT FROM chat_room_message_revision WHERE "messageId"=$1',[m.id])).rowCount,0);
    }finally{await gate.query("ROLLBACK");gate.release();}
  });
});

test("eligibility, identity and session loss deny edits and history",async t=>{
  const f=await fixture(t);
  await f.web.edit(f.v,f.command());
  const cmd=f.command("Next",(await f.read()).editToken);
  const check=async()=>{
    await assert.rejects(f.web.history(f.v,f.target));
    await assert.rejects(f.web.edit(f.v,cmd));
  };
  const profile=(status:string)=>f.pool.query('UPDATE messaging_profile SET "messagingStatus"=$1 WHERE "userId"=$2',[status,f.viewer.userId]);
  await profile("suspended");await check();await profile("enabled");
  await f.pool.query('UPDATE "user" SET banned=true WHERE id=$1',[f.viewer.userId]);await check();
  await f.pool.query('UPDATE "user" SET banned=false WHERE id=$1',[f.viewer.userId]);
  await f.pool.query(`UPDATE messaging_profile SET "tutorVerificationStatus"='suspended' WHERE "userId"=$1`,[f.ownerAccount.userId]);
  await check();
  await f.pool.query(`UPDATE messaging_profile SET "tutorVerificationStatus"='verified' WHERE "userId"=$1`,[f.ownerAccount.userId]);
  await f.pool.query(`UPDATE session SET "expiresAt"=clock_timestamp()-interval '1 second' WHERE id=$1`,[f.viewer.sessionId]);await check();
  await f.pool.query('DELETE FROM session WHERE id=$1',[f.viewer.sessionId]);await check();
  await assert.rejects(f.web.edit(null as unknown as typeof f.v,cmd));
});

test("a failed commit cannot publish or consume a revision and active cases override edits",async t=>{
  const f=await fixture(t);
  const listener=await f.pool.connect(),events:string[]=[],barrier=randomUUID();
  try{
    listener.on("notification",e=>events.push(e.payload!));await listener.query("LISTEN tutorseekers_realtime");
    await f.pool.query(`CREATE FUNCTION reject_fixture_commit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'rollback'; END $$;
      CREATE CONSTRAINT TRIGGER fail_fixture AFTER INSERT ON chat_room_message_revision DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION reject_fixture_commit()`);
    await assert.rejects(f.web.edit(f.v,f.command()));
    await f.pool.query("DROP TRIGGER fail_fixture ON chat_room_message_revision");
    await f.pool.query("SELECT pg_notify('tutorseekers_realtime',$1)",[barrier]);
    await waitForChatCondition(()=>events.includes(barrier),"No rollback barrier");
    assert.deepEqual(events,[barrier]);assert.equal((await f.read()).body,f.original);
  }finally{await listener.query("UNLISTEN *");listener.removeAllListeners("notification");listener.release();}
  await f.web.edit(f.v,f.command());
  const next=f.command("After investigation",(await f.read()).editToken);
  await f.report(1);
  await assert.rejects(f.web.edit(f.v,next));
  const caseId=(await f.pool.query("SELECT id FROM chat_room_moderation_case")).rows[0].id;
  const current=await f.moderation.getCase(f.a,{caseId});
  const [decision,edit]=await Promise.allSettled([
    f.moderation.act(f.a,{caseId,input:{action:"remove",revision:current.case.revision,clientActionId:randomUUID(),reason:"Fictional content removal"}}),
    f.web.edit(f.v,next)]);
  assert.equal(decision.status,"fulfilled");assert.equal(edit.status,"rejected");
  await assert.rejects(f.web.history(f.v,f.target));
  const removed=await f.read();assert(removed.removed);assert(!removed.editRevision&&!removed.editToken);
  assert.equal((await f.pool.query("SELECT FROM chat_room_message_revision")).rowCount,1);
});

test("room expiry and spam accounting guard edits as well as original sends",async t=>{
  const f=await fixture(t);
  replyEnvironment(t,{CHAT_SPAM_CONTROLS_ENABLED:"true",CHAT_SPAM_FINGERPRINT_KEY:"f".repeat(64),CHAT_SPAM_DUPLICATE_LIMIT:"3"});
  await f.web.edit(f.v,f.command());
  await f.web.edit(f.v,f.command("Distinct accepted content",(await f.read()).editToken));
  assert.equal((await f.pool.query('SELECT FROM chat_room_content_acceptance WHERE "messageId"=$1',[f.messageId])).rowCount,2);
  const latest=await f.read();
  await f.pool.query(`UPDATE chat_room SET "expiresAt"=clock_timestamp()+interval '100 milliseconds' WHERE id=$1`,[f.roomId]);
  await waitForChatCondition(async()=>(await f.pool.query('SELECT clock_timestamp()>="expiresAt" AS expired FROM chat_room WHERE id=$1',[f.roomId])).rows[0].expired,"Room expiry");
  await assert.rejects(f.web.edit(f.v,f.command("Past deadline",latest.editToken)));
  await assert.rejects(f.web.history(f.v,f.target));
});

test("only authenticated, visible, correctly bound historical cursors qualify for expiry recovery",async t=>{
  const f=await fixture(t),{v,roomId,web,own,p,peer,pool}=f;
  const repository=createRoomSearchRepository(pool,{secret:replySecret});
  await pool.query(`INSERT INTO chat_room_message ("roomId","senderIdentityId","senderMembershipGeneration",body)
    SELECT $1,$2,0,'Exercise '||n FROM generate_series(1,64)n`,[roomId,f.viewer.identityId]);
  const messageId=(await web.read(v,own)).items[18].id;
  const target={...own,messageId};
  const toggle=async(saved:boolean)=>{
    const [item]=(await web.bookmarks(v,{...own,ids:[messageId]})).items;
    await web.setBookmark(v,{...target,revision:item.revision,saved});
  };
  await toggle(true);
  const page=await repository.context(v,{...target,saved:true});
  assert(page.olderCursor&&page.newerCursor);
  const purpose="message-search-window-v1",codec=createRoomWorkflowTokenCodec(replySecret);
  const data=codec.decode(v,roomId,purpose,page.olderCursor);
  const expire=(extra:Record<string,string>={})=>codec.encode(v,roomId,purpose,{...data,expires:String(Date.now()-1000),...extra});
  const cursor=expire(),input={...target,cursor};
  const rejected=(e:unknown)=>e instanceof ChatRoomError&&!(e instanceof RoomSearchContextExpiredError);
  const api=createRoomSearchApi({getService:async()=>({actor:v,repository}),trustedOrigins:()=>["http://localhost:3000"]});
  const call=(token?:string)=>api.context(new Request("http://localhost:3000/api/context",{method:"POST",
    headers:{Origin:"http://localhost:3000","Content-Type":"application/json","X-Chat-Context":own.context},
    body:JSON.stringify({messageId,saved:true,cursor:token})}),roomId);
  const expired=await call(cursor);
  assert.equal(expired.status,409);assert.equal((await expired.json()).error.code,expiredContextCode);
  assert.equal((await call()).status,200);
  const later=codec.decode(v,roomId,purpose,page.newerCursor);
  await assert.rejects(repository.context(v,{...input,cursor:codec.encode(v,roomId,purpose,{...later,expires:String(Date.now()-1)})}),RoomSearchContextExpiredError);
  const tampered=cursor.slice(0,-10)+"AAAAAAAAAA";
  for(const token of [tampered,expire({target:f.messageId}),expire({direction:"sideways"}),expire({position:"999999"}),
    expire({expires:"invalid"}),expire({upper:"999999"}),expire({extra:"unexpected"}),expire({fence:"other"}),
    codec.encode(v,roomId,"message-search-v1",data)])
    await assert.rejects(repository.context(v,{...input,cursor:token}),rejected);
  assert.equal((await (await call(tampered)).json()).error.code,"CONFLICT");
  await assert.rejects(repository.context(p,{...input,...peer}),rejected);
  const sessionId=randomUUID();
  await pool.query(`INSERT INTO session (id,"expiresAt",token,"updatedAt","userId") VALUES ($1,clock_timestamp()+interval '1 hour',$2,clock_timestamp(),$3)`,
    [sessionId,randomUUID(),f.viewer.userId]);
  const second=await chatActorFor({...f.viewer,sessionId});
  await assert.rejects(repository.context(second,{...input,context:(await web.openShell(second,{roomId})).context}),rejected);
  const other=await f.make();
  await assert.rejects(repository.context(v,{...input,roomId:other.id,context:(await web.openShell(v,{roomId:other.id})).context}),rejected);
  await toggle(false);
  await assert.rejects(repository.context(v,{...input,saved:true}),RoomSearchTargetError);
  await assert.rejects(repository.context(v,{...target,saved:true}),RoomSearchTargetError);
  await toggle(true);
  await f.moderation.report(p,{...peer,messageId,report:{category:"child_safeguarding",information:"Fictional evidence",clientReportId:randomUUID()}});
  await assert.rejects(repository.context(v,{...input,saved:true}),RoomSearchTargetError);
  await assert.rejects(repository.context(v,{...target,saved:true}),RoomSearchTargetError);
  await createMessagingRepository(pool).blockUser(v,f.peerAccount.userId);
  await assert.rejects(repository.context(v,input),rejected);
  const member=(await pool.query('SELECT "membershipGeneration",version FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2',[roomId,f.viewer.identityId])).rows[0];
  const left=await f.core.leaveRoom(v,{roomId,expectedGeneration:member.membershipGeneration,expectedVersion:member.version});
  await assert.rejects(repository.context(v,input),rejected);
  await f.core.joinRoom(v,{roomId,expectedGeneration:left.membershipGeneration});
  await assert.rejects(repository.context(v,{...input,context:(await web.openShell(v,{roomId})).context}),rejected);
});
