import type {TestContext} from "node:test";
import {randomUUID} from "node:crypto";
import {chatFixture,seedChatMember,chatActorFor} from "./chat-test-helpers";
import {createChatRoomRepository} from "../src/lib/chat-rooms/repository";
import {createRoomMessageRepository} from "../src/lib/chat-rooms/message-repository";
import {createRoomModerationRepository} from "../src/lib/chat-rooms/moderation-repository";
// The migration and plan tests measure 037 on a historical database. Bring
// that fixture up to the current reader schema before exercising today's DAL.
export async function upgradeReplyFixture(f:Pick<Awaited<ReturnType<typeof chatFixture>>,"applyMigration">){
  for(const migration of ["039_chat_room_message_pins.sql",
    "040_chat_room_platform_pin_review.sql",
    "041_chat_room_protected_pin_retirement.sql",
    "042_chat_room_message_reactions.sql",
    "043_chat_room_reaction_eligibility.sql",
    "044_chat_room_message_bookmarks.sql",
    "045_chat_room_message_edits.sql"])await f.applyMigration(migration);
}
export const replySecret="fictional-reply-fixture-secret-at-least-thirty-two-characters";
export function replyEnvironment(t:Pick<TestContext,"after">,settings:Record<string,string>={}){
 const values={CHAT_MESSAGE_REPLIES_ENABLED:"true",CHAT_ROOM_MODERATION_ENABLED:"true",CHAT_CONTENT_CONTROLS_ENABLED:"false",CHAT_SPAM_CONTROLS_ENABLED:"false",...settings};
 const prior=Object.fromEntries(Object.keys(values).map(k=>[k,process.env[k]]));Object.assign(process.env,values);t.after(()=>{for(const[k,v]of Object.entries(prior)){if(v===undefined)delete process.env[k];else process.env[k]=v;}});
}
export async function replyFixture(t:TestContext,throughMigration?:string){
 replyEnvironment(t);const f=await chatFixture(t,{throughMigration}),core=createChatRoomRepository(f.pool),web=createRoomMessageRepository(f.pool,{secret:replySecret}),moderation=createRoomModerationRepository(f.pool,{secret:replySecret,enabled:true});
 const owner=await seedChatMember(f.pool,{role:"tutor",tutorVerificationStatus:"verified"}),viewer=await seedChatMember(f.pool),peer=await seedChatMember(f.pool),admin=await seedChatMember(f.pool,{role:"admin",noProfile:true}),outside=await seedChatMember(f.pool);
 const o=await chatActorFor(owner),v=await chatActorFor(viewer),p=await chatActorFor(peer),a=await chatActorFor(admin),x=await chatActorFor(outside);
 let next=0;const make=async()=>{const room=await core.createTutorRoom(o,{name:`Fictional reply room ${++next}`,status:"active",visibility:"public"});for(const actor of[v,p])await core.joinRoom(actor,{roomId:room.id});return room;};
 const send=async(actor:typeof v,roomId:string,body:string,replyToMessageId?:string,key=randomUUID())=>web.send(actor,{roomId,context:(await web.openShell(actor,{roomId})).context,body,clientMessageId:key,...(replyToMessageId?{replyToMessageId}:{})});
 const remove=async(roomId:string,id:string,restore=false)=>{if(!restore)await moderation.report(v,{roomId,context:(await web.openShell(v,{roomId})).context,messageId:id,report:{category:"harassment",information:"Fictional reply regression evidence",clientReportId:randomUUID()}});const caseId=(await f.pool.query('SELECT id FROM chat_room_moderation_case WHERE "messageId"=$1',[id])).rows[0].id,current=await moderation.getCase(a,{caseId});await moderation.act(a,{caseId,input:{action:restore?"restore":"remove",revision:current.case.revision,clientActionId:randomUUID(),reason:"Fictional quoted-message visibility decision."}});};
 return{...f,core,web,moderation,owner,viewer,peer,admin,outside,o,v,p,a,x,make,send,remove};
}
