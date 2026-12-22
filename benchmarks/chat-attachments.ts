import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {Readable} from "node:stream";
import {chatFixture,chatActorFor,seedChatMember} from "../tests/chat-test-helpers";
import {memoryStore} from "../tests/chat-attachment-helpers";
import {createChatRoomAdminRepository} from "../src/lib/chat-rooms/admin-repository";
import {createRoomMessageRepository} from "../src/lib/chat-rooms/message-repository";
import {createRoomModerationRepository} from "../src/lib/chat-rooms/moderation-repository";
import {savedScope} from "../src/lib/chat-rooms/bookmarks";
import {attachmentRepository} from "../src/lib/chat-rooms/attachments/repository";
import {spool} from "../src/lib/chat-rooms/attachments/storage";
import {cleanup} from "../src/lib/chat-rooms/attachments/worker";
import {attachmentSearchSql,roomSearchSql} from "../shared/server/room-message-search-sql";

async function main(){
  Object.assign(process.env,{CHAT_ATTACHMENTS_ENABLED:"true",CHAT_ATTACHMENT_DELIVERY_ENABLED:"true",
    CHAT_MESSAGE_EDITING_ENABLED:"true",CHAT_MESSAGE_EDIT_WINDOW_MINUTES:"15",
    CHAT_MESSAGE_EDIT_MAX_REVISIONS:"5",CHAT_MESSAGE_EDIT_LIMIT_PER_MINUTE:"20",CHAT_MESSAGE_BOOKMARKS_ENABLED:"true",CHAT_ROOM_PINS_ENABLED:"true",
    CHAT_ROOM_MODERATION_ENABLED:"true",CHAT_CONTENT_CONTROLS_ENABLED:"false",CHAT_SPAM_CONTROLS_ENABLED:"false"});
  const f=await chatFixture(undefined,{statementTimeoutMs:60000}),{pool}=f;
  const ms:Record<string,number>={};
  async function time<T>(key:string,run:()=>Promise<T>){
    const start=performance.now(),result=await run();
    ms[key]=Number((performance.now()-start).toFixed(2));return result;
  }
  try{
    const roomId=randomUUID(),secret=randomUUID(),author=await seedChatMember(pool),viewer=await seedChatMember(pool);
    const admin=await seedChatMember(pool,{role:"admin",noProfile:true});
    const actor=await chatActorFor(author),peer=await chatActorFor(viewer),staff=await chatActorFor(admin);
    const web=createRoomMessageRepository(pool,{secret}),moderation=createRoomModerationRepository(pool,{secret,enabled:true});
    await pool.query(`INSERT INTO chat_room (id,"ownershipType","createdByIdentityId",name,visibility,audience,status,"maxMembers")
      VALUES ($1,'platform',$2,'Fictional maths','public','adults','active',1500)`,[roomId,admin.identityId]);
    await pool.query(`INSERT INTO "user"(id,name,email,"emailVerified",role,banned)
      SELECT gen_random_uuid()::text,'Member',n||'@fixture.invalid',true,'student',false FROM generate_series(1,998)n;
      INSERT INTO messaging_identity ("userId") SELECT id FROM "user" WHERE email LIKE '%@fixture.invalid';
      INSERT INTO messaging_profile ("userId","ageCategory","tutorVerificationStatus","messagingStatus")
        SELECT id,'adult','unverified','enabled' FROM "user" WHERE email LIKE '%@fixture.invalid'`);
    await pool.query('INSERT INTO chat_room_member("roomId","identityId") SELECT $1,id FROM messaging_identity WHERE id<>$2',[roomId,admin.identityId]);
    assert.equal((await pool.query("SELECT count(*) FROM chat_room_member")).rows[0].count,"1000");
    const values=[roomId,author.identityId];
    await pool.query(`INSERT INTO chat_room_message ("roomId","senderIdentityId","senderMembershipGeneration",body)
      SELECT $1,$2,0,'Practice '||n FROM generate_series(1,7500)n`,values);
    // Metadata-only fixture. Exercise every state transition and the normal association trigger.
    await pool.query(`INSERT INTO chat_room_attachment("roomId","ownerId",admission,"sessionHash","requestId",name,kind,bytes,expires)
      SELECT $1,$2,"joinedAt",repeat('a',64),gen_random_uuid(),'Geometry '||n||'.txt','txt',100,clock_timestamp()+interval '30 minutes'
      FROM chat_room_member CROSS JOIN generate_series(1,5000)n WHERE "roomId"=$1 AND "identityId"=$2`,values);
    await pool.query(`UPDATE chat_room_attachment SET status='uploading';
      UPDATE chat_room_attachment SET status='queued',checksum=repeat('a',64);
      UPDATE chat_room_attachment SET status='scanning',attempts=1,lease=gen_random_uuid();
      UPDATE chat_room_attachment SET status='ready',approved=clock_timestamp(),
        artifacts=jsonb_build_object('download',jsonb_build_object('hash',checksum,'bytes',100))`);
    await pool.query(`INSERT INTO chat_room_message ("roomId","senderIdentityId","senderMembershipGeneration",body,"attachmentIds")
      SELECT $1,$2,0,'Practice attachment '||n,array_agg(id ORDER BY id)
      FROM (SELECT id,(row_number() OVER (ORDER BY id)-1)/2 n FROM chat_room_attachment) files GROUP BY n`,values);
    const scope=async(who:typeof actor)=>({roomId,context:(await web.openShell(who,{roomId})).context});
    const own=await scope(actor),other=await scope(peer);
    const [edited,removed,protectedFile]=(await web.read(actor,own)).items.slice(-3);
    const messageId=edited.id;
    await web.edit(actor,{...own,messageId,body:"Updated example",revision:edited.editToken!,clientEditId:randomUUID()});
    const bookmark=(await web.bookmarks(peer,{...other,ids:[messageId]})).items[0];
    await web.setBookmark(peer,{...other,messageId,saved:true,revision:bookmark.revision});
    const reviews=createChatRoomAdminRepository(pool,secret);
    const pins=await reviews.reviewPins(staff,roomId,"platform_pin_review");
    await reviews.applyPinSelection(staff,roomId,pins.items[2].selection);
    for(const m of [removed,protectedFile]){
      await moderation.report(peer,{...other,messageId:m.id,report:{category:m===removed?"harassment":"child_safeguarding",
        messageRevision:0,information:"Fictional safeguarding test",clientReportId:randomUUID()}});
      if(m===removed){
        const caseId=(await pool.query('SELECT id FROM chat_room_moderation_case WHERE "messageId"=$1',[m.id])).rows[0].id;
        const detail=await moderation.getCase(staff,{caseId});
        await moderation.act(staff,{caseId,input:{action:"remove",reason:"Fixture removal",revision:detail.case.revision,clientActionId:randomUUID()}});
      }
    }
    await pool.query("ANALYZE chat_room_attachment; ANALYZE chat_room_message");
    const page=await time("history",()=>web.read(peer,other)),ids=page.items.map(m=>m.id);
    await time("older",()=>web.read(peer,{...other,before:page.olderCursor!}));
    await time("reconcile",()=>web.reconcile(peer,{...other,ids}));
    await time("metadata",()=>pool.query(`SELECT id,name,kind,artifacts->'download'->>'bytes' FROM chat_room_attachment
      WHERE "messageId"=ANY($1::uuid[]) AND status='attached' ORDER BY "messageId",ordinal`,[ids]));
    await time("authorisation",()=>attachmentRepository(pool,peer,roomId,other.context,secret).resolve(edited.attachments![0].id,false));
    await time("saved",()=>web.saved(peer,savedScope(peer),{query:"Geometry"}));
    const plans=[];
    for(const [key,sql,term] of [["existing",roomSearchSql,"Practice"],["updated",attachmentSearchSql,"Practice"],["filename",attachmentSearchSql,"Geometry"]]){
      const args=[roomId,viewer.identityId,1,10000,null,term,null,null,false,21];
      const result=await time(key,()=>pool.query(sql,args));assert(result.rowCount);
      const plan=(await pool.query("EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) "+sql,args)).rows[0]["QUERY PLAN"][0];
      plans.push({key,ms:plan["Execution Time"],hits:plan.Plan["Shared Hit Blocks"],indexes:[...new Set(JSON.stringify(plan).match(/"Index Name":"[^"]+"/g))]});
    }
    const now=process.memoryUsage().rss;
    let peak=now;
    const chunk=Buffer.alloc(65536,"A");
    await time("fourConcurrent10MiBTextSpools",()=>Promise.all(Array.from({length:4},async()=>{
      const file=await spool(Readable.from(Array.from({length:160},()=>{return chunk;})),10485760,AbortSignal.timeout(30000));
      peak=Math.max(peak,process.memoryUsage().rss);
      await file.release();
    })));
    await pool.query(`INSERT INTO chat_room_attachment("roomId","ownerId",admission,"sessionHash","requestId",name,kind,bytes,created,expires,due)
      SELECT $1,$2,"joinedAt",repeat('b',64),gen_random_uuid(),'Old.txt','txt',100,now()-interval '1 hour',now()-interval '30 minutes',now()-interval '1 hour'
      FROM chat_room_member CROSS JOIN generate_series(1,10)n WHERE "roomId"=$1 AND "identityId"=$2`,values);
    const cleaned=await time("cleanupMockObjects",()=>cleanup(pool,memoryStore().store));
    assert.deepEqual(cleaned,{removed:10});
    console.log(JSON.stringify({ms,plans,rssDelta:peak-now,historyRows:ids.length}));
  }finally{await f.close();}
}
main().catch(error=>{console.error(error.name,error.code,error.stack?.split("\n").filter((s:string)=>s.includes("chat-attachments.ts")));process.exitCode=1;});
