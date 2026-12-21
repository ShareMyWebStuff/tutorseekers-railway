import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import type {Pool} from "pg";
import {chatFixture,chatActorFor,seedChatMember} from "../chat-test-helpers";
import {replyEnvironment,replySecret} from "../chat-reply-test-helpers";
import {createChatRoomRepository} from "../../src/lib/chat-rooms/repository";
import {createRoomMessageRepository,roomReplyProjectionSql} from "../../src/lib/chat-rooms/message-repository";
import {createRoomModerationRepository} from "../../src/lib/chat-rooms/moderation-repository";
import {createRoomSearchRepository} from "../../src/lib/chat-rooms/search-repository";
import {mentionBudgetSql,mentionCandidatesSql} from "../../src/lib/chat-rooms/mentions";
import {createMessagingRepository} from "../../src/lib/messaging/repository";
import {createRoomGroupNotificationStore} from "../../realtime/src/notifications/room-group-store";
import {createGroupNotificationPresentation} from "../../src/lib/chat-rooms/client/notification-presentation";

type Plan={"Index Name"?:string;Plans?:Plan[]};
const indexes=(plan:Plan):string[]=>[...(plan["Index Name"]?[plan["Index Name"]]:[]),...(plan.Plans??[]).flatMap(indexes)];
test("bounded production mention projections on overlapping large rooms",{timeout:180000},async t=>{
  replyEnvironment(t,{CHAT_MESSAGE_MENTIONS_ENABLED:"true",CHAT_MENTION_RECIPIENT_LIMIT:"300"});
  const f=await chatFixture(t,{statementTimeoutMs:60000}),core=createChatRoomRepository(f.pool);
  const admin=await chatActorFor(await seedChatMember(f.pool,{role:"admin",noProfile:true}));
  const sender=await seedChatMember(f.pool),actor=await chatActorFor(sender);
  const create=(name:string)=>core.createPlatformRoom(admin,{name,maxMembers:1500,status:"active",visibility:"public"});
  const {id:roomId}=await create("Fictional large mention room"),other=await create("Fictional overlapping room");
  await core.joinRoom(actor,{roomId});await core.joinRoom(actor,{roomId:other.id});
  await f.pool.query(`INSERT INTO "user"(id,name,email,"emailVerified",role)
    SELECT 'member-'||n,'Fictional Member '||n,n||'@example.test',true,'student' FROM generate_series(1,1000) n`);
  await f.pool.query(`INSERT INTO messaging_profile("userId","ageCategory","messagingStatus")
    SELECT id,'adult','enabled' FROM "user" WHERE id LIKE 'member-%'`);
  await f.pool.query(`INSERT INTO messaging_identity("userId") SELECT id FROM "user" WHERE id LIKE 'member-%'`);
  const members=(await f.pool.query<{userId:string;id:string}>(`SELECT id,"userId" FROM messaging_identity WHERE "userId" LIKE 'member-%' ORDER BY id`)).rows;
  const users=members.map(m=>m.userId);
  assert.equal(users.length,1000);
  await f.pool.query(`INSERT INTO session(id,"userId",token,"updatedAt","expiresAt") SELECT gen_random_uuid(),uid,gen_random_uuid(),clock_timestamp(),clock_timestamp()+interval '1 hour' FROM unnest($1::text[]) uid`,[users]);
  for(const id of [roomId,other.id])await f.pool.query(`INSERT INTO chat_room_member("roomId","identityId") SELECT $1,unnest($2::uuid[])`,[id,members.map(m=>m.id)]);
  for(let n=0;n<10000;n+=250)await f.pool.query(`INSERT INTO chat_room_message("roomId","senderIdentityId","senderMembershipGeneration",body)
    SELECT $1,$2,0,'Fictional example '||n FROM generate_series($3::int,$4::int) n`,[roomId,sender.identityId,n,n+249]);
  await f.pool.query(`INSERT INTO chat_room_message("roomId","senderIdentityId","senderMembershipGeneration",body)
    SELECT $1,unnest($2::uuid[]),0,'Recent participant'`,[roomId,members.slice(0,100).map(m=>m.id)]);
  const moderator=createRoomModerationRepository(f.pool,{secret:replySecret,enabled:true});
  const removed=(await f.pool.query('SELECT id FROM chat_room_message WHERE "roomId"=$1 AND "senderIdentityId"=$2',[roomId,members[1].id])).rows[0].id;
  const shell=await createRoomMessageRepository(f.pool,{secret:replySecret}).openShell(actor,{roomId});
  await moderator.report(actor,{roomId,context:shell.context,messageId:removed,report:{category:"harassment",information:"Fictional test of visibility",clientReportId:randomUUID()}});
  const caseId=(await f.pool.query('SELECT id FROM chat_room_moderation_case WHERE "messageId"=$1',[removed])).rows[0].id;
  const decision=await moderator.getCase(admin,{caseId});
  await moderator.act(admin,{caseId,input:{action:"remove",revision:decision.case.revision,clientActionId:randomUUID(),reason:"Fictional removed message qualification."}});
  await createMessagingRepository(f.pool).blockUser(actor,users[0]);
  await f.pool.query("ANALYZE chat_room_message; ANALYZE chat_room_member; ANALYZE messaging_identity");
  const web=createRoomMessageRepository(f.pool,{secret:replySecret}),context=(await web.openShell(actor,{roomId})).context;
  const samples:Record<string,number[]>={};
  async function time<T>(key:string,fn:()=>Promise<T>){
    const start=performance.now(),result=await fn();
    (samples[key]??=[]).push(Number((performance.now()-start).toFixed(2)));return result;
  }
  const suggest=()=>web.suggest(actor,{roomId,context,query:"Fictional",limit:10});
  const options=await suggest();assert.equal(options.length,10);
  const mentions=Array.from({length:20},(_,i)=>({start:13*i,end:13*i+12,reference:options[i%10].reference}));
  const plain=()=>web.send(actor,{roomId,context,clientMessageId:randomUUID(),body:"Ordinary message"});
  const parent=(await plain()).message.id;
  const maximum=()=>web.send(actor,{roomId,context,clientMessageId:randomUUID(),body:"@Participant ".repeat(20),mentions,replyToMessageId:parent});
  const single=await web.send(actor,{roomId,context,clientMessageId:randomUUID(),body:"@Participant",mentions:mentions.slice(0,1)});
  const search=createRoomSearchRepository(f.pool,{secret:replySecret});
  let notificationSql="";
  const captured=new Proxy(f.pool,{get(target,key){
    if(key!=="connect")return Reflect.get(target,key);
    return async()=>{const client=await target.connect();return new Proxy(client,{get(c,k){
      if(k==="query")return (sql:string,params:unknown[])=>{notificationSql=sql;return c.query(sql,params);};
      const value=Reflect.get(c,k,c);return typeof value==="function"?value.bind(c):value;
    }});};
  }}) as Pool;
  const store=createRoomGroupNotificationStore(captured);
  for(let i=0;i<5;i++){
    await time("suggest",suggest);await time("ordinary",plain);
    const saved=await time("maximum",maximum);assert.equal(saved.message.mentions?.length,20);
    const initial=await time("initial",()=>web.read(actor,{roomId,context,limit:50}));
    await time("older",()=>web.read(actor,{roomId,context,before:initial.olderCursor!,limit:50}));
    await time("context",()=>search.context(actor,{roomId,context,messageId:single.message.id}));
    const rows=await time("notify",()=>store.recipients([saved.message.id],users));
    assert.equal(rows.length,999);assert.equal(rows.filter(r=>r.payload.kind==="mention").length,10);
    const presentation=createGroupNotificationPresentation();
    try{
      await time("aggregate",async()=>{
        const direct=rows.find(row=>row.payload.kind==="mention")!.payload;
        for(let n=1;n<=100;n++)presentation.receive({...direct,sequence:String(n),messageId:randomUUID()},direct.issuedAt);
        assert.equal(presentation.getSnapshot()[0].count,100);
      });
    }finally{presentation.dispose();}
  }
  const [saved]=await time("concurrent",()=>Promise.all(Array.from({length:5},maximum)));
  const history=(await core.getMembership(actor,{roomId}))!;
  assert("historyStartSequence" in history);
  async function explain(sql:string,params:unknown[]){
    const result=await f.pool.query("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "+sql,params);
    const plan=result.rows[0]["QUERY PLAN"][0];
    return {ms:plan["Execution Time"],hits:plan.Plan["Shared Hit Blocks"],reads:plan.Plan["Shared Read Blocks"],indexes:[...new Set(indexes(plan.Plan))]};
  }
  const plans={
    suggestions:await explain(mentionCandidatesSql,[roomId,history.historyStartSequence,sender.identityId]),
    recipients:await explain(notificationSql,[[saved.message.id],users,null]),
    budget:await explain(mentionBudgetSql,[sender.identityId,300]),
    quote:await explain(roomReplyProjectionSql,[[saved.message.id],roomId,history.historyStartSequence,sender.identityId])
  };
  console.log("Mention qualification",JSON.stringify({samples,plans}));
});
