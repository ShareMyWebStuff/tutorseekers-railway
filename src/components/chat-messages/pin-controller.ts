import { isPinList, type PinList, type PinCommand } from "../../../shared/chat-room-pins";
import { roomRetryAfterMs } from "./retry-after";

type Lane = "read" | "send";
type Deadlines = Record<Lane, number>;
type Status = { busy: boolean; feedback: string; failed: boolean; readBlocked: boolean; sendBlocked: boolean };
const idle: Status = { busy: false, feedback: "", failed: false, readBlocked: false, sendBlocked: false };

// Only deadlines survive remounts. Never persist content, contexts or selections.
// The scope is a session-specific digest, and admin and participant lanes differ.
const deadlines = new Map<string, Deadlines>();
function cooldowns(scope: string | undefined, clock:()=>number) {
  const local = { read: 0, send: 0 };
  function current() {
    if (!scope) return local;
    const saved = deadlines.get(scope);
    for (const lane of ["read", "send"] as const) {
      local[lane] = Math.max(local[lane], saved?.[lane] ?? 0);
      try {
        const stored = Number(sessionStorage.getItem(scope + lane));
        if (Number.isSafeInteger(stored) && stored <= clock() + 300_000) local[lane] = Math.max(local[lane], stored);
      } catch { /* Storage can be disabled. */ }
    }
    return local;
  }
  function defer(lane: Lane, value: string | null) {
    const now = clock();
    local[lane] = Math.max(current()[lane], now + roomRetryAfterMs(value, now));
    if (!scope) return;
    for (const [key, entry] of deadlines) if (Math.max(entry.read, entry.send) <= now) deadlines.delete(key);
    if (deadlines.size >= 32) deadlines.delete(deadlines.keys().next().value!);
    deadlines.set(scope, local);
    try { sessionStorage.setItem(scope + lane, String(local[lane])); } catch { /* In-memory fallback. */ }
  }
  return { current, defer };
}

// A request keeps its original IDs. Each slot lasts only as long as the
// message stays continuously displayed in this navigation.
export type RequestWindow = Readonly<{
  ids: readonly string[];
  navigation: string;
  slots: ReadonlyMap<string, symbol>;
}>;
type Options<List, Command> = {
  empty: List;
  scope?: string;
  manualReview?: boolean;
  reactions?: boolean;
  bookmarks?: boolean;
  // Only the saved collection has expiring pages. Run these hooks after
  // ownership checks, including the check after asynchronous body decoding.
  savedPage?: {
    now():number;
    recoverCursor(status:number,data:unknown):boolean;
    observe(list:List):"accept"|"retry"|"expired";
    cancel():void;
  };
  window?(): RequestWindow;
  compatible?(requested: RequestWindow, command?: Command): boolean;
  send(signal: AbortSignal, command?: Command, window?:RequestWindow): Promise<Response>;
  parse(data: unknown, window: RequestWindow | undefined, previous: List): List | undefined;
  accepts(list: List, command: Command): boolean;
  success(command:Command,changed:boolean):string | ((list:List)=>string);
};

// One owner for both reads and writes. Retiring the owner fences even fetch
// implementations that resolve after abort, including during body decoding.
export function pinRequests<List extends object, Command extends object>(options: Options<List, Command>) {
  const listeners = new Set<() => void>();
  const empty = { ...options.empty, ...idle };
  // Persist only the usual wall-time deadlines. While a collection is
  // mounted, advance the clock from one anchor so a system-time change
  // cannot release Retry-After early or turn it into a day-long lock.
  const monotonic=options.savedPage?.now;
  const anchor=monotonic ? Date.now()-monotonic() : 0;
  const clock=monotonic ? ()=>Math.floor(anchor+monotonic()) : ()=>Date.now();
  const limits = cooldowns(options.scope,clock);
  let state = empty, enabled = false, dirty = false, disposed = false;
  let invalidated = false, bookmarkRetry = false;
  let afterRead:((list:List)=>string)|undefined;
  let recoveringCursor=false;
  let unauthorized: (() => void) | undefined;
  let pending: { owner: AbortController; window?: RequestWindow; command?: Command } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wake: ReturnType<typeof setTimeout> | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  function update(changes: Partial<Status> | List) {
    state = { ...state, ...changes };
    for (const listener of listeners) listener();
  }
  function abort() {
    clearTimeout(timeout);
    const owner = pending?.owner;
    pending = undefined;
    owner?.abort();
  }
  function stop() {
    enabled = dirty = invalidated = bookmarkRetry = recoveringCursor = false;
    afterRead=undefined;
    options.savedPage?.cancel();
    clearTimeout(timer);
    clearTimeout(wake);
    timer = undefined;
    abort();
    update(empty);
  }
  function syncLimits() {
    clearTimeout(wake);
    const now = clock(), { read, send } = limits.current();
    const next = Math.min(read > now ? read : Infinity, send > now ? send : Infinity);
    if (enabled && Number.isFinite(next)) wake = setTimeout(syncLimits, next - now);
    if (state.readBlocked !== (read > now) || state.sendBlocked !== (send > now))
      update({ readBlocked: read > now, sendBlocked: send > now });
  }
  function refresh(delay = 150) {
    if (!enabled) return;
    if (pending) { dirty = true; return; }
    if (!timer) timer = setTimeout(() => {
      timer = undefined;
      void run();
    }, Math.max(delay, (options.reactions || options.bookmarks) && invalidated && !state.busy ? 600 : 0, limits.current().read - clock()));
  }
  function failure(write: boolean) {
    options.savedPage?.cancel();
    afterRead=undefined;
    update({ ...options.empty, busy: false, failed: true,
      feedback: write && options.bookmarks ? "Could not confirm the bookmark. Check your saved messages." : write && options.reactions ? "Could not confirm the reaction. Check the current selection." : write ? "Could not confirm the change. Check the current pins and try again." : "" });
  }
  async function run(command?: Command) {
    if (!enabled || pending) return;
    const window=options.window?.();
    if (window && !window.ids.length) return;
    const lane = command ? "send" : "read";
    syncLimits();
    if (limits.current()[lane] > clock()) {
      if (!command && !options.manualReview) refresh(0);
      return;
    }
    if (timer && command) dirty = true;
    clearTimeout(timer);
    timer = undefined;
    const refreshingHint = !command && invalidated;
    if (!command) invalidated = false;
    const owner = new AbortController();
    pending = { owner, window, command };
    const current = () => pending?.owner === owner && window?.navigation === options.window?.().navigation;
    timeout = setTimeout(() => {
      if (!current()) return;
      abort();
      failure(!!command);
      if (dirty || (command && (options.reactions || options.bookmarks))) { dirty = false; refresh(); }
    }, 10_000);
    if (command || options.manualReview) update({ busy: true, feedback: "" });
    try {
      const response = await options.send(owner.signal, command, window);
      if (!current()) return;
      const status = response.status;
      if (status === 401 || status === 403 || status === 404) {
        options.savedPage?.cancel();
        afterRead=undefined;
        recoveringCursor=false;
        dirty = !!command && status !== 401 && !options.manualReview;
        update({ ...options.empty, failed: true, busy: false, feedback: options.bookmarks ? "Saved messages are unavailable." : options.reactions ? "Reactions are unavailable." : "Pinned messages are unavailable." });
        if (status === 401) { stop(); unauthorized?.(); }
        return;
      }
      if (status === 429) {
        limits.defer(lane, response.headers.get("Retry-After"));
        syncLimits();
        // A hint arriving before or during a throttled read may withdraw
        // any card. Queue one reconciliation, never a retry loop.
        if (!command && (state.busy || refreshingHint || invalidated || options.bookmarks && !bookmarkRetry)) {
          options.savedPage?.cancel();
          if (options.bookmarks) bookmarkRetry = true;
          update(options.empty);
          dirty = true;
          invalidated = false;
        }
        update({ busy: false, failed: !command, feedback: "" });
        return;
      }
      const data = await response.json();
      if (!current()) return;
      if (!command) {
        bookmarkRetry = false;
        if (options.savedPage?.recoverCursor(status,data)) {
          options.savedPage.cancel();
          recoveringCursor=true;
          afterRead=undefined;
          update({...options.empty,feedback:"",failed:false,busy:false});
          dirty=true;
          return;
        }
        const list = response.ok && options.parse(data, window, state);
        if (!list) throw new Error("Unavailable");
        // Ordinary reaction bursts may continue indefinitely. Authority
        // invalidation uses retire(), which aborts even a decoding response.
        if (!dirty || options.reactions || (options.bookmarks && !invalidated)) {
          const decision=options.savedPage?.observe(list);
          if(decision==="retry"||decision==="expired"){
            dirty=decision==="retry";
            update({...options.empty,failed:!dirty,busy:false,feedback:""});
            return;
          }
          const feedback=recoveringCursor ? "Your saved messages have been refreshed. You are back on the first page."
            : afterRead?.(list);
          recoveringCursor=false;
          afterRead=undefined;
          update({ ...list, failed:false, busy:false, ...(feedback===undefined?{}:{feedback}) });
        }
        return;
      }
      const maximum = data?.error?.maximum;
      if (options.bookmarks && status===409 && data?.error?.code==="BOOKMARK_LIMIT" && Number.isInteger(maximum) && maximum>=1 && maximum<=1000) {
        update({busy:false,feedback:`You have reached your limit of ${maximum.toLocaleString("en-GB")} saved ${maximum===1?"message":"messages"}. Remove a saved message before saving another.`});
        dirty=true;
      } else if (options.reactions && status===409 && data?.error?.code==="REACTION_LIMIT" && Number.isInteger(maximum) && maximum>=1 && maximum<=6) {
        update({busy:false,feedback:`You can choose up to ${maximum} ${maximum===1?"reaction":"reactions"} per message.`});
        dirty=true;
      } else if (!options.reactions && !options.bookmarks && status === 409 && data?.error?.code === "PIN_LIMIT" && Number.isInteger(maximum) && maximum >= 1 && maximum <= 20) {
        update({ busy: false, feedback: `This room already has ${maximum} pinned ${maximum === 1 ? "message" : "messages"}. Unpin a message before pinning another.` });
      } else if (response.ok && data?.ok === true && typeof data.changed === "boolean") {
        dirty = !options.manualReview;
        if (options.manualReview) update(options.empty);
        const feedback=options.success(command,data.changed);
        afterRead=typeof feedback==="function" ? feedback : undefined;
        update({busy:dirty,failed:false,feedback:typeof feedback==="string" ? feedback : ""});
      } else {
        failure(true);
        if (status === 409 && !options.manualReview) {
          if(options.bookmarks)update({feedback:"This bookmark has changed. Check its current state."});
          dirty = true;
        }
      }
    } catch {
      if (current()) {
        failure(!!command);
        if (command && !options.manualReview) dirty = true;
      }
    } finally {
      if (current()) {
        clearTimeout(timeout);
        pending = undefined;
        if (dirty) { dirty = false; refresh(); }
      }
    }
  }
  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => state, getServerSnapshot: () => empty,
    start(onUnauthorized?: () => void) {
      if (disposed) return;
      stop();
      enabled = true;
      unauthorized = onUnauthorized;
      syncLimits();
      if (!options.manualReview) return run();
    },
    stop,
    windowChanged(retain: (previous: List) => List, navigating: boolean) {
      if (!enabled || !options.window) return;
      const obsolete = navigating || !options.window().ids.length ||
        (pending && !(pending.window && options.compatible?.(pending.window, pending.command)));
      if (obsolete) {
        // Drop uncertain selections along with their owner. Never replay a write.
        abort();
        dirty = invalidated = false;
        afterRead=undefined;
        update({ ...(state.busy ? options.empty : retain(state)), busy: false, feedback: "", failed: false });
      } else {
        // Keep pending reads, mutations and their timeouts. refresh() either
        // sets the single dirty bit or keeps the existing scheduled deadline.
        update(retain(state));
      }
      if (options.window().ids.length) refresh();
      else { clearTimeout(timer); timer=undefined; }
    },
    dispose() { disposed = true; stop(); listeners.clear(); },
    retire() {
      if (!enabled) return;
      stop();
      enabled = true;
      syncLimits();
      if (!options.manualReview) refresh();
    },
    changed() {
      if (!enabled) return;
      // Hints carry neither a message ID nor a reason. During cooldown
      // withdraw the whole projection without bypassing the read deadline.
      invalidated = true;
      if (limits.current().read > clock()) {
        options.savedPage?.cancel();
        update(options.empty);
      }
      refresh();
    },
    retry: () => { if (!pending && (!options.manualReview || limits.current().read <= clock())) refresh(0); },
    submit(command: Command) {
      if (!enabled || state.busy || !options.accepts(state, command)) return;
      syncLimits();
      if (state.sendBlocked) return;
      afterRead=undefined;
      if (pending) { abort(); dirty = true; }
      return run(command);
    },
  };
}

export function createPinController(roomId: string, context: string, request: typeof fetch = fetch, scope?: string) {
  const controller = pinRequests<PinList, PinCommand>({
    empty: { items: [], revision: undefined }, scope: scope && "chat-pins:" + scope,
    send: (signal, command) => request(`/api/chat-rooms/${roomId}/pins`, {
      method: command ? "POST" : "GET", cache: "no-store", credentials: "same-origin", redirect: "error",
      headers: { "X-Chat-Context": context, ...(command ? { "Content-Type": "application/json" } : {}) },
      body: command ? JSON.stringify(command) : undefined, signal
    }),
    parse(data) {
      if (data && typeof data === "object" && "ok" in data && data.ok === true && "pins" in data && isPinList(data.pins))
        return { items: data.pins.items, revision: data.pins.revision };
    },
    accepts: (list, command) => !!list.revision && command.revision === list.revision,
    success: command => command.pinned ? "Message pinned." : "Message unpinned.",
  });
  return {
    ...controller,
    toggle(messageId: string) {
      const { revision, items } = controller.getSnapshot();
      if (revision) return controller.submit({ messageId, pinned: !items.some(item => item.id === messageId), revision });
    }
  };
}
export type PinController = ReturnType<typeof createPinController>;
