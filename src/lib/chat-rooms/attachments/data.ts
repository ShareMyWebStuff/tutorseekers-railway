import {evaluateChatContent,normalizeChatContent,readContentPolicy} from "../content-policy";
import {createHash} from "node:crypto";
import type {ChatRoomTransaction} from "../transactions";
import {ChatRoomError} from "../types";
import {validateRoomUuid} from "../validation";
import type {AttachmentCard,Kind} from "../../../../shared/chat-attachments";
import {delivery,limits,uploading} from "./config";
export type Artifact={hash:string;bytes:number;width?:number;height?:number};
export type Artifacts={download:Artifact;thumb?:Artifact;preview?:Artifact};
export type Attachment={id:string;name:string;kind:Kind;bytes:number;status:string;checksum:string;artifacts:Artifacts};
export const sessionHash=(session:string)=>createHash("sha256").update(session).digest("hex");
export function attachmentIds(value:unknown){
  if(value===undefined)return [];
  if(!Array.isArray(value)||value.length>3)throw new ChatRoomError("INVALID_INPUT");
  const ids=value.map(v=>validateRoomUuid(v));
  if(new Set(ids).size!==ids.length)throw new ChatRoomError("INVALID_INPUT");
  return ids;
}
export function assertFilename(tx:ChatRoomTransaction,name:string){
  const policy=readContentPolicy();
  if(policy.content&&evaluateChatContent(policy,normalizeChatContent(name),tx.actor.role).action!=="ALLOW")
    throw new ChatRoomError("INVALID_INPUT");
}
export async function lockApproved(tx:ChatRoomTransaction,ids:readonly string[],session:string){
  const settings=limits();
  if(!uploading()||ids.length>settings.maxFiles)throw new ChatRoomError("INVALID_INPUT");
  const result=await tx.client.query<{bytes:number;name:string}>(`SELECT bytes,name FROM chat_room_attachment
    WHERE id=ANY($1::uuid[]) AND "roomId"=$2 AND "ownerId"=$3 AND admission=$4 AND "sessionHash"=$5
      AND status='ready' AND expires>clock_timestamp() ORDER BY id FOR UPDATE`,
    [ids,tx.context.room!.id,tx.actor.identityId,tx.context.membership!.joinedAt,sessionHash(session)]);
  for(const row of result.rows)assertFilename(tx,row.name);
  if(result.rowCount!==ids.length||result.rows.some(r=>r.bytes>settings.maxBytes)||
    result.rows.reduce((n,r)=>n+r.bytes,0)>settings.total)throw new ChatRoomError("INVALID_INPUT");
}
export async function cards(tx:ChatRoomTransaction,ids:string[],evidence=false){
  const out=new Map<string,AttachmentCard[]>();
  if(!ids.length||!delivery())return out;
  const rows=await tx.client.query<AttachmentCard&{messageId:string}>(`SELECT a.id,a.name,a.kind,a."messageId",
    (a.artifacts->'download'->>'bytes')::int AS bytes,(a.artifacts->'download'->>'width')::int AS width,
    (a.artifacts->'download'->>'height')::int AS height
    FROM chat_room_attachment a WHERE a."messageId"=ANY($1::uuid[]) AND a.status='attached'
    AND ($2 OR (NOT EXISTS(SELECT FROM chat_room_moderation_case c WHERE c."messageId"=a."messageId" AND c.protected)
      AND NOT EXISTS(SELECT FROM chat_room_message_moderation m WHERE m."messageId"=a."messageId" AND m.removed)))
    ORDER BY a."messageId",ordinal`,[ids,evidence]);
  for(const {messageId,id,name,kind,bytes,width,height} of rows.rows){
    const list=out.get(messageId)??[];
    list.push({id,name,kind,bytes,...(width&&height?{width,height}:{})});
    out.set(messageId,list);
  }
  return out;
}
