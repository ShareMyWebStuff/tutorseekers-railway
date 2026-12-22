import {test} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {replyFixture,replySecret,replyEnvironment} from "../chat-reply-test-helpers";
import {createRoomMessageRepository} from "../../src/lib/chat-rooms/message-repository";
import {createRoomSearchRepository} from "../../src/lib/chat-rooms/search-repository";
import {savedScope} from "../../src/lib/chat-rooms/bookmarks";
import {latestRevisionSql} from "../../shared/server/room-message-visibility-sql";
import {roomSearchSql} from "../../shared/server/room-message-search-sql";

// Count actual round trips including BEGIN, session checks and COMMIT. No
// production query text, parameters, bodies or identifiers are logged.
test("large room current projections and indexed search",{timeout:240000},async t=>{
  const f=await replyFixture(t);
  replyEnvironment(t,{CHAT_MESSAGE_EDITING_ENABLED:"true",CHAT_MESSAGE_EDIT_WINDOW_MINUTES:"15",CHAT_MESSAGE_EDIT_MAX_REVISIONS:"5",
    CHAT_MESSAGE_EDIT_LIMIT_PER_MINUTE:"20",CHAT_ROOM_PINS_ENABLED:"true",CHAT_MESSAGE_BOOKMARKS_ENABLED:"true",CHAT_MESSAGE_MENTIONS_ENABLED:"true"});
  const {id}=await f.core.createPlatformRoom(f.a,{name:"Fictional revision sample",maxMembers:1500,status:"active",visibility:"public"});
  for(const actor of [f.v,f.p])await f.core.joinRoom(actor,{roomId:id});
  for(let offset=0;offset<1000;offset+=100)await f.pool.query(`INSERT INTO "user"(id,name,email,"emailVerified",role)
    SELECT 'member-'||n,'Fictional Member '||n,n||'@example.test',true,'student' FROM generate_series(${offset+1},${offset+100}) n;
    INSERT INTO messaging_profile("userId","ageCategory","messagingStatus")
    SELECT id,'adult','enabled' FROM "user" WHERE id LIKE 'member-%' AND id NOT IN (SELECT "userId" FROM messaging_profile);
    INSERT INTO messaging_identity("userId") SELECT id FROM "user" WHERE id LIKE 'member-%' AND id NOT IN (SELECT "userId" FROM messaging_identity WHERE "userId" IS NOT NULL)`);
  await f.pool.query(`INSERT INTO chat_room_member("roomId","identityId")
    SELECT $1,id FROM messaging_identity WHERE "userId" LIKE 'member-%'`,[id]);
  for(let n=0;n<10000;n+=500)await f.pool.query(`INSERT INTO chat_room_message("roomId","senderIdentityId","senderMembershipGeneration",body)
    SELECT $1,$2,0,'Long history '||n FROM generate_series($3::int,$4::int) n`,[id,f.viewer.identityId,n,n+499]);
  const scope={roomId:id,context:(await f.web.openShell(f.v,{roomId:id})).context};
  const removed=(await f.send(f.p,id,"Removal sample")).message;
  await f.remove(id,removed.id);
  const guarded=(await f.send(f.p,id,"Protected sample")).message;
  await f.moderation.report(f.v,{...scope,messageId:guarded.id,report:{category:"child_safeguarding",information:"Fictional concern",clientReportId:randomUUID()}});
  await f.pool.query(`UPDATE "user" SET name='Fictional Geometry' WHERE id=$1`,[f.peer.userId]);
  const parent=(await f.send(f.p,id,"Question")).message;
  const [option]=await f.web.suggest(f.v,{...scope,query:"Geometry",limit:10});
  await f.web.send(f.v,{...scope,body:"@Participant answer",clientMessageId:randomUUID(),replyToMessageId:parent.id,
    mentions:[{start:0,end:12,reference:option.reference}]});
  await f.pool.query(`INSERT INTO chat_room_message_bookmark("roomId","messageId","ownerIdentityId","admissionAt")
    SELECT $1,m.id,$2,rm."joinedAt" FROM chat_room_message m JOIN chat_room_member rm ON rm."roomId"=m."roomId"
    WHERE m."roomId"=$1 AND rm."identityId"=$2 AND m."messageSequence" BETWEEN 9001 AND 10000`,[id,f.viewer.identityId]);
  await f.pool.query(`INSERT INTO chat_room_message_pin("roomId","messageId","pinnedByIdentityId",revision)
    SELECT $1,id,$2,"messageSequence" FROM chat_room_message WHERE "roomId"=$1 AND "messageSequence" BETWEEN 9996 AND 10000`,[id,f.viewer.identityId]);
  await f.pool.query("ANALYZE chat_room_message; ANALYZE chat_room_member; ANALYZE chat_room_message_bookmark");
  const stats:Record<string,{ms:number;queries:number}>={};
  const sql:{text:string;args:unknown[]}[]=[];
  const pool=new Proxy(f.pool,{get(target,k){
    if(k!=="connect")return Reflect.get(target,k,target);
    return async()=>new Proxy(await target.connect(),{get(client,prop){
      if(prop==="query")return (text:string,...args:unknown[])=>{
        sql.push({text,args:(args[0]??[]) as unknown[]});return Reflect.apply(client.query,client,[text,...args]);
      };
      const value=Reflect.get(client,prop,client);return typeof value==="function"?value.bind(client):value;
    }});
  }});
  const measure=async<T>(name:string,fn:()=>Promise<T>)=>{
    sql.length=0;const start=performance.now(),result=await fn();
    stats[name]={ms:+(performance.now()-start).toFixed(2),queries:sql.length};return result;
  };
  const web=createRoomMessageRepository(pool,{secret:replySecret}),search=createRoomSearchRepository(pool,{secret:replySecret});
  const explain=async(name:string,text:string,args:unknown[])=>{
    const plan=(await f.pool.query("EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) "+text,args)).rows[0]["QUERY PLAN"][0];
    const indexes=[...new Set([...JSON.stringify(plan).matchAll(/"Index Name":"([^"]+)"/g)].map(m=>m[1]))];
    t.diagnostic(JSON.stringify({name,ms:plan["Execution Time"],indexes,blocks:plan.Plan["Shared Hit Blocks"]}));
    return indexes;
  };
  await measure("unedited",()=>web.read(f.v,scope));
  const history=sql.find(q=>q.text.includes('ORDER BY message."messageSequence" DESC LIMIT $5'))!;
  const baseline=history.text.replace(latestRevisionSql(),"").replace("COALESCE(edited.body,message.body)","message.body")
    .replace('CASE WHEN moderation.removed IS NOT TRUE THEN edited.revision END AS "editRevision",',"");
  await explain("original",baseline,history.args);
  for(const revision of [1,2]){
    for(let start=revision===1?5001:9501;start<=10000;start+=250)
      await f.pool.query(`INSERT INTO chat_room_message_revision("roomId","messageId","actorIdentityId","clientEditId",revision,body)
        SELECT $1,id,$2,gen_random_uuid(),$3,CASE WHEN "messageSequence"=9999 AND $3::int=2 THEN 'needlefinal' ELSE 'Changed '||"messageSequence"||' version '||$3 END
        FROM chat_room_message WHERE "roomId"=$1 AND "messageSequence" BETWEEN $4 AND $5`,[id,f.viewer.identityId,revision,start,start+249]);
  }
  await f.pool.query("ANALYZE chat_room_message_revision");
  assert.equal((await f.pool.query("SELECT count(*)::int n FROM chat_room_message_revision")).rows[0].n,5500);
  await explain("current",history.text,history.args);
  const page=await measure("initial",()=>web.read(f.v,scope));
  assert.equal(stats.initial.queries,stats.unedited.queries);
  const older=await measure("older",()=>web.read(f.v,{...scope,before:page.olderCursor!}));
  const target=older.items[0];assert.equal(target.editRevision,2);
  const messageId=target.id;
  const lookup=`SELECT revision,body FROM chat_room_message_revision WHERE "messageId"=$1 ORDER BY revision DESC LIMIT 1`;
  assert((await explain("latest",lookup,[messageId])).includes("chat_room_message_revision_pkey"));
  await measure("edit",()=>web.edit(f.v,{...scope,messageId,body:"New revision",clientEditId:randomUUID(),revision:target.editToken!}));
  const historyItems=await measure("history",()=>web.history(f.v,{...scope,messageId}));
  assert.equal(historyItems.length,4);
  const hits=await measure("search",()=>search.search(f.v,{...scope,criteria:{query:"needlefinal"}}));
  assert.equal(hits.items.length,1);
  const searchArgs=sql.find(s=>s.text===roomSearchSql)!.args;
  await explain("rare term",roomSearchSql,searchArgs);
  assert.equal((await measure("saved",()=>web.saved(f.v,savedScope(f.v),{query:"needlefinal"}))).items.length,1);
  assert.equal((await measure("pins",()=>web.pins(f.v,scope))).items.length,5);
  const ids=[...page.items,...older.items].map(m=>m.id);
  const result=await measure("reconcile",()=>web.reconcile(f.v,{...scope,ids,after:page.newerCursor!,visibilityKey:page.visibilityKey}));
  assert.equal(result.updatedMessages?.find(m=>m.id===messageId)?.editRevision,3);
  t.diagnostic(JSON.stringify(stats));
});
