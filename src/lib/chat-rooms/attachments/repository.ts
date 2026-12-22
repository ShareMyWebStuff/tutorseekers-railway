import type {Pool} from "pg";
import {getMessagingActorIdentity,type TrustedMessagingActor} from "../../messaging/actor";
import {ChatRoomError} from "../types";
import {validateRoomFields,validateRoomUuid} from "../validation";
import {withChatRoomTransaction,type ChatRoomTransaction} from "../transactions";
import {requireRoomMessageContext} from "../message-repository";
import {unblockedRoomIdentitySql} from "../../../../shared/server/room-read-access-sql";
import {canSendRoomMessage} from "../permissions";
import {delivery,metadata,quota,uploading} from "./config";
import {assertFilename,attachmentIds,sessionHash,type Attachment} from "./data";

export class FileLimit extends ChatRoomError {
  constructor(readonly seconds:number){super("CAPACITY_EXCEEDED");}
}
const unavailable=():never=>{throw new ChatRoomError("NOT_AUTHORIZED");};
async function rate(tx:ChatRoomTransaction,action:string,maximum:number){
  const {rows:[value]}=await tx.client.query<{seconds:number;requests:number}>(`
    INSERT INTO chat_attachment_rate_limit AS r ("ownerId",action,until_at,requests)
      VALUES ($1,$2,clock_timestamp()+interval '1 minute',1)
    ON CONFLICT ("ownerId",action) DO UPDATE SET
      requests=CASE WHEN r.until_at<=clock_timestamp() THEN 1 ELSE r.requests+1 END,
      until_at=CASE WHEN r.until_at<=clock_timestamp() THEN excluded.until_at ELSE r.until_at END
    RETURNING requests,greatest(1,ceil(extract(epoch FROM until_at-clock_timestamp())))::int AS seconds`,
    [tx.actor.identityId,action]);
  if(value.requests>maximum)throw new FileLimit(value.seconds);
}

export function attachmentRepository(pool:Pick<Pool,"connect">,actor:TrustedMessagingActor,roomId:string,context:string,
  secret=process.env.BETTER_AUTH_SECRET??""){
  const session=sessionHash(getMessagingActorIdentity(actor).sessionId);
  const scope=<T>(posting:boolean,operation:(tx:ChatRoomTransaction)=>Promise<T>)=>
    withChatRoomTransaction(pool,actor,{roomId:validateRoomUuid(roomId),postingMute:true},async tx=>{
      requireRoomMessageContext(actor,roomId,tx,secret,context);
      if(posting&&(!uploading()||!canSendRoomMessage(tx.context).allowed))unavailable();
      return operation(tx);
    });
  const owner=(tx:ChatRoomTransaction)=>[roomId,tx.actor.identityId,tx.context.membership!.joinedAt,session];
  const mine=`"roomId"=$1 AND "ownerId"=$2 AND admission=$3 AND "sessionHash"=$4`;
  return {
    initiate(raw:unknown){
      const data=validateRoomFields(raw,["requestId","name","type","bytes"]);
      const request=validateRoomUuid(data.requestId),file=metadata(data.name,data.type,data.bytes);
      return scope(true,async tx=>{
        const settings=quota();
        assertFilename(tx,file.name);
        // Serialize quota across rooms, tabs and sessions of one account.
        await tx.client.query("SELECT pg_advisory_xact_lock(hashtextextended('chat-files:'||$1::text,0))",[tx.actor.identityId]);
        const old=(await tx.client.query<Attachment>(`SELECT id,name,bytes,kind,
          CASE WHEN expires<=clock_timestamp() AND status IN ('reserved','uploading','queued','scanning','ready')
            THEN 'expired' ELSE status END AS status
          FROM chat_room_attachment WHERE ${mine} AND "requestId"=$5`,[...owner(tx),request])).rows[0];
        if(old){
          if(old.name!==file.name||old.bytes!==file.bytes||old.kind!==file.kind)throw new ChatRoomError("CONFLICT");
          return {id:old.id,status:old.status,name:old.name};
        }
        await rate(tx,"initiate",settings.rate);
        const result=await tx.client.query(`WITH used AS (
          SELECT created,status,received,reason,bytes,expires>clock_timestamp() AND status NOT IN ('expired','rejected','attached','withdrawn') AS pending
          FROM chat_room_attachment WHERE "ownerId"=$1 AND created>=date_trunc('day',clock_timestamp(),'UTC')-interval '2 hours')
          SELECT count(*) FILTER(WHERE pending) AS pending,
            coalesce(sum(bytes) FILTER(WHERE pending OR (received>=date_trunc('day',clock_timestamp(),'UTC')
              AND reason IS DISTINCT FROM 'service')),0) AS used,
            count(*) FILTER(WHERE status='rejected' AND created>clock_timestamp()-interval '10 minutes') AS failures
          FROM used`,[tx.actor.identityId]);
        const {pending,used,failures}=result.rows[0];
        if(Number(pending)>=6||Number(used)+file.bytes>settings.daily||Number(failures)>=10)throw new FileLimit(60);
        const inserted=await tx.client.query<{id:string;status:string}>(`INSERT INTO chat_room_attachment
          ("roomId","ownerId",admission,"sessionHash","requestId",name,kind,bytes,expires)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,clock_timestamp()+$9::int*interval '1 minute') RETURNING id,status`,
          [...owner(tx),request,file.name,file.kind,file.bytes,settings.ttl]);
        return {...inserted.rows[0],name:file.name};
      });
    },
    begin(id:string){
      return scope(true,async tx=>{
        const row=(await tx.client.query<Pick<Attachment,"status"|"bytes">>(`SELECT bytes,status FROM chat_room_attachment
          WHERE ${mine} AND id=$5 AND expires>clock_timestamp() FOR UPDATE`,[...owner(tx),validateRoomUuid(id)])).rows[0];
        if(!row)return unavailable();
        if(row.status==="reserved")await tx.client.query("UPDATE chat_room_attachment SET status='uploading' WHERE id=$1",[id]);
        return row;
      });
    },
    complete(id:string,hash:string){
      return scope(true,async tx=>{
        if(!(await tx.client.query(`UPDATE chat_room_attachment SET status='queued',checksum=$6 WHERE ${mine}
          AND id=$5 AND status='uploading' AND expires>clock_timestamp()`,[...owner(tx),id,hash])).rowCount)unavailable();
      });
    },
    cancel(id:string){
      return scope(false,async tx=>{
        await tx.client.query(`UPDATE chat_room_attachment SET status='expired' WHERE ${mine}
          AND id=$5 AND status IN ('reserved','uploading','queued','scanning','ready')`,[...owner(tx),validateRoomUuid(id)]);
      });
    },
    status(value:unknown){
      const ids=attachmentIds(value);
      return scope(true,async tx=>{
        await rate(tx,"status",90);
        return (await tx.client.query<{id:string;status:string;name:string}>(`SELECT id,status,name FROM chat_room_attachment
          WHERE ${mine} AND id=ANY($5::uuid[]) AND expires>clock_timestamp()`,[...owner(tx),ids])).rows;
      });
    },
    stagedPreview(id:string,charge=true){
      return scope(true,async tx=>{
        if(charge)await rate(tx,"preview",180);
        const result=await tx.client.query<Attachment>(`SELECT id,name,kind,artifacts FROM chat_room_attachment
          WHERE ${mine} AND id=$5 AND status='ready' AND kind IN ('jpg','png','webp') AND expires>clock_timestamp()`,
          [...owner(tx),validateRoomUuid(id)]);
        return result.rows[0]??unavailable();
      });
    },
    resolve(id:string,preview:boolean,charge=true){
      return scope(false,async tx=>{
        if(!delivery())unavailable();
        if(charge)await rate(tx,preview?"preview":"download",preview?180:30);
        const result=await tx.client.query<Attachment>(`SELECT a.id,a.name,a.kind,a.bytes,a.artifacts
          FROM chat_room_attachment a JOIN chat_room_message m ON m.id=a."messageId" AND m."roomId"=a."roomId"
          WHERE a.id=$1 AND a."roomId"=$2 AND a.status='attached' AND m."messageSequence">=$3
          AND ${unblockedRoomIdentitySql('m."senderIdentityId"','$4::uuid')}
          AND NOT EXISTS(SELECT FROM chat_room_message_moderation WHERE "messageId"=m.id AND removed)
          AND NOT EXISTS(SELECT FROM chat_room_moderation_case WHERE "messageId"=m.id AND protected)`,
          [validateRoomUuid(id),roomId,tx.context.membership!.historyStartSequence,tx.actor.identityId]);
        return result.rows[0]??unavailable();
      });
    },
  };
}
