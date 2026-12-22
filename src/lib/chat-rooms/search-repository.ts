import { bookmarkSettings } from "./bookmarks";
import { createHmac } from "node:crypto";
import type { Pool } from "pg";
import type { TrustedMessagingActor } from "../messaging/actor";
import { createRoomWorkflowTokenCodec } from "./invitation-token";
import { projectMessages, requireRoomMessageContext, roomMessageFence, roomMessageVisibilityKey } from "./message-repository";
import { withChatRoomTransaction, type ChatRoomTransaction } from "./transactions";
import { ChatRoomError, type ChatRoomMessage } from "./types";
import { validateRoomFields, validateRoomUuid, validateRoomSequence } from "./validation";
import { RoomSearchContextExpiredError, RoomSearchInputError, RoomSearchTargetError, type RoomSearchPage, type RoomSearchResult, type RoomSearchWindow } from "./search-types";
import { searchEndExclusive, validateRoomSearch } from "./search-validation";
import {delivery} from "./attachments/config";
import { attachmentSearchSql,roomSearchSql, roomSearchWindowSql } from "../../../shared/server/room-message-search-sql";

const conflict = (): never => { throw new ChatRoomError("CONFLICT"); };
function setting(name: string, fallback: number, min: number, max: number) {
  const raw = process.env[name] ?? String(fallback), value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value<min || value>max) throw new ChatRoomError("UNAVAILABLE");
  return value;
}
export function createRoomSearchRepository(pool: Pick<Pool,"connect">, options: { secret?: string } = {}) {
  validateRoomFields(options,["secret"]);
  const secret = () => options.secret ?? process.env.BETTER_AUTH_SECRET ?? "";
  const codec = () => createRoomWorkflowTokenCodec(secret());
  const run = <T>(actor: TrustedMessagingActor, roomId: string, context: string, signal: AbortSignal | undefined, operation: (tx: ChatRoomTransaction) => Promise<T>) =>
    withChatRoomTransaction(pool,actor,{ roomId,postingMute:true,signal },async tx => {
      signal?.throwIfAborted(); requireRoomMessageContext(actor,roomId,tx,secret(),context);
      await tx.client.query("SELECT set_config('statement_timeout',$1,true)",[String(setting("CHAT_SEARCH_STATEMENT_TIMEOUT_MS",2000,250,5000))]);
      const value = await operation(tx); signal?.throwIfAborted(); return value;
    });
  const state = async (actor: TrustedMessagingActor, roomId: string, tx: ChatRoomTransaction) => ({
    fence: JSON.stringify(roomMessageFence(tx)), visibility: await roomMessageVisibilityKey(actor,roomId,tx,secret(),true),
  });
  const decode = (actor: TrustedMessagingActor, roomId: string, action: string, value: unknown, current: { fence: string; visibility: string }) => {
    const data = codec().decode(actor,roomId,action,value);
    if (data.fence!==current.fence || data.visibility!==current.visibility || typeof data.expires!=="string" || !/^\d{13}$/.test(data.expires)) conflict();
    // A context expiry is actionable only after the target and (for saved
    // navigation) the bookmark have passed the same checks as a live cursor.
    if (action==="message-search-v1" && Number(data.expires)<=Date.now()) conflict();
    return data;
  };
  return Object.freeze({
    async rateLimit(actor: TrustedMessagingActor) {
      const maximum = setting("CHAT_SEARCH_REQUEST_LIMIT",20,1,60);
      return withChatRoomTransaction(pool,actor,{write:true},async tx => (await tx.client.query<{ allowed:boolean; retryAfter:number }>(`WITH moment AS MATERIALIZED (SELECT clock_timestamp() AS now), updated AS (
        INSERT INTO chat_room_search_rate_limit ("userId","windowExpiresAt","requestCount") SELECT $1,now+interval '60 seconds',1 FROM moment
        ON CONFLICT ("userId") DO UPDATE SET "windowExpiresAt"=CASE WHEN chat_room_search_rate_limit."windowExpiresAt"<=(SELECT now FROM moment) THEN (SELECT now FROM moment)+interval '60 seconds' ELSE chat_room_search_rate_limit."windowExpiresAt" END,
          "requestCount"=CASE WHEN chat_room_search_rate_limit."windowExpiresAt"<=(SELECT now FROM moment) THEN 1 ELSE LEAST(chat_room_search_rate_limit."requestCount"+1,$2::int+1) END RETURNING "requestCount","windowExpiresAt"
        ) SELECT "requestCount"<=$2 AS allowed,GREATEST(1,ceil(extract(epoch FROM ("windowExpiresAt"-clock_timestamp()))))::int AS "retryAfter" FROM updated`,[tx.actor.userId,maximum])).rows[0]);
    },
    async search(actor: TrustedMessagingActor, input: { roomId:string; context:string; criteria:unknown; signal?:AbortSignal }): Promise<RoomSearchPage> {
      validateRoomFields(input,["roomId","context","criteria","signal"]);
      const roomId = validateRoomUuid(input.roomId), criteria = validateRoomSearch(input.criteria);
      return run(actor,roomId,input.context,input.signal,async tx => {
        const nodes = (await tx.client.query<{ nodes:number }>("SELECT numnode(plainto_tsquery('simple'::regconfig,$1)) AS nodes",[criteria.query])).rows[0].nodes;
        if (!nodes) throw new RoomSearchInputError("NO_SEARCH_TERMS"); if (nodes>19) throw new RoomSearchInputError();
        const current = await state(actor,roomId,tx), binding = createHmac("sha256",secret()).update(JSON.stringify(["room-search-v1",criteria.query.toLowerCase(),criteria.fromDate??null,criteria.toDate??null,criteria.mineOnly,criteria.limit])).digest("base64url");
        const cursor = criteria.cursor ? decode(actor,roomId,"message-search-v1",criteria.cursor,current) : null;
        if (cursor && cursor.criteria!==binding) conflict();
        const upper = cursor ? validateRoomSequence(cursor.upper,true) : String(BigInt(tx.context.room!.nextMessageSequence)-BigInt(1));
        const before = cursor ? validateRoomSequence(cursor.position) : null;
        if (before && (BigInt(before)>BigInt(upper) || BigInt(before)<BigInt(tx.context.membership!.historyStartSequence))) conflict();
        const rows = (await tx.client.query<RoomSearchResult & { messageSequence:string }>(delivery()?attachmentSearchSql:roomSearchSql,[roomId,tx.actor.identityId,tx.context.membership!.historyStartSequence,upper,before,criteria.query,criteria.fromDate?criteria.fromDate+"T00:00:00Z":null,criteria.toDate?searchEndExclusive(criteria.toDate):null,criteria.mineOnly,criteria.limit+1])).rows;
        const more = rows.length>criteria.limit, items = rows.slice(0,criteria.limit);
        return { items:items.map(({id,preview,displayName,createdAt,isOwnMessage})=>({id,preview,displayName,createdAt,isOwnMessage})),
          cursor: more ? codec().encode(actor,roomId,"message-search-v1",{...current,criteria:binding,upper,position:items.at(-1)!.messageSequence,expires:cursor?.expires??String(Date.now()+600000)}) : null };
      });
    },
    async context(actor: TrustedMessagingActor, input: { roomId:string; context:string; messageId:string; saved?:boolean; cursor?:string; signal?:AbortSignal }): Promise<RoomSearchWindow> {
      validateRoomFields(input,["roomId","context","messageId","cursor","signal","saved"]);
      const roomId = validateRoomUuid(input.roomId), messageId = validateRoomUuid(input.messageId);
      return run(actor,roomId,input.context,input.signal,async tx => {
        const current = await state(actor,roomId,tx), cursor = input.cursor!==undefined ? decode(actor,roomId,"message-search-window-v1",input.cursor,current) : null;
        if (cursor && (Object.keys(cursor).length!==7 || cursor.target!==messageId || !["older","newer"].includes(cursor.direction??""))) conflict();
        const upper = cursor ? validateRoomSequence(cursor.upper,true) : String(BigInt(tx.context.room!.nextMessageSequence)-BigInt(1));
        const base = [roomId,tx.actor.identityId,tx.context.membership!.historyStartSequence,upper];
        const target = (await tx.client.query<ChatRoomMessage>(roomSearchWindowSql("target"),[...base,messageId,1])).rows[0];
        if (!target) throw new RoomSearchTargetError();
        if(input.saved && (!bookmarkSettings() || !(await tx.client.query(`SELECT FROM chat_room_message_bookmark b
          WHERE "ownerIdentityId"=$1 AND "roomId"=$2 AND "messageId"=$3 AND active AND "admissionAt"=$4
            AND NOT EXISTS(SELECT FROM chat_room_moderation_case WHERE "messageId"=$3 AND protected)`,
          [tx.actor.identityId,roomId,messageId,tx.context.membership!.joinedAt])).rowCount))throw new RoomSearchTargetError();
        let rows:ChatRoomMessage[], older:boolean, newer:boolean;
        if (cursor) {
          const position = validateRoomSequence(cursor.position), old = cursor.direction==="older";
          if (BigInt(position)>BigInt(upper) || BigInt(position)<BigInt(tx.context.membership!.historyStartSequence)) conflict();
          if (BigInt(upper)>=BigInt(tx.context.room!.nextMessageSequence)) conflict();
          if (Number(cursor.expires)<=Date.now()) throw new RoomSearchContextExpiredError();
          const page = (await tx.client.query<ChatRoomMessage>(roomSearchWindowSql(old?"older":"newer"),[...base,position,52])).rows;
          rows = page.slice(0,51); if(old) rows.reverse(); older = old ? page.length>51 : true; newer = old ? true : page.length>51;
        } else {
          const before = (await tx.client.query<ChatRoomMessage>(roomSearchWindowSql("older"),[...base,target.messageSequence,26])).rows;
          const after = (await tx.client.query<ChatRoomMessage>(roomSearchWindowSql("newer"),[...base,target.messageSequence,26])).rows;
          rows=[...before.slice(0,25).reverse(),target,...after.slice(0,25)];older=before.length>25;newer=after.length>25;
        }
        const token = (direction:string,position:string) => codec().encode(actor,roomId,"message-search-window-v1",{...current,target:messageId,direction,position,upper,expires:cursor?.expires??String(Date.now()+600000)});
        return {targetId:messageId,items:await projectMessages(tx,rows,{actor,secret:secret()}),olderCursor:older&&rows.length?token("older",rows[0].messageSequence):null,newerCursor:newer&&rows.length?token("newer",rows.at(-1)!.messageSequence):null};
      });
    },
  });
}
