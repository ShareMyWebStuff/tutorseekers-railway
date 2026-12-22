import {createHmac} from "node:crypto";
import {mentionMarker} from "../../../shared/chat-room-mentions";
import type {EditVersion, EditRights} from "../../../shared/chat-room-edits";
import {publishRealtimeEvent} from "../../../shared/server/realtime-event-publisher";
import {latestRevisionSql} from "../../../shared/server/room-message-visibility-sql";
import {getMessagingActorIdentity,type TrustedMessagingActor} from "../messaging/actor";
import {enforceChatContent,lockContentSender,recordChatAcceptance} from "./content-enforcement";
import {candidates,type DecodedMentions} from "./mentions";
import {canSendRoomMessage} from "./permissions";
import type {ChatRoomTransaction} from "./transactions";
import {ChatRoomError,type ChatRoomMessage} from "./types";
import {validateRoomMessageBody,validateRoomUuid} from "./validation";

export function editSettings(env=process.env) {
  const number=(raw:string|undefined,max:number)=>raw && /^[1-9]\d{0,2}$/.test(raw) && Number(raw)<=max ? Number(raw) : 0;
  const minutes=number(env.CHAT_MESSAGE_EDIT_WINDOW_MINUTES,60), maximum=number(env.CHAT_MESSAGE_EDIT_MAX_REVISIONS,20),
    rate=number(env.CHAT_MESSAGE_EDIT_LIMIT_PER_MINUTE,120);
  return env.CHAT_MESSAGE_EDITING_ENABLED==="true" && minutes && maximum && rate ? {minutes,maximum,rate} : null;
}
export class EditError extends ChatRoomError {
  constructor(readonly outcome:"EDIT_CONFLICT"|"EDIT_WINDOW_EXPIRED"|"EDIT_LIMIT_REACHED"|"EDIT_NOT_AVAILABLE"){
    super("CONFLICT");
  }
}
type Auth={actor:TrustedMessagingActor;secret:string};
type Policy={protected:boolean; frozen:boolean; caseRevision:string};
export const editPolicySql=`COALESCE(investigation.protected,false) AS protected,
  COALESCE(investigation.revision,0)::text AS "caseRevision",
  (COALESCE(investigation.status IN ('open','under_review','escalated'),false)
   OR EXISTS (SELECT FROM chat_room_message_report rep WHERE rep."messageId"=child.id AND rep.active)) AS frozen`;
const token=(tx:ChatRoomTransaction,auth:Auth,id:string,revision:number,moderation:string,policy:Policy)=>{
  const m=tx.context.membership!,r=tx.context.room!;
  return createHmac("sha256",auth.secret).update(JSON.stringify(["chat-edit-v1",getMessagingActorIdentity(auth.actor),
    r.id,r.postingMode,tx.actor.identityId,tx.actor.role,m.joinedAt,m.membershipGeneration,m.restrictionRevision,
    m.historyStartSequence,id,revision,moderation,policy.caseRevision])).digest("base64url");
};
export function editRights(tx:ChatRoomTransaction,auth:Auth,message:ChatRoomMessage,policy?:Policy):EditRights {
  if(message.removed)return {};
  const revision=message.editRevision??0, indicator=revision?{editRevision:revision}:{};
  const config=editSettings(),member=tx.context.membership!;
  if(!config || !policy || policy.protected || message.senderIdentityId!==tx.actor.identityId
     || message.createdAt<member.joinedAt || BigInt(message.messageSequence)<BigInt(member.historyStartSequence))return indicator;
  const created=Date.parse(message.createdAt),deadline=created+config.minutes*60000;
  // A send can create the row just after the transaction's policy clock
  // sample. Never advertise a lifetime longer than the original window.
  const editServerNow=new Date(Math.max(created,tx.context.now)).toISOString();
  return {...indicator,...(revision?{canViewEdits:true}:{}),
    ...(!policy.frozen && revision<config.maximum && canSendRoomMessage(tx.context).allowed && deadline>tx.context.now
      ?{editServerNow,editUntil:new Date(deadline).toISOString(),editToken:token(tx,auth,message.id,revision,message.moderationRevision??"0",policy)}:{})};
}

// Historical labels remain anonymous. Only an explicit audited case inspection
// may see which versions have reports. The original is always revision zero.
export async function versions(tx:ChatRoomTransaction,id:string,evidence=false) {
  return (await tx.client.query<EditVersion>(`SELECT v.revision,v.body,
    to_char(v.stamp AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "acceptedAt"
    ${evidence?', EXISTS (SELECT FROM chat_room_message_report rep WHERE rep."messageId"=$1 AND rep."messageRevision"=v.revision) AS reported':''}
    FROM (SELECT 0 AS revision,body,"createdAt" AS stamp FROM chat_room_message WHERE id=$1
      UNION ALL SELECT revision,body,"acceptedAt" FROM chat_room_message_revision WHERE "messageId"=$1) v
    ORDER BY revision LIMIT 21`,[id])).rows;
}
type Target=Policy & {body:string;revision:number;moderation:string;spans:DecodedMentions["spans"];expired:boolean};
async function owned(tx:ChatRoomTransaction,id:string,minutes:number){
  const m=tx.context.membership!;
  const row=(await tx.client.query<Target>(`SELECT ${editPolicySql}, COALESCE(state.revision,0)::text AS moderation,
    COALESCE(edited.revision,0) AS revision, COALESCE(edited.body,child.body) AS body,
    COALESCE(edited."mentionSpans",child."mentionSpans") AS spans,
    clock_timestamp()>=child."createdAt"+$6*interval '1 minute' AS expired
    FROM chat_room_message child ${latestRevisionSql("child")}
    LEFT JOIN chat_room_message_moderation state ON state."messageId"=child.id
    LEFT JOIN chat_room_moderation_case investigation ON investigation."messageId"=child.id
    WHERE child.id=$1 AND child."roomId"=$2 AND child."senderIdentityId"=$3 AND child."messageSequence">=$4
      AND child."createdAt">=$5 AND NOT COALESCE(state.removed,false)`,
    [id,m.roomId,tx.actor.identityId,m.historyStartSequence,m.joinedAt,minutes])).rows[0];
  if(!row || row.protected)throw new EditError("EDIT_NOT_AVAILABLE");
  return row;
}
export async function authorHistory(tx:ChatRoomTransaction,id:string){
  if(!editSettings())throw new EditError("EDIT_NOT_AVAILABLE");
  const row=await owned(tx,id,1);
  if(!row.revision)throw new EditError("EDIT_NOT_AVAILABLE");
  return versions(tx,id);
}
async function retainedMentions(tx:ChatRoomTransaction,body:string,previous:Target["spans"]){
  // Keep the whole ordered set or remove it. There are no client-supplied identities.
  const parts=body.split(mentionMarker);
  if(parts.length===1 || !previous.length)return {spans:[],plain:body};
  if(parts.length!==previous.length+1)throw new ChatRoomError("MENTION_UNAVAILABLE");
  const current=new Map((await candidates(tx)).map(c=>[c.id,c.admission]));
  let end=0;
  const spans=previous.map(({id,admission},index)=>{
    if(current.get(id)!==admission)throw new ChatRoomError("MENTION_UNAVAILABLE");
    const at=end+[...parts[index]].length;
    end=at+mentionMarker.length;
    return {id,admission,at};
  });
  return {spans,plain:parts.join("")};
}
export type EditCommand={roomId:string;messageId:string;context:string;body:string;clientEditId:string;revision:string};
export async function acceptEdit(tx:ChatRoomTransaction,auth:Auth,input:EditCommand) {
  const config=editSettings(),id=validateRoomUuid(input.messageId),key=validateRoomUuid(input.clientEditId);
  if(!config || !canSendRoomMessage(tx.context).allowed)throw new EditError("EDIT_NOT_AVAILABLE");
  if(typeof input.revision!=="string" || !/^[\w-]{43}$/.test(input.revision))throw new ChatRoomError("INVALID_INPUT");
  const body=validateRoomMessageBody(input.body);
  const now=await lockContentSender(tx,true);
  if(now!==undefined&&!canSendRoomMessage({...tx.context,now}).allowed)throw new EditError("EDIT_NOT_AVAILABLE");
  const row=await owned(tx,id,config.minutes);
  if(row.frozen)throw new EditError("EDIT_NOT_AVAILABLE");
  const prior=(await tx.client.query<{messageId:string;body:string}>(`SELECT "messageId",body FROM chat_room_message_revision
    WHERE "actorIdentityId"=$1 AND "clientEditId"=$2`,[tx.actor.identityId,key])).rows[0];
  if(prior){
    if(prior.messageId!==id || prior.body!==body)throw new ChatRoomError("IDEMPOTENCY_CONFLICT");
    return {changed:false,idempotent:true};
  }
  if(row.expired)throw new EditError("EDIT_WINDOW_EXPIRED");
  if(row.revision>=config.maximum)throw new EditError("EDIT_LIMIT_REACHED");
  if(token(tx,auth,id,row.revision,row.moderation,row)!==input.revision)throw new EditError("EDIT_CONFLICT");
  if(body===row.body)return {changed:false,idempotent:false};
  const {spans,plain}=await retainedMentions(tx,body,row.spans);
  const acceptance=await enforceChatContent(tx,input.roomId,body,plain);
  const revision=row.revision+1;
  const result=await tx.client.query(`INSERT INTO chat_room_message_revision
    ("messageId","roomId","actorIdentityId","clientEditId",revision,body,"mentionSpans")
    SELECT id,"roomId","senderIdentityId",$2,$3,$4,$5::jsonb FROM chat_room_message WHERE id=$1
      AND clock_timestamp()<"createdAt"+$6*interval '1 minute'
    RETURNING "acceptedAt"<(SELECT "createdAt" FROM chat_room_message WHERE id=$1)+$6*interval '1 minute' AS timely`,
    [id,key,revision,body,JSON.stringify(spans),config.minutes]);
  if(!result.rows[0]?.timely)throw new EditError("EDIT_WINDOW_EXPIRED");
  await recordChatAcceptance(tx,input.roomId,id,acceptance,revision);
  await publishRealtimeEvent(tx.client,{type:"chat.room.message_edited",roomId:input.roomId,messageId:id});
  // The acknowledgement never carries content. Reconcile through the existing
  // authorised window so an old response cannot republish old or removed text.
  return {changed:true,idempotent:false};
}
