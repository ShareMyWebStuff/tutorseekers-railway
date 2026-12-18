import type { RoomChatBootstrap, RoomChatMessage, RoomChatRoom, RoomMessagePage, RoomMessageSendResult, RoomMessageVisibility } from "@/lib/chat-rooms/message-types";

export class RoomChatRequestError extends Error {
  constructor(readonly status: number, readonly code = "UNAVAILABLE") { super("Room chat request failed."); }
}
export type ChatAttempt = Readonly<{ id: string; body: string }>;
type Block = Readonly<{ items: readonly RoomChatMessage[]; before: string | null; after: string | null }>;
export type RoomChatState = Readonly<{
  access: "checking" | "ready" | "temporary" | "denied";
  room: RoomChatRoom | null; messages: readonly RoomChatMessage[]; ownMessages: readonly RoomChatMessage[];
  draft: string; failed: readonly ChatAttempt[]; sending: boolean; historyLoading: boolean; livePending: boolean;
  olderCursor: string | null; newerCursor: string | null; hasMoreNewer: boolean;
  error: string; notice: string; revision: number; movement: "initial" | "older" | "newer" | "sent" | "none";
}>;
export type ChatTransport = Readonly<{
  read(query: Readonly<{ before?: string; after?: string }>, signal: AbortSignal): Promise<RoomMessagePage>;
  authority(ids: readonly string[], signal: AbortSignal): Promise<RoomMessageVisibility>;
  send(attempt: ChatAttempt, signal: AbortSignal): Promise<RoomMessageSendResult>;
}>;
const maximum = 200;
const blockFor = (page: RoomMessagePage): Block => ({ items: page.items, before: page.rangeBeforeCursor, after: page.rangeAfterCursor });
const unique = (items: readonly RoomChatMessage[]) => [...new Map(items.map(message => [message.id, message])).values()];
const fatal = (error: unknown) => error instanceof RoomChatRequestError && ([401, 404].includes(error.status) || (error.status === 403 && error.code !== "POSTING_FORBIDDEN") || (error.status === 409 && error.code !== "IDEMPOTENCY_CONFLICT"));

/** A bounded, contiguous server-ordered window. Whole-block range checkpoints
 * keep evicted history reachable in both directions. Send acknowledgements are
 * separate and never become an incremental retrieval frontier. */
export type RoomChatSeed = Pick<RoomChatBootstrap, "context" | "departure"> & Partial<Pick<RoomChatBootstrap, "room" | "page">>;
export function createRoomChatController(initial: RoomChatSeed, transport: ChatTransport, uuid = () => crypto.randomUUID()) {
  let blocks: Block[] = initial.page?.items.length ? [blockFor(initial.page)] : [];
  let visibilityKey = initial.page?.visibilityKey ?? "";
  let requiresInitialRead = false;
  let stopped = false, generation = 0, sending = false;
  let activeAttempt: ChatAttempt | null = null;
  let activeHistory: Promise<void> | null = null;
  let state: RoomChatState = {
    access: "checking", room: initial.room ?? null, messages: unique(initial.page?.items ?? []), ownMessages: [], draft: "", failed: [], sending: false, historyLoading: false, livePending: false,
    olderCursor: initial.page?.olderCursor ?? null, newerCursor: initial.page?.newerCursor ?? null, hasMoreNewer: initial.page?.hasMoreNewer ?? false,
    error: "", notice: "", revision: 0, movement: "initial",
  };
  const listeners = new Set<() => void>(), requests = new Set<AbortController>();
  const publish = (patch: Partial<RoomChatState>) => {
    if (stopped) return;
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };
  const current = (epoch: number) => !stopped && state.access !== "denied" && generation === epoch;
  const allIds = () => [...new Set([...state.messages, ...state.ownMessages].map(message => message.id))];
  const deny = () => {
    generation++; for (const request of requests) request.abort(); requests.clear(); blocks = [];
    sending = false; activeAttempt = null; activeHistory = null;
    publish({ access: "denied", room: null, messages: [], ownMessages: [], draft: "", failed: [], sending: false, historyLoading: false, livePending: false, olderCursor: null, newerCursor: null, hasMoreNewer: false, error: "", notice: "", revision: state.revision + 1 });
  };
  const conceal = () => {
    if (state.access === "denied" || stopped) return;
    generation++; for (const request of requests) request.abort(); requests.clear(); activeHistory = null; sending = false;
    const failed = activeAttempt && !state.failed.some(item => item.id === activeAttempt?.id) ? [...state.failed, activeAttempt] : state.failed;
    activeAttempt = null;
    publish({ access: "checking", failed, sending: false, historyLoading: false });
  };
  const temporary = (message = "We couldn't check room access just now. Your unsent text has been kept in this tab.") => {
    if (state.access !== "denied") publish({ access: "temporary", error: message, historyLoading: false });
  };
  const trim = (edge: "oldest" | "newest") => {
    const size = () => blocks.reduce((sum, block) => sum + block.items.length, 0) + state.ownMessages.length;
    let clipped = false;
    while (size() > maximum && blocks.length > 1) { if (edge === "oldest") blocks.shift(); else blocks.pop(); clipped = true; }
    publish({ messages: unique(blocks.flatMap(block => block.items)),
      ...(clipped && edge === "oldest" ? { olderCursor: blocks[0]?.before ?? null } : {}),
      ...(clipped && edge === "newest" ? { newerCursor: blocks.at(-1)?.after ?? null, hasMoreNewer: true } : {}),
    });
  };
  const replace = (page: RoomMessagePage) => {
    blocks = page.items.length ? [blockFor(page)] : []; visibilityKey = page.visibilityKey;
    requiresInitialRead = false;
    publish({ room: page.room, messages: unique(page.items), ownMessages: [], olderCursor: page.olderCursor, newerCursor: page.newerCursor, hasMoreNewer: page.hasMoreNewer, livePending: false, movement: "initial", revision: state.revision + 1 });
  };
  const apply = (page: RoomMessagePage, direction: "older" | "newer") => {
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
  const verifyHistory = (direction: "verify" | "older" | "newer" | "initial", silent = false, preserveWindow = false, beforeApply?: () => boolean): Promise<void> => {
    if (state.access === "denied" || stopped) return Promise.resolve();
    // A focus check or send reconciliation arriving during a history request
    // must run afterwards; returning the earlier promise could skip the newer
    // permission check or the peer messages that preceded a saved own message.
    if (activeHistory) { const queuedGeneration = generation; return activeHistory.then(() => generation === queuedGeneration ? verifyHistory(direction, silent, preserveWindow, beforeApply) : undefined); }
    const epoch = generation;
    const controller = new AbortController(); requests.add(controller);
    // Routine live reconciliation keeps the mounted composer and focus intact.
    // Policy signals conceal synchronously before invoking the same operation.
    if (!silent || state.access !== "ready") publish({ access: "checking", historyLoading: true, error: "", notice: "" });
    const work = (async () => {
      try {
        // The production shell contains no private room metadata or bodies.
        // Its first protected GET validates the original context and supplies
        // the latest page once; subsequent checks reconcile retained content.
        if (!state.room || requiresInitialRead) {
          const page = await transport.read({}, controller.signal);
          if (!current(epoch) || controller.signal.aborted) return;
          replace(page);
          publish({ access: "ready", historyLoading: false, error: "", notice: "Messages loaded." });
          return;
        }
        const authority = await transport.authority(allIds(), controller.signal);
        if (!current(epoch) || controller.signal.aborted) return;
        if (silent && beforeApply) preserveWindow = beforeApply();
        const allowed = new Set(authority.allowedIds);
        blocks = blocks.map(block => ({ ...block, items: block.items.filter(message => allowed.has(message.id)) }));
        publish({ room: authority.room, messages: unique(blocks.flatMap(block => block.items)), ownMessages: state.ownMessages.filter(message => allowed.has(message.id)) });
        if (authority.visibilityKey !== visibilityKey || direction === "initial") {
          requiresInitialRead = true;
          blocks = []; publish({ messages: [], ownMessages: [] });
          const page = await transport.read({}, controller.signal);
          if (!current(epoch) || controller.signal.aborted) return;
          replace(page);
        } else if (direction !== "verify" && !(silent && preserveWindow && state.livePending)) {
          const cursor = direction === "older" ? state.olderCursor : state.newerCursor;
          if (direction !== "older" || cursor) {
            let page = await transport.read(cursor ? direction === "older" ? { before: cursor } : { after: cursor } : {}, controller.signal);
            if (!current(epoch) || controller.signal.aborted) return;
            if (silent && beforeApply) preserveWindow = beforeApply();
            if (page.visibilityKey !== visibilityKey) {
              requiresInitialRead = true;
              blocks = []; publish({ messages: [], ownMessages: [] });
              page = await transport.read({}, controller.signal);
              if (!current(epoch) || controller.signal.aborted) return;
              replace(page);
            } else if (silent && preserveWindow && direction === "newer" && state.messages.length + state.ownMessages.length + page.items.filter(item => !state.messages.some(existing => existing.id === item.id)).length > maximum) {
              // Retain the reader's bounded history/anchor rather than evicting
              // it during a burst. The original cursor remains reachable;
              // Jump to latest performs a deliberate latest-page replacement.
              publish({ room: page.room, livePending: true });
            } else if (!cursor) replace(page); else apply(page, direction);
          }
        }
        if (current(epoch)) publish({ access: "ready", historyLoading: false, error: "", notice: direction === "verify" ? "Room access checked." : "Messages updated." });
      } catch (error) {
        if (!current(epoch)) return;
        if (fatal(error)) deny(); else temporary();
      } finally { requests.delete(controller); }
    })();
    const active = work.finally(() => { if (activeHistory === active) activeHistory = null; });
    activeHistory = active;
    return activeHistory;
  };
  const submit = async (attempt: ChatAttempt, submittedDraft: string | null) => {
    if (stopped || sending || state.access !== "ready" || !state.room?.canSend) return;
    if (state.ownMessages.length >= 20) { publish({ error: "Load newer messages before sending another message." }); return; }
    const epoch = generation;
    const controller = new AbortController(); requests.add(controller); sending = true; activeAttempt = attempt;
    publish({ sending: true, error: "", notice: "" });
    try {
      const result = await transport.send(attempt, controller.signal);
      if (!current(epoch) || controller.signal.aborted) return;
      // A replay can identify a saved message older than this retained window.
      // Only the canonical retrieval cursor may place that historical message;
      // appending it as a fresh bubble would put an old message below newer ones.
      const own = result.idempotent || state.messages.some(message => message.id === result.message.id) ? state.ownMessages : unique([...state.ownMessages, result.message]);
      publish({ ownMessages: own, failed: state.failed.filter(failed => failed.id !== attempt.id),
        draft: submittedDraft !== null && state.draft === submittedDraft ? "" : state.draft,
        movement: "sent", revision: state.revision + 1, notice: "Message sent." });
      trim("oldest");
      // The acknowledgement is deliberately not a history cursor. Fetch from
      // the last retrieved frontier, including any intervening peer messages.
      await verifyHistory("newer");
    } catch (error) {
      if (!current(epoch)) return;
      if (fatal(error)) { deny(); return; }
      const failed = state.failed.some(item => item.id === attempt.id) ? state.failed : [...state.failed, attempt];
      publish({ failed, error: error instanceof RoomChatRequestError && error.code === "IDEMPOTENCY_CONFLICT"
        ? "This message request conflicts with a saved message. Edit your text before sending a new message."
        : "We couldn't confirm that the message was sent. Retry the same message to check it safely." });
      if (error instanceof RoomChatRequestError && error.code === "POSTING_FORBIDDEN") await verifyHistory("verify");
    } finally { requests.delete(controller); if (current(epoch)) { sending = false; activeAttempt = null; publish({ sending: false }); } }
  };
  return Object.freeze({
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => state,
    getServerSnapshot: () => state,
    verify: () => verifyHistory("verify"),
    refresh: () => verifyHistory("newer"),
    reconcileLive: (preserveWindow = false, beforeApply?: () => boolean) => verifyHistory("newer", true, preserveWindow, beforeApply),
    older: () => verifyHistory("older"),
    latest: () => verifyHistory("initial"),
    conceal,
    announce(message: string) { if (state.access === "ready") publish({ notice: message }); },
    temporary,
    deny,
    setDraft(draft: string) { if (state.access === "ready") publish({ draft, error: "" }); },
    send() {
      if (!state.draft.trim() || [...state.draft].length > 10000 || /\u0000|\p{Cs}/u.test(state.draft)) { publish({ error: "Enter a message of up to 10,000 characters." }); return Promise.resolve(); }
      if (state.failed.length >= 5 && !state.failed.some(attempt => attempt.body === state.draft)) { publish({ error: "Retry your unconfirmed messages before sending another new message." }); return Promise.resolve(); }
      const attempt = state.failed.find(item => item.body === state.draft) ?? { id: uuid(), body: state.draft };
      return submit(attempt, state.draft);
    },
    retry(id: string) { const attempt = state.failed.find(item => item.id === id); return attempt ? submit(attempt, state.draft === attempt.body ? state.draft : null) : Promise.resolve(); },
    stop() { deny(); stopped = true; listeners.clear(); },
  });
}
export type RoomChatController = ReturnType<typeof createRoomChatController>;
