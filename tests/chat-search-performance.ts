import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { chatFixture, chatActorFor, seedChatMember, ownChatMembership } from "./chat-test-helpers";
import { createChatRoomRepository } from "../src/lib/chat-rooms/repository";
import { createRoomMessageRepository } from "../src/lib/chat-rooms/message-repository";
import { createRoomModerationRepository } from "../src/lib/chat-rooms/moderation-repository";
import { createMessagingRepository } from "../src/lib/messaging/repository";
import { roomSearchSql, roomSearchWindowSql } from "../shared/server/room-message-search-sql";
type Plan={"Node Type":string;"Index Name"?:string;"Index Cond"?:string;"Actual Rows"?:number;"Actual Loops"?:number;"Rows Removed by Filter"?:number;"Rows Removed by Join Filter"?:number;"Shared Hit Blocks"?:number;"Shared Read Blocks"?:number;Plans?:Plan[]};
const nodes=(p:Plan):Plan[]=>[p,...(p.Plans??[]).flatMap(nodes)];
export async function qualifyRoomSearch(size=10000,progress:(phase:string)=>void=()=>undefined) {
 assert([10000,100000].includes(size));const started=performance.now(),f=await chatFixture(undefined,{statementTimeoutMs:60000});
 try{
  const secret="fictional-search-performance-secret-32-characters",core=createChatRoomRepository(f.pool),history=createRoomMessageRepository(f.pool,{secret});
  const owner=await seedChatMember(f.pool,{role:"tutor",tutorVerificationStatus:"verified"}),viewer=await seedChatMember(f.pool),peer=await seedChatMember(f.pool),admin=await seedChatMember(f.pool,{role:"admin",noProfile:true});
  const o=await chatActorFor(owner),v=await chatActorFor(viewer),p=await chatActorFor(peer),a=await chatActorFor(admin);
  const room=await core.createTutorRoom(o,{name:"Fictional busy search benchmark",status:"active",visibility:"public"});await core.joinRoom(p,{roomId:room.id});
  const seed=async(roomId:string,from:number,to:number)=>{for(let start=from;start<=to;start+=250)await f.pool.query(`INSERT INTO chat_room_message ("roomId","senderIdentityId","senderMembershipGeneration",body)
    SELECT $1,CASE WHEN n%3=0 THEN $2::uuid ELSE $3::uuid END,0,'Educational algebra homework Élodie 42 '||CASE WHEN n=124 THEN 'rarecalculus' ELSE 'commonlesson' END||' explanation '||n FROM generate_series($4::int,$5::int) n`,[roomId,peer.identityId,owner.identityId,start,Math.min(to,start+249)]);};
  progress("seed");await seed(room.id,1,100);await core.joinRoom(v,{roomId:room.id});await seed(room.id,101,size+100);
  for(let i=0;i<3;i++){const other=await core.createTutorRoom(o,{name:`Fictional additional search room ${i}`,status:"active",visibility:"public"});await core.joinRoom(p,{roomId:other.id});await seed(other.id,1,250);}
  progress("visibility");const context=(await history.openShell(v,{roomId:room.id})).context,moderation=createRoomModerationRepository(f.pool,{secret,enabled:true});
  const removed=(await f.pool.query('SELECT id FROM chat_room_message WHERE "roomId"=$1 AND "senderIdentityId"=$2 AND "messageSequence" BETWEEN 200 AND 300 ORDER BY "messageSequence" LIMIT 3',[room.id,owner.identityId])).rows;
  for(const target of removed){await moderation.report(v,{roomId:room.id,context,messageId:target.id,report:{category:"harassment",information:"Fictional performance visibility evidence",clientReportId:randomUUID()}});const id=(await f.pool.query('SELECT id FROM chat_room_moderation_case WHERE "messageId"=$1',[target.id])).rows[0].id,current=await moderation.getCase(a,{caseId:id});await moderation.act(a,{caseId:id,input:{action:"remove",revision:current.case.revision,clientActionId:randomUUID(),reason:"Fictional indexed-search qualification decision."}});}
  await createMessagingRepository(f.pool).blockUser(v,peer.userId);await f.pool.query('ANALYZE chat_room_message');await f.pool.query('ANALYZE chat_room_message_moderation');
  const member=ownChatMembership(await core.getMembership(v,{roomId:room.id})),upper=String(size+100),base=[room.id,viewer.identityId,member.historyStartSequence,upper];
  const cases=[{name:"single-common",query:"algebra"},{name:"multiple",query:"algebra homework"},{name:"frequent",query:"commonlesson"},{name:"rare",query:"rarecalculus"},{name:"no-match",query:"nonexistentfictionalword"},{name:"date-restricted",query:"algebra",from:new Date().toISOString().slice(0,10)+"T00:00:00Z"},{name:"date-no-match",query:"algebra",from:"9998-01-01T00:00:00Z"},{name:"mine-only",query:"algebra",mine:true},{name:"next-page-many-hidden",query:"algebra",before:String(size)}];
  const plans=[];
  const inspect=async(name:string,sql:string,params:unknown[])=>{
   const measured=(await f.pool.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`,params)).rows[0]["QUERY PLAN"][0],all=nodes(measured.Plan);
   const result={scenario:name,milliseconds:measured["Execution Time"] as number,rows:measured.Plan["Actual Rows"] as number,nodes:all.map(n=>({type:n["Node Type"],index:n["Index Name"],condition:n["Index Cond"]?.replace(/'[^']*'/g,"'[PARAMETER]'"),rows:n["Actual Rows"],loops:n["Actual Loops"],removed:n["Rows Removed by Filter"]??0,joinRemoved:n["Rows Removed by Join Filter"]??0,hitBlocks:n["Shared Hit Blocks"],readBlocks:n["Shared Read Blocks"]}))};
   return result;
  };
  for(const c of cases){progress(`plan-${c.name}`);const params=[...base,"before"in c?c.before:null,c.query,"from"in c?c.from:null,null,"mine"in c?c.mine:false,21];const plan=await inspect(c.name,roomSearchSql,params);assert(plan.rows<=21);for(const node of plan.nodes.filter(n=>n.type==="Limit"))assert((node.rows??0)<=101);if(c.name==="rare")assert(plan.nodes.some(n=>n.index==="chat_room_message_search_gin"&&(n.loops??0)>0));if(c.name==="no-match"||c.name==="mine-only"||c.name==="date-no-match")assert.equal(plan.rows,0);plans.push(plan);}
  const target=(await f.pool.query('SELECT id,"messageSequence"::text AS position FROM chat_room_message WHERE "roomId"=$1 AND "senderIdentityId"=$2 AND "messageSequence">$3::bigint ORDER BY "messageSequence" LIMIT 1',[room.id,owner.identityId,Math.floor(size/2)])).rows[0];
  for(const direction of ["target","older","newer"]as const)plans.push(await inspect(`context-${direction}`,roomSearchWindowSql(direction),[...base,direction==="target"?target.id:target.position,direction==="target"?1:26]));
  const sample=async()=>{const samples=[];for(let i=0;i<55;i++){const now=performance.now();await core.persistMessage(o,{roomId:room.id,expectedGeneration:"0",body:`Fictional persistence comparison ${i}`});if(i>=5)samples.push(performance.now()-now);}samples.sort((a,b)=>a-b);return{samples:samples.length,medianMs:samples[25],p95Ms:samples[47],maximumMs:samples.at(-1)};};
  progress("persistence-comparison");await f.pool.query('DROP INDEX chat_room_message_search_gin');const before=await sample();const buildStart=performance.now();await f.pool.query("CREATE INDEX chat_room_message_search_gin ON chat_room_message USING gin (to_tsvector('simple'::regconfig,body))");const indexBuildMs=performance.now()-buildStart,after=await sample();
  return{messagesInBusyRoom:size+100,additionalRooms:3,additionalMessages:750,preAdmissionMessages:100,multipleAuthors:2,blockedAuthors:1,removedMessages:removed.length,maximumSearchRows:21,maximumContextRows:51,plans,indexBuildMs,persistence:{beforeIndex:before,withIndex:after,medianChangePercent:(after.medianMs/before.medianMs-1)*100},totalMs:performance.now()-started,criteriaAndIdentifiersIncluded:false};
 }finally{await f.close();}
}
