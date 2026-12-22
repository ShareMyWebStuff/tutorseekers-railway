import { reactions, type ReactionCommand, type ReactionBatch, type ReactionCode } from "../../../shared/chat-room-reactions";
import { blockedRoomIdentitiesSql, roomReadAccessSql, unblockedRoomIdentitySql } from "../../../shared/server/room-read-access-sql";
import { publishRealtimeEvent } from "../../../shared/server/realtime-event-publisher";
import type { TrustedMessagingActor } from "../messaging/actor";
import { createRoomMessageTokenCodec, type RoomMessageFence } from "./message-token";
import { canSendRoomMessage } from "./permissions";
import type { ChatRoomTransaction } from "./transactions";
import { ChatRoomError } from "./types";

export function reactionLimit() {
  const raw = process.env.CHAT_MESSAGE_MAX_REACTIONS_PER_USER ?? "3";
  return process.env.CHAT_MESSAGE_REACTIONS_ENABLED === "true" && /^[1-6]$/.test(raw) ? Number(raw) : 0;
}
export function reactionRate() {
  const raw = process.env.CHAT_MESSAGE_REACTION_LIMIT_PER_MINUTE ?? "";
  return /^[1-9]\d{0,2}$/.test(raw) && Number(raw)<=300 ? Number(raw) : 60;
}
export class ReactionCapacityError extends ChatRoomError {
  constructor(readonly maximum:number) { super("CONFLICT"); }
}

// Same predicate for batch projection and mutation. An omitted target carries
// no explanation. Moderation revision also fences a remove/restore round trip.
const targets = `WITH hidden AS MATERIALIZED (${blockedRoomIdentitiesSql("$4::uuid")}),
  targets AS MATERIALIZED (
    SELECT m.id,coalesce(mm.revision,0)::text AS moderation FROM chat_room_message m
    LEFT JOIN chat_room_message_moderation mm ON mm."messageId"=m.id
    WHERE m."roomId"=$1 AND m.id=ANY($2::uuid[]) AND m."messageSequence">=$3::bigint
      AND mm.removed IS NOT TRUE
      AND NOT EXISTS (SELECT FROM chat_room_moderation_case c WHERE c."messageId"=m.id AND c.protected)
      AND ${unblockedRoomIdentitySql('m."senderIdentityId"',"$4","hidden")}
  )`;
export const reactionBatchSql = `${targets},
  eligible AS MATERIALIZED (
    SELECT rm."identityId",rm."joinedAt" FROM chat_room_member rm
    JOIN chat_room r ON r.id=rm."roomId"
    JOIN messaging_identity i ON i.id=rm."identityId"
    JOIN "user" u ON u.id=i."userId" JOIN messaging_profile mp ON mp."userId"=u.id
    LEFT JOIN messaging_identity oi ON oi.id=r."ownerIdentityId"
    LEFT JOIN "user" owner ON owner.id=oi."userId" LEFT JOIN messaging_profile op ON op."userId"=owner.id
    WHERE rm."roomId"=$1 AND ${unblockedRoomIdentitySql('rm."identityId"',"$4","hidden")}
      AND ${roomReadAccessSql({room:"r",member:"rm",user:"u",profile:"mp",owner:"owner",ownerProfile:"op",identity:'rm."identityId"'})}
  ), counts AS (
    SELECT t.id,x."reactionCode" AS code,count(*) FILTER (WHERE x.active)::int AS total,
      bool_or(x.active AND x."reactorIdentityId"=$4) AS selected,
      max(x.revision) FILTER (WHERE x."reactorIdentityId"=$4) AS own
    FROM targets t JOIN LATERAL (
      SELECT * FROM chat_room_message_reaction WHERE "roomId"=$1 AND "messageId"=t.id
        AND (active OR "reactorIdentityId"=$4) OFFSET 0
    ) x ON true
    -- IS TRUE keeps this a hashed membership test even when statistics
    -- underestimate the number of eligible participants in a busy room.
    WHERE ((x."reactorIdentityId",x."admissionAt") IN (SELECT * FROM eligible)) IS TRUE
    GROUP BY t.id,x."reactionCode"
  )
  SELECT t.id,t.moderation,c.code,c.total,c.selected,c.own::text FROM targets t LEFT JOIN counts c USING(id)`;

type Authority = {actor:TrustedMessagingActor; fence:RoomMessageFence; secret:string};
type Count = {id:string;moderation:string;code:ReactionCode|null;total:number;selected:boolean;own:string|null};
export async function reactionBatch(tx:ChatRoomTransaction, ids:string[], {actor,fence,secret}:Authority):Promise<ReactionBatch> {
  if (!reactionLimit()) throw new ChatRoomError("NOT_AUTHORIZED");
  const room=tx.context.room!, codec=createRoomMessageTokenCodec(secret);
  const result=await tx.client.query<Count>(reactionBatchSql,[room.id,ids,fence.history,tx.actor.identityId]);
  const groups=new Map<string,Count[]>();
  for (const row of result.rows) {
    const rows=groups.get(row.id) ?? [];
    rows.push(row);
    groups.set(row.id,rows);
  }
  const canAdd=canSendRoomMessage(tx.context).allowed;
  return {items:Array.from(groups,([id,rows])=>{
    const position=rows.reduce((n,row)=>BigInt(row.own??0)>=n ? BigInt(row.own!)+BigInt(1) : n,BigInt(1)).toString();
    const revision=room.status==="active" ? codec.encode(actor,room.id+"/"+id+"/"+rows[0].moderation,"reactions",{...fence,position}) : undefined;
    return {id,revision,canAdd,reactions:reactions.flatMap(({code})=>{
      const match=rows.find(row=>row.code===code);
      return match?.total ? [{code,count:match.total,selected:match.selected}] : [];
    })};
  })};
}

export async function changeReaction(tx:ChatRoomTransaction, command:ReactionCommand, {actor,fence,secret}:Authority) {
  const {messageId,selected,code}=command, room=tx.context.room!, maximum=reactionLimit();
  if (!maximum || room.status!=="active" || (selected && !canSendRoomMessage(tx.context).allowed))
    throw new ChatRoomError("NOT_AUTHORIZED");
  const identity=tx.actor.identityId;
  // Shared room authority first. Serialize only this person's six slots on
  // this message, including when the first slot doesn't yet exist.
  await tx.client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[messageId+"/"+identity]);
  const target=(await tx.client.query<{moderation:string}>(targets+" SELECT moderation FROM targets",
    [room.id,[messageId],fence.history,identity])).rows[0];
  if (!target) throw new ChatRoomError("UNAVAILABLE","ROOM_UNAVAILABLE");
  const token=createRoomMessageTokenCodec(secret).decode(actor,room.id+"/"+messageId+"/"+target.moderation,"reactions",command.revision);
  if (token.generation!==fence.generation || token.admission!==fence.admission ||
      token.revision!==fence.revision || token.history!==fence.history) throw new ChatRoomError("CONFLICT");
  const key=[room.id,messageId,identity,fence.admission];
  const {rows}=await tx.client.query<{code:string;revision:string;active:boolean}>(`SELECT "reactionCode" AS code,revision::text,active
    FROM chat_room_message_reaction WHERE "roomId"=$1 AND "messageId"=$2 AND "reactorIdentityId"=$3 AND "admissionAt"=$4`,key);
  const prior=rows.find(row=>row.code===code);
  if (!!prior?.active===selected) return false;
  if (prior && BigInt(prior.revision)>=BigInt(token.position!)) throw new ChatRoomError("CONFLICT");
  if (selected && rows.filter(row=>row.active).length>=maximum) throw new ReactionCapacityError(maximum);
  const next=rows.reduce((n,row)=>BigInt(row.revision)>=n ? BigInt(row.revision)+BigInt(1) : n,BigInt(1));
  const result=await tx.client.query<{routeId:string}>(selected ?
    `INSERT INTO chat_room_message_reaction ("roomId","messageId","reactorIdentityId","admissionAt","reactionCode",revision)
     VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT ("roomId","messageId","reactorIdentityId","admissionAt","reactionCode")
     DO UPDATE SET active=true,revision=$6,"routeId"=gen_random_uuid() RETURNING "routeId"` :
    `UPDATE chat_room_message_reaction SET active=false,revision=$6 WHERE "roomId"=$1 AND "messageId"=$2
      AND "reactorIdentityId"=$3 AND "admissionAt"=$4 AND "reactionCode"=$5 RETURNING "routeId"`,
    [...key,code,next.toString()]);
  await publishRealtimeEvent(tx.client,{type:"chat.room.reactions_changed",roomId:room.id,messageId,routeId:result.rows[0].routeId});
  return true;
}
