import {cards,attachmentIds} from "./attachments/data";
import {limits,uploading} from "./attachments/config";
import {acceptEdit,authorHistory,editPolicySql,editRights,editSettings,type EditCommand} from "./edits";
import {latestRevisionSql} from "../../../shared/server/room-message-visibility-sql";
import {bookmarkSettings,bookmarkBatch,changeBookmark,savedPage,removeSaved,requireSavedScope} from "./bookmarks";
import type {BookmarkCommand} from "../../../shared/chat-bookmarks";
import {isReactionCode,reactionBatchSize,type ReactionCommand} from "../../../shared/chat-room-reactions";
import {reactionBatch,changeReaction,reactionLimit,reactionRate} from "./reactions";
import {canManagePins,changePin,nextPinRevision,orderedPinsSql,pinLimit} from "./pins";
import type {PinCommand,PinList} from "../../../shared/chat-room-pins";
import { mentionCodec, mentionSettings, mentionViews, type DecodedMentions } from "./mentions";
import { createHmac } from "node:crypto";
import type { Pool } from "pg";
import { safeRoomMessageColumns,roomMessageNotRemovedSql } from "../../../shared/server/room-message-visibility-sql";
import { roomRepliesEnabled } from "./reply-policy";
import { roomReplyPreview,type RoomReplyQuote } from "../../../shared/chat-room-replies";
import { getMessagingActorIdentity, type TrustedMessagingActor } from "../messaging/actor";
import { createRoomMemberActionCodec } from "./member-action-token";
import { roomMessageLimits } from "./message-config";
import { createRoomMessageTokenCodec, type RoomMessageFence } from "./message-token";
import type { RoomChatBootstrap, RoomChatMessage, RoomChatRoom, RoomChatShell, RoomMessagePage, RoomMessageRateAction, RoomMessageReadInput, RoomMessageReconcileInput, RoomMessageReconciliation, RoomMessageSendResult, RoomMessageVisibility } from "./message-types";
import { canLeaveRoom, canManageRoom, canModerateRoom, canReadRoomMessages, canSendRoomMessage } from "./permissions";
import { listRoomMessagesInTransaction, persistRoomMessageInTransaction } from "./repository";
import { unblockedIdentityPredicate, withChatRoomTransaction, type ChatRoomTransaction } from "./transactions";
import { ChatRoomError, type ChatRoomMessage } from "./types";
import { validateRoomEnum, validateRoomFields, validateRoomMessageBody, validateRoomUuid } from "./validation";

const denied = (): never => { throw new ChatRoomError("UNAVAILABLE", "ROOM_UNAVAILABLE"); };
const conflict = (): never => { throw new ChatRoomError("CONFLICT"); };
export const roomMessageFence = (tx: ChatRoomTransaction): RoomMessageFence => {
  const member = tx.context.membership ?? denied();
  return { generation: member.membershipGeneration, history: member.historyStartSequence, revision: member.restrictionRevision, admission: member.joinedAt };
};
const fence = roomMessageFence;
// Role changes advance the canonical mutation generation, but preserve the
// database-managed joinedAt of a continuous admission. Leave/rejoin always
// replaces joinedAt, even when no message advanced the history boundary.
// Legacy contexts without admission retain the original exact-generation fence.
export const sameRoomMessageFence = (first: RoomMessageFence, second: RoomMessageFence) => first.history === second.history && first.revision === second.revision
  && (first.admission !== undefined ? first.admission === second.admission && BigInt(first.generation) <= BigInt(second.generation) : first.generation === second.generation);
const sameFence = sameRoomMessageFence;
function readable(tx: ChatRoomTransaction) {
  if (!canReadRoomMessages(tx.context).allowed) denied();
}
function pageLimit(value: unknown = roomMessageLimits.initialPage): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > roomMessageLimits.maximumPage) throw new ChatRoomError("INVALID_INPUT");
  return value;
}

/** One bounded child-ID batch; originals use their existing primary key. */
export const roomReplyProjectionSql = `SELECT child.id,COALESCE(latest."mentionSpans",child."mentionSpans") AS spans, ${editPolicySql},
    COALESCE(NULLIF(left(btrim(author.name),100),''),'Former member') AS "displayName",child."replyToMessageId" IS NOT NULL AS "isReply",
    parent.id AS "parentId",COALESCE(NULLIF(left(btrim(parent_author.name),100),''),'Former member') AS "parentName",
    left(btrim(regexp_replace(parent.body,U&'[\\0009-\\000D\\0020\\00A0\\1680\\2000-\\200A\\2028\\2029\\202F\\205F\\3000\\FEFF]+',' ','g')),160) AS preview,COALESCE(parent_state.revision,0)::text AS "parentRevision"
    FROM unnest($1::uuid[]) requested(id)
    JOIN LATERAL (SELECT candidate.id,candidate."mentionSpans",candidate."senderIdentityId",candidate."replyToMessageId",candidate."roomId"
      FROM chat_room_message candidate WHERE candidate.id=requested.id AND candidate."roomId"=$2::uuid LIMIT 1) child ON true
    ${latestRevisionSql("child","latest")}
    LEFT JOIN chat_room_moderation_case investigation ON investigation."messageId"=child.id
    LEFT JOIN messaging_identity author_identity ON author_identity.id=child."senderIdentityId"
    LEFT JOIN "user" author ON author.id=author_identity."userId"
    LEFT JOIN chat_room_message_moderation child_state ON child_state."messageId"=child.id
    LEFT JOIN LATERAL (SELECT original.id,COALESCE(edited.body,original.body) AS body,original."senderIdentityId" FROM chat_room_message original ${latestRevisionSql("original")}
      WHERE original.id=child."replyToMessageId" AND original."roomId"=child."roomId"
      AND original."messageSequence">=$3::bigint AND NOT COALESCE(child_state.removed,false)
      AND ${roomMessageNotRemovedSql("original")} AND ${unblockedIdentityPredicate('original."senderIdentityId"','$4::uuid')} LIMIT 1) parent ON true
    LEFT JOIN chat_room_message_moderation parent_state ON parent_state."messageId"=parent.id
    LEFT JOIN messaging_identity parent_identity ON parent_identity.id=parent."senderIdentityId"
    LEFT JOIN "user" parent_author ON parent_author.id=parent_identity."userId"
    `;

export async function projectMessages(tx: ChatRoomTransaction, messages: readonly ChatRoomMessage[],auth:{actor:TrustedMessagingActor;secret:string}): Promise<readonly RoomChatMessage[]> {
  if (!messages.length) return [];
  const projections = (await tx.client.query<{protected:boolean;frozen:boolean;caseRevision:string;id:string;spans:DecodedMentions["spans"];displayName:string;isReply:boolean;parentId:string|null;parentName:string;preview:string;parentRevision:string}>(roomReplyProjectionSql,[messages.map(m=>m.id),tx.context.room!.id,tx.context.membership!.historyStartSequence,tx.actor.identityId])).rows;
  const mentions=await mentionViews(tx,projections,messages);
  const byId=new Map(projections.map(p=>[p.id,p]));
  const files=await cards(tx,[...new Set([...messages.filter(m=>!m.removed).map(m=>m.id),...projections.flatMap(p=>p.parentId?[p.parentId]:[])])]);
  return messages.map(message => ({ ...(files.has(message.id)&&!message.removed?{attachments:files.get(message.id)}:{}), ...editRights(tx,auth,message,byId.get(message.id)), id: message.id, body: message.body, createdAt: message.createdAt,
    ...(mentions.has(message.id)?{mentions:mentions.get(message.id)}:{}),
    displayName: message.removed ? "Participant" : byId.get(message.id)?.displayName ?? "Former member",
    isOwnMessage: message.senderIdentityId === tx.actor.identityId, removed: message.removed === true, moderationRevision: message.moderationRevision ?? "0",
    ...(!message.removed&&byId.get(message.id)?.isReply?{replyTo:byId.get(message.id)!.parentId?{status:"available" as const,id:byId.get(message.id)!.parentId!,displayName:byId.get(message.id)!.parentName,preview:roomReplyPreview((files.has(byId.get(message.id)!.parentId!)?"[Attachment] ":"")+byId.get(message.id)!.preview)||"Message unavailable",moderationRevision:byId.get(message.id)!.parentRevision}:{status:"unavailable" as const}}:{}) }));
}

export const retainedMessagesSql=`SELECT ${safeRoomMessageColumns()} FROM chat_room_message message ${latestRevisionSql()}
    LEFT JOIN chat_room_message_moderation moderation ON moderation."messageId"=message.id
    WHERE message."roomId"=$1 AND message.id=ANY($2::uuid[]) AND message."messageSequence">=$3::bigint
      AND ${unblockedIdentityPredicate('message."senderIdentityId"', '$4::uuid')}`;

/** A retained ID can stay readable while its original body is removed. Always
 * replace its projection, including targets outside the newly fetched page. */
async function retainedMessages(auth:{actor:TrustedMessagingActor;secret:string},tx: ChatRoomTransaction, roomId: string, history: string, ids: readonly string[]): Promise<readonly RoomChatMessage[]> {
  if (!ids.length) return [];
  const rows = (await tx.client.query<ChatRoomMessage>(retainedMessagesSql, [roomId, ids, history, tx.actor.identityId])).rows;
  return projectMessages(tx, rows,auth);
}
function selectedReply(id:string|undefined,rows:readonly RoomChatMessage[]):{replyTarget?:RoomReplyQuote}{
  if(id===undefined)return{};const target=rows.find(m=>m.id===id&&!m.removed);
  return{replyTarget:target?{status:"available",id:target.id,displayName:target.displayName,preview:roomReplyPreview((target.attachments?.length?"[Attachment] ":"")+target.body)||"Message unavailable",moderationRevision:target.moderationRevision??"0"}:{status:"unavailable"}};
}

async function roomProjection(tx: ChatRoomTransaction): Promise<RoomChatRoom> {
  const room = tx.context.room ?? denied(), canSend = canSendRoomMessage(tx.context).allowed;
  const mentions=mentionSettings();
  const activeMembers = (await tx.client.query<{ count: number }>('SELECT count(*)::int AS count FROM chat_room_member WHERE "roomId"=$1 AND "membershipStatus"=\'active\'', [room.id])).rows[0].count;
  return { id: room.id, name: room.name, description: room.description, subject: room.subject, educationLevel: room.educationLevel,
    rules: room.rules, visibility: room.visibility, audience: room.audience, status: room.status as RoomChatRoom["status"], postingMode: room.postingMode,
    ...(canSend&&uploading()?{attachmentLimits:limits()}:{}),
    ...(bookmarkSettings()?{bookmarksEnabled:true}:{}),
    ...(reactionLimit()?{reactionLimit:reactionLimit()}:{}),
    ...(pinLimit()?{pinsEnabled:true}:{}),
    expiresAt: room.expiresAt, activeMembers, maxMembers: room.maxMembers, canSend,
    ...(tx.context.postingMute ? { postingMute: tx.context.postingMute } : {}),
    readOnlyMessage: canSend ? null : room.status === "locked" ? "This room is locked. You can still read available messages."
      : room.status === "archived" ? "This room is archived. You can still read permitted history."
        : tx.context.postingMute?.muted ? "You have been muted in this room. You can still read messages."
        : room.postingMode === "owner_only" ? "Only the room tutor can post messages." : "Only the room tutor and moderators can post messages.",
    canLeave: canLeaveRoom(tx.context).allowed, canManage: canManageRoom(tx.context).allowed,
    canManageMembers: canModerateRoom(tx.context).allowed,
    canModerateMessages: process.env.CHAT_ROOM_MODERATION_ENABLED === "true" && canModerateRoom(tx.context).allowed,...(mentions.enabled?{mentionsEnabled:true,...(canSend?{mentionRecipientLimit:mentions.recipientLimit}:{})}:{}),...(roomRepliesEnabled()?{repliesEnabled:true}:{}) };
}

export async function roomMessageVisibilityKey(actor: TrustedMessagingActor, roomId: string, tx: ChatRoomTransaction, secret: string, includeModeration = false): Promise<string> {
  const { digest } = (await tx.client.query<{ digest: string }>(`SELECT md5(COALESCE(string_agg("blockerIdentityId"::text||':'||"blockedIdentityId"::text,','
    ORDER BY "blockerIdentityId","blockedIdentityId"),'')) AS digest FROM user_block WHERE "blockerIdentityId"=$1 OR "blockedIdentityId"=$1`, [tx.actor.identityId])).rows[0];
  const current = fence(tx);
  const values: unknown[] = ["room-message-visibility-v1", getMessagingActorIdentity(actor), roomId,
    { admission: current.admission, history: current.history, revision: current.revision }, digest];
  if (includeModeration) {
    // Only the requesting viewer's visible peer targets affect this opaque
    // snapshot stamp. A room-global counter would reveal hidden activity.
    const content = (await tx.client.query<{ change: string }>(`SELECT COALESCE((SELECT moderation."changeSequence" FROM chat_room_message_moderation moderation
      JOIN chat_room_message message ON message.id=moderation."messageId" WHERE moderation."roomId"=$1
        AND message."messageSequence">=$2::bigint AND message."senderIdentityId"<>$3::uuid
        AND ${unblockedIdentityPredicate('message."senderIdentityId"', '$3::uuid')}
      ORDER BY moderation."changeSequence" DESC LIMIT 1),0)::text AS change`, [roomId, current.history, tx.actor.identityId])).rows[0].change;
    values.push("visible-moderation-v1", content);
  }
  return createHmac("sha256", secret).update(JSON.stringify(values)).digest("base64url");
}

/** Shared by ordinary history and search; neither a token nor an elevated role
 * replaces the transaction's current canonical member-facing reading policy. */
export function requireRoomMessageContext(actor: TrustedMessagingActor, roomId: string, tx: ChatRoomTransaction, secret: string, token: unknown) {
  readable(tx);
  const decoded = createRoomMessageTokenCodec(secret).decode(actor, roomId, "context", token);
  if (!sameFence(decoded, fence(tx))) conflict();
  return decoded;
}

export function createRoomMessageRepository(pool: Pick<Pool, "connect">, options: Readonly<{ secret?: string; readLimit?: number; sendLimit?: number }> = {}) {
  validateRoomFields(options, ["secret", "readLimit", "sendLimit"]);
  const readLimit = options.readLimit ?? roomMessageLimits.readDefault, sendLimit = options.sendLimit ?? roomMessageLimits.sendDefault;
  if (!Number.isSafeInteger(readLimit) || readLimit < 1 || readLimit > roomMessageLimits.readMaximum
    || !Number.isSafeInteger(sendLimit) || sendLimit < 1 || sendLimit > roomMessageLimits.sendMaximum) throw new ChatRoomError("INVALID_INPUT");
  const secret = () => options.secret ?? process.env.BETTER_AUTH_SECRET ?? "";
  const codec = () => createRoomMessageTokenCodec(secret());
  const context = (actor: TrustedMessagingActor, roomId: string, tx: ChatRoomTransaction, original: unknown) => {
    return requireRoomMessageContext(actor, roomId, tx, secret(), original);
  };
  const visibilityKey = async (actor: TrustedMessagingActor, roomId: string, tx: ChatRoomTransaction): Promise<string> => {
    // Existing readAccessGeneration belongs to private conversation participants
    // and misses room-only peers. Hash the caller's indexed block edges in SQL;
    // neither identifiers nor block counts leave the server.
    return roomMessageVisibilityKey(actor, roomId, tx, secret());
  };
  const page = async (actor: TrustedMessagingActor, roomId: string, tx: ChatRoomTransaction, input: Readonly<{ before?: string; after?: string; limit?: number }>, currentVisibilityKey?: string): Promise<RoomMessagePage> => {
    readable(tx);
    const hasBefore = input.before !== undefined, hasAfter = input.after !== undefined;
    const current = fence(tx), direction = hasBefore ? "older" : hasAfter ? "newer" : "initial";
    const cursor = hasBefore ? codec().decode(actor, roomId, "before", input.before) : hasAfter ? codec().decode(actor, roomId, "after", input.after) : null;
    if (cursor && !sameFence(cursor, current)) conflict();
    const upper = String(BigInt(tx.context.room!.nextMessageSequence) - BigInt(1));
    if (cursor && (BigInt(cursor.position!) < BigInt(current.history) - BigInt(1) || BigInt(cursor.position!) > BigInt(upper))) conflict();
    const result = await listRoomMessagesInTransaction(tx, { roomId, generation: current.generation, limit: pageLimit(input.limit), before: hasBefore ? cursor!.position! : null, after: hasAfter ? cursor!.position! : null });
    const first = result.items[0], last = result.items.at(-1);
    const encode = (kind: "before" | "after", position: string) => codec().encode(actor, roomId, kind, { ...current, position });
    return { direction, items: await projectMessages(tx, result.items,{actor,secret:secret()}),
      olderCursor: direction !== "newer" && result.nextCursor && first ? encode("before", first.messageSequence) : null,
      newerCursor: direction === "older" ? null : encode("after", direction === "newer" && result.nextCursor && last ? last.messageSequence : upper),
      hasMoreNewer: direction === "newer" && result.nextCursor !== null,
      rangeBeforeCursor: first ? encode("before", first.messageSequence) : null, rangeAfterCursor: last ? encode("after", last.messageSequence) : null,
      visibilityKey: currentVisibilityKey ?? await visibilityKey(actor, roomId, tx), room: await roomProjection(tx) };
  };
  const shell = (actor: TrustedMessagingActor, roomId: string, tx: ChatRoomTransaction): RoomChatShell => {
    readable(tx); const member = tx.context.membership!;
    return { context: codec().encode(actor, roomId, "context", fence(tx)),
      departure: canLeaveRoom(tx.context).allowed ? { leaveToken: createRoomMemberActionCodec(secret()).encode(actor, roomId, "leave", { status: "active", generation: member.membershipGeneration, version: member.version }), moderator: member.membershipRole === "moderator" } : null };
  };
  return Object.freeze({
    edit(actor:TrustedMessagingActor,input:EditCommand){
      validateRoomFields(input,["roomId","messageId","context","body","revision","clientEditId"]);
      const roomId=validateRoomUuid(input.roomId);
      return withChatRoomTransaction(pool,actor,{roomId,write:true,postingMute:true},async tx=>{
        context(actor,roomId,tx,input.context);
        return acceptEdit(tx,{actor,secret:secret()},{...input,roomId});
      });
    },
    history(actor:TrustedMessagingActor,input:Pick<EditCommand,"roomId"|"messageId"|"context">){
      validateRoomFields(input,["roomId","messageId","context"]);
      const roomId=validateRoomUuid(input.roomId);
      return withChatRoomTransaction(pool,actor,{roomId},async tx=>{
        context(actor,roomId,tx,input.context);
        return authorHistory(tx,validateRoomUuid(input.messageId));
      });
    },
    bookmarks(actor:TrustedMessagingActor,input:{roomId:string;context:string;ids:readonly string[]}){
      validateRoomFields(input,["roomId","context","ids"]);
      const roomId=validateRoomUuid(input.roomId);
      if(!Array.isArray(input.ids)||!input.ids.length||input.ids.length>200)throw new ChatRoomError("INVALID_INPUT");
      const ids=input.ids.map(id=>validateRoomUuid(id));
      if(new Set(ids).size!==ids.length)throw new ChatRoomError("INVALID_INPUT");
      return withChatRoomTransaction(pool,actor,{roomId},async tx=>{
        context(actor,roomId,tx,input.context);
        return bookmarkBatch(tx,ids,{actor,secret:secret(),fence:fence(tx)});
      });
    },
    setBookmark(actor:TrustedMessagingActor,input:BookmarkCommand & {roomId:string;context:string}){
      validateRoomFields(input,["roomId","context","messageId","saved","revision"]);
      const roomId=validateRoomUuid(input.roomId),messageId=validateRoomUuid(input.messageId);
      if(typeof input.saved!=="boolean"||typeof input.revision!=="string")throw new ChatRoomError("INVALID_INPUT");
      return withChatRoomTransaction(pool,actor,{roomId},async tx=>{
        context(actor,roomId,tx,input.context);
        return changeBookmark(tx,{...input,messageId},{actor,secret:secret(),fence:fence(tx)});
      });
    },
    saved(actor:TrustedMessagingActor,scope:string,input:unknown,signal?:AbortSignal){
      return withChatRoomTransaction(pool,actor,{signal},async tx=>{
        requireSavedScope(tx,actor,scope);
        await tx.client.query("SET LOCAL statement_timeout='2s'");
        return savedPage(tx,input,{actor,secret:secret()});
      });
    },
    removeSaved(actor:TrustedMessagingActor,scope:string,input:unknown){
      return withChatRoomTransaction(pool,actor,{},async tx=>{
        requireSavedScope(tx,actor,scope);
        return removeSaved(tx,input,{actor,secret:secret()});
      });
    },
    reactions(actor:TrustedMessagingActor,input:{roomId:string;context:string;ids:readonly string[]}){
      validateRoomFields(input,["roomId","context","ids"]);
      const roomId=validateRoomUuid(input.roomId);
      if(!Array.isArray(input.ids)||!input.ids.length||input.ids.length>reactionBatchSize)throw new ChatRoomError("INVALID_INPUT");
      const ids=Array.from(new Set(input.ids.map(id=>validateRoomUuid(id))));
      return withChatRoomTransaction(pool,actor,{roomId,postingMute:true},async tx=>{
        context(actor,roomId,tx,input.context);
        return reactionBatch(tx,ids,{actor,fence:fence(tx),secret:secret()});
      });
    },
    setReaction(actor:TrustedMessagingActor,input:ReactionCommand & {roomId:string;context:string}){
      validateRoomFields(input,["roomId","context","messageId","code","selected","revision"]);
      const roomId=validateRoomUuid(input.roomId),messageId=validateRoomUuid(input.messageId);
      if(!isReactionCode(input.code)||typeof input.selected!=="boolean"||typeof input.revision!=="string")throw new ChatRoomError("INVALID_INPUT");
      return withChatRoomTransaction(pool,actor,{roomId,postingMute:true},async tx=>{
        context(actor,roomId,tx,input.context);
        return changeReaction(tx,{...input,messageId},{actor,fence:fence(tx),secret:secret()});
      });
    },
    pins(actor:TrustedMessagingActor,input:{roomId:string;context:string}):Promise<PinList>{
      validateRoomFields(input,["roomId","context"]);
      const roomId=validateRoomUuid(input.roomId);
      return withChatRoomTransaction(pool,actor,{roomId,postingMute:true},async tx=>{
        context(actor,roomId,tx,input.context);
        if(!pinLimit())denied();
        const ids=(await tx.client.query<{messageId:string}>(orderedPinsSql,[roomId])).rows.map(row=>row.messageId);
        const messages=await retainedMessages({actor,secret:secret()},tx,roomId,fence(tx).history,ids);
        const visible=new Map(messages.filter(m=>!m.removed).map(m=>[m.id,m]));
        const items=ids.flatMap(id=>{
          const m=visible.get(id);
          return m?[{id,displayName:m.displayName,preview:roomReplyPreview((m.attachments?.length?"[Attachment] ":"")+m.body)||"Message unavailable",createdAt:m.createdAt}]:[];
        });
        if(!canManagePins(tx.context))return {items};
        return {items,revision:codec().encode(actor,roomId,"pins",{...fence(tx),position:await nextPinRevision(tx)})};
      });
    },
    setPin(actor:TrustedMessagingActor,input:PinCommand & {roomId:string;context:string}){
      validateRoomFields(input,["roomId","context","messageId","pinned","revision"]);
      const roomId=validateRoomUuid(input.roomId),messageId=validateRoomUuid(input.messageId);
      if(typeof input.pinned!=="boolean")throw new ChatRoomError("INVALID_INPUT");
      return withChatRoomTransaction(pool,actor,{roomId,postingMute:true,write:true},async tx=>{
        context(actor,roomId,tx,input.context);
        if(!pinLimit() || !canManagePins(tx.context))denied();
        const token=codec().decode(actor,roomId,"pins",input.revision);
        if(!sameFence(token,fence(tx)) || token.generation!==fence(tx).generation)conflict();
        return changePin(tx,messageId,input.pinned,token.position!);
      });
    },
    suggest(actor:TrustedMessagingActor,input:{roomId:string;context:string;query:string;limit:number}){
      validateRoomFields(input,["roomId","context","query","limit"]);
      const roomId=validateRoomUuid(input.roomId);
      if(typeof input.query!=="string" || !/^[\p{L}\p{N}\p{M} .'-]{0,60}$/u.test(input.query)
        || !Number.isSafeInteger(input.limit) || input.limit<1 || input.limit>10)throw new ChatRoomError("INVALID_INPUT");
      return withChatRoomTransaction(pool,actor,{roomId,postingMute:true},async tx=>{
        context(actor,roomId,tx,input.context);
        if(!canSendRoomMessage(tx.context).allowed)denied();
        return mentionCodec(secret(),actor,roomId).suggest(tx,input.query,input.limit);
      });
    },
    openShell(actor: TrustedMessagingActor, input: Readonly<{ roomId: string }>): Promise<RoomChatShell> {
      validateRoomFields(input, ["roomId"]); const roomId = validateRoomUuid(input.roomId);
      return withChatRoomTransaction(pool, actor, { roomId, postingMute: true }, async tx => shell(actor, roomId, tx));
    },
    open(actor: TrustedMessagingActor, input: Readonly<{ roomId: string }>): Promise<RoomChatBootstrap> {
      validateRoomFields(input, ["roomId"]); const roomId = validateRoomUuid(input.roomId);
      return withChatRoomTransaction(pool, actor, { roomId, postingMute: true }, async tx => {
        readable(tx); const credentials = shell(actor, roomId, tx), initial = await page(actor, roomId, tx, {});
        return { room: initial.room, ...credentials, page: initial };
      });
    },
    read(actor: TrustedMessagingActor, input: RoomMessageReadInput): Promise<RoomMessagePage> {
      validateRoomFields(input, ["roomId", "context", "before", "after", "limit"]); const roomId = validateRoomUuid(input.roomId); pageLimit(input.limit);
      if (input.before !== undefined && input.after !== undefined) throw new ChatRoomError("INVALID_INPUT");
      return withChatRoomTransaction(pool, actor, { roomId, postingMute: true }, async tx => { context(actor, roomId, tx, input.context); return page(actor, roomId, tx, input); });
    },
    reconcile(actor: TrustedMessagingActor, input: RoomMessageReconcileInput): Promise<RoomMessageReconciliation> {
      validateRoomFields(input, ["roomId", "context", "ids", "before", "after", "limit", "visibilityKey","replyTargetId"]);
      const roomId = validateRoomUuid(input.roomId); pageLimit(input.limit);
      if (input.before !== undefined && input.after !== undefined || !Array.isArray(input.ids) || input.ids.length > roomMessageLimits.visibleIds
        || input.visibilityKey !== undefined && !/^[A-Za-z0-9_-]{43}$/.test(input.visibilityKey)) throw new ChatRoomError("INVALID_INPUT");
      const ids = input.ids.map(validateRoomUuid);
      const replyTargetId=input.replyTargetId===undefined?undefined:validateRoomUuid(input.replyTargetId);
      if (new Set(ids).size !== ids.length) throw new ChatRoomError("INVALID_INPUT");
      // Canonical actor, session, identity, room and admission locks also fence
      // block writes. Retained-ID authority and paging share that transaction;
      // a changed visibility stamp replaces the window without a second read.
      return withChatRoomTransaction(pool, actor, { roomId, postingMute: true }, async tx => {
        const original = context(actor, roomId, tx, input.context), key = await visibilityKey(actor, roomId, tx);
        const reset = input.visibilityKey !== undefined && input.visibilityKey !== key;
        if (reset && (input.before !== undefined || input.after !== undefined)) {
          // A reset may discard a valid checkpoint, never bypass its actor,
          // session, direction, room or continuous-admission authentication.
          const cursor = codec().decode(actor, roomId, input.before !== undefined ? "before" : "after", input.before ?? input.after);
          const current = fence(tx);
          if (!sameFence(cursor, current) || BigInt(cursor.position!) < BigInt(current.history) - BigInt(1)
            || BigInt(cursor.position!) >= BigInt(tx.context.room!.nextMessageSequence)) conflict();
        }
        const retained=await retainedMessages({actor,secret:secret()},tx,roomId,original.history,[...new Set([...ids,...(replyTargetId?[replyTargetId]:[])])]);
        const updatedMessages=retained.filter(m=>ids.includes(m.id));
        return { allowedIds: updatedMessages.map(row => row.id), updatedMessages, reset, page: await page(actor, roomId, tx, reset ? {} : input, key),...selectedReply(replyTargetId,retained) };
      });
    },
    send(actor: TrustedMessagingActor, input: Readonly<{ roomId: string; context: string; body: string; clientMessageId: string;attachmentIds?:unknown;mentions?:unknown;replyToMessageId?:string }>): Promise<RoomMessageSendResult> {
      validateRoomFields(input, ["roomId", "context", "body", "clientMessageId","replyToMessageId","mentions","attachmentIds"]);
      const files=attachmentIds(input.attachmentIds);
      const roomId = validateRoomUuid(input.roomId), body = files.length&&input.body===""?"":validateRoomMessageBody(input.body), key = validateRoomUuid(input.clientMessageId);
      const replyToMessageId=input.replyToMessageId===undefined?undefined:validateRoomUuid(input.replyToMessageId);
      const mentions=input.mentions===undefined?undefined:mentionCodec(secret(),actor,roomId).decode(body,input.mentions);
      return withChatRoomTransaction(pool, actor, { roomId, write: true, postingMute: true, targetUserIds:mentions?.claims.map(c=>c.userId) }, async tx => {
        const original = context(actor, roomId, tx, input.context);
        let saved: Awaited<ReturnType<typeof persistRoomMessageInTransaction>>;
        try {
          saved = await persistRoomMessageInTransaction(tx, { roomId, generation: fence(tx).generation, body, key, mentions,
            ...(files.length?{files:{ids:files,session:getMessagingActorIdentity(actor).sessionId}}:{}),...(replyToMessageId?{replyToMessageId}:{}),
            ...(original.admission === undefined ? {} : { replayGenerationFloor: original.generation }) });
        } catch (error) {
          // Canonical persistence retains its internal policy-denial contract.
          // Preserve the existing web send response while allowing safe,
          // already-committed replay to reach the canonical acknowledgement.
          if (error instanceof ChatRoomError && error.code === "UNAVAILABLE"
            && (error.reason === "POSTING_RESTRICTED" || error.reason === "ROOM_NOT_ACTIVE")) {
            throw new ChatRoomError("NOT_AUTHORIZED", "POSTING_RESTRICTED");
          }
          throw error;
        }
        return { message: (await projectMessages(tx, [saved.message],{actor,secret:secret()}))[0], idempotent: saved.idempotent };
      });
    },
    validateVisible(actor: TrustedMessagingActor, input: Readonly<{ roomId: string; context: string; ids: readonly string[];replyTargetId?:string }>): Promise<RoomMessageVisibility> {
      validateRoomFields(input, ["roomId", "context", "ids","replyTargetId"]); const roomId = validateRoomUuid(input.roomId);
      if (!Array.isArray(input.ids) || input.ids.length > roomMessageLimits.visibleIds) throw new ChatRoomError("INVALID_INPUT");
      const ids = [...new Set(input.ids.map(validateRoomUuid))];
      const replyTargetId=input.replyTargetId===undefined?undefined:validateRoomUuid(input.replyTargetId);
      return withChatRoomTransaction(pool, actor, { roomId, postingMute: true }, async tx => {
        const original = context(actor, roomId, tx, input.context);
        const retained=await retainedMessages({actor,secret:secret()},tx,roomId,original.history,[...new Set([...ids,...(replyTargetId?[replyTargetId]:[])])]);
        const updatedMessages=retained.filter(m=>ids.includes(m.id));
        return { allowedIds: updatedMessages.map(row => row.id), updatedMessages, visibilityKey: await visibilityKey(actor, roomId, tx), room: await roomProjection(tx),...selectedReply(replyTargetId,retained) };
      });
    },
    rateLimit(actor: TrustedMessagingActor, input: Readonly<{ action: RoomMessageRateAction }>): Promise<Readonly<{ allowed: boolean; retryAfter: number }>> {
      validateRoomFields(input, ["action"]); const action = validateRoomEnum(input.action, ["message-read", "message-send","mention-search","reaction-write","reaction-read","bookmark-write","bookmark-read","edit-write","edit-history"] as const);
      const maximum = action==="edit-write" ? editSettings()?.rate??1 : action==="edit-history" ? 30 : action==="bookmark-write" ? bookmarkSettings()?.rate??1 : action==="reaction-write" ? reactionRate() : action==="mention-search" ? mentionSettings().searches
        : action==="message-send" ? sendLimit : readLimit;
      return withChatRoomTransaction(pool, actor, { write: true }, async tx => (await tx.client.query<{ allowed: boolean; retryAfter: number }>(`WITH moment AS MATERIALIZED (SELECT clock_timestamp() AS now), updated AS (
        INSERT INTO chat_room_message_rate_limit ("userId",action,"windowExpiresAt","requestCount") SELECT $1,$2,now+interval '60 seconds',1 FROM moment
        ON CONFLICT ("userId",action) DO UPDATE SET "windowExpiresAt"=CASE WHEN chat_room_message_rate_limit."windowExpiresAt"<=(SELECT now FROM moment) THEN (SELECT now FROM moment)+interval '60 seconds' ELSE chat_room_message_rate_limit."windowExpiresAt" END,
          "requestCount"=CASE WHEN chat_room_message_rate_limit."windowExpiresAt"<=(SELECT now FROM moment) THEN 1 ELSE LEAST(chat_room_message_rate_limit."requestCount"+1,$3::int+1) END RETURNING "requestCount","windowExpiresAt"
      ) SELECT "requestCount"<=$3 AS allowed,GREATEST(1,ceil(extract(epoch FROM ("windowExpiresAt"-clock_timestamp()))))::int AS "retryAfter" FROM updated`, [tx.actor.userId, action, maximum])).rows[0]);
    },
  });
}
