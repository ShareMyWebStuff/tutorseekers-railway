import {publishRealtimeEvent} from "../../../shared/server/realtime-event-publisher";
import {roomMessageNotRemovedSql} from "../../../shared/server/room-message-visibility-sql";
import {canManageRoom,canSendRoomMessage,canManageEvidencePin,canManagePlatformPins} from "./permissions";
import {unblockedIdentityPredicate,type ChatRoomTransaction} from "./transactions";
import {ChatRoomError,type RoomPolicyContext} from "./types";

export function pinLimit(){
  const raw=process.env.CHAT_ROOM_MAX_PINNED_MESSAGES ?? "5";
  return process.env.CHAT_ROOM_PINS_ENABLED==="true" && /^(?:[1-9]|1[0-9]|20)$/.test(raw)?Number(raw):0;
}
export class PinCapacityError extends ChatRoomError {
  constructor(readonly maximum:number){super("CONFLICT");}
}

export function canManagePins(context:RoomPolicyContext){
  return canManageRoom(context).allowed && canSendRoomMessage(context).allowed;
}

export const orderedPinsSql=`SELECT "messageId" FROM chat_room_message_pin WHERE "roomId"=$1 AND active
  ORDER BY "createdAt" DESC,"messageId" DESC LIMIT 20`;

// A room lock (shared for snapshots, exclusive for commands) precedes every
// read. The next revision stays opaque and only fences the affected message.
export async function nextPinRevision(tx:ChatRoomTransaction){
  return (await tx.client.query<{next:string}>(`SELECT (coalesce(max(revision),0)+1)::text AS next
    FROM chat_room_message_pin WHERE "roomId"=$1`,[tx.context.room!.id])).rows[0].next;
}
export async function pinTarget(tx:ChatRoomTransaction,messageId:string,history:string){
  const result=await tx.client.query<{active:boolean;revision:string}>(`SELECT coalesce(p.active,false) AS active,coalesce(p.revision,0)::text AS revision
    FROM chat_room_message m LEFT JOIN chat_room_message_pin p ON p."roomId"=m."roomId" AND p."messageId"=m.id
    WHERE m.id=$1 AND m."roomId"=$2 AND m."messageSequence">=$3::bigint
    AND NOT EXISTS (SELECT 1 FROM chat_room_moderation_case c WHERE c."messageId"=m.id AND c.protected)
    AND ${roomMessageNotRemovedSql("m")} AND ${unblockedIdentityPredicate('m."senderIdentityId"','$4::uuid')}`,
    [messageId,tx.context.room!.id,history,tx.actor.identityId]);
  return result.rows[0];
}

export async function changePin(tx:ChatRoomTransaction,messageId:string,pinned:boolean,position:string,source:"participant"|"evidence"|"platform"="participant"){
  const limit=pinLimit();
  const permitted=source==="platform"?canManagePlatformPins:source==="evidence"?canManageEvidencePin:canManagePins;
  if(!limit || !permitted(tx.context))
    throw new ChatRoomError("NOT_AUTHORIZED");
  const roomId=tx.context.room!.id;
  const target=await pinTarget(tx,messageId,source==="participant"?tx.context.membership!.historyStartSequence:"1");
  if(!target)throw new ChatRoomError("UNAVAILABLE","ROOM_UNAVAILABLE");
  if(target.active===pinned)return false;
  if(BigInt(target.revision)>=BigInt(position))throw new ChatRoomError("CONFLICT");
  const revision=await nextPinRevision(tx);
  if(pinned){
    const current=await tx.client.query(orderedPinsSql,[roomId]);
    if(current.rows.length>=limit)throw new PinCapacityError(limit);
    await tx.client.query(`INSERT INTO chat_room_message_pin ("roomId","messageId","pinnedByIdentityId",revision)
      VALUES ($1,$2,$3,$4) ON CONFLICT ("roomId","messageId") DO UPDATE SET active=true,
      "createdAt"=clock_timestamp(),"pinnedByIdentityId"=$3,revision=$4`,[roomId,messageId,tx.actor.identityId,revision]);
  }else{
    await tx.client.query('UPDATE chat_room_message_pin SET active=false,revision=$3 WHERE "roomId"=$1 AND "messageId"=$2',[roomId,messageId,revision]);
  }
  await tx.client.query('INSERT INTO chat_room_audit_event ("roomId","actorIdentityId","eventType","pinMessageId") VALUES ($1,$2,$3,$4)',
    [roomId,tx.actor.identityId,pinned?"message_pinned":"message_unpinned",messageId]);
  await publishRealtimeEvent(tx.client,{type:"chat.room.pins_changed",roomId,messageId});
  return true;
}
