import {test,type TestContext} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {replyEnvironment,replyFixture,replySecret} from "../chat-reply-test-helpers";
import {Pool} from "pg";
import {webReadColumns,webWrites} from "../../shared/server/deployment-permissions";
import {createRoomMessageRepository} from "../../src/lib/chat-rooms/message-repository";
import {chatFixture,waitForChatCondition} from "../chat-test-helpers";
import {memoryStore,clean} from "../chat-attachment-helpers";
import {attachmentRepository,FileLimit} from "../../src/lib/chat-rooms/attachments/repository";
import {workOnce,processFile,cleanup} from "../../src/lib/chat-rooms/attachments/worker";
import {digest,InvalidFile} from "../../src/lib/chat-rooms/attachments/storage";
import {deliver,upload} from "../../src/lib/chat-rooms/attachments/http";
import {savedScope} from "../../src/lib/chat-rooms/bookmarks";
import {createRoomSearchRepository} from "../../src/lib/chat-rooms/search-repository";
import {createMessagingRepository} from "../../src/lib/messaging/repository";
import type {Scanner} from "../../src/lib/chat-rooms/attachments/scanner";

import {monitorSettings} from "../../src/lib/chat-rooms/attachments/config";
import {queueParams,queueSql,readQueue,type Queue} from "../../src/lib/chat-rooms/attachments/queue";

async function setup(t:TestContext,throughMigration?:string){
  const f=await replyFixture(t,throughMigration);
  replyEnvironment(t,{CHAT_ATTACHMENTS_ENABLED:"true",CHAT_ATTACHMENT_DELIVERY_ENABLED:"true",
    CHAT_MESSAGE_EDITING_ENABLED:"true",CHAT_MESSAGE_EDIT_WINDOW_MINUTES:"15",CHAT_MESSAGE_EDIT_MAX_REVISIONS:"5",
    CHAT_MESSAGE_EDIT_LIMIT_PER_MINUTE:"20",CHAT_ROOM_PINS_ENABLED:"true",CHAT_MESSAGE_BOOKMARKS_ENABLED:"true",
    CHAT_MESSAGE_REACTIONS_ENABLED:"true"});
  const roomId=(await f.make()).id;
  const scope=async(actor=f.v,id=roomId)=>({roomId:id,context:(await f.web.openShell(actor,{roomId:id})).context});
  const own=await scope(),peer=await scope(f.p),owner=await scope(f.o);
  const files=(actor=f.v,room=own)=>attachmentRepository(f.pool,actor,room.roomId,room.context,replySecret);
  const {objects,store}=memoryStore();
  const bytes=Buffer.from("Private geometry exercise");
  const meta=()=>({requestId:randomUUID(),name:"Worksheet.txt",type:"text/plain",bytes:bytes.length});
  const put=(id:string,content=bytes)=>upload(files(),store,id,new Request("http://localhost/content",{method:"PUT",body:new Uint8Array(content)}));
  const work=(scanner:Scanner=clean,onExhausted?:()=>void)=>
    workOnce(f.pool,job=>processFile(job,store,scanner,new AbortController().signal),onExhausted);
  const stage=async()=>{
    const {id}=await files().initiate(meta());
    await put(id);assert.equal(await work(),"approved");return id;
  };
  const send=(ids:string[],body="",clientMessageId=randomUUID())=>f.web.send(f.v,{...own,body,clientMessageId,attachmentIds:ids});
  return {...f,peerAccount:f.peer,roomId,scope,own,peer,owner,files,objects,store,bytes,meta,put,work,stage,publish:send};
}

test("upgrade 045 and reject empty or unapproved message writes",async t=>{
  const old=await chatFixture(t,{throughMigration:"045_chat_room_message_edits.sql"});
  await old.applyMigration("046_chat_room_message_attachments.sql");
  await old.applyMigration("047_chat_room_attachment_withdrawal.sql");
  await old.applyMigration("048_chat_room_attachment_processing_failure.sql");
  assert.equal((await old.pool.query("SELECT count(*) FROM chat_room_attachment")).rows[0].count,"0");
  const f=await setup(t);
  const file=await f.files().initiate(f.meta());
  for(const ids of [[],[file.id],[randomUUID()]]){
    await assert.rejects(f.pool.query(`INSERT INTO chat_room_message ("roomId","senderIdentityId","senderMembershipGeneration",body,"attachmentIds")
      VALUES ($1,$2,0,'',$3)`,[f.roomId,f.viewer.identityId,ids]),{code:"23514"});
  }
  await assert.rejects(f.pool.query("UPDATE chat_room_attachment SET status='ready' WHERE id=$1",[file.id]));
  assert.equal((await f.pool.query("SELECT count(*) FROM chat_room_message")).rows[0].count,"0");
});

test("one publication, ordered immutable files, same original retry after editing and no double upload",async t=>{
  const f=await setup(t),request=f.meta(),key=randomUUID();
  const [a,b]=await Promise.all([f.files().initiate(request),f.files().initiate(request)]);
  assert.equal(a.id,b.id);await f.put(a.id);await f.put(a.id);
  await assert.rejects(f.publish([a.id]));
  assert.equal(await f.work(),"approved");
  const ids=[a.id,await f.stage()];
  await assert.rejects(f.publish([a.id,randomUUID()],"atomic"));
  await assert.rejects(f.web.send(f.p,{...f.peer,body:"other",attachmentIds:ids,clientMessageId:key}));
  const other=await f.scope(f.v,(await f.make()).id);
  await assert.rejects(f.web.send(f.v,{...other,body:"other",attachmentIds:ids,clientMessageId:key}));
  const results=await Promise.all([f.publish(ids,"",key),f.publish(ids,"",key)]);
  assert.equal(results.filter(r=>!r.idempotent).length,1);
  const {message}=results[0],messageId=message.id;
  assert.deepEqual(message.attachments?.map(a=>a.id),ids);assert.equal(message.body,"");
  await assert.rejects(f.publish([...ids].reverse(),"",key));
  await assert.rejects(f.publish([],"changed",key));
  await assert.rejects(f.publish(ids));
  await f.web.edit(f.v,{...f.own,messageId,body:"Updated text",revision:message.editToken!,clientEditId:randomUUID()});
  const replay=await f.publish(ids,"",key);
  assert.equal(replay.message.body,"Updated text");assert(replay.idempotent);
  assert.deepEqual(replay.message.attachments,message.attachments);
  const page=await f.web.read(f.p,f.peer);
  assert.equal(page.items.length,1);assert.deepEqual(page.items[0].attachments,message.attachments);
  assert(!JSON.stringify(page).includes("checksum"));
  assert.equal(f.objects.size,4);
  await assert.rejects(f.pool.query('DELETE FROM chat_room_attachment WHERE id=$1',[a.id]));
  await assert.rejects(f.pool.query('UPDATE chat_room_attachment SET ordinal=2 WHERE id=$1',[a.id]));
});

test("search, pin, reply, saved card, report evidence, disabled writes and emergency delivery",async t=>{
  const f=await setup(t),file=await f.stage(),{message}=await f.publish([file],"Practice");
  const messageId=message.id,peer=f.files(f.p,f.peer);
  const download=()=>deliver(new Request("http://localhost/file"),f.store,"download",charge=>peer.resolve(file,false,charge));
  assert.equal(await (await download()).text(),f.bytes.toString());
  const search=()=>createRoomSearchRepository(f.pool,{secret:replySecret}).search(f.p,
    {...f.peer,criteria:{query:"Worksheet",mineOnly:false}});
  assert.equal((await search()).items[0].id,messageId);
  const bookmark=(await f.web.bookmarks(f.p,{...f.peer,ids:[messageId]})).items[0];
  await f.web.setBookmark(f.p,{...f.peer,messageId,revision:bookmark.revision,saved:true});
  const saved=()=>f.web.saved(f.p,savedScope(f.p),{query:"Worksheet"});
  assert.match((await saved()).items[0].preview,/Attachment/);
  const pin=await f.web.pins(f.o,f.owner);
  await f.web.setPin(f.o,{...f.owner,messageId,revision:pin.revision!,pinned:true});
  assert.match((await f.web.pins(f.p,f.peer)).items[0].preview,/Attachment/);
  const reaction=(await f.web.reactions(f.p,{...f.peer,ids:[messageId]})).items[0];
  await f.web.setReaction(f.p,{...f.peer,messageId,revision:reaction.revision!,code:"love",selected:true});
  const reply=await f.send(f.p,f.roomId,"Question",messageId);
  assert.match(JSON.stringify(reply.message.replyTo),/Attachment/);
  process.env.CHAT_ATTACHMENTS_ENABLED="false";
  await assert.rejects(f.files().initiate(f.meta()));await download();
  const disabled = await f.web.read(f.v, f.own);
  assert.equal(disabled.room.canSend, true);
  assert.equal(disabled.room.attachmentLimits, undefined);
  assert.equal((await f.publish([], "Text during rollback")).message.body, "Text during rollback");
  process.env.CHAT_ATTACHMENT_DELIVERY_ENABLED="false";
  await assert.rejects(download());assert(!(await f.web.read(f.p,f.peer)).items.some(m=>m.attachments));
  process.env.CHAT_ATTACHMENT_DELIVERY_ENABLED="true";
  await f.moderation.report(f.p,{...f.peer,messageId,report:{messageRevision:0,category:"child_safeguarding",information:"Fictional evidence",clientReportId:randomUUID()}});
  await assert.rejects(download());assert.equal((await saved()).items.length,0);assert.equal((await search()).items.length,0);
  const caseId=(await f.pool.query('SELECT id FROM chat_room_moderation_case WHERE "messageId"=$1',[messageId])).rows[0].id;
  const detail=await f.moderation.getCase(f.a,{caseId});
  const inquiry={caseId,roomId:f.roomId,revision:detail.case.revision,id:file,reason:"Fictional case inspection"};
  await assert.rejects(f.moderation.attachmentEvidence(f.o,inquiry,true));
  assert.equal((await f.moderation.attachmentEvidence(f.a,inquiry,true)).id,file);
  await cleanup(f.pool,f.store);assert.equal(f.objects.size,2);
  await f.pool.query("UPDATE chat_room_attachment SET status='withdrawn' WHERE id=$1",[file]);
  await assert.rejects(f.moderation.attachmentEvidence(f.a,inquiry,true));
});

test("global quota, cancelled jobs, storage failures, integrity, expired approvals and revoked delivery",async t=>{
  const f=await setup(t);
  const other=f.files(f.v,await f.scope(f.v,(await f.make()).id));
  replyEnvironment(t,{CHAT_ATTACHMENT_DAILY_BYTES:String(f.bytes.length)});
  const outcomes=await Promise.allSettled([f.files().initiate(f.meta()),other.initiate(f.meta())]);
  assert.equal(outcomes.filter(r=>r.status==="fulfilled").length,1);
  assert(outcomes.some(r=>r.status==="rejected"&&r.reason instanceof FileLimit));
  process.env.CHAT_ATTACHMENT_DAILY_BYTES="104857600";
  const interrupted=await f.files().initiate(f.meta());
  await assert.rejects(f.put(interrupted.id,Buffer.from("too short")));
  const {id}=await f.files().initiate(f.meta());await f.put(id);
  const outcomes2=await Promise.all([f.work({ready:async()=>{throw Error();},scan:async()=>assert.fail()}),f.work({ready:async()=>{throw Error();},scan:async()=>assert.fail()})]);
  assert.deepEqual(outcomes2.sort(),["idle","processing_failure"]);
  await assert.rejects(f.publish([id]));
  await f.files().cancel(id);
  const file=await f.stage();await f.publish([file]);
  const peer=f.files(f.p,f.peer);
  f.objects.set(file+"download",Buffer.from("tampered"));
  await assert.rejects(deliver(new Request("http://localhost/download"),f.store,"download",charge=>peer.resolve(file,false,charge)));
  await createMessagingRepository(f.pool).blockUser(f.p,f.viewer.userId);
  await assert.rejects(peer.resolve(file,false));
});

test("abandoned and interrupted jobs never become attachable, cleanup retries deletion and respects published evidence",async t=>{
  const f=await setup(t),pending=await f.files().initiate(f.meta());
  await f.put(pending.id);
  assert.equal(await workOnce(f.pool,async job=>{
    const proof=await processFile(job,f.store,clean,AbortSignal.timeout(5000));
    await f.files().cancel(job.id);
    return proof;
  }),"retired");
  await assert.rejects(f.publish([pending.id]));
  const old=await f.pool.query(`INSERT INTO chat_room_attachment
    ("roomId","ownerId",admission,"sessionHash","requestId",name,kind,bytes,created,expires,due)
    SELECT "roomId","ownerId",admission,"sessionHash",gen_random_uuid(),name,kind,bytes,
      now()-interval '1 hour',now()-interval '30 minutes',now()-interval '1 hour'
    FROM chat_room_attachment WHERE id=$1 RETURNING id,"requestId"`,[pending.id]);
  const {id, requestId}=old.rows[0];
  const recovery = await f.files().initiate({ ...f.meta(), requestId });
  assert.equal(recovery.id, id);
  assert.equal(recovery.status, "expired");
  f.objects.set(id+"source",f.bytes);
  await cleanup(f.pool,f.store,true);
  assert(f.objects.has(id+"source"));
  await assert.rejects(cleanup(f.pool,{...f.store,remove:async()=>{throw Error("Test outage");}}));
  assert(f.objects.has(id+"source"));
  // Simulate elapsed retry lease on the terminal row of the isolated fixture.
  await f.pool.query("UPDATE chat_room_attachment SET due=now()-interval '10 minutes' WHERE id=$1",[id]);
  assert.deepEqual(await cleanup(f.pool,f.store),{removed:1});
  assert.deepEqual(await cleanup(f.pool,f.store),{removed:0});
  assert(!f.objects.has(id+"source"));
  assert.equal((await snapshot(f)).recentProcessingFailures,0);
});

test("status, publishing and bytes are fenced against other members, re-admission and revoked sessions",async t=>{
  const f=await setup(t),pending=await f.stage(),published=await f.stage();
  await f.publish([published],"First admission");
  const outsider=f.files(f.x,f.own);
  await assert.rejects(outsider.resolve(published,false));
  const peer=f.files(f.p,f.peer);
  assert.deepEqual(await peer.status([pending]),[]);
  await assert.rejects(peer.begin(pending));
  const member=(await f.pool.query('SELECT "membershipGeneration",version FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2',[f.roomId,f.viewer.identityId])).rows[0];
  const left=await f.core.leaveRoom(f.v,{roomId:f.roomId,expectedGeneration:member.membershipGeneration,expectedVersion:member.version});
  await assert.rejects(f.files().resolve(published,false));
  await f.core.joinRoom(f.v,{roomId:f.roomId,expectedGeneration:left.membershipGeneration});
  const scope=await f.scope(),fresh=f.files(f.v,scope);
  await assert.rejects(fresh.resolve(published,false));
  await assert.rejects(f.web.send(f.v,{...scope,body:"",attachmentIds:[pending],clientMessageId:randomUUID()}));
  const response=()=>deliver(new Request("http://localhost/image"),f.store,"download",async charge=>{
    if(!charge)await f.pool.query('DELETE FROM session WHERE id=$1',[f.peerAccount.sessionId]);
    return peer.resolve(published,false,charge);
  });
  await assert.rejects(response());
  await assert.rejects(peer.resolve(published,false));
});

test("count, combined byte ceiling, cooldown and idempotent reservations across tabs",async t=>{
  const f=await setup(t);
  const files=[await f.stage(),await f.stage()];
  replyEnvironment(t,{CHAT_ATTACHMENT_MAX_TOTAL_BYTES:String(f.bytes.length)});
  await assert.rejects(f.publish(files));
  process.env.CHAT_ATTACHMENT_MAX_TOTAL_BYTES="26214400";
  assert.throws(()=>f.publish([...files,randomUUID(),randomUUID()]),{code:"INVALID_INPUT"});
  await f.publish(files);
  replyEnvironment(t,{CHAT_ATTACHMENT_UPLOADS_PER_MINUTE:"3"});
  const request=f.meta(),first=await f.files().initiate(request);
  assert.equal((await f.files().initiate(request)).id,first.id);
  await f.files().cancel(first.id);
  assert.equal((await f.files().initiate(request)).status, "expired");
  await assert.rejects(f.files().initiate(f.meta()),(error:unknown)=>error instanceof FileLimit&&error.seconds>=1);
  assert.equal((await f.send(f.v,f.roomId,"Text unaffected")).message.body,"Text unaffected");
});

for(const status of ["locked","archived","suspended"]){
  test("no uploads or new publication after room becomes "+status,async t=>{
    const f=await setup(t),pending=await f.stage();
    await f.pool.query("UPDATE chat_room SET status=$1 WHERE id=$2",[status,f.roomId]);
    await assert.rejects(f.files().initiate(f.meta()));
    await assert.rejects(f.publish([pending]));
  });
}

test("restricted database roles separate inspection, publication and cleanup rights",async t=>{
  const f=await setup(t),suffix=f.schema.slice(-32);
  const webRole="files_web_"+suffix,workerRole="files_worker_"+suffix;
  const rolePool=(role:string)=>{
    const url=new URL(f.connectionString);
    url.searchParams.set("options","-c search_path="+f.schema+" -c role="+role);
    return new Pool({connectionString:url.toString(),max:2});
  };
  const app=rolePool(webRole),worker=rolePool(workerRole);
  await f.pool.query(`CREATE ROLE ${webRole} NOLOGIN; CREATE ROLE ${workerRole} NOLOGIN`);
  try{
    await f.pool.query(`GRANT USAGE ON SCHEMA "${f.schema}" TO ${webRole},${workerRole};
      GRANT EXECUTE ON FUNCTION chat_room_plain_text(text),messaging_trim(text),
        chat_room_publish_live_change(text,uuid,uuid,text) TO ${webRole};
      GRANT SELECT(id,kind,bytes,checksum,status,due,expires,attempts,lease,cleaned,"messageId")
      ON chat_room_attachment TO ${workerRole};
      GRANT UPDATE(status,due,attempts,lease,approved,artifacts,reason,cleaned,"processingFailure")
      ON chat_room_attachment TO ${workerRole}`);
    const columns=(names:readonly string[])=>names.map(n=>'"'+n+'"').join(",");
    const tables=await f.pool.query("SELECT tablename FROM pg_tables WHERE schemaname=$1",[f.schema]);
    for(const {tablename} of tables.rows){
      if(!/^[a-z_]+$/.test(tablename))continue;
      // Canonical identity/session SHARE locks require an existing foundation
      // update privilege. This fixture restricts all chat tables by column.
      if(!tablename.startsWith("chat_")&&tablename!=="account_group_notification_preference")
        await f.pool.query(`GRANT UPDATE ON "${tablename}" TO ${webRole}`);
      const read=webReadColumns[tablename];
      await f.pool.query(`GRANT SELECT${read?"("+columns(read)+")":""} ON "${tablename}" TO ${webRole}`);
    }
    for(const [table,writes] of Object.entries(webWrites)){
      for(const [op,names] of [["INSERT",writes.insert],["UPDATE",writes.update]] as const){
        if(names?.length)await f.pool.query(`GRANT ${op}(${columns(names)}) ON "${table}" TO ${webRole}`);
      }
    }
    const files=attachmentRepository(app,f.v,f.roomId,f.own.context,replySecret);
    const {id}=await files.initiate(f.meta());
    await files.begin(id);await f.store.put(id,"source",f.bytes,f.bytes.length,AbortSignal.timeout(5000));
    await files.complete(id,digest(f.bytes));
    await assert.rejects(app.query("UPDATE chat_room_attachment SET approved=now()"),{code:"42501"});
    await assert.rejects(worker.query("SELECT name FROM chat_room_attachment"),{code:"42501"});
    await assert.rejects(worker.query('UPDATE chat_room_attachment SET "failureRecordedAt"=now()'),{code:"42501"});
    await assert.rejects(app.query('UPDATE chat_room_attachment SET "processingFailure"=NULL'),{code:"42501"});
    assert.equal(await workOnce(worker,job=>processFile(job,f.store,clean,AbortSignal.timeout(5000))),"approved");
    const web=createRoomMessageRepository(app,{secret:replySecret});
    const result=await web.send(f.v,{...f.own,body:"",clientMessageId:randomUUID(),attachmentIds:[id]});
    assert.equal(result.message.attachments?.[0].id,id);
    assert.equal((await files.resolve(id,false)).id,id);
    const retry=await files.initiate(f.meta());
    await files.begin(retry.id);
    await files.complete(retry.id,digest(f.bytes));
    await worker.query("UPDATE chat_room_attachment SET status='scanning',attempts=2,due=now() WHERE id=$1",[retry.id]);
    assert.equal(await workOnce(worker,async()=>{throw Error("service");}),"processing_failure");
    assert.equal((await snapshot(f)).recentRetryExhaustions,1);
    assert.deepEqual(await cleanup(worker,f.store),{removed:0});
    await assert.rejects(worker.query("DELETE FROM chat_room_attachment"),{code:"42501"});
  }finally{
    await app.end();await worker.end();
    await f.pool.query(`DROP OWNED BY ${webRole},${workerRole}; DROP ROLE ${webRole},${workerRole}`);
  }
});

test("independent withdrawal publishes one private reset target and denies delivery without changing message history", async t => {
  const f = await setup(t);
  const first = await f.stage(), second = await f.stage();
  const {message} = await f.publish([first, second], "Two documents");
  const peer = f.files(f.p, f.peer);
  const listener = await f.pool.connect(), events: string[] = [], barrier = randomUUID();
  const withdraw = "UPDATE chat_room_attachment SET status='withdrawn' WHERE id=$1";
  try {
    listener.on("notification", event => events.push(event.payload!));
    await listener.query("LISTEN tutorseekers_realtime");
    await listener.query("BEGIN");
    await listener.query(withdraw, [first]);
    await listener.query("ROLLBACK");
    await assert.rejects(deliver(new Request("http://localhost/file"), f.store, "download", async charge => {
      if (!charge) await f.pool.query(withdraw, [first]);
      return peer.resolve(first, false, charge);
    }));
    await assert.rejects(peer.resolve(first, false));
    await assert.rejects(peer.resolve(first, true));
    assert.equal((await peer.resolve(second, false)).id, second);
    const page = await f.web.read(f.p, f.peer);
    assert.equal(page.items.length, 1);
    assert.deepEqual(page.items[0].attachments?.map(card => card.id), [second]);
    await f.pool.query("SELECT pg_notify('tutorseekers_realtime',$1)", [barrier]);
    await waitForChatCondition(() => events.includes(barrier), "Missing withdrawal barrier");
    const actual = events.filter(payload => payload !== barrier).map(payload => JSON.parse(payload));
    assert.deepEqual(actual.map(event => event.type), ["chat.room.attachment_withdrawn"]);
    assert.deepEqual(Object.keys(actual[0]).sort(), ["eventId","messageId","occurredAt","roomId","type","version"]);
    assert.equal(actual[0].messageId, message.id);
    assert.equal(actual[0].roomId, f.roomId);
  } finally {
    listener.release(true);
  }
});

test("scanner faults back off, exhaust three leases and never grant delivery or publication", async t => {
  const f = await setup(t);
  const { id } = await f.files().initiate(f.meta());
  await f.put(id);
  const failures = ["unavailable", "timeout", "malformed response"];
  for (const [index, failure] of failures.entries()) {
    if (index) {
      // Model an elapsed retry lease without sleeping or changing worker policy.
      const update = await f.pool.query(
        "UPDATE chat_room_attachment SET status='scanning',due=clock_timestamp() WHERE id=$1 AND status='queued'", [id]);
      assert.equal(update.rowCount, 1);
    }
    let called = false, exhausted = 0;
    assert.equal(await f.work({
      async ready() { if (!index) { called = true; throw Error(failure); } },
      async scan() { called = true; throw Error(failure); },
    },()=>{exhausted++;}), "processing_failure");
    assert.equal(exhausted,index===2?1:0);
    assert(called);
    const { rows: [row] } = await f.pool.query(
      "SELECT status,reason,approved,artifacts,attempts,due>clock_timestamp() AS delayed FROM chat_room_attachment WHERE id=$1", [id]);
    assert.deepEqual(row, { status: index === 2 ? "rejected" : "queued", reason: "service",
      approved: null, artifacts: null, attempts: index + 1, delayed: true });
    const snapshot=await readQueue(f.connectionString,monitorSettings(),AbortSignal.timeout(5000));
    assert.equal(snapshot.recentRetryExhaustions,index===2?1:0);
    assert.equal(snapshot.recentProcessingFailures,index===2?1:0);
    assert.equal(await f.work(), "idle");
    await assert.rejects(f.publish([id]));
    await assert.rejects(f.files(f.p, f.peer).resolve(id, false));
    assert(!f.objects.has(id + "download"));
  }
  const first=(await snapshot(f)).lastProcessingFailureAt;
  await f.stage();
  await cleanup(f.pool,f.store);
  const after=await snapshot(f);
  assert.equal(after.recentRetryExhaustions,1);
  assert.deepEqual(after.lastProcessingFailureAt,first);
  // The rejected row is still awaiting its original reservation deadline.
  // Freeze only the SELECT clock, using database precision at the boundary.
  const recorded=(await f.pool.query('SELECT "failureRecordedAt"::text AS stamp FROM chat_room_attachment WHERE id=$1',[id])).rows[0].stamp;
  for(const seconds of [899,900,901]){
    const sql=queueSql.replaceAll("statement_timestamp()","($6::timestamptz+$7::int*interval '1 second')");
    const later=(await f.pool.query<Queue>(sql,[...queueParams(monitorSettings()),recorded,seconds])).rows[0];
    assert.equal(later.recentProcessingFailures,seconds<900?1:0);
    assert.equal(later.exhausted,seconds<900?1:0);
  }
});

test("restricted queue snapshot observes claims without blocking or touching retained evidence",async t=>{
  const f=await setup(t),role="files_monitor_"+f.schema.slice(-32);
  const first=await f.stage(),second=await f.stage();
  await f.publish([first,second]);
  await f.pool.query("UPDATE chat_room_attachment SET status='withdrawn' WHERE id=$1",[second]);
  const url=new URL(f.connectionString);
  url.searchParams.set("options","-c search_path="+f.schema+" -c role="+role);
  const restricted=new Pool({connectionString:url.href});
  await f.pool.query("CREATE ROLE "+role+" NOLOGIN");
  try{
    await f.pool.query(`GRANT USAGE ON SCHEMA "${f.schema}" TO ${role};
      GRANT SELECT(status,due,expires,received,attempts,reason,approved,cleaned,"messageId",
        "processingFailure","failureOccurredAt","failureRecordedAt")
      ON chat_room_attachment TO ${role}`);
    const read=()=>readQueue(url.href,monitorSettings(),AbortSignal.timeout(5000));
    assert.equal((await read()).outstanding,0);
    await assert.rejects(restricted.query("UPDATE chat_room_attachment SET due=now()"),{code:"42501"});
    await assert.rejects(restricted.query("SELECT id FROM chat_room_attachment"),{code:"42501"});
    const {id}=await f.files().initiate(f.meta());
    assert.equal((await read()).reserved,1);
    await f.files().begin(id);
    assert.equal((await read()).uploading,1);
    await f.files().complete(id,digest(f.bytes));
    const before=await f.pool.query("SELECT * FROM chat_room_attachment ORDER BY id");
    const locker=await f.pool.connect();
    try{
      await locker.query("BEGIN");
      await locker.query("SELECT id FROM chat_room_attachment WHERE id=$1 FOR UPDATE",[id]);
      const q=await read();
      assert.equal(q.eligible,1);
      assert.equal(q.queued,1);
    }finally{await locker.query("ROLLBACK");locker.release();}
    assert.deepEqual((await f.pool.query("SELECT * FROM chat_room_attachment ORDER BY id")).rows,before.rows);
    let during:Queue|undefined;
    assert.equal(await workOnce(f.pool,async()=>{
      during=await read();
      throw Error("Synthetic failure");
    }),"processing_failure");
    assert.equal(during?.scanning,1);
    assert.equal(during?.oldestSeconds,null);
    const delayed=await read();
    assert.equal(delayed.retrying,1);
    assert.equal(delayed.eligible,0);
    assert.equal(delayed.reclaimable,0);
    const old=await f.pool.query(`INSERT INTO chat_room_attachment
      ("roomId","ownerId",admission,"sessionHash","requestId",name,kind,bytes,created,expires,due)
      SELECT "roomId","ownerId",admission,"sessionHash",gen_random_uuid(),name,kind,bytes,
        now()-interval '1 hour',now()-interval '1 minute',now()-interval '2 minutes'
      FROM chat_room_attachment WHERE id=$1 RETURNING id`,[id]);
    const stale=[old.rows[0].id];
    await f.pool.query("UPDATE chat_room_attachment SET status='uploading' WHERE id=$1",stale);
    await f.pool.query("UPDATE chat_room_attachment SET status='queued',checksum=repeat('a',64) WHERE id=$1",stale);
    await f.pool.query("UPDATE chat_room_attachment SET status='scanning',attempts=3 WHERE id=$1",stale);
    assert.equal((await read()).overdue,1);
    let retired;
    await cleanup(f.pool,f.store,false,counts=>{retired=counts;});
    assert.deepEqual(retired,{overdue:1,exhausted:1});
    const final=await read();
    assert.equal(final.expiredUnapproved,1);
    assert.equal(final.recentProcessingFailures,1);
    assert.equal(final.recentFinalLeaseExpiries,1);
    assert.equal(final.recentProcessingDeadlineFailures,0);
    await assert.rejects(restricted.query('UPDATE chat_room_attachment SET "processingFailure"=NULL'),{code:"42501"});
    await assert.rejects(f.pool.query('UPDATE chat_room_attachment SET "failureRecordedAt"=now() WHERE id=$1',stale),{code:"23514"});
  }finally{
    await restricted.end();
    await f.pool.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
  }
});

test("statement-time queue boundaries and plan with a large retained history",async t=>{
  const f=await chatFixture(t,{statementTimeoutMs:30000});
  const client=await f.pool.connect();
  try{
    // Clone the real indexes without triggers or foreign keys for synthetic
    // history. Pin the clock for exact boundaries, explain the production SQL.
    await client.query(`CREATE TEMP TABLE chat_room_attachment
      (LIKE "${f.schema}".chat_room_attachment INCLUDING DEFAULTS INCLUDING INDEXES)`);
    const insert=`INSERT INTO chat_room_attachment ("roomId","ownerId",admission,"sessionHash",
      "requestId",name,kind,bytes,created,received,expires,status,due,attempts,reason,"messageId")
      SELECT gen_random_uuid(),gen_random_uuid(),now(),repeat('a',64),gen_random_uuid(),'Test.txt','txt',1,
      now()-interval '1 hour',now()-age*interval '1 second',now()+ttl*interval '1 second',
      state,now()+delay*interval '1 second',tries,why,msg FROM `;
    await client.query(insert+`(SELECT 3600, -600, CASE WHEN i%2=0 THEN 'attached' ELSE 'withdrawn' END,
      -600,1,NULL::text,gen_random_uuid() FROM generate_series(1,20000) i)
      AS history(age,ttl,state,delay,tries,why,msg)`);
    await client.query("BEGIN");
    await client.query(insert+`(VALUES
      (120,1000,'queued',0,0,NULL,NULL::uuid),
      (300,1000,'queued',0,0,NULL,NULL),
      (80,20,'queued',0,0,NULL,NULL),
      (400,800,'scanning',1,1,NULL,NULL),
      (410,800,'queued',1,2,'service',NULL),
      (60,800,'scanning',-30,1,NULL,NULL),
      (360,0,'scanning',-100,3,NULL,NULL),
      (450,0,'queued',-1,0,NULL,NULL),
      (450,-301,'expired',-301,0,NULL,NULL),
      (450,-300,'rejected',-300,3,'service',NULL)
      ) AS active(age,ttl,state,delay,tries,why,msg)`);
    await client.query(`INSERT INTO chat_room_attachment ("roomId","ownerId",admission,"sessionHash",
      "requestId",name,kind,bytes,expires,status,cleaned,"processingFailure","failureOccurredAt","failureRecordedAt")
      SELECT gen_random_uuid(),gen_random_uuid(),now(),repeat('a',64),gen_random_uuid(),'Test.txt','txt',1,
        now()-interval '1 day','expired',now(), 'final_lease_expired',now()-interval '1 day',
        now()-age*interval '1 second' FROM (
          SELECT 2000+i AS age FROM generate_series(1,10000) i
          UNION ALL SELECT unnest(ARRAY[0,899,900,901])
        ) times`);
    await client.query("ANALYZE chat_room_attachment");
    const params=queueParams(monitorSettings());
    const q=(await client.query<Queue>(queueSql.replaceAll("statement_timestamp()","now()"),params)).rows[0];
    const occurred=(await client.query("SELECT now()-interval '1 day' AS stamp")).rows[0].stamp;
    assert.deepEqual(q,{recentProcessingFailures:2,recentFinalLeaseExpiries:2,recentRetryExhaustions:0,
      recentProcessingDeadlineFailures:0,lastProcessingFailureAt:occurred,failureWindowSeconds:900,outstanding:10,reserved:0,uploading:0,ready:0,queued:4,eligible:4,scanning:1,
      oldestSeconds:300,warning:3,critical:1,retrying:1,repeated:1,exhausted:2,expiredLeases:2,staleLeases:2,
      approachingExpiry:1,overdue:2,expiredUnapproved:1,expired:4,reclaimable:4,cleanupDue:1,cleanupLate:0});
    for(const [window,expected] of [[300,1],[899,1],[900,2],[901,3],[902,4],[86400,10004]]){
      const result=await client.query<Queue>(queueSql.replaceAll("statement_timestamp()","now()"),
        queueParams({...monitorSettings(),failureWindow:window}));
      assert.equal(result.rows[0].recentProcessingFailures,expected);
    }
    const plan=(await client.query("EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) "+queueSql,params)).rows[0]["QUERY PLAN"][0];
    assert.match(JSON.stringify(plan),/Index (Only )?Scan/);
    type Step={"Node Type":string;"Index Name"?:string;"Actual Rows":number;Plans?:Step[]};
    const steps=(step:Step):Step[]=>[step,...(step.Plans??[]).flatMap(steps)];
    const nodes=steps(plan.Plan);
    assert(!nodes.some(node=>node["Node Type"]==="Seq Scan"));
    for(const key of ["expires","failureRecordedAt"]){
      const scan=nodes.find(node=>node["Index Name"]?.includes(key));
      assert(scan);
      t.diagnostic(`${key} index scanned ${scan["Actual Rows"]} rows`);
    }
    t.diagnostic(`20000 retained, 10004 cleaned, 10 live, ${plan["Execution Time"]} ms, ${plan.Plan["Local Hit Blocks"]} local hits`);
    const later=queueSql.replaceAll("statement_timestamp()","(now()+interval '901 seconds')");
    assert.equal((await client.query<Queue>(later,params)).rows[0].recentProcessingFailures,0);
    await client.query(`INSERT INTO chat_room_attachment ("roomId","ownerId",admission,"sessionHash",
      "requestId",name,kind,bytes,expires,status,cleaned,"processingFailure","failureOccurredAt","failureRecordedAt")
      SELECT gen_random_uuid(),gen_random_uuid(),now(),repeat('a',64),gen_random_uuid(),'Test.txt','txt',1,
        now(),'rejected',now()+interval '901 seconds','retry_exhausted',now(),now()+interval '901 seconds'`);
    const fresh=(await client.query<Queue>(later,params)).rows[0];
    assert.equal(fresh.recentProcessingFailures,1);
    assert.equal(fresh.recentRetryExhaustions,1);
    assert.equal(fresh.recentFinalLeaseExpiries,0);
  }finally{
    await client.query("ROLLBACK");
    await client.query("DROP TABLE IF EXISTS pg_temp.chat_room_attachment");
    client.release();
  }
});

const snapshot=(f:{connectionString:string})=>readQueue(f.connectionString,monitorSettings(),AbortSignal.timeout(5000));

test("CHAT-R69 upgrade preserves published and withdrawn evidence, cancellation, reservations and active leases",async t=>{
  const f=await setup(t,"047_chat_room_attachment_withdrawal.sql");
  const first=await f.stage(),second=await f.stage();
  await f.publish([first,second]);
  await f.pool.query("UPDATE chat_room_attachment SET status='withdrawn' WHERE id=$1",[first]);
  const cancelled=await f.files().initiate(f.meta());
  await f.put(cancelled.id);
  await f.files().cancel(cancelled.id);
  await f.files().initiate(f.meta());
  const active=await f.files().initiate(f.meta());
  await f.put(active.id);
  await f.pool.query(`UPDATE chat_room_attachment SET status='scanning',attempts=1,
    due=now()+interval '3 minutes',lease=gen_random_uuid() WHERE id=$1`,[active.id]);
  const before=(await f.pool.query("SELECT * FROM chat_room_attachment ORDER BY id")).rows;
  assert.equal(before.length,5);
  await f.applyMigration("048_chat_room_attachment_processing_failure.sql");
  const after=(await f.pool.query("SELECT * FROM chat_room_attachment ORDER BY id")).rows;
  assert.deepEqual(after,before.map(row=>({...row,processingFailure:null,failureOccurredAt:null,failureRecordedAt:null})));
  const q=await snapshot(f);
  assert.equal(q.recentProcessingFailures,0);
  assert.equal(q.scanning,1);
  assert.equal(q.reserved,1);
  assert.equal(q.outstanding,3);
});

test("CHAT-R69 transactional retirement, competing workers and physical cleanup preserve one outcome",async t=>{
  const f=await setup(t);
  const {id}=await f.files().initiate(f.meta());
  await f.put(id);
  await f.pool.query(`UPDATE chat_room_attachment SET status='scanning',attempts=3,lease=gen_random_uuid(),
    due=now()-interval '1 hour' WHERE id=$1`,[id]);
  const active=await snapshot(f);
  assert.equal(active.exhausted,1);
  assert.equal(active.recentProcessingFailures,0);
  const first=await f.pool.connect();
  try{
    await first.query("BEGIN");
    await cleanup(first,f.store);
    assert.equal((await first.query(queueSql,queueParams(monitorSettings()))).rows[0].recentFinalLeaseExpiries,1);
    await cleanup(f.pool,f.store); // SKIP LOCKED
    assert.equal((await snapshot(f)).exhausted,1);
    await first.query("ROLLBACK");
    assert.equal((await snapshot(f)).recentProcessingFailures,0);
  }finally{first.release();}
  await Promise.all([cleanup(f.pool,f.store),cleanup(f.pool,f.store)]);
  const row=async()=>(await f.pool.query(`SELECT status, "processingFailure", "failureRecordedAt"::text AS stamp,
    "failureOccurredAt"=due AS original,cleaned FROM chat_room_attachment WHERE id=$1`,[id])).rows[0];
  const event=await row();
  assert.equal(event.status,"expired");
  assert.equal(event.processingFailure,"final_lease_expired");
  assert(event.original);
  await cleanup(f.pool,f.store);
  assert.deepEqual(await row(),event);
  const q=await snapshot(f);
  assert.equal(q.recentProcessingFailures,1);
  assert.equal(q.recentFinalLeaseExpiries,1);
  assert.equal(q.exhausted,0);
  assert.equal(q.failureWindowSeconds,900);
  // This row's deadline is still in the future. Use a second receipt
  // already beyond the deletion grace to exercise removal without sleeping.
  const old=(await f.pool.query(`INSERT INTO chat_room_attachment
    ("roomId","ownerId",admission,"sessionHash","requestId",name,kind,bytes,created,expires,due)
    SELECT "roomId","ownerId",admission,"sessionHash",gen_random_uuid(),name,kind,bytes,
    now()-interval '2 hours',now()-interval '1 hour',now()-interval '1 hour'
    FROM chat_room_attachment WHERE id=$1 RETURNING id`,[id])).rows[0].id;
  await f.pool.query("UPDATE chat_room_attachment SET status='uploading' WHERE id=$1",[old]);
  await f.pool.query("UPDATE chat_room_attachment SET status='queued',checksum=repeat('a',64) WHERE id=$1",[old]);
  f.objects.set(old+"source",f.bytes);
  let during:Queue|undefined;
  const removed=await cleanup(f.pool,{...f.store,async remove(...args){
    if(!during)during=await snapshot(f);
    await f.store.remove(...args);
  }});
  assert.equal(during?.recentProcessingDeadlineFailures,1);
  assert.deepEqual(removed,{removed:1});
  assert(!f.objects.has(old+"source"));
  const after=await snapshot(f);
  assert.equal(after.recentProcessingDeadlineFailures,1);
  assert.equal(after.recentProcessingFailures,2);
  assert.equal(after.outstanding,1);
  assert.deepEqual(await cleanup(f.pool,f.store),{removed:0});
  assert.equal((await snapshot(f)).recentProcessingFailures,2);
});

test("CHAT-R69 stale service callback cannot fail a replacement success or renew a cancelled job",async t=>{
  const f=await setup(t);
  const {id}=await f.files().initiate(f.meta());
  await f.put(id);
  assert.equal(await f.work({async ready(){throw Error();},async scan(){}}),"processing_failure");
  await f.pool.query("UPDATE chat_room_attachment SET status='scanning',due=now() WHERE id=$1",[id]);
  let result,exhausted=0;
  await workOnce(f.pool,async()=>{
    await f.pool.query("UPDATE chat_room_attachment SET due=now() WHERE id=$1",[id]);
    result=await f.work();
    throw Error("late callback");
  },()=>{exhausted++;});
  assert.equal(result,"approved");
  assert.equal(exhausted,0);
  await f.publish([id]);
  const cancel=await f.files().initiate(f.meta());
  await f.put(cancel.id);
  await f.pool.query("UPDATE chat_room_attachment SET status='scanning',attempts=3,due=now() WHERE id=$1",[cancel.id]);
  await f.files().cancel(cancel.id);
  await cleanup(f.pool,f.store);
  assert.equal((await snapshot(f)).recentProcessingFailures,0);
});

test("CHAT-R69 antivirus and invalid document verdicts never count as service exhaustion",async t=>{
  for(const antivirus of [true,false]){
    const f=await setup(t);
    const {id}=await f.files().initiate(antivirus?f.meta():{...f.meta(),name:"Broken.pdf",type:"application/pdf"});
    await f.put(id);
    await f.pool.query("UPDATE chat_room_attachment SET status='scanning',attempts=2,due=now() WHERE id=$1",[id]);
    const result=antivirus?await f.work({async ready(){},async scan(){throw new InvalidFile();}}):await f.work();
    assert.equal(result,"rejected");
    assert.equal((await snapshot(f)).recentProcessingFailures,0);
    assert.equal((await f.pool.query("SELECT reason FROM chat_room_attachment WHERE id=$1",[id])).rows[0].reason,"invalid");
  }
});
