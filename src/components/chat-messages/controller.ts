import type { RoomChatBootstrap, RoomChatMessage, RoomChatRoom, RoomMessagePage, RoomMessageReconcileInput, RoomMessageReconciliation, RoomMessageSendResult, RoomMessageVisibility } from "@/lib/chat-rooms/message-types";
import {mentionLimitError,sameMentions,type MentionOption,type MentionSpan} from "../../../shared/chat-room-mentions";
import {reconcileSelections,editSelections,insertMention,type Selection,type EditRange} from "./mention-edit";
import { withoutAttachments } from "./edit-projection";
import { roomRetryFallbackMs } from "./retry-after";
import { createPostingMuteReconciler } from "./posting-mute-reconciler";
import { normalizeChatContent } from "../../../shared/chat-content-normalization";
import { roomReplyPreview,type RoomReplyQuote } from "../../../shared/chat-room-replies";

export class RoomChatRequestError extends Error {
  constructor(readonly status: number, readonly code = "UNAVAILABLE", readonly retryAfterMs = roomRetryFallbackMs) { super("Room chat request failed."); }
}
export type ChatAttempt = Readonly<{ attachmentIds?:readonly string[]; mentions?:readonly MentionSpan[]; id: string; body: string;replyToMessageId?:string }>;
export type RoomChatSendFailure = "unknown" | "validation" | "rate-limit" | "conflict" | "posting-restricted" | "access-lost" | "infrastructure";
export type RejectedChatAttempt = ChatAttempt & Readonly<{ kind: "validation" | "rate-limit" | "conflict" | "posting-restricted" }>;
export const maximumRejectedMessages = 5;
export const maximumAutomaticPages = 64;
function contentRejectionMessage(code: string): string | undefined {
  switch (code) {
    case "SPAM_BURST": return "You're sending messages too quickly. Please wait before sending another message.";
    case "SPAM_DUPLICATE": return "You've already sent this message several times. Please wait before sending it again.";
    case "CONTENT_LINKS": return "Please reduce the number of links in your message.";
    case "CONTENT_CONTACT": return "For everyone's safety, please keep contact details out of the chat.";
    case "CONTENT_PHRASE": return "Your message could not be sent. Please review the wording and try again.";
  }
}
export function roomChatSendFailure(error: unknown): RoomChatSendFailure {
  if (!(error instanceof RoomChatRequestError)) return "unknown";
  if (fatal(error)) return "access-lost";
  if (error.status === 429 && ["RATE_LIMITED", "SPAM_BURST", "SPAM_DUPLICATE"].includes(error.code)) return "rate-limit";
  if ((error.status === 400 && ["INVALID_INPUT", "CONTENT_LINKS", "CONTENT_CONTACT", "CONTENT_PHRASE","REPLY_TARGET_UNAVAILABLE","REPLIES_DISABLED","MENTION_UNAVAILABLE"].includes(error.code)) || (error.status === 413 && error.code === "PAYLOAD_TOO_LARGE")) return "validation";
  if (error.status === 409 && error.code === "IDEMPOTENCY_CONFLICT") return "conflict";
  if (error.status === 403 && error.code === "POSTING_FORBIDDEN") return "posting-restricted";
  return "infrastructure";
}
type Timer = ReturnType<typeof setTimeout>;
export type RoomChatClock = Readonly<{ now(): number; setTimeout(callback: () => void, delay: number): Timer; clearTimeout(timer: Timer): void }>;
const defaultClock: RoomChatClock = { now: () => Date.now(), setTimeout: (callback, delay) => globalThis.setTimeout(callback, delay), clearTimeout: timer => globalThis.clearTimeout(timer) };
type Block = Readonly<{ items: readonly RoomChatMessage[]; before: string | null; after: string | null }>;
export type RoomChatState = Readonly<{
  sentAttachments?:readonly string[];
  access: "checking" | "ready" | "temporary" | "denied";
  room: RoomChatRoom | null; messages: readonly RoomChatMessage[]; ownMessages: readonly RoomChatMessage[];
  mentions:readonly Selection[];mentionsInvalidated:boolean;mentionEpoch:number;
  draft: string; failed: readonly ChatAttempt[]; rejected: readonly RejectedChatAttempt[]; sending: boolean; historyLoading: boolean; livePending: boolean;
  olderCursor: string | null; newerCursor: string | null; hasMoreNewer: boolean;
  error: string; notice: string; revision: number; movement: "initial" | "older" | "newer" | "sent" | "none";
  sendFailure: RoomChatSendFailure | null; sendCooldownUntil: number | null;
  replyTarget:Extract<RoomReplyQuote,{status:"available"}>|null;replyInvalidated:boolean;
  quotesReady: boolean;
  historyAuthority: number;
}>;
export type ChatTransport = Readonly<{
  read(query: Readonly<{ before?: string; after?: string }>, signal: AbortSignal): Promise<RoomMessagePage>;
  authority(ids: readonly string[], signal: AbortSignal,replyTargetId?:string): Promise<RoomMessageVisibility>;
  reconcile?(query: Omit<RoomMessageReconcileInput, "roomId" | "context">, signal: AbortSignal): Promise<RoomMessageReconciliation>;
  send(attempt: ChatAttempt, signal: AbortSignal): Promise<RoomMessageSendResult>;
}>;
const maximum = 200;
export const removedRoomMessageText = "This message has been removed by a moderator.";
const projectionRevision = (message: RoomChatMessage) => BigInt(message.moderationRevision ?? "0");
const blockFor = (page: RoomMessagePage): Block => ({ items: page.items, before: page.rangeBeforeCursor, after: page.rangeAfterCursor });
const unique = (items: readonly RoomChatMessage[]) => [...new Map(items.map(message => [message.id, message])).values()];
const concealQuote = (message: RoomChatMessage): RoomChatMessage =>
  message.replyTo?.status === "available" ? {...message,mentions:undefined,replyTo:{status:"unavailable"}} : message.mentions ? {...message,mentions:undefined} : message;
const fatal = (error: unknown) => error instanceof RoomChatRequestError && (
  (error.status === 401 && error.code === "AUTHENTICATION_REQUIRED") || (error.status === 404 && error.code === "NOT_AVAILABLE")
  || (error.status === 403 && error.code === "FORBIDDEN") || (error.status === 409 && error.code === "CONFLICT"));

/** A bounded, contiguous server-ordered window. Whole-block range checkpoints
 * keep evicted history reachable in both directions. Send acknowledgements are
 * separate and never become an incremental retrieval frontier. */
export type RoomChatSeed = Pick<RoomChatBootstrap, "context" | "departure"> & Partial<Pick<RoomChatBootstrap, "room" | "page">>
  & { awaitSubscription?: boolean };
export function createRoomChatController(initial: RoomChatSeed, transport: ChatTransport, uuid = () => crypto.randomUUID(), clock = defaultClock) {
  const seed = initial.awaitSubscription && initial.page
    ? {...initial.page, items:initial.page.items.map(concealQuote)} : initial.page;
  let blocks: Block[] = seed?.items.length ? [blockFor(seed)] : [];
  let visibilityKey = initial.page?.visibilityKey ?? "";
  let requiresInitialRead = false;
  let subscribed = !initial.awaitSubscription, subscriptionEpoch = 0;
  // Only deliberate unread navigation supplies this protected server cursor.
  // The retained history remains contiguous and uses its ordinary checkpoints
  // after the first page; provisional outgoing acknowledgements never enter it.
  let unreadAfter: string | null = null, readingUnread = false;
  let stopped = false, generation = 0, sending = false, readingOlder = false, automaticPages = 0;
  let activeAttempt: ChatAttempt | null = null,replyVersion=0;
  // A logical send owns one composer revision. The immutable attempt object is
  // reused on every retry. No ownership or preview data goes to the transport.
  let draftVersion = 0;
  let owners = new WeakMap<ChatAttempt, { draft: number; selection: number }>();
  const ownsSelection = (attempt: ChatAttempt) => owners.get(attempt)?.selection === replyVersion;
  const ownsComposer = (attempt: ChatAttempt) => ownsSelection(attempt)
    && owners.get(attempt)?.draft === draftVersion && !state.replyInvalidated && !state.mentionsInvalidated;
  let duplicatePause: Readonly<{ body: string; until: number }> | null = null;
  let activeHistory: Promise<void> | null = null;
  type HistoryIntent = { direction: "verify" | "older" | "newer" | "initial"; silent: boolean; preserveWindow: boolean; beforeApply?: () => boolean };
  let pendingHistory: HistoryIntent | null = null;
  let deferredNewer: HistoryIntent | null = null;
  let readCooldownUntil = 0, automaticNextAt = 0, recoveringRead = false, readTimer: Timer | undefined, sendTimer: Timer | undefined;
  let state: RoomChatState = {
    access: "checking", room: initial.room ?? null, messages: unique(seed?.items ?? []), ownMessages: [], draft: "", failed: [], rejected: [], sending: false, historyLoading: false, livePending: false,
    olderCursor: initial.page?.olderCursor ?? null, newerCursor: initial.page?.newerCursor ?? null, hasMoreNewer: initial.page?.hasMoreNewer ?? false,
    error: "", notice: "", revision: 0, movement: "initial", sendFailure: null, sendCooldownUntil: null,replyTarget:null,replyInvalidated:false,
    historyAuthority: 0, quotesReady: subscribed,mentions:[],mentionsInvalidated:false,mentionEpoch:0,
  };
  const listeners = new Set<() => void>(), requests = new Set<AbortController>();
  const postingExpiry = createPostingMuteReconciler(() => { void verifyHistory("verify", true, true); }, clock);
  const moderation = new Map<string, { revision: bigint; removed: boolean }>();
  let contentEpoch = 0;
  const publish = (patch: Partial<RoomChatState>) => {
    if (stopped) return;
    if ((patch.draft !== undefined && patch.draft !== state.draft) || patch.mentions && (patch.mentions.length || state.mentions.length) && patch.mentions!==state.mentions) draftVersion++;
    state = { ...state, ...patch };
    if(Object.hasOwn(patch,"room") && state.mentions.length && !state.room?.mentionsEnabled){
      draftVersion++;
      state={...state,mentions:[],mentionsInvalidated:true,mentionEpoch:state.mentionEpoch+1};
    }
    if(Object.hasOwn(patch,"room")&&state.replyTarget&&!state.room?.repliesEnabled){replyVersion++;state={...state,replyTarget:null,replyInvalidated:true};}
    if (Object.hasOwn(patch, "draft") && duplicatePause) {
      state = { ...state, sendCooldownUntil: duplicatePause.until > clock.now() && normalizeChatContent(state.draft) === duplicatePause.body ? duplicatePause.until : null };
      if (sendTimer !== undefined) clock.clearTimeout(sendTimer); sendTimer = undefined;
      armSendCooldown();
    }
    if (Object.hasOwn(patch, "room") || Object.hasOwn(patch, "access")) postingExpiry.observe(state.access === "ready" ? state.room?.postingMute : null);
    for (const listener of listeners) listener();
  };
  const current = (epoch: number) => !stopped && state.access !== "denied" && generation === epoch;
  const allIds = () => [...new Set([...state.messages, ...state.ownMessages].map(message => message.id))];
  const references=()=>new Set([...allIds(),...[...state.messages,...state.ownMessages].flatMap(m=>m.replyTo?.status==="available"?[m.replyTo.id]:[]),...(state.replyTarget?[state.replyTarget.id]:[])]);
  const retainModeration = () => { if (requests.size) return; const retained = references(); for (const id of moderation.keys()) if (!retained.has(id)) moderation.delete(id); };
  const rememberModeration = (id: string, revision: bigint, removed: boolean) => {
    if (!moderation.has(id) && moderation.size >= 512) {
      // Retired unknown targets may still belong to a held response. Fence that
      // finite response cohort before forgetting them; current drafts survive.
      contentEpoch++; const retained = references();
      for (const key of moderation.keys()) if (!retained.has(key)) moderation.delete(key);
    }
    moderation.set(id, { revision, removed });
  };
  const redact = (message: RoomChatMessage, revision = projectionRevision(message)): RoomChatMessage => {const safe={ ...message, body: removedRoomMessageText, displayName: "Participant", removed: true, moderationRevision: revision.toString() };delete safe.attachments;delete safe.editToken;delete safe.editUntil;delete safe.editServerNow;delete safe.editRevision;delete safe.canViewEdits;delete safe.mentions;delete safe.replyTo;return safe;};
  const concealReplies = () => {
    blocks = blocks.map(block => ({...block, items:block.items.map(concealQuote)}));
    if (state.replyTarget) replyVersion++;
    return {
      mentions:[] as Selection[],mentionsInvalidated:!!state.mentions.length||state.mentionsInvalidated,mentionEpoch:state.mentionEpoch+1,
      quotesReady:false, messages:state.messages.map(concealQuote), ownMessages:state.ownMessages.map(concealQuote),
      replyTarget:null, replyInvalidated:!!state.replyTarget || state.replyInvalidated,
    };
  };
  // Only a response requested under the current room subscription can reopen
  // quote presentation. The connection itself carries no visibility evidence.
  const confirmQuotes = (source: number) => {
    if (!state.quotesReady && subscribed && source === subscriptionEpoch) publish({quotesReady:true});
  };
  const protect = (message: RoomChatMessage, epoch = contentEpoch): RoomChatMessage => {
    const revision = projectionRevision(message), known = moderation.get(message.id);
    if (epoch !== contentEpoch) return redact(message, known?.revision ?? revision);
    if (known && (revision < known.revision || revision === known.revision && (message.removed ?? false) !== known.removed)) {
      const canonical = [...state.messages, ...state.ownMessages].find(item => item.id === message.id && projectionRevision(item) >= known.revision && (item.removed ?? false) === known.removed);
      return canonical ?? redact(message, known.revision);
    }
    if (revision > BigInt(0) && (!known || revision > known.revision)) rememberModeration(message.id, revision, message.removed === true);
    if(message.removed)return redact(message,revision);
    const newer=[...state.messages,...state.ownMessages].find(item=>item.id===message.id &&
      projectionRevision(item)===revision && (item.editRevision??0)>(message.editRevision??0));
    if(newer)return newer;
    if(!state.quotesReady && message.mentions)return concealQuote(message);
    if(message.replyTo?.status==="available"){
      if (!state.quotesReady) return concealQuote(message);
      const quote=message.replyTo,parent=moderation.get(quote.id),version=BigInt(quote.moderationRevision);
      if(parent&&(version<parent.revision||version===parent.revision&&parent.removed))return concealQuote(message);
      if(version>BigInt(0)&&(!parent||version>parent.revision))rememberModeration(quote.id,version,false);
    }
    return message;
  };
  const protectMessages = (messages: readonly RoomChatMessage[]) => { const epoch = contentEpoch; return messages.map(message => protect(message, epoch)); };
  const updateRetained = (messages: readonly RoomChatMessage[]) => {
    const replacements = new Map(protectMessages(messages).map(message => [message.id, message]));
    blocks = blocks.map(block => ({ ...block, items: block.items.map(message => replacements.get(message.id) ?? protect(message)) }));
    publish({ messages: unique(blocks.flatMap(block => block.items)), ownMessages: state.ownMessages.map(message => replacements.get(message.id) ?? protect(message)) });
  };
  const applyReplySelection=(selection:RoomReplyQuote|undefined,version:number,id:string|undefined)=>{
    if(!id||replyVersion!==version||state.replyTarget?.id!==id)return;
    const known=moderation.get(id),valid=selection?.status==="available"&&selection.id===id&&(!known||BigInt(selection.moderationRevision)>known.revision||BigInt(selection.moderationRevision)===known.revision&&!known.removed);
    if(valid)publish({replyTarget:selection});else{replyVersion++;publish({replyTarget:null,replyInvalidated:true});}
  };
  const queueHistory = (incoming: HistoryIntent, retry = false) => {
    const previous = pendingHistory;
    // A failed in-flight request predates any later explicit queued choice.
    if (retry && previous && !previous.silent) {
      if (incoming.direction === "newer") deferredNewer ??= { ...incoming, silent: true };
      return;
    }
    if (incoming.direction === "initial") {
      if (previous?.direction !== "initial") deferredNewer = null;
      pendingHistory = incoming; return;
    }
    // Preserve the whole explicit intent, including its anchor and non-silent
    // presentation. Live hints occupy one coalesced slot behind navigation.
    if (previous?.direction === "initial" || previous && !previous.silent && incoming.silent && incoming.direction === "newer") {
      if (incoming.silent && incoming.direction === "newer") deferredNewer = incoming;
      return;
    }
    if (incoming.direction === "verify" && previous) {
      pendingHistory = previous.direction === "older" ? previous : { ...incoming, direction: previous.direction }; return;
    }
    if (previous?.silent && previous.direction === "newer" && !incoming.silent) deferredNewer = previous;
    pendingHistory = incoming;
  };
  const clearTimers = () => {
    postingExpiry.pause();
    if (readTimer !== undefined) clock.clearTimeout(readTimer);
    if (sendTimer !== undefined) clock.clearTimeout(sendTimer);
    readTimer = undefined; sendTimer = undefined;
  };
  const armSendCooldown = () => {
    if (sendTimer !== undefined || state.sendCooldownUntil === null) return;
    const epoch = generation;
    sendTimer = clock.setTimeout(() => {
      sendTimer = undefined;
      if (current(epoch)) publish({ sendCooldownUntil: null,
        ...(state.sendFailure === "rate-limit" ? { error: "", sendFailure: null } : {}),
        notice: "You can try sending your message again when you are ready." });
    }, Math.max(0, state.sendCooldownUntil - clock.now()));
  };
  const deny = () => {
    duplicatePause = null;
    owners = new WeakMap();
    generation++; for (const request of requests) request.abort(); requests.clear(); blocks = []; moderation.clear(); contentEpoch++;
    sending = false; activeAttempt = null; activeHistory = null; pendingHistory = null; deferredNewer = null; readCooldownUntil = 0; recoveringRead = false; unreadAfter = null; readingUnread = false; clearTimers();
    replyVersion++;
    publish({ access: "denied", mentions:[],mentionsInvalidated:false,mentionEpoch:state.mentionEpoch+1,room: null, messages: [], ownMessages: [], draft: "", failed: [], rejected: [], sending: false, historyLoading: false, livePending: false, olderCursor: null, newerCursor: null, hasMoreNewer: false, error: "", notice: "", sendFailure: "access-lost", sendCooldownUntil: null, revision: state.revision + 1,replyTarget:null,replyInvalidated:false });
  };
  const conceal = () => {
    if (state.access === "denied" || stopped) return;
    generation++; for (const request of requests) request.abort(); requests.clear(); activeHistory = null; pendingHistory = null; deferredNewer = null; sending = false; clearTimers();
    const failed = activeAttempt && !state.failed.some(item => item.id === activeAttempt?.id) ? [...state.failed, activeAttempt] : state.failed;
    activeAttempt = null;
    publish({ access: "checking", failed, sending: false, historyLoading: false, ...concealReplies() });
  };
  const temporary = (message = "We couldn't check room access just now. Your unsent text has been kept in this tab.") => {
    if (state.access !== "denied") publish({ access:"temporary", error:message, historyLoading:false, ...concealReplies() });
  };
  const trim = (edge: "oldest" | "newest") => {
    const size = () => blocks.reduce((sum, block) => sum + block.items.length, 0) + state.ownMessages.length;
    let clipped = false;
    while (size() > maximum && blocks.length > 1) { if (edge === "oldest") blocks.shift(); else blocks.pop(); clipped = true; }
    if (size() > maximum) {
      // Production pages are <=100, so one page plus <=20 ACKs always fits.
      // An oversized seed cannot manufacture a cursor of the opposite kind;
      // recover with a protected initial read instead of exchanging tokens.
      blocks = []; requiresInitialRead = true;
      publish({ messages: [], olderCursor: null, newerCursor: null, hasMoreNewer: false }); return;
    }
    publish({ messages: unique(blocks.flatMap(block => block.items)),
      ...(clipped && edge === "oldest" ? { olderCursor: blocks[0]?.before ?? null } : {}),
      ...(clipped && edge === "newest" ? { newerCursor: blocks.at(-1)?.after ?? null, hasMoreNewer: true } : {}),
    });
  };
  // A visibility reset can leave all displayed IDs unchanged. Keep this
  // boundary separate from the revision advanced by ordinary live appends.
  const historyAuthority = (sameVisibility: boolean, requested: Set<string>, allowed: Set<string>) =>
    sameVisibility && [...requested].every(id => allowed.has(id)) ? state.historyAuthority : state.historyAuthority + 1;
  const replace = (page: RoomMessagePage, own: readonly RoomChatMessage[] = []) => {
    page = { ...page, items: protectMessages(page.items) };
    blocks = page.items.length ? [blockFor(page)] : []; visibilityKey = page.visibilityKey;
    // An unread opening uses an ordinary forward page in a fresh window. Its
    // authenticated first-item checkpoint must also keep older history
    // reachable, even though incremental forward responses omit olderCursor.
    const olderCursor = page.olderCursor ?? (unreadAfter ? page.rangeBeforeCursor : null);
    unreadAfter = null;
    requiresInitialRead = false;
    const canonical = new Set(page.items.map(message => message.id));
    publish({ room: page.room, messages: unique(page.items), ownMessages: own.filter(message => !canonical.has(message.id)), olderCursor, newerCursor: page.newerCursor, hasMoreNewer: page.hasMoreNewer, livePending: false, movement: "initial", revision: state.revision + 1 });
    trim("oldest");
  };
  const apply = (page: RoomMessagePage, direction: "older" | "newer") => {
    page = { ...page, items: protectMessages(page.items) };
    updateRetained(page.items);
    const existing = new Set(state.messages.map(message => message.id));
    const items = page.items.filter(message => !existing.has(message.id));
    if (items.length) {
      const block = { ...blockFor(page), items };
      blocks = direction === "older" ? [block, ...blocks] : [...blocks, block];
    }
    const canonicalIds = new Set(blocks.flatMap(block => block.items.map(message => message.id)));
    publish({ room: page.room, ownMessages: state.ownMessages.filter(message => !canonicalIds.has(message.id)),
      ...(direction === "older" ? { olderCursor: page.olderCursor } : { newerCursor: page.newerCursor, hasMoreNewer: page.hasMoreNewer }),
      livePending: direction === "newer" ? false : state.livePending, movement: direction, revision: state.revision + 1 });
    trim(direction === "older" ? "newest" : "oldest");
  };
  const validateProgress = (page: RoomMessagePage, known: ReadonlySet<string>, automatic: boolean) => {
    // Tokens are randomized: fresh token bytes do not prove logical progress.
    // Canonical immutable IDs must advance before another automatic page.
    if (automatic && page.hasMoreNewer && (page.direction !== "newer" || !page.newerCursor
      || !page.items.some(message => !known.has(message.id)))) throw new RoomChatRequestError(503);
    if (automatic && page.hasMoreNewer) automaticPages++;
  };
  const continueAutomatic = (page: RoomMessagePage, intent: HistoryIntent) => {
    if (page.direction === "newer" && page.hasMoreNewer && pendingHistory?.direction === "older") {
      deferredNewer ??= { ...intent, direction: "newer", silent: true };
      recoveringRead = false; return;
    }
    if ((intent.silent || recoveringRead) && page.direction === "newer" && page.hasMoreNewer && !state.livePending && !readingOlder && !readingUnread) {
      if (pendingHistory?.direction === "older" || pendingHistory?.direction === "initial") { recoveringRead = false; return; }
      if (automaticPages >= maximumAutomaticPages) {
        pendingHistory = null; deferredNewer = null; recoveringRead = false;
        temporary("Automatic catch-up paused after a bounded number of pages. Your messages remain saved. Check access again to continue."); return;
      }
      recoveringRead = true;
      pendingHistory = { direction: "newer", silent: pendingHistory?.silent ?? true,
        preserveWindow: pendingHistory?.preserveWindow ?? intent.preserveWindow, beforeApply: pendingHistory?.beforeApply ?? intent.beforeApply };
    } else recoveringRead = false;
  };
  const performHistory = async ({ direction, silent, preserveWindow, beforeApply }: HistoryIntent): Promise<void> => {
    const epoch = generation, projectionEpoch = contentEpoch;
    const source = subscriptionEpoch;
    const selectionVersion=replyVersion,replyTargetId=state.replyTarget?.id;
    if (silent) automaticNextAt = clock.now() + 2_100;
    const controller = new AbortController(); requests.add(controller);
    // Routine live reconciliation keeps the mounted composer and focus intact.
    // Policy signals conceal synchronously before invoking the same operation.
    if (!silent || state.access !== "ready") publish({ access: "checking", historyLoading: true, error: "", notice: "" });
    try {
        if (transport.reconcile) {
          const initialRead = !state.room || requiresInitialRead || direction === "initial";
          const cursor = direction === "older" ? state.olderCursor : state.newerCursor;
          const query = initialRead ? unreadAfter ? { after: unreadAfter } : {} : !cursor ? {} : direction === "older" ? { before: cursor } : { after: cursor };
          const requested = new Set(allIds()), known = new Set(state.messages.map(message => message.id));
          const result = await transport.reconcile({ ids: [...requested], ...query, limit: initialRead ? 50 : 100,
            ...(initialRead ? {} : { visibilityKey }),...(replyTargetId?{replyTargetId}:{}) }, controller.signal);
          if (!current(epoch) || controller.signal.aborted) return;
          if (projectionEpoch !== contentEpoch) { queueHistory({ direction, silent, preserveWindow, beforeApply }); return; }
          if (silent && beforeApply) { preserveWindow = beforeApply(); if (!preserveWindow) readingOlder = false; }
          validateProgress(result.page, known, silent || recoveringRead);
          confirmQuotes(source);
          const allowed = new Set(result.allowedIds);
          updateRetained((result.updatedMessages ?? []).filter(message => allowed.has(message.id)));
          applyReplySelection(result.replyTarget,selectionVersion,replyTargetId);
          blocks = blocks.map(block => ({ ...block, items: block.items.filter(message => allowed.has(message.id)) }));
          const sameVisibility = !result.reset && result.page.visibilityKey === visibilityKey;
          const lateOwn = sameVisibility ? state.ownMessages.filter(message => !requested.has(message.id)) : [];
          publish({ historyAuthority: historyAuthority(sameVisibility && direction !== "initial", requested, allowed),
            room: result.page.room, messages: unique(blocks.flatMap(block => block.items)), ownMessages: state.ownMessages.filter(message => allowed.has(message.id) || lateOwn.includes(message)) });
          if (initialRead || result.reset || result.page.direction === "initial") replace(result.page, lateOwn);
          else if (result.page.visibilityKey !== visibilityKey) {
            // An invalid response cannot expose a partial page from a changed
            // visibility window. The next recovery must fetch an initial page.
            requiresInitialRead = true; blocks = []; publish({ messages: [], ownMessages: [] });
            throw new RoomChatRequestError(503);
          } else if (!(silent && preserveWindow && state.livePending)) {
            if (result.page.direction === "newer" && (silent || direction === "verify") && (readingOlder || readingUnread || preserveWindow) && (state.messages.length + state.ownMessages.length
              + result.page.items.filter(item => !state.messages.some(existing => existing.id === item.id)).length > maximum)) {
              publish({ livePending: true });
            } else apply(result.page, result.page.direction);
          }
          publish({ access: "ready", historyLoading: false, error: "", notice: direction === "verify" ? "Room access checked." : "Messages updated." });
          continueAutomatic(result.page, { direction, silent, preserveWindow, beforeApply });
          return;
        }
        // The production shell contains no private room metadata or bodies.
        // Its first protected GET validates the original context and supplies
        // the latest page once; subsequent checks reconcile retained content.
        if (!state.room || requiresInitialRead) {
          const page = await transport.read(unreadAfter ? { after: unreadAfter } : {}, controller.signal);
          if (!current(epoch) || controller.signal.aborted) return;
          if (projectionEpoch !== contentEpoch) { queueHistory({ direction, silent, preserveWindow, beforeApply }); return; }
          confirmQuotes(source);
          replace(page);
          publish({ access: "ready", historyLoading: false, error: "", notice: "Messages loaded." });
          return;
        }
        let continuationPage: RoomMessagePage | null = null;
        const requested = new Set(allIds());
        const authority = await transport.authority([...requested], controller.signal,replyTargetId);
        if (!current(epoch) || controller.signal.aborted) return;
        if (projectionEpoch !== contentEpoch) { queueHistory({ direction, silent, preserveWindow, beforeApply }); return; }
        if (silent && beforeApply) { preserveWindow = beforeApply(); if (!preserveWindow) readingOlder = false; }
        const allowed = new Set(authority.allowedIds);
        confirmQuotes(source);
        updateRetained((authority.updatedMessages ?? []).filter(message => allowed.has(message.id)));
        applyReplySelection(authority.replyTarget,selectionVersion,replyTargetId);
        blocks = blocks.map(block => ({ ...block, items: block.items.filter(message => allowed.has(message.id)) }));
        const sameVisibility = authority.visibilityKey === visibilityKey;
        const lateOwn = () => sameVisibility ? state.ownMessages.filter(message => !requested.has(message.id)) : [];
        publish({ historyAuthority: historyAuthority(sameVisibility && direction !== "initial", requested, allowed),
          room: authority.room, messages: unique(blocks.flatMap(block => block.items)), ownMessages: state.ownMessages.filter(message => allowed.has(message.id) || sameVisibility && !requested.has(message.id)) });
        if (authority.visibilityKey !== visibilityKey || direction === "initial") {
          requiresInitialRead = true;
          blocks = []; publish({ messages: [], ownMessages: lateOwn() });
          const page = await transport.read(unreadAfter ? { after: unreadAfter } : {}, controller.signal);
          if (!current(epoch) || controller.signal.aborted) return;
          if (projectionEpoch !== contentEpoch) { queueHistory({ direction, silent, preserveWindow, beforeApply }); return; }
          replace(page, sameVisibility && page.visibilityKey === visibilityKey ? lateOwn() : []);
        } else if (direction !== "verify" && !(silent && preserveWindow && state.livePending)) {
          const cursor = direction === "older" ? state.olderCursor : state.newerCursor;
          if (direction !== "older" || cursor) {
            const known = new Set(state.messages.map(message => message.id));
            let page = await transport.read(cursor ? direction === "older" ? { before: cursor } : { after: cursor } : {}, controller.signal);
            if (!current(epoch) || controller.signal.aborted) return;
            if (projectionEpoch !== contentEpoch) { queueHistory({ direction, silent, preserveWindow, beforeApply }); return; }
            if (silent && beforeApply) { preserveWindow = beforeApply(); if (!preserveWindow) readingOlder = false; }
            validateProgress(page, known, silent || recoveringRead);
            if (page.visibilityKey !== visibilityKey) {
              publish({ historyAuthority: state.historyAuthority + 1 });
              requiresInitialRead = true;
              blocks = []; publish({ messages: [], ownMessages: [] });
              page = await transport.read({}, controller.signal);
              if (!current(epoch) || controller.signal.aborted) return;
              if (projectionEpoch !== contentEpoch) { queueHistory({ direction, silent, preserveWindow, beforeApply }); return; }
              replace(page);
            } else if (direction === "newer" && silent && (readingOlder || readingUnread || preserveWindow) && state.messages.length + state.ownMessages.length + page.items.filter(item => !state.messages.some(existing => existing.id === item.id)).length > maximum) {
              // Retain the reader's bounded history/anchor rather than evicting
              // it during a burst. The original cursor remains reachable;
              // Jump to latest performs a deliberate latest-page replacement.
              publish({ room: page.room, livePending: true });
            } else if (!cursor) replace(page, lateOwn()); else apply(page, direction);
            continuationPage = page;
          }
        }
        if (current(epoch)) {
          publish({ access: "ready", historyLoading: false, error: "", notice: direction === "verify" ? "Room access checked." : "Messages updated." });
          if (continuationPage) continueAutomatic(continuationPage, { direction, silent, preserveWindow, beforeApply });
        }
    } catch (error) {
      if (!current(epoch)) return;
      if (fatal(error)) deny();
      else if (error instanceof RoomChatRequestError && error.status === 429 && error.code === "RATE_LIMITED") {
        readCooldownUntil = clock.now() + Math.max(1_000, Math.min(300_000, Number.isFinite(error.retryAfterMs) ? error.retryAfterMs : roomRetryFallbackMs));
        recoveringRead = true;
        queueHistory({ direction, silent, preserveWindow, beforeApply }, true);
        // A routine rate limit does not invalidate already checked authority.
        // A permission signal conceals first, so that path remains masked.
        publish({ access: silent && state.access === "ready" ? "ready" : "temporary", historyLoading: false,
          error: "", notice: "Message updates are paused briefly. They will catch up automatically." });
      } else { pendingHistory = null; deferredNewer = null; recoveringRead = false; temporary(); }
    } finally { requests.delete(controller); retainModeration(); }
  };
  const scheduleReadRecovery = () => {
    if (readTimer !== undefined || !pendingHistory || stopped || state.access === "denied") return;
    const epoch = generation;
    readTimer = clock.setTimeout(() => {
      readTimer = undefined;
      if (!current(epoch)) return;
      const intent = pendingHistory;
      if (intent) void verifyHistory(intent.direction, intent.silent, intent.preserveWindow, intent.beforeApply);
    }, Math.max(0, Math.max(readCooldownUntil, pendingHistory.silent ? automaticNextAt : 0) - clock.now()));
  };
  const verifyHistory = (direction: HistoryIntent["direction"], silent = false, preserveWindow = false, beforeApply?: () => boolean): Promise<void> => {
    if (state.access === "denied" || stopped) return Promise.resolve();
    if (!activeHistory && !pendingHistory && !deferredNewer) automaticPages = 0;
    queueHistory({ direction, silent, preserveWindow, beforeApply });
    if (!pendingHistory) return Promise.resolve();
    armSendCooldown();
    if (activeHistory) return activeHistory;
    if (clock.now() < Math.max(readCooldownUntil, pendingHistory.silent ? automaticNextAt : 0)) { scheduleReadRecovery(); return Promise.resolve(); }
    if (readTimer !== undefined) { clock.clearTimeout(readTimer); readTimer = undefined; }
    const epoch = generation;
    const work = async () => {
      // One primary intent and one coalesced live follow-up bound pending work.
      while (pendingHistory && current(epoch) && clock.now() >= Math.max(readCooldownUntil, pendingHistory.silent ? automaticNextAt : 0)) {
        const intent = pendingHistory; pendingHistory = null;
        await performHistory(intent);
        if (current(epoch) && state.access === "ready" && !pendingHistory && deferredNewer) {
          pendingHistory = deferredNewer; deferredNewer = null;
        }
      }
    };
    const active = work().finally(() => {
      if (activeHistory === active) { activeHistory = null; if (current(epoch)) scheduleReadRecovery(); }
    });
    activeHistory = active;
    return active;
  };
  const submit = async (attempt: ChatAttempt) => {
    if (stopped || sending || state.access !== "ready" || !state.room?.canSend) return;
    if (attempt.attachmentIds?.length && !state.room.attachmentLimits) return;
    const applicablePause = duplicatePause ? normalizeChatContent(attempt.body) === duplicatePause.body ? duplicatePause.until : null : state.sendCooldownUntil;
    if (applicablePause !== null && clock.now() < applicablePause) {
      publish({ notice: "Please wait briefly, then choose Send message to try again." }); return;
    }
    if (state.rejected.length >= maximumRejectedMessages && !state.failed.some(item => item.id === attempt.id)) {
      publish({ error: `You have ${maximumRejectedMessages} rejected messages to recover. Restore or dismiss one before sending another message.` }); return;
    }
    if (state.ownMessages.length >= 20) { publish({ error: "Load newer messages before sending another message." }); return; }
    const epoch = generation, projectionEpoch = contentEpoch;
    const retrying = state.failed.includes(attempt);
    const source = subscriptionEpoch;
    if (!retrying) owners.set(attempt, {draft: draftVersion, selection: replyVersion});
    const controller = new AbortController(); requests.add(controller); sending = true; activeAttempt = attempt;
    publish({ sending: true, error: "", notice: "", sendFailure: null });
    try {
      const result = await transport.send(attempt, controller.signal);
      if (!current(epoch) || controller.signal.aborted) return;
      const stale = source !== subscriptionEpoch || projectionEpoch !== contentEpoch;
      const confirmed=state.messages.find(item=>item.id===result.message.id);
      const message = stale && confirmed ? confirmed : protect(stale ? concealQuote(result.message) : result.message, projectionEpoch);
      // A late send can confirm persistence without replacing a newer projection.
      if (!stale) updateRetained([message]);
      // Persisted is a terminal send outcome. History retrieval has its own
      // lifecycle and must never put an acknowledged message back in retry.
      activeAttempt = null; sending = false;
      // A replay can identify a saved message older than this retained window.
      // Only the canonical retrieval cursor may place that historical message;
      // appending it as a fresh bubble would put an old message below newer ones.
      const own = result.idempotent || state.messages.some(item => item.id === message.id) ? state.ownMessages : unique([...state.ownMessages, message]);
      const clearComposer = ownsComposer(attempt);
      owners.delete(attempt);
      if (clearComposer) replyVersion++;
      publish({ sentAttachments:attempt.attachmentIds, ownMessages: own, failed: state.failed.filter(failed => failed.id !== attempt.id), sending: false,
        ...(clearComposer ? {draft:"",replyTarget:null,mentions:[],mentionsInvalidated:false} : {}),
        movement: "sent", revision: state.revision + 1, notice: "Message sent." });
      trim("oldest");
    } catch (error) {
      if (!current(epoch)) return;
      const kind = roomChatSendFailure(error);
      if (kind === "access-lost") { deny(); return; }
      const unknown = kind === "unknown" || kind === "infrastructure";
      const failed = !unknown || state.failed.some(item => item.id === attempt.id) ? state.failed : [...state.failed, attempt];
      const sameSelection = ownsSelection(attempt);
      const recoverInPlace = !retrying && !unknown && sameSelection && !state.replyInvalidated && state.draft === "";
      const needsRecovery = !unknown && !retrying && state.draft !== attempt.body && !recoverInPlace;
      const owned=ownsComposer(attempt);
      if (!unknown && !retrying) owners.delete(attempt);
      const rejected = needsRecovery && !state.rejected.some(item => item.id === attempt.id)
        ? [...state.rejected, { ...attempt, kind: kind as RejectedChatAttempt["kind"] }] : state.rejected;
      const errors: Record<Exclude<RoomChatSendFailure, "access-lost">, string> = {
        unknown: "We couldn't confirm that the message was sent. Retry the same message to check it safely.",
        infrastructure: "We couldn't confirm that the message was sent. Retry the same message to check it safely.",
        validation: "This message could not be accepted. Review your text before sending it again.",
        "rate-limit": "Please wait briefly before sending again. Your text has been kept.",
        conflict: "This message request conflicts with a saved message. Edit your text before sending a new message.",
        "posting-restricted": "Posting is currently restricted. Your text has been kept.",
      };
      // A trusted rejection is not an unknown new submission. An earlier
      // unknown attempt being retried remains unresolved until an ACK arrives.
      activeAttempt = null; sending = false;
      publish({ failed, rejected, ...(recoverInPlace ? {draft:attempt.body,...(attempt.mentions?{mentionsInvalidated:true}:{})} : {}),
        error: (error instanceof RoomChatRequestError ? contentRejectionMessage(error.code) ?? errors[kind] : errors[kind]) + (needsRecovery ? " Your submitted text is available under Rejected messages; your newer draft is unchanged." : ""), sendFailure: kind, sending: false });
      if(error instanceof RoomChatRequestError&&["REPLY_TARGET_UNAVAILABLE","REPLIES_DISABLED"].includes(error.code)){
        if (sameSelection && state.replyTarget && state.replyTarget.id === attempt.replyToMessageId) {
          replyVersion++;
          publish({replyTarget:null,replyInvalidated:true,error:"This message is no longer available to reply to. Your text has been kept. Choose another original or cancel the reply before sending."});
        } else publish({error:"The original for the earlier message is unavailable. Your current draft is unchanged."});
      }
      if(error instanceof RoomChatRequestError && error.code==="MENTION_UNAVAILABLE"){
        if(owned)publish({mentions:[],mentionsInvalidated:true,error:"One or more mentions are unavailable. Remove or reselect them."});
        else publish({error:"An earlier mention is unavailable. Your current draft is unchanged."});
      }
      if (kind === "rate-limit") {
        const until = clock.now() + (error instanceof RoomChatRequestError ? error.retryAfterMs : roomRetryFallbackMs);
        duplicatePause = error instanceof RoomChatRequestError && error.code === "SPAM_DUPLICATE" ? { body: normalizeChatContent(attempt.body), until } : null;
        publish({ sendCooldownUntil: duplicatePause && normalizeChatContent(state.draft) !== duplicatePause.body ? null : until,
          notice: duplicatePause && normalizeChatContent(state.draft) !== duplicatePause.body ? "The repeated message is paused. Your different draft can be sent." : "Sending is paused briefly. Choose Send message when the pause ends; nothing will be sent automatically." });
        armSendCooldown();
      }
      if (kind === "posting-restricted") await verifyHistory("verify", true);
      return;
    } finally {
      requests.delete(controller);
      retainModeration();
      if (current(epoch) && activeAttempt?.id === attempt.id) { sending = false; activeAttempt = null; publish({ sending: false }); }
    }
    // Fetch from the canonical history cursor. History failure cannot
    // reclassify a confirmed send as uncertain.
    if (current(epoch)) await verifyHistory("newer", true);
  };
  return Object.freeze({
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => state,
    getServerSnapshot: () => state,
    verify: (preserveWindow = false) => verifyHistory("verify", false, preserveWindow),
    refresh: () => { readingOlder = false; readingUnread = false; return verifyHistory("newer"); },
    reconcileLive: (preserveWindow = false, beforeApply?: () => boolean) => verifyHistory("newer", true, preserveWindow, beforeApply),
    retireMentions(){
      if(stopped||state.access==="denied")return false;
      // Disabling creation leaves stored mentions readable. A held history or
      // send response can introduce the first visible label after this reset.
      if (!requests.size && !state.messages.some(m=>m.mentions?.length) && !state.ownMessages.some(m=>m.mentions?.length)) {
        if (state.room?.mentionsEnabled || state.mentions.length) {
          publish({mentions:[], mentionsInvalidated:state.mentionsInvalidated || !!state.mentions.length,
            mentionEpoch:state.mentionEpoch+1});
        }
        return false;
      }
      subscriptionEpoch++;
      const hide=(m:RoomChatMessage)=>m.mentions?{...m,mentions:undefined}:m;
      blocks=blocks.map(block=>({...block,items:block.items.map(hide)}));
      publish({messages:state.messages.map(hide),ownMessages:state.ownMessages.map(hide),
        mentions:[],mentionsInvalidated:state.mentionsInvalidated||!!state.mentions.length,
        mentionEpoch:state.mentionEpoch+1,quotesReady:false});
      return true;
    },
    subscriptionChanged(connected: boolean) {
      if (stopped || state.access === "denied" || subscribed === connected) return;
      subscribed = connected;
      subscriptionEpoch++;
      if (connected) return;
      // Keep ordinary HTTP traffic, read checkpoints and in-flight sends alive.
      // Scrub the backing blocks as well as both rendered collections.
      publish({...concealReplies(), movement:"none", revision:state.revision + 1});
    },
    contentChanged(reset = false) {
      // Reject in-flight snapshots, including delayed quoted parents.
      contentEpoch++;
      if (!reset) return;
      blocks = blocks.map(block => ({ ...block, items: block.items.map(withoutAttachments) }));
      publish({
        messages: state.messages.map(withoutAttachments),
        ownMessages: state.ownMessages.map(withoutAttachments),
      });
    },
    originalUnavailable(id:string){
      // A current target-specific denial is not a moderation revision. Fence
      // older HTTP projections, then recover through the ordinary bounded read.
      contentEpoch++;
      const hide=(m:RoomChatMessage)=>m.replyTo?.status==="available"&&m.replyTo.id===id?concealQuote(m):m;
      blocks=blocks.map(b=>({...b,items:b.items.filter(m=>m.id!==id).map(hide)}));
      const selected=state.replyTarget?.id===id;if(selected)replyVersion++;
      publish({messages:state.messages.filter(m=>m.id!==id).map(hide),ownMessages:state.ownMessages.filter(m=>m.id!==id).map(hide),...(selected?{replyTarget:null,replyInvalidated:true}:{}),movement:"none",revision:state.revision+1});
    },
    moderated(value: { messageId: string; revision: string; removed: boolean }) {
      if (stopped || state.access === "denied" || !/^[1-9][0-9]{0,18}$/.test(value.revision) || BigInt(value.revision) > BigInt("9223372036854775807")) return;
      const revision = BigInt(value.revision), existing = moderation.get(value.messageId);
      const currentMessage = [...state.messages, ...state.ownMessages].find(message => message.id === value.messageId);
      if (existing && revision <= existing.revision || currentMessage && revision <= projectionRevision(currentMessage)) return;
      rememberModeration(value.messageId, revision, value.removed);
      // A restore signal carries no body. Conceal old cached text until a fresh
      // canonical projection at this revision authorises its exact contents.
      // The removed original might have supplied the only visible proof of
      // authorship for another message's mention. Re-project on the next read.
      const mayHaveMentions=requests.size>0 || [...state.messages,...state.ownMessages].some(m=>m.mentions?.length);
      if(mayHaveMentions)subscriptionEpoch++;
      const hide = (message: RoomChatMessage) => message.id === value.messageId ? redact(message, revision)
        : message.mentions ? {...message,mentions:undefined} : message;
      const hideReferences=(m:RoomChatMessage)=>m.replyTo?.status==="available"&&m.replyTo.id===value.messageId?concealQuote(hide(m)):hide(m);
      blocks = blocks.map(block => ({ ...block, items: block.items.map(hideReferences) }));
      const selection=state.replyTarget?.id===value.messageId;if(selection)replyVersion++;
      const retireSelection=value.removed && state.mentions.some(item=>!currentMessage||item.label===currentMessage.displayName);
      publish({ mentionEpoch:state.mentionEpoch+1,...(mayHaveMentions?{quotesReady:false}:{}),
        ...(retireSelection?{mentions:[],mentionsInvalidated:true}:{}), messages: state.messages.map(hideReferences), ownMessages: state.ownMessages.map(hideReferences), movement: "none", revision: state.revision + 1,...(selection?{replyTarget:null,replyInvalidated:true}:{}) });
    },
    older: () => { readingOlder = true; recoveringRead = false; return verifyHistory("older"); },
    latest: () => { unreadAfter = null; readingUnread = false; readingOlder = false; recoveringRead = false; return verifyHistory("initial"); },
    unread: (after: string | null) => { unreadAfter = after; readingUnread = after !== null; readingOlder = after !== null; recoveringRead = false; return verifyHistory("initial"); },
    conceal,
    announce(message: string) { if (state.access === "ready") publish({ notice: message, error: "" }); },
    temporary,
    deny,
    setDraft(draft:string,range?:EditRange){
      if(state.access!=="ready")return;
      const {mentions,invalidated}=reconcileSelections(state.draft,draft,state.mentions,range);
      publish({draft,mentions,mentionsInvalidated:!!draft && (state.mentionsInvalidated || invalidated),error:"",...(duplicatePause?{notice:""}:{})});
    },
    selectMention(range:EditRange,option:MentionOption){
      if(!state.room?.mentionsEnabled||!state.room.canSend||!state.quotesReady||state.access!=="ready"||state.mentionsInvalidated)return;
      const {draft,mentions,caret}=insertMention(state.draft,state.mentions,range,option);
      const error=mentionLimitError(mentions,state.room.mentionRecipientLimit);
      if(error || [...draft].length>10000){publish({error:error || "Use up to 10,000 characters."});return;}
      publish({draft,mentions,error:"",notice:"Mention selected."});
      return caret;
    },
    removeMention(index:number){
      const item=state.mentions[index];
      if(!item)return;
      const draft=state.draft.slice(0,item.start)+state.draft.slice(item.end);
      publish({draft,error:"",mentions:editSelections(state.draft,draft,state.mentions,item)});
    },
    clearInvalidMentions(){draftVersion++;publish({mentionsInvalidated:false,error:"",notice:"Unavailable mentions cleared. Review the remaining text and selections."});},
    selectReply(message:RoomChatMessage){
      if(stopped||state.access!=="ready"||!state.quotesReady||!state.room?.canSend||!state.room.repliesEnabled)return false;
      const safe=protect(message);if(safe.removed)return false;replyVersion++;
      publish({replyTarget:{status:"available",id:safe.id,displayName:safe.displayName,preview:roomReplyPreview((safe.attachments?.length?"[Attachment] ":"")+safe.body)||"Message unavailable",moderationRevision:safe.moderationRevision??"0"},replyInvalidated:false,error:"",notice:"Reply selected. Your draft is unchanged.",revision:state.revision+1});return true;
    },
    cancelReply(){replyVersion++;publish({replyTarget:null,replyInvalidated:false,notice:"Reply cancelled. Your draft is unchanged.",revision:state.revision+1});},
    send(attachmentIds:readonly string[] = []) {
      if(state.mentionsInvalidated){publish({error:"Clear unavailable mentions before sending."});return Promise.resolve();}
      if(state.replyInvalidated){publish({error:"The original message is unavailable. Choose another original or cancel the reply before sending."});return Promise.resolve();}
      if ((!state.draft.trim() && !attachmentIds.length) || [...state.draft].length > 10000 || /\u0000|\p{Cs}/u.test(state.draft)) { publish({ error: "Enter a message of up to 10,000 characters." }); return Promise.resolve(); }
      const unresolved = state.failed.find(item => item.body === state.draft && (item.attachmentIds??[]).join()===attachmentIds.join() && sameMentions(item.mentions,state.mentions) && item.replyToMessageId === state.replyTarget?.id);
      if (unresolved) {
        if (ownsComposer(unresolved)) return submit(unresolved);
        publish({error:"This matches an unconfirmed message. Choose Retry message to check it, or Dismiss reminder before sending a new copy."});
        return Promise.resolve();
      }
      const limitError=mentionLimitError(state.mentions,state.room?.mentionRecipientLimit);
      if(limitError){publish({error:limitError});return Promise.resolve();}
      if (state.failed.length >= 5) { publish({ error: "Retry your unconfirmed messages before sending another new message." }); return Promise.resolve(); }
      return submit({ id: uuid(), body: state.draft,...(attachmentIds.length?{attachmentIds:[...attachmentIds]}:{}),...(state.mentions.length?{mentions:state.mentions.map(({start,end,reference})=>({start,end,reference}))}:{}),...(state.replyTarget?{replyToMessageId:state.replyTarget.id}:{}) });
    },
    retry(id: string) { const attempt = state.failed.find(item => item.id === id); return attempt ? submit(attempt) : Promise.resolve(); },
    restoreRejected(id: string): boolean {
      if (state.access !== "ready" || stopped) return false;
      const attempt = state.rejected.find(item => item.id === id);
      if (!attempt) return false;
      if (state.replyTarget && state.replyTarget.id !== attempt.replyToMessageId) {
        publish({error:"",notice:"Cancel the current reply before restoring text from another message."});
        return false;
      }
      if (state.mentions.length || state.draft && state.draft !== attempt.body) {
        publish({ error: "", notice: "Your current draft is unchanged. Copy the rejected text, or clear the editor before restoring it." }); return false;
      }
      const needsTarget=attempt.replyToMessageId!==undefined&&state.replyTarget===null;
      replyVersion++;
      publish({ draft: attempt.body,...(attempt.mentions?{mentionsInvalidated:true}:{}), rejected: state.rejected.filter(item => item.id !== id), error: "",...(needsTarget?{replyInvalidated:true}:{}), notice: "Rejected text restored. Review it and choose Send message when ready; nothing was sent automatically." }); return true;
    },
    dismissRejected(id: string) {
      if (state.access !== "ready" || stopped) return;
      publish({ rejected: state.rejected.filter(item => item.id !== id), error: "", notice: "Rejected text dismissed in this tab. No saved message was changed." });
    },
    dismissFailed(id: string) {
      if (activeAttempt?.id === id) return;
      const dismissed = state.failed.find(attempt => attempt.id === id);
      if (dismissed) owners.delete(dismissed);
      publish({ failed: state.failed.filter(attempt => attempt.id !== id), error: "", sendFailure: null,
        notice: "Unconfirmed attempt dismissed in this tab. It may already have been saved; dismissing it does not delete any saved message." });
    },
    stop() { deny(); postingExpiry.stop(); stopped = true; listeners.clear(); },
    postingDiagnostics: () => postingExpiry.diagnostics(),
    moderationDiagnostics: () => ({ retained: moderation.size, contentEpoch }),
  });
}
export type RoomChatController = ReturnType<typeof createRoomChatController>;
