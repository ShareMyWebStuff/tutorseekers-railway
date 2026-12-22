import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test,type TestContext} from "node:test";
import {replyEnvironment,replyFixture,replySecret} from "../chat-reply-test-helpers";
import {createMemberManagementRepository} from "../../src/lib/chat-rooms/member-management-repository";
import {createMessagingRepository} from "../../src/lib/messaging/repository";
import {createRoomSearchRepository} from "../../src/lib/chat-rooms/search-repository";
import {createRoomWorkflowTokenCodec} from "../../src/lib/chat-rooms/invitation-token";
import {createRoomMessageApi} from "../../src/lib/chat-rooms/message-api";
import {BookmarkCapacityError,bookmarkBatchSql,savedPageSql,savedScope} from "../../src/lib/chat-rooms/bookmarks";

async function fixture(t:TestContext){
  replyEnvironment(t,{CHAT_MESSAGE_BOOKMARKS_ENABLED:"true",CHAT_MESSAGE_BOOKMARK_LIMIT:"1000"});
  const f=await replyFixture(t),room=await f.make(),roomId=room.id;
  const messageId=(await f.send(f.p,roomId,"Lesson feedback")).message.id;
  const scope=async(actor:typeof f.v)=>({roomId,context:(await f.web.openShell(actor,{roomId})).context});
  const viewer=await scope(f.v);
  const read=async(actor=f.v,ids=[messageId])=>(await f.web.bookmarks(actor,{...await scope(actor),ids})).items;
  const token=async(actor=f.v)=>{const revision=(await read(actor))[0]?.revision;assert(revision);return revision;};
  const write=(revision:string,saved=true)=>f.web.setBookmark(f.v,{...viewer,messageId,revision,saved});
  const list=(input:unknown={query:""})=>f.web.saved(f.v,savedScope(f.v),input);
  const report=async(category:"harassment"|"child_safeguarding",second=false)=>f.moderation.report(second?f.o:f.v,{
    ...second?await scope(f.o):viewer,messageId,report:{category,clientReportId:randomUUID(),information:"Fictional report"}});
  return {...f,room,roomId,messageId,scope,read,write,token,report,list,original:viewer};
}

test("private references, duplicate commands, stale revisions and owner isolation",async t=>{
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
  const page=await f.list(),card=page.items[0];
  assert.equal(card.id,f.messageId);assert.equal(card.preview,"Lesson feedback");
  assert.equal(page.rooms.length,1);assert.equal((await f.list({query:"Lesson",roomId:f.roomId})).items.length,1);
  assert.deepEqual((await f.list({query:"unknown"})).items,[]);
  assert.deepEqual(await state(),before);
  const own=await f.token(f.p),peer=await f.scope(f.p);
  assert.equal((await f.read(f.p))[0].saved,false);
  await f.web.setBookmark(f.p,{...peer,messageId:f.messageId,saved:true,revision:own});
  await assert.rejects(f.web.removeSaved(f.p,savedScope(f.p),{messageId:card.id,revision:card.revision}));
  await assert.rejects(f.web.saved(f.p,savedScope(f.v),{query:""}));
  assert(await f.web.removeSaved(f.v,savedScope(f.v),{messageId:card.id,revision:card.revision}));
  assert(!await f.web.removeSaved(f.v,savedScope(f.v),{messageId:card.id,revision:card.revision}));
  assert(await f.write(await f.token()));
  assert((await f.list()).items[0].savedAt>card.savedAt);
  assert(!await f.web.removeSaved(f.v,savedScope(f.v),{messageId:card.id,revision:card.revision}));
  assert((await f.read())[0].saved);assert((await f.read(f.p))[0].saved);
});

test("R56 collection clock and minimum eligibility deadline come from PostgreSQL",async t=>{
  const f=await fixture(t);
  await f.write(await f.token());
  assert.equal((await f.list()).expiresAt,null);
  const other=await f.make(),otherMessage=(await f.send(f.v,other.id,"Practice")).message.id;
  const scope=await f.scope(f.v);
  const context=(await f.web.openShell(f.v,{roomId:other.id})).context;
  const [item]=(await f.web.bookmarks(f.v,{roomId:other.id,context,ids:[otherMessage]})).items;
  await f.web.setBookmark(f.v,{roomId:other.id,context,messageId:otherMessage,revision:item.revision,saved:true});
  const clock=async()=>Number((await f.pool.query("SELECT floor(extract(epoch FROM clock_timestamp())*1000) AS ms")).rows[0].ms);
  await f.pool.query(`UPDATE chat_room SET "expiresAt"=clock_timestamp()+interval '2 hours' WHERE id=$1`,[scope.roomId]);
  const {rows}=await f.pool.query(`UPDATE chat_room SET "expiresAt"=clock_timestamp()+interval '1 hour'
    WHERE id=$1 RETURNING "expiresAt"`,[other.id]);
  const before=await clock(),result=await f.list({query:"Lesson",roomId:f.roomId}),after=await clock();
  assert.equal(result.expiresAt,rows[0].expiresAt.toISOString());
  assert(before<=Date.parse(result.serverNow)&&Date.parse(result.serverNow)<=after);
  assert.equal(result.rooms.length,2);assert.equal(result.items.length,1);
});

test("R57 only authenticated expired saved cursors get a dedicated no-store 409",async t=>{
  const f=await fixture(t),origin="http://localhost:3355";
  const api=createRoomMessageApi({trustedOrigins:()=>[origin],getService:async()=>({actor:f.v,repository:f.web})});
  const codec=createRoomWorkflowTokenCodec(replySecret);
  const cursor=(actor=f.v,query="")=>codec.encode(actor,JSON.stringify([query,null]),"saved-page",
    {time:new Date().toISOString(),id:f.messageId,expires:String(Date.now()-1)});
  const send=(value:string)=>api.saved(new Request(origin+"/bookmarks/search",{method:"POST",
    headers:{Origin:origin,"Content-Type":"application/json","X-Chat-Context":savedScope(f.v)},
    body:JSON.stringify({query:"",cursor:value})}));
  const response=await send(cursor());
  assert.equal(response.status,409);assert.match(response.headers.get("cache-control")! ,/no-store/);
  assert.deepEqual(await response.json(),{ok:false,error:{code:"SAVED_CURSOR_EXPIRED"}});
  for(const value of [cursor()+"x",cursor(f.p),cursor(f.v,"another")]){
    const bad=await send(value);assert.equal(bad.status,409);
    assert.equal((await bad.json()).error.code,"CONFLICT");
  }
});

test("session, administrator, nonmember, cross-room and history fences",async t=>{
  const f=await fixture(t),revision=await f.token();
  for(const actor of [f.a,f.x])await assert.rejects(f.web.bookmarks(actor,{...f.original,ids:[f.messageId]}));
  await assert.rejects(f.web.saved(f.a,savedScope(f.a),{query:""}));
  const foreign=(await f.send(f.v,(await f.make()).id,"Other room")).message.id;
  assert.deepEqual(await f.read(f.v,[foreign]),[]);
  await assert.rejects(f.web.setBookmark(f.v,{...f.original,messageId:foreign,saved:true,revision}));
  await f.core.joinRoom(f.x,{roomId:f.roomId});assert.deepEqual(await f.read(f.x),[]);
  await f.pool.query('UPDATE "session" SET "expiresAt"=clock_timestamp() WHERE id=$1',[f.viewer.sessionId]);
  await assert.rejects(f.write(revision));await assert.rejects(f.list());
  await f.pool.query('DELETE FROM "session" WHERE id=$1',[f.peer.sessionId]);
  await assert.rejects(f.web.saved(f.p,savedScope(f.p),{query:""}));
});

for(const reverse of [false,true])test("bilateral block suppresses cards, filters and navigation, cleanup remains private "+reverse,async t=>{
  const f=await fixture(t);
  await f.write(await f.token());const page=await f.list();
  const messaging=createMessagingRepository(f.pool);
  if(reverse)await messaging.blockUser(f.p,f.viewer.userId);else await messaging.blockUser(f.v,f.peer.userId);
  const hidden=await f.list({query:"Lesson"});
  assert.deepEqual(hidden.items,[]);assert.deepEqual(hidden.rooms,[]);assert.deepEqual(await f.read(),[]);
  const search=createRoomSearchRepository(f.pool,{secret:replySecret});
  await assert.rejects(search.context(f.v,{...f.original,messageId:f.messageId,saved:true}));
  assert(await f.web.removeSaved(f.v,savedScope(f.v),reverse?{revision:hidden.cleanup}:{messageId:f.messageId,revision:page.items[0].revision}));
});

test("membership removal retires previous admission",async t=>{
  const f=await fixture(t),revision=await f.token();
  await f.write(revision);
  const m=(await f.pool.query('SELECT * FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2',[f.roomId,f.viewer.identityId])).rows[0];
  await f.core.changeMembership(f.o,{roomId:f.roomId,userId:f.viewer.userId,expectedGeneration:m.membershipGeneration,expectedVersion:m.version,membershipStatus:"removed"});
  await assert.rejects(f.write(revision));
  assert.deepEqual((await f.list()).items,[]);
  await assert.rejects(f.core.joinRoom(f.v,{roomId:f.roomId}));
  const removed=(await f.pool.query('SELECT * FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2',[f.roomId,f.viewer.identityId])).rows[0];
  const [restriction]=await f.core.getMembershipRestrictions(f.o,{roomId:f.roomId,userId:f.viewer.userId});
  await f.core.clearMembershipRestriction(f.o,{roomId:f.roomId,userId:f.viewer.userId,authority:"room_owner",
    expectedRestrictionVersion:restriction.version,expectedGeneration:removed.membershipGeneration,expectedVersion:removed.version});
  await assert.rejects(f.write(revision));
  assert.deepEqual(await f.read(),[]);
  assert.equal((await f.pool.query("SELECT FROM chat_room_message_bookmark WHERE active")).rowCount,0);
});

test("departure while disabled retires bookmarks and rejoining cannot recover the prior admission",async t=>{
  const f=await fixture(t),revision=await f.token();
  await f.write(revision);
  const member=await f.core.getMembership(f.v,{roomId:f.roomId});assert(member);
  process.env.CHAT_MESSAGE_BOOKMARKS_ENABLED="false";
  const left=await f.core.leaveRoom(f.v,{roomId:f.roomId,expectedGeneration:member.membershipGeneration,expectedVersion:member.version});
  await f.core.joinRoom(f.v,{roomId:f.roomId,expectedGeneration:left.membershipGeneration});
  process.env.CHAT_MESSAGE_BOOKMARKS_ENABLED="true";
  assert.deepEqual((await f.list()).items,[]);assert.deepEqual(await f.read(),[]);
  await assert.rejects(f.write(revision));
  assert.equal((await f.pool.query("SELECT FROM chat_room_message_bookmark WHERE active")).rowCount,0);
});

test("a save racing a removal serialises across rooms at the configured limit",async t=>{
  const f=await fixture(t);
  process.env.CHAT_MESSAGE_BOOKMARK_LIMIT="1";
  await f.write(await f.token());
  const other=(await f.make()).id,messageId=(await f.send(f.v,other,"Saved lesson")).message.id;
  const context=(await f.web.openShell(f.v,{roomId:other})).context;
  const [row]=(await f.web.bookmarks(f.v,{roomId:other,context,ids:[messageId]})).items;
  const save=()=>f.web.setBookmark(f.v,{roomId:other,context,messageId,saved:true,revision:row.revision});
  const [removed,added]=await Promise.allSettled([f.write(await f.token(),false),save()]);
  assert(removed.status==="fulfilled"&&removed.value);
  if(added.status==="rejected"){assert(added.reason instanceof BookmarkCapacityError);assert(await save());}
  assert.deepEqual((await f.list()).items.map(row=>row.id),[messageId]);
});

test("a posting mute does not remove the right to privately save",async t=>{
  const f=await fixture(t),room=f.room;
  await f.pool.query(`UPDATE "user" SET name='Fictional Reply Mute Target' WHERE id=$1`,[f.viewer.userId]);
  const management=createMemberManagementRepository(f.pool,{cursorSecret:replySecret,postingMutesEnabled:true}),ref=(await management.listManagedMembers(f.o,{roomId:room.id,search:"Fictional Reply Mute Target"})).items[0].memberRef,review=await management.reviewManagedPostingMute(f.o,{roomId:room.id,memberRef:ref}),capability=review.actions.find(a=>a.action==="mute")!;assert(capability);await management.actManagedPostingMute(f.o,{roomId:room.id,memberRef:ref,input:{token:capability.token,clientActionId:randomUUID(),reasonCode:"administrative_correction",notes:"Fictional reply posting restriction.",confirmed:true,duration:"5_minutes"}});
  assert(await f.write(await f.token()));assert.equal((await f.list()).items.length,1);
});

test("a failed commit and a no-op cannot publish a private change",async t=>{
  const f=await fixture(t),observer=await f.pool.connect();
  const events:string[]=[];
  try{
    await observer.query("LISTEN tutorseekers_realtime");
    observer.on("notification",event=>{
      if(event.payload?.includes("chat.bookmarks.changed"))events.push(event.payload);
    });
    await f.pool.query(`CREATE FUNCTION reject_bookmark_commit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Fictional deferred failure'; END $$;
      CREATE CONSTRAINT TRIGGER reject_bookmark_commit AFTER INSERT ON chat_room_message_bookmark
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION reject_bookmark_commit()`);
    const revision=await f.token();
    await assert.rejects(f.write(revision));
    assert.deepEqual((await f.list()).items,[]);
    await f.pool.query("DROP TRIGGER reject_bookmark_commit ON chat_room_message_bookmark");
    assert(await f.write(revision));assert(!await f.write(revision));
    await observer.query("SELECT 1");
    assert.equal(events.length,1);assert(!events[0].includes(f.messageId));
  }finally{await observer.query("UNLISTEN *");observer.release(true);}
});

test("archive follows readable history, suspension conceals, rejected transactions roll back",async t=>{
  const f=await fixture(t);
  await f.write(await f.token());
  await f.pool.query("ALTER TABLE chat_room_message_bookmark ADD CONSTRAINT reject_change CHECK (active) NOT VALID");
  await assert.rejects(f.write(await f.token(),false));
  const archived=await f.core.changeRoomStatus(f.a,{roomId:f.roomId,expectedVersion:f.room.version,status:"archived"});
  assert.equal((await f.list()).items.length,1);
  await f.core.changeRoomStatus(f.a,{roomId:f.roomId,expectedVersion:archived.version,status:"suspended"});
  assert.deepEqual((await f.list()).items,[]);await assert.rejects(f.read());
});

for(const mode of ["moderate","protect","upgrade","escalate"] as const){
  test(mode+" retires bookmarks even with creation disabled",async t=>{
    const f=await fixture(t),revision=await f.token();
    await f.write(revision);
    if(mode==="upgrade"||mode==="escalate"){
      await f.report("harassment");
      assert.equal((await f.list()).items.length,1);
    }
    process.env.CHAT_MESSAGE_BOOKMARKS_ENABLED="false";
    if(mode==="moderate")await f.remove(f.roomId,f.messageId);
    else if(mode==="escalate"){
      const row=(await f.pool.query('SELECT id,revision FROM chat_room_moderation_case WHERE "messageId"=$1',[f.messageId])).rows[0];
      await f.moderation.act(f.a,{caseId:row.id,input:{action:"escalate",revision:row.revision,clientActionId:randomUUID(),reason:"Fictional manual review"}});
    }else await f.report("child_safeguarding",mode==="upgrade");
    process.env.CHAT_MESSAGE_BOOKMARKS_ENABLED="true";
    assert.equal((await f.pool.query("SELECT FROM chat_room_message_bookmark WHERE active")).rowCount,0);
    assert.deepEqual(await f.read(),[]);
    await assert.rejects(f.pool.query("UPDATE chat_room_message_bookmark SET active=true"),{code:"23514"});
    if(mode==="moderate"){
      await f.remove(f.roomId,f.messageId,true);
      assert.equal((await f.read())[0].saved,false);
    }
    await assert.rejects(f.write(revision));assert.deepEqual((await f.list()).items,[]);
  });
}

for(const protect of [true,false])test("concurrent save and "+(protect?"protection":"removal"),async t=>{
  const f=await fixture(t),revision=await f.token();
  const [decision]=await Promise.allSettled([protect?f.report("child_safeguarding"):f.remove(f.roomId,f.messageId),f.write(revision)]);
  assert.equal(decision.status,"fulfilled");
  assert.deepEqual(await f.read(),[]);
  assert.equal((await f.pool.query("SELECT FROM chat_room_message_bookmark WHERE active")).rowCount,0);
});

test("indexed production projection with 1001 members, 10000 messages and 50000 bookmarks",{timeout:180000},async t=>{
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
  for(let offset=0;offset<50;offset+=5)await f.pool.query(`INSERT INTO chat_room_message_bookmark("roomId","messageId","ownerIdentityId","admissionAt")
    SELECT $1,m.id,rm."identityId",rm."joinedAt" FROM
      (SELECT id FROM chat_room_message WHERE "roomId"=$1 ORDER BY "messageSequence" DESC LIMIT 5 OFFSET $3) m
    CROSS JOIN chat_room_member rm WHERE rm."roomId"=$1 AND rm."identityId"<>$2`,[id,f.viewer.identityId,offset]);
  await f.pool.query(`INSERT INTO chat_room_message_bookmark("roomId","messageId","ownerIdentityId","admissionAt")
    SELECT $1,m.id,$2,rm."joinedAt" FROM chat_room_message m JOIN chat_room_member rm ON rm."roomId"=m."roomId"
    WHERE m."roomId"=$1 AND rm."identityId"=$2 ORDER BY m."messageSequence" LIMIT 999`,[id,f.viewer.identityId]);
  await f.pool.query("ANALYZE chat_room_message_bookmark; ANALYZE chat_room_message; ANALYZE chat_room_member");
  const scope={roomId:id,context:(await f.web.openShell(f.v,{roomId:id})).context};
  const ids=(await f.pool.query('SELECT id FROM chat_room_message WHERE "roomId"=$1 ORDER BY "messageSequence" DESC LIMIT 200',[id])).rows.map(row=>row.id);
  const batch=await f.web.bookmarks(f.v,{...scope,ids});assert.equal(batch.items.length,200);
  const start=performance.now();
  const results=await Promise.allSettled(batch.items.slice(0,6).map(row=>f.web.setBookmark(f.v,{...scope,messageId:row.id,revision:row.revision,saved:true})));
  t.diagnostic("Six competing saves ms "+(performance.now()-start).toFixed(2));
  assert.equal(results.filter(r=>r.status==="fulfilled"&&r.value).length,1);
  assert.equal(results.filter(r=>r.status==="rejected"&&r.reason instanceof BookmarkCapacityError).length,5);
  const owner=f.viewer.identityId;
  assert.equal((await f.pool.query('SELECT FROM chat_room_message_bookmark WHERE active AND "ownerIdentityId"=$1',[owner])).rowCount,1000);
  const first=await f.list();assert.equal(first.items.length,25);assert(first.cursor);
  const next=await f.list({query:"",cursor:first.cursor});
  assert.equal(new Set([...first.items,...next.items].map(row=>row.id)).size,50);
  await assert.rejects(f.web.saved(f.p,savedScope(f.p),{query:"",cursor:first.cursor}));
  await assert.rejects(f.list({query:"changed",cursor:first.cursor}));
  const last=first.items.at(-1)!;
  const plan=async(label:string,sql:string,values:unknown[])=>{
    const lines=(await f.pool.query("EXPLAIN (ANALYZE,BUFFERS) "+sql,values)).rows.map(row=>row["QUERY PLAN"] as string);
    assert(!lines.some(line=>/Seq Scan on chat_room_message(_bookmark)? /.test(line)),lines.join("\n"));
    t.diagnostic(label+" "+lines.filter(line=>line.includes(" on chat_room_message_bookmark ")||line.includes("Execution Time")).join(" "));
  };
  await plan("first",savedPageSql,[owner,null,"",null,null]);
  await plan("next",savedPageSql,[owner,null,"",last.savedAt,last.id]);
  await plan("filter",savedPageSql,[owner,id,"",null,null]);
  await plan("search",savedPageSql,[owner,null,"history 100",null,null]);
  await plan("indicators",bookmarkBatchSql,[owner,id,ids,"1",new Date()]);
  await plan("moderation and protection",'SELECT FROM chat_room_message_bookmark WHERE "messageId"=$1 AND active',[last.id]);
  await plan("departure",'SELECT FROM chat_room_message_bookmark WHERE "roomId"=$1 AND "ownerIdentityId"=$2 AND active',[id,owner]);
});
