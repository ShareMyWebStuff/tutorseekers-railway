import {delivery} from "./attachments/config";
import {latestRevisionSql} from "../../../shared/server/room-message-visibility-sql";
import {createHash} from "node:crypto";
import {savedPageSize,type BookmarkState,type BookmarkCommand,type SavedCard,type SavedPage} from "../../../shared/chat-bookmarks";
import {blockedRoomIdentitiesSql,roomReadAccessSql,unblockedRoomIdentitySql} from "../../../shared/server/room-read-access-sql";
import {publishRealtimeEvent} from "../../../shared/server/realtime-event-publisher";
import {getMessagingActorIdentity,type TrustedMessagingActor} from "../messaging/actor";
import {createRoomWorkflowTokenCodec} from "./invitation-token";
import {canAccessRoomDirectory} from "./permissions";
import {validateRoomSearch} from "./search-validation";
import {ChatRoomError} from "./types";
import {validateRoomFields,validateRoomUuid} from "./validation";
import type {ChatRoomTransaction} from "./transactions";
import type {RoomMessageFence} from "./message-token";

const invalid=():never=>{throw new ChatRoomError("INVALID_INPUT");};
const conflict=():never=>{throw new ChatRoomError("CONFLICT");};
const denied=():never=>{throw new ChatRoomError("NOT_AUTHORIZED");};
function bounded(value:string,maximum:number){
  if(!/^[1-9]\d{0,3}$/.test(value)||Number(value)>maximum)return null;
  return Number(value);
}
export function bookmarkSettings(){
  if(process.env.CHAT_MESSAGE_BOOKMARKS_ENABLED!=="true")return null;
  const limit=bounded(process.env.CHAT_MESSAGE_BOOKMARK_LIMIT??"1000",1000);
  const rate=bounded(process.env.CHAT_MESSAGE_BOOKMARK_LIMIT_PER_MINUTE??"60",300);
  return limit && rate ? {limit,rate} : null;
}
export class SavedCursorExpiredError extends ChatRoomError {
  constructor(){super("CONFLICT");}
}
export class BookmarkCapacityError extends ChatRoomError {
  constructor(readonly maximum:number){super("CONFLICT");}
}

type Owner={actor:TrustedMessagingActor;secret:string};
export function savedScope(actor:TrustedMessagingActor){
  const {userId,sessionId}=getMessagingActorIdentity(actor);
  return createHash("sha256").update(JSON.stringify(["chat-directory-v1",userId,sessionId])).digest("base64url");
}
export function requireSavedScope(tx:ChatRoomTransaction,actor:TrustedMessagingActor,scope:string){
  if(!bookmarkSettings()||!canAccessRoomDirectory(tx.actor).allowed||scope!==savedScope(actor))denied();
}

const visible=`mm.removed IS NOT TRUE
  AND NOT EXISTS(SELECT FROM chat_room_moderation_case c WHERE c."messageId"=m.id AND c.protected)
  AND ${unblockedRoomIdentitySql('m."senderIdentityId"',"$1","hidden")}`;

export const bookmarkBatchSql=`WITH hidden AS MATERIALIZED (${blockedRoomIdentitiesSql("$1::uuid")})
 SELECT m.id,coalesce(mm.revision,0)::text AS moderation,coalesce(b.revision,0)::text AS version,
   coalesce(b.active AND b."admissionAt"=$5,false) AS saved
 FROM chat_room_message m
 LEFT JOIN chat_room_message_moderation mm ON mm."messageId"=m.id
 LEFT JOIN chat_room_message_bookmark b ON b."ownerIdentityId"=$1 AND b."messageId"=m.id
 WHERE m."roomId"=$2 AND m.id=ANY($3::uuid[]) AND m."messageSequence">=$4 AND ${visible}`;

type Target={id:string;moderation:string;version:string;saved:boolean};
async function targets(tx:ChatRoomTransaction,ids:string[],fence:RoomMessageFence){
  return (await tx.client.query<Target>(bookmarkBatchSql,[tx.actor.identityId,tx.context.room!.id,ids,fence.history,fence.admission])).rows;
}
export async function bookmarkBatch(tx:ChatRoomTransaction,ids:string[],{actor,secret,fence}:Owner&{fence:RoomMessageFence}){
  if(!bookmarkSettings())denied();
  const codec=createRoomWorkflowTokenCodec(secret);
  return {items:(await targets(tx,ids,fence)).map(({id,moderation,version,saved}):BookmarkState=>({
    id,saved,revision:codec.encode(actor,tx.context.room!.id+"/"+id,"bookmark",{moderation,version,fence:JSON.stringify(fence)})
  }))};
}
async function lockOwner(tx:ChatRoomTransaction){
  // Canonical actor and shared room locks precede the single account quota lock.
  await tx.client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",["bookmarks/"+tx.actor.identityId]);
}
async function publish(tx:ChatRoomTransaction){
  await publishRealtimeEvent(tx.client,{type:"chat.bookmarks.changed",userId:tx.actor.userId??denied()});
  return true;
}
export async function changeBookmark(tx:ChatRoomTransaction,command:BookmarkCommand,{actor,secret,fence}:Owner&{fence:RoomMessageFence}){
  const {limit}=bookmarkSettings()??denied();
  const room=tx.context.room!.id,owner=tx.actor.identityId,{messageId,saved}=command;
  const token=createRoomWorkflowTokenCodec(secret).decode(actor,room+"/"+messageId,"bookmark",command.revision);
  if(token.fence!==JSON.stringify(fence))conflict();
  await lockOwner(tx);
  const current=(await targets(tx,[messageId],fence))[0]??denied();
  if(token.moderation!==current.moderation)conflict();
  if(current.saved===saved)return false;
  if(current.version!==token.version)conflict();
  if(saved){
    const result=await tx.client.query('SELECT count(*)::int AS n FROM chat_room_message_bookmark WHERE "ownerIdentityId"=$1 AND active',[owner]);
    if(result.rows[0].n>=limit)throw new BookmarkCapacityError(limit);
    await tx.client.query(`INSERT INTO chat_room_message_bookmark AS b ("ownerIdentityId","messageId","roomId","admissionAt")
      VALUES ($1,$2,$3,$4) ON CONFLICT ("ownerIdentityId","messageId") DO UPDATE SET
      active=true,"admissionAt"=excluded."admissionAt","savedAt"=clock_timestamp(),revision=b.revision+1`,[owner,messageId,room,fence.admission]);
  }else{
    await tx.client.query(`UPDATE chat_room_message_bookmark SET active=false,revision=revision+1
      WHERE "ownerIdentityId"=$1 AND "messageId"=$2 AND active`,[owner,messageId]);
  }
  return publish(tx);
}

// Apply the same set-based policy as unread aggregation. Only the owner's
// bounded active references drive original-message lookups, even for search.
const eligible=`WITH hidden AS MATERIALIZED (${blockedRoomIdentitiesSql("$1::uuid")}),
 mine AS MATERIALIZED (SELECT * FROM chat_room_message_bookmark WHERE "ownerIdentityId"=$1 AND active),
 eligible AS MATERIALIZED (
 SELECT m.id,b."savedAt",b.revision::text AS version,r.id AS "roomId",r.name AS "roomName",r."expiresAt"
 FROM mine b
 JOIN chat_room r ON r.id=b."roomId"
 JOIN chat_room_member rm ON rm."roomId"=r.id AND rm."identityId"=$1 AND rm."joinedAt"=b."admissionAt"
 JOIN messaging_identity i ON i.id=rm."identityId" JOIN "user" u ON u.id=i."userId"
 JOIN messaging_profile mp ON mp."userId"=u.id
 LEFT JOIN messaging_identity oi ON oi.id=r."ownerIdentityId"
 LEFT JOIN "user" tutor ON tutor.id=oi."userId" LEFT JOIN messaging_profile op ON op."userId"=tutor.id
 JOIN LATERAL (SELECT id,"senderIdentityId","messageSequence" FROM chat_room_message
    WHERE id=b."messageId" AND "roomId"=r.id LIMIT 1) m ON true
 LEFT JOIN chat_room_message_moderation mm ON mm."messageId"=m.id
 WHERE m."messageSequence">=rm."historyStartSequence" AND ${visible}
 AND ${roomReadAccessSql({room:"r",member:"rm",user:"u",profile:"mp",owner:"tutor",ownerProfile:"op",identity:"$1",blockedIdentities:"hidden"})}
)`;
const utc=(column:string)=>`to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const savedSql=(files:boolean)=>`${eligible},
 page AS (
   SELECT e.*,m."createdAt",m."senderIdentityId",left(${files?`CASE WHEN m.names IS NULL THEN '' ELSE '[Attachment] ' END||`:""}m.body,360) AS preview,m."replyToMessageId" IS NOT NULL AS reply
   FROM eligible e JOIN LATERAL (SELECT COALESCE(edited.body,original.body) AS body,${files?`(SELECT string_agg(a.name||' '||replace(a.name,'.',' '),' ') FROM chat_room_attachment a
       WHERE a."messageId"=original.id AND a.status='attached') AS names,`:""}original."createdAt",original."senderIdentityId",original."replyToMessageId"
     FROM chat_room_message original ${latestRevisionSql("original")} WHERE original.id=e.id LIMIT 1) m ON true
   WHERE ($2::uuid IS NULL OR e."roomId"=$2)
     AND ($3::text='' OR to_tsvector('simple',m.body${files?`||' '||coalesce(m.names,'')`:''}) @@ plainto_tsquery('simple',$3))
     AND ($4::timestamptz IS NULL OR (e."savedAt",e.id)<($4,$5::uuid))
   ORDER BY e."savedAt" DESC,e.id DESC LIMIT ${savedPageSize+1}
 )
 SELECT p.id,p."roomId",p."roomName",p.preview,p.reply,p.version,${utc('p."createdAt"')} AS "createdAt",
   ${utc('p."savedAt"')} AS "savedAt",coalesce(nullif(left(btrim(author.name),100),''),'Former member') AS "displayName",
   CASE WHEN row_number() OVER (ORDER BY p."savedAt" DESC,p.id DESC)=1 THEN filters.rooms END AS rooms,
   (SELECT min("expiresAt") FROM eligible) AS "expiresAt",${utc("statement_timestamp()")} AS cutoff
 FROM (SELECT coalesce(json_agg(f ORDER BY f.name,f.id),'[]') AS rooms FROM
   (SELECT DISTINCT "roomId" AS id,"roomName" AS name FROM eligible) f) filters
 LEFT JOIN page p ON true LEFT JOIN messaging_identity ai ON ai.id=p."senderIdentityId"
 LEFT JOIN "user" author ON author.id=ai."userId" ORDER BY p."savedAt" DESC,p.id DESC`;

export const savedPageSql=savedSql(false);
export function savedCriteria(input:unknown){
  const data=validateRoomFields(input,["query","roomId","cursor"]);
  if(typeof data.query!=="string" || (data.cursor!==undefined && typeof data.cursor!=="string"))return invalid();
  let query="";
  try{if(data.query.trim())query=validateRoomSearch({query:data.query}).query;}catch{return invalid();}
  return {query,roomId:data.roomId===undefined?null:validateRoomUuid(data.roomId),cursor:data.cursor};
}
export async function savedPage(tx:ChatRoomTransaction,input:unknown,{actor,secret}:Owner):Promise<SavedPage>{
  const {query,roomId,cursor}=savedCriteria(input);
  const binding=JSON.stringify([query,roomId]),codec=createRoomWorkflowTokenCodec(secret);
  const after=cursor===undefined?null:codec.decode(actor,binding,"saved-page",cursor);
  if(after&&Number(after.expires)<=Date.now())throw new SavedCursorExpiredError();
  const {rows}=await tx.client.query<Omit<SavedCard,"revision">&{version:string;expiresAt:Date|null;rooms:SavedPage["rooms"];cutoff:string}>(
    delivery()?savedSql(true):savedPageSql,[tx.actor.identityId,roomId,query,after?.time??null,after?.id??null]);
  const items=rows.filter(row=>row.id).slice(0,savedPageSize).map(({id,roomId,roomName,displayName,preview,createdAt,savedAt,reply,version})=>({
    id,roomId,roomName,displayName,preview,createdAt,savedAt,reply,
    revision:codec.encode(actor,id,"saved-remove",{version})
  }));
  const last=items.at(-1),expires=String(Date.now()+600000);
  // The cleanup cutoff is PostgreSQL statement_timestamp(), from the same
  // statement as the eligible rooms' earliest expiry.
  return {items,serverNow:new Date(rows[0].cutoff).toISOString(),expiresAt:rows[0].expiresAt?.toISOString()??null,rooms:rows[0].rooms,cleanup:codec.encode(actor,"saved","cleanup",{cutoff:rows[0].cutoff,expires}),
    cursor:last&&rows.length>savedPageSize?codec.encode(actor,binding,"saved-page",{time:last.savedAt,id:last.id,expires}):null};
}

// A private removal needs no access to the underlying content. Cleanup is
// deliberate and can never remove a reference saved after confirmation began.
export async function removeSaved(tx:ChatRoomTransaction,input:unknown,{actor,secret}:Owner){
  const data=validateRoomFields(input,["messageId","revision"]);
  const codec=createRoomWorkflowTokenCodec(secret);
  await lockOwner(tx);
  let result;
  if(data.messageId===undefined){
    const token=codec.decode(actor,"saved","cleanup",data.revision);
    if(Number(token.expires)<=Date.now())conflict();
    result=await tx.client.query(`${eligible} UPDATE chat_room_message_bookmark b SET active=false,revision=revision+1
      WHERE b."ownerIdentityId"=$1 AND active AND b."savedAt"<=$2 AND NOT EXISTS(SELECT FROM eligible e WHERE e.id=b."messageId")`,
      [tx.actor.identityId,token.cutoff]);
  }else{
    const id=validateRoomUuid(data.messageId),token=codec.decode(actor,id,"saved-remove",data.revision);
    result=await tx.client.query(`UPDATE chat_room_message_bookmark SET active=false,revision=revision+1
      WHERE "ownerIdentityId"=$1 AND "messageId"=$2 AND active AND revision=$3`,[tx.actor.identityId,id,token.version]);
  }
  return result.rowCount?publish(tx):false;
}
