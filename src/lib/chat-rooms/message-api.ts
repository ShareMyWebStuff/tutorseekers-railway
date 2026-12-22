import {attachmentIds} from "./attachments/data";
import {EditError,editSettings} from "./edits";
import {savedCursorExpired} from "../../../shared/chat-bookmarks";
import {bookmarkSettings,BookmarkCapacityError,SavedCursorExpiredError,savedCriteria} from "./bookmarks";
import {isReactionCode,reactionBatchSize} from "../../../shared/chat-room-reactions";
import {ReactionCapacityError} from "./reactions";
import {PinCapacityError} from "./pins";
import { MentionBudgetError } from "./mentions";
import { validMentions } from "../../../shared/chat-room-mentions";
import type { TrustedMessagingActor } from "../messaging/actor";
import { ContentPolicyError } from "./content-policy";
import { MessagingError } from "../messaging/types";
import type { createRoomMessageRepository } from "./message-repository";
import { roomMessageLimits } from "./message-config";
import type { RoomChatMessage, RoomChatRoom, RoomMessagePage, RoomMessageSendResult,RoomMessageVisibility } from "./message-types";
import { assertManagementRequestOrigin, ManagementRequestError, managementResponseHeaders, managementSearchParameters, readManagementJson } from "./management-http";
import { ChatRoomError } from "./types";
import { validateRoomFields, validateRoomMessageBody, validateRoomUuid } from "./validation";
import { isRoomReplyQuote } from "../../../shared/chat-room-replies";

export type RoomMessageApiService = Readonly<{
  actor: TrustedMessagingActor;
  searchBudget?():Promise<{allowed:boolean;retryAfter:number}>;
  repository: Pick<ReturnType<typeof createRoomMessageRepository>, "read" | "send" | "validateVisible" | "reconcile" | "rateLimit"> & Partial<Pick<ReturnType<typeof createRoomMessageRepository>,"edit"|"history"|"bookmarks"|"setBookmark"|"saved"|"removeSaved"|"reactions"|"setReaction"|"suggest"|"pins"|"setPin">>;
}>;
type Dependencies = Readonly<{ getService(headers: Headers): Promise<RoomMessageApiService>; trustedOrigins(): readonly string[] }>;
const messages = {
  MENTION_UNAVAILABLE:"One or more selected mentions are unavailable. Remove or reselect them before sending.",
  REPLY_TARGET_UNAVAILABLE:"This message is no longer available to reply to.",
  REPLIES_DISABLED:"Replies are currently unavailable. Cancel the reply to send an ordinary message.",
  SPAM_BURST: "You're sending messages too quickly. Please wait before sending another message.",
  SPAM_DUPLICATE: "You've already sent this message several times. Please wait before sending it again.",
  CONTENT_LINKS: "Please reduce the number of links in your message.",
  CONTENT_CONTACT: "For everyone's safety, please keep contact details out of the chat.",
  CONTENT_PHRASE: "Your message could not be sent. Please review the wording and try again.",
  AUTHENTICATION_REQUIRED: "Please sign in again to open this conversation.",
  FORBIDDEN: "This conversation is unavailable for your account.",
  NOT_AVAILABLE: "This room conversation is unavailable or you no longer have access.",
  POSTING_FORBIDDEN: "Posting permissions have changed. Check current room access before sending again.",
  CONFLICT: "Your room membership has changed. Reopen the conversation to check current access.",
  IDEMPOTENCY_CONFLICT: "This message identifier was already used for a different submission. Your text has been retained.",
  INVALID_INPUT: "Check the message or page request and try again.",
  RATE_LIMITED: "Please wait before trying again.",
  PAYLOAD_TOO_LARGE: "This message request is too large.",
  UNAVAILABLE: "The conversation is temporarily unavailable. Please try again.",
} as const;
type ErrorCode = keyof typeof messages;
class MessageHttpError extends Error {
  constructor(readonly status: number, readonly code: ErrorCode, readonly retryAfter?: number) { super(messages[code]); }
}
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: managementResponseHeaders });
export function mapError(error: unknown, sending: boolean): MessageHttpError {
  if(error instanceof MentionBudgetError)return new MessageHttpError(429,"RATE_LIMITED",error.retryAfter);
  if (error instanceof MessageHttpError) return error;
  if (sending && error instanceof ContentPolicyError) return new MessageHttpError(error.decision.action === "COOLDOWN" ? 429 : 400, error.decision.reason, error.decision.retryAfter || undefined);
  if (error instanceof ManagementRequestError) return new MessageHttpError(error.status, error.code);
  if ((error instanceof MessagingError || error instanceof ChatRoomError) && error.code === "AUTHENTICATION_REQUIRED") return new MessageHttpError(401, "AUTHENTICATION_REQUIRED");
  if (!(error instanceof ChatRoomError)) return new MessageHttpError(503, "UNAVAILABLE");
  if(error.code==="MENTION_UNAVAILABLE"||error.code==="REPLY_TARGET_UNAVAILABLE"||error.code==="REPLIES_DISABLED")return new MessageHttpError(400,error.code);
  if (error.code === "INVALID_INPUT") return new MessageHttpError(400, "INVALID_INPUT");
  if (error.code === "CONFLICT") return new MessageHttpError(409, "CONFLICT");
  if (error.code === "IDEMPOTENCY_CONFLICT") return new MessageHttpError(409, "IDEMPOTENCY_CONFLICT");
  if (sending && error.code === "NOT_AUTHORIZED" && error.reason === "POSTING_RESTRICTED") return new MessageHttpError(403, "POSTING_FORBIDDEN");
  if (error.code === "NOT_AUTHORIZED" && ["ACCOUNT_RESTRICTED", "AGE_NOT_CONFIRMED", "MESSAGING_NOT_ENABLED", "TUTOR_NOT_VERIFIED"].includes(error.reason ?? "")) return new MessageHttpError(403, "FORBIDDEN");
  return error.reason || error.code === "NOT_AUTHORIZED" ? new MessageHttpError(404, "NOT_AVAILABLE") : new MessageHttpError(503, "UNAVAILABLE");
}
function roomId(value: string): string {
  try { return validateRoomUuid(value); } catch { throw new MessageHttpError(404, "NOT_AVAILABLE"); }
}
function opaque(value: unknown, context = false): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9._-]{16,4096}$/.test(value)) throw new MessageHttpError(context ? 409 : 400, context ? "CONFLICT" : "INVALID_INPUT");
  return value;
}
function projectRoom(room: RoomChatRoom): RoomChatRoom {
  return { id: room.id, name: room.name, description: room.description, subject: room.subject, educationLevel: room.educationLevel,
    rules: room.rules, visibility: room.visibility, audience: room.audience, status: room.status, postingMode: room.postingMode,
    expiresAt: room.expiresAt, activeMembers: room.activeMembers, maxMembers: room.maxMembers, canSend: room.canSend,
    readOnlyMessage: room.readOnlyMessage, canLeave: room.canLeave, canManage: room.canManage,
    ...(room.attachmentLimits?{attachmentLimits:room.attachmentLimits}:{}),
    ...(room.bookmarksEnabled?{bookmarksEnabled:true}:{}),
    ...(room.reactionLimit?{reactionLimit:room.reactionLimit}:{}),
    ...(room.pinsEnabled?{pinsEnabled:true}:{}),
    ...(room.canModerateMessages === undefined ? {} : { canModerateMessages: room.canModerateMessages }),
    ...(room.canManageMembers === undefined ? {} : { canManageMembers: room.canManageMembers }),
    ...(room.postingMute === undefined ? {} : { postingMute: { muted: room.postingMute.muted, expiresAt: room.postingMute.expiresAt, serverNow: room.postingMute.serverNow } }),...(room.mentionsEnabled===true?{mentionsEnabled:true,mentionRecipientLimit:room.mentionRecipientLimit}:{}),...(room.repliesEnabled===undefined?{}:{repliesEnabled:room.repliesEnabled}) };
}
export function projectMessage(message: RoomChatMessage): RoomChatMessage {
  if(message.mentions!==undefined && (message.removed||!validMentions(message.body,message.mentions,true)))throw new MessageHttpError(503,"UNAVAILABLE");
  if(message.replyTo!==undefined&&(!isRoomReplyQuote(message.replyTo)||message.removed))throw new MessageHttpError(503,"UNAVAILABLE");
  return { ...(message.attachments?.length&&!message.removed?{attachments:message.attachments.map(({id,name,kind,bytes,width,height})=>({id,name,kind,bytes,...(width&&height?{width,height}:{})}))}:{}),
    ...(message.editRevision && !message.removed?{editRevision:message.editRevision}:{}),
    ...(message.isOwnMessage && !message.removed && message.editToken?{editToken:message.editToken,editUntil:message.editUntil,editServerNow:message.editServerNow}:{}),
    ...(message.isOwnMessage && !message.removed && message.canViewEdits?{canViewEdits:true}:{}),
    id: message.id, body: message.body, ...(message.mentions?{mentions:message.mentions.map(({start,end,label,isCurrentUser})=>({start,end,label,isCurrentUser}))}:{}), createdAt: message.createdAt, displayName: message.displayName, isOwnMessage: message.isOwnMessage,
    ...(message.removed === undefined ? {} : { removed: message.removed }),
    ...(message.moderationRevision === undefined ? {} : { moderationRevision: message.moderationRevision }),...(message.replyTo===undefined?{}:{replyTo:message.replyTo.status==="unavailable"?{status:"unavailable" as const}:{status:"available" as const,id:message.replyTo.id,displayName:message.replyTo.displayName,preview:message.replyTo.preview,moderationRevision:message.replyTo.moderationRevision}}) };
}
function projectReplacements(items: readonly RoomChatMessage[] | undefined, requested: ReadonlySet<string>): readonly RoomChatMessage[] | undefined {
  if (items === undefined) return undefined;
  if (!Array.isArray(items) || items.length > requested.size || items.some(item => !requested.has(item.id)) || new Set(items.map(item => item.id)).size !== items.length) throw new MessageHttpError(503, "UNAVAILABLE");
  return items.map(projectMessage);
}
function projectSelection(value:RoomMessageVisibility["replyTarget"],id:string|undefined){
  if(id===undefined)return{};
  if(!isRoomReplyQuote(value)||value.status==="available"&&value.id!==id)throw new MessageHttpError(503,"UNAVAILABLE");
  return{replyTarget:value};
}
function projectPage(page: RoomMessagePage): RoomMessagePage {
  if (!Array.isArray(page.items) || page.items.length > roomMessageLimits.maximumPage || !["initial", "older", "newer"].includes(page.direction)) throw new MessageHttpError(503, "UNAVAILABLE");
  return { direction: page.direction, items: page.items.map(projectMessage), olderCursor: page.olderCursor, newerCursor: page.newerCursor,
    rangeBeforeCursor: page.rangeBeforeCursor, rangeAfterCursor: page.rangeAfterCursor, hasMoreNewer: page.hasMoreNewer,
    visibilityKey: page.visibilityKey, room: projectRoom(page.room) };
}
function projectSend(result: RoomMessageSendResult): RoomMessageSendResult {
  if (typeof result.idempotent !== "boolean") throw new MessageHttpError(503, "UNAVAILABLE");
  // A saved send is deliberately not an incremental retrieval checkpoint.
  return { message: projectMessage(result.message), idempotent: result.idempotent };
}

/** Context is carried in a header rather than a logged query string. Its
 * authenticated encryption binds the account/session/room/original membership.
 * No sender, generation, read cursor or role is accepted from the browser. */
export function createRoomMessageApi(dependencies: Dependencies) {
  async function execute(request: Request, method: "GET" | "POST", sending: boolean, operation: (service: RoomMessageApiService, context: string) => Promise<Response>,lane?:"edit-write"|"edit-history"|"mention-search"|"reaction-write"|"reaction-read"|"bookmark-read"|"bookmark-write") {
    try {
      if (request.method !== method) {
        const response = json({ ok: false, error: { code: "FORBIDDEN", message: messages.FORBIDDEN } }, 405);
        response.headers.set("Allow", method); return response;
      }
      assertManagementRequestOrigin(request, method, dependencies.trustedOrigins());
      const service = await dependencies.getService(request.headers);
      if(lane?.startsWith("edit-")&&!editSettings())throw new MessageHttpError(404,"NOT_AVAILABLE");
      if(lane?.startsWith("bookmark-")&&!bookmarkSettings())throw new MessageHttpError(404,"NOT_AVAILABLE");
      const rate = await service.repository.rateLimit(service.actor, { action: lane ?? (sending ? "message-send" : "message-read") });
      if (!rate.allowed) {
        if (!Number.isFinite(rate.retryAfter) || rate.retryAfter < 0) throw new MessageHttpError(503, "UNAVAILABLE");
        throw new MessageHttpError(429, "RATE_LIMITED", Math.max(1, Math.ceil(rate.retryAfter)));
      }
      return await operation(service, opaque(request.headers.get("X-Chat-Context"), true));
    } catch (error) {
      if(error instanceof EditError)return json({ok:false,error:{code:error.outcome,message:{
        EDIT_NOT_AVAILABLE:"This message is no longer available for editing.",
        EDIT_LIMIT_REACHED:"This message has reached its edit limit.",
        EDIT_WINDOW_EXPIRED:"The time to edit this message has ended.",
        EDIT_CONFLICT:"The message changed. Review the current version before saving again."
      }[error.outcome]}},error.outcome==="EDIT_NOT_AVAILABLE"?404:409);
      if(error instanceof SavedCursorExpiredError)return json({ok:false,error:{code:savedCursorExpired}},409);
      if(error instanceof BookmarkCapacityError)return json({ok:false,error:{code:"BOOKMARK_LIMIT",maximum:error.maximum}},409);
      if(error instanceof ReactionCapacityError)return json({ok:false,error:{code:"REACTION_LIMIT",maximum:error.maximum}},409);
      if(error instanceof PinCapacityError)return json({ok:false,error:{code:"PIN_LIMIT",maximum:error.maximum}},409);
      const mapped = mapError(error, sending), response = json({ ok: false, error: { code: mapped.code, message: mapped.message } }, mapped.status);
      if (mapped.retryAfter !== undefined) response.headers.set("Retry-After", String(mapped.retryAfter));
      return response;
    }
  }
  return Object.freeze({
    edit:(request:Request,id:string,messageId:string)=>execute(request,"POST",true,async(service,context)=>{
      managementSearchParameters(request,[]);
      const body=validateRoomFields(await readManagementJson(request),["body","revision","clientEditId"]);
      if(!service.repository.edit)throw new MessageHttpError(503,"UNAVAILABLE");
      if(typeof body.revision!=="string")throw new MessageHttpError(400,"INVALID_INPUT");
      return json({ok:true,...await service.repository.edit(service.actor,{roomId:roomId(id),messageId:validateRoomUuid(messageId),
        context,body:validateRoomMessageBody(body.body),revision:body.revision,clientEditId:validateRoomUuid(body.clientEditId)})});
    },"edit-write"),
    history:(request:Request,id:string,messageId:string)=>execute(request,"POST",false,async(service,context)=>{
      managementSearchParameters(request,[]);
      validateRoomFields(await readManagementJson(request),[]);
      if(!service.repository.history)throw new MessageHttpError(503,"UNAVAILABLE");
      const items=await service.repository.history(service.actor,{roomId:roomId(id),messageId:validateRoomUuid(messageId),context});
      return json({ok:true,items:items.map(({revision,body,acceptedAt})=>({revision,body,acceptedAt}))});
    },"edit-history"),
    reconcile: (request: Request, id: string) => execute(request, "POST", false, async (service, context) => {
      managementSearchParameters(request, []);
      const body = validateRoomFields(await readManagementJson(request), ["ids", "before", "after", "limit", "visibilityKey","replyTargetId"]);
      const replyTargetId=body.replyTargetId===undefined?undefined:validateRoomUuid(body.replyTargetId);
      if (!Array.isArray(body.ids) || body.ids.length > roomMessageLimits.visibleIds || body.before !== undefined && body.after !== undefined
        || body.limit !== undefined && (typeof body.limit !== "number" || !Number.isSafeInteger(body.limit) || body.limit < 1 || body.limit > roomMessageLimits.maximumPage)
        || body.visibilityKey !== undefined && (typeof body.visibilityKey !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(body.visibilityKey))) throw new MessageHttpError(400, "INVALID_INPUT");
      const ids = body.ids.map(value => validateRoomUuid(value)), requested = new Set(ids);
      if (requested.size !== ids.length) throw new MessageHttpError(400, "INVALID_INPUT");
      const result = await service.repository.reconcile(service.actor, { roomId: roomId(id), context, ids,
        ...(body.before === undefined ? {} : { before: opaque(body.before) }), ...(body.after === undefined ? {} : { after: opaque(body.after) }),
        ...(body.limit === undefined ? {} : { limit: body.limit as number }), ...(body.visibilityKey === undefined ? {} : { visibilityKey: body.visibilityKey as string }),...(replyTargetId?{replyTargetId}:{}) });
      if (typeof result.reset !== "boolean" || !Array.isArray(result.allowedIds) || result.allowedIds.length > ids.length || result.allowedIds.some(value => !requested.has(value))) throw new MessageHttpError(503, "UNAVAILABLE");
      return json({ ok: true, result: { allowedIds: result.allowedIds, reset: result.reset, page: projectPage(result.page),...projectSelection(result.replyTarget,replyTargetId),
        ...(result.updatedMessages === undefined ? {} : { updatedMessages: projectReplacements(result.updatedMessages, new Set(result.allowedIds)) }) } });
    }),
    read: (request: Request, id: string) => execute(request, "GET", false, async (service, context) => {
      const query = managementSearchParameters(request, ["before", "after", "limit"]);
      if (query.has("before") && query.has("after")) throw new MessageHttpError(400, "INVALID_INPUT");
      const limit = query.get("limit");
      if (limit !== null && (!/^[1-9][0-9]{0,2}$/.test(limit) || Number(limit) > roomMessageLimits.maximumPage)) throw new MessageHttpError(400, "INVALID_INPUT");
      const page = await service.repository.read(service.actor, { roomId: roomId(id), context,
        ...(query.has("before") ? { before: opaque(query.get("before")) } : {}),
        ...(query.has("after") ? { after: opaque(query.get("after")) } : {}), ...(limit === null ? {} : { limit: Number(limit) }) });
      return json({ ok: true, page: projectPage(page) });
    }),
    bookmarks:(request:Request,id:string)=>execute(request,"POST",false,async(service,context)=>{
      managementSearchParameters(request,[]);
      const {ids}=validateRoomFields(await readManagementJson(request),["ids"]);
      if(!Array.isArray(ids)||!ids.length||ids.length>200||new Set(ids).size!==ids.length)throw new MessageHttpError(400,"INVALID_INPUT");
      const batch=await service.repository.bookmarks!(service.actor,{roomId:roomId(id),context,ids:ids.map(value=>validateRoomUuid(value))});
      return json({ok:true,items:batch.items});
    },"bookmark-read"),
    setBookmark:(request:Request,id:string)=>execute(request,"POST",true,async(service,context)=>{
      managementSearchParameters(request,[]);
      const {messageId,saved,revision}=validateRoomFields(await readManagementJson(request),["messageId","saved","revision"]);
      if(typeof saved!=="boolean")throw new MessageHttpError(400,"INVALID_INPUT");
      const changed=await service.repository.setBookmark!(service.actor,{roomId:roomId(id),context,
        messageId:validateRoomUuid(messageId),saved,revision:opaque(revision)});
      return json({ok:true,changed});
    },"bookmark-write"),
    saved:(request:Request)=>execute(request,"POST",false,async(service,scope)=>{
      managementSearchParameters(request,[]);
      const body=await readManagementJson(request);
      if(savedCriteria(body).query){
        const budget=await service.searchBudget!();
        if(!budget.allowed)throw new MessageHttpError(429,"RATE_LIMITED",budget.retryAfter);
      }
      return json({ok:true,...await service.repository.saved!(service.actor,scope,body,request.signal)});
    },"bookmark-read"),
    removeSaved:(request:Request)=>execute(request,"POST",true,async(service,scope)=>{
      managementSearchParameters(request,[]);
      const changed=await service.repository.removeSaved!(service.actor,scope,await readManagementJson(request));
      return json({ok:true,changed});
    },"bookmark-write"),
    reactions:(request:Request,id:string)=>execute(request,"POST",false,async(service,context)=>{
      managementSearchParameters(request,[]);
      const {ids}=validateRoomFields(await readManagementJson(request),["ids"]);
      if(!Array.isArray(ids)||!ids.length||ids.length>reactionBatchSize)throw new MessageHttpError(400,"INVALID_INPUT");
      if(!service.repository.reactions)throw new MessageHttpError(503,"UNAVAILABLE");
      const {items}=await service.repository.reactions(service.actor,{roomId:roomId(id),context,ids:ids.map(value=>validateRoomUuid(value))});
      return json({ok:true,items:items.map(({id,canAdd,revision,reactions})=>({id,canAdd,revision,
        reactions:reactions.map(({code,count,selected})=>({code,count,selected}))}))});
    },"reaction-read"),
    setReaction:(request:Request,id:string)=>execute(request,"POST",true,async(service,context)=>{
      managementSearchParameters(request,[]);
      const {messageId,code,selected,revision}=validateRoomFields(await readManagementJson(request),["messageId","code","selected","revision"]);
      if(!isReactionCode(code)||typeof selected!=="boolean")throw new MessageHttpError(400,"INVALID_INPUT");
      if(!service.repository.setReaction)throw new MessageHttpError(503,"UNAVAILABLE");
      const changed=await service.repository.setReaction(service.actor,{roomId:roomId(id),context,
        messageId:validateRoomUuid(messageId),code,selected,revision:opaque(revision)});
      return json({ok:true,changed});
    },"reaction-write"),
    pins:(request:Request,id:string)=>execute(request,"GET",false,async(service,context)=>{
      managementSearchParameters(request,[]);
      if(!service.repository.pins)throw new MessageHttpError(503,"UNAVAILABLE");
      const {items,revision}=await service.repository.pins(service.actor,{roomId:roomId(id),context});
      return json({ok:true,pins:{items:items.map(({id,displayName,preview,createdAt})=>({id,displayName,preview,createdAt})),revision}});
    }),
    setPin:(request:Request,id:string)=>execute(request,"POST",true,async(service,context)=>{
      managementSearchParameters(request,[]);
      const input=validateRoomFields(await readManagementJson(request),["messageId","pinned","revision"]);
      if(typeof input.pinned!=="boolean" || typeof input.revision!=="string")throw new MessageHttpError(400,"INVALID_INPUT");
      if(!service.repository.setPin)throw new MessageHttpError(503,"UNAVAILABLE");
      const changed=await service.repository.setPin(service.actor,{roomId:roomId(id),context,
        messageId:validateRoomUuid(input.messageId),pinned:input.pinned,revision:input.revision});
      return json({ok:true,changed});
    }),
    suggest:(request:Request,id:string)=>execute(request,"POST",false,async(service,context)=>{
      managementSearchParameters(request,[]);
      const input=validateRoomFields(await readManagementJson(request),["query","limit"]);
      if(!service.repository.suggest)throw new MessageHttpError(503,"UNAVAILABLE");
      const items=await service.repository.suggest(service.actor,{roomId:roomId(id),context,query:input.query as string,limit:input.limit===undefined?10:input.limit as number});
      return json({ok:true,items:items.map(({label,reference})=>({label,reference}))});
    },"mention-search"),
    send: (request: Request, id: string) => execute(request, "POST", true, async (service, context) => {
      managementSearchParameters(request, []);
      const body = validateRoomFields(await readManagementJson(request), ["body", "clientMessageId","replyToMessageId","mentions","attachmentIds"]);
      const files=attachmentIds(body.attachmentIds);
      if(body.mentions!==undefined && !validMentions(validateRoomMessageBody(body.body),body.mentions,false))throw new MessageHttpError(400,"INVALID_INPUT");
      const result = await service.repository.send(service.actor, { roomId: roomId(id), context,
        body: files.length&&(body.body===""||body.body===undefined)?"":validateRoomMessageBody(body.body), ...(files.length?{attachmentIds:files}:{}), ...(body.mentions===undefined?{}:{mentions:body.mentions}), clientMessageId: validateRoomUuid(body.clientMessageId),...(body.replyToMessageId===undefined?{}:{replyToMessageId:validateRoomUuid(body.replyToMessageId)}) });
      return json({ ok: true, result: projectSend(result) });
    }),
    authority: (request: Request, id: string) => execute(request, "POST", false, async (service, context) => {
      managementSearchParameters(request, []);
      const body = validateRoomFields(await readManagementJson(request), ["ids","replyTargetId"]);
      const replyTargetId=body.replyTargetId===undefined?undefined:validateRoomUuid(body.replyTargetId);
      if (!Array.isArray(body.ids) || body.ids.length > roomMessageLimits.visibleIds) throw new MessageHttpError(400, "INVALID_INPUT");
      const ids = body.ids.map(value => validateRoomUuid(value));
      const allowed = new Set(ids);
      if (allowed.size !== ids.length) throw new MessageHttpError(400, "INVALID_INPUT");
      const result = await service.repository.validateVisible(service.actor, { roomId: roomId(id), context, ids,...(replyTargetId?{replyTargetId}:{}) });
      if (!Array.isArray(result.allowedIds) || result.allowedIds.length > ids.length || result.allowedIds.some(value => !allowed.has(value))) throw new MessageHttpError(503, "UNAVAILABLE");
      return json({ ok: true, result: { allowedIds: result.allowedIds, visibilityKey: result.visibilityKey, room: projectRoom(result.room),...projectSelection(result.replyTarget,replyTargetId),
        ...(result.updatedMessages === undefined ? {} : { updatedMessages: projectReplacements(result.updatedMessages, new Set(result.allowedIds)) }) } });
    }),
  });
}
