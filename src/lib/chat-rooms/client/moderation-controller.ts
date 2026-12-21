import type { RoomModerationActionInput, RoomModerationCandidate, RoomModerationCaseDetail, RoomModerationEvidence, RoomModerationQueue, RoomModerationQueueInput, RoomModerationReporterDetails } from "../../../../shared/chat-room-moderation";
import { MessagingClientError, isAbort } from "../../messaging/client/errors";
import type { ModerationApi } from "./moderation-api";
import { StaleModerationCursorClientError } from "./moderation-api";

export type ModerationClientState = Readonly<{
  access: "checking" | "ready" | "temporary" | "denied";
  queue: RoomModerationQueue | null; detail: RoomModerationCaseDetail | null;
  evidence: RoomModerationEvidence | null; reporters: RoomModerationReporterDetails | null; candidates: readonly RoomModerationCandidate[];
  busy: "load" | "inspect" | "reporters" | "candidates" | "action" | null; error: string; notice: string;
}>;
export type ModerationClientClock = Readonly<{ now(): number; setTimeout(callback: () => void, ms: number): unknown; clearTimeout(id: unknown): void }>;
const defaultClock: ModerationClientClock = { now: () => performance.now(), setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms), clearTimeout: id => globalThis.clearTimeout(id as ReturnType<typeof setTimeout>) };
const empty: ModerationClientState = { access: "checking", queue: null, detail: null, evidence: null, reporters: null, candidates: [], busy: null, error: "", notice: "" };
const denied = (error: unknown) => error instanceof MessagingClientError && [401, 403, 404].includes(error.status);

/** Protected evidence has an independent generation from safe metadata work.
 * Security hints clear evidence immediately; ordinary updates retain running work
 * and a single fixed-deadline follow-up rather than starving its completion. */
export function createModerationController(options: { api: ModerationApi; caseId?: string; roomId?: string; query?: RoomModerationQueueInput; clock?: ModerationClientClock }) {
  let recoveringPagination = false, paginationNotice = false;
  const clock = options.clock ?? defaultClock, listeners = new Set<() => void>();
  let state = empty, active = false, suspended = false, generation = 0, sensitiveGeneration = 0;
  let query = options.query ?? { ...(options.roomId ? { roomId: options.roomId } : {}) };
  let timer: unknown = null, pending = false, metadata: AbortController | null = null, operation: AbortController | null = null;
  let cooldownUntil = 0;
  let reminderRevision = 0;
  const rateLimit = (error: unknown) => { if (error instanceof MessagingClientError && error.status === 429) cooldownUntil = Math.max(cooldownUntil, clock.now() + Math.max(1000, Math.min(300000, Number.isFinite(error.retryAfterMs) ? error.retryAfterMs : 1000))); };
  const publish = (patch: Partial<ModerationClientState>) => { if (!active) return; state = { ...state, ...patch }; for (const listener of listeners) listener(); };
  const clearSensitive = () => { sensitiveGeneration++; operation?.abort(); operation = null; publish({ evidence: null, reporters: null, candidates: [], busy: metadata ? "load" : null }); };
  const conceal = (confirmed: boolean) => {
    recoveringPagination = false; paginationNotice = false;
    generation++; sensitiveGeneration++; suspended = true; pending = false;
    metadata?.abort(); metadata = null; operation?.abort(); operation = null;
    if (timer !== null) clock.clearTimeout(timer); timer = null;
    publish({ ...empty, access: confirmed ? "denied" : "checking" });
  };
  const load = async () => {
    if (!active || suspended || metadata || operation) { if (active && !suspended) pending = true; return; }
    pending = false;
    const abort = new AbortController(), ownGeneration = generation, ownReminderRevision = reminderRevision; metadata = abort;
    publish({ busy: "load", error: "" });
    try {
      const result = options.caseId ? await options.api.detail(options.caseId, abort.signal, options.roomId) : await options.api.queue(query, abort.signal);
      if (!active || suspended || abort.signal.aborted || generation !== ownGeneration || metadata !== abort) return;
      if (ownReminderRevision !== reminderRevision) { pending = true; return; }
      publish({ access: "ready", ...(options.caseId ? { detail: result as RoomModerationCaseDetail } : { queue: result as RoomModerationQueue }), error: "",
        ...(recoveringPagination ? { notice: "The investigation list has changed. You have been returned to the first matching page." } : {}) });
      if (recoveringPagination) { recoveringPagination = false; paginationNotice = true; }
    } catch (error) {
      if (!active || abort.signal.aborted || generation !== ownGeneration || isAbort(error)) return;
      if (denied(error)) conceal(true);
      else if (error instanceof StaleModerationCursorClientError && query.cursor && !options.caseId) {
        recoveringPagination = true; paginationNotice = true;
        query = { ...query, cursor: undefined }; pending = true;
        publish({ queue: null, access: "checking", notice: "This report page changed. Returning to the first matching page." });
      }
      else { if (recoveringPagination) { recoveringPagination = false; paginationNotice = false; publish({ notice: "" }); } rateLimit(error); clearSensitive(); publish({ access: "temporary", error: error instanceof MessagingClientError && error.status === 429 ? "Report access is temporarily rate limited. Wait before refreshing." : "We couldn’t check report access. Your unsaved review text is kept in this tab. Try again." }); }
    } finally { if (metadata === abort) { metadata = null; publish({ busy: null }); if (pending) schedule(); } }
  };
  const schedule = () => {
    if (!active || suspended || timer !== null || metadata || operation) return;
    timer = clock.setTimeout(() => { timer = null; void load(); }, Math.max(100, cooldownUntil - clock.now()));
  };
  const invalidate = (reset = false) => {
    if (!active || suspended) return;
    if (reset) { generation++; clearSensitive(); metadata?.abort(); metadata = null; publish({ ...empty, access: "checking" }); }
    pending = true; schedule();
  };
  const run = async (kind: "inspect" | "reporters" | "candidates" | "action", work: (signal: AbortSignal, detail: RoomModerationCaseDetail) => Promise<void>) => {
    const detail = state.detail;
    if (!active || suspended || !options.caseId || !detail || state.access !== "ready" || operation || metadata || clock.now() < cooldownUntil) return;
    const abort = new AbortController(), epoch = sensitiveGeneration, owner = generation; operation = abort; publish({ busy: kind, error: "", notice: "" });
    try { await work(abort.signal, detail); }
    catch (error) {
      if (!active || abort.signal.aborted || epoch !== sensitiveGeneration || owner !== generation || isAbort(error)) return;
      if (denied(error)) conceal(true);
      else if (error instanceof MessagingClientError && error.status === 409) { clearSensitive(); publish({ error: "This case changed while you were reviewing it. Your unsaved text is kept. Refresh and review the current case before trying again." }); pending = true; }
      else { rateLimit(error); publish({ error: error instanceof MessagingClientError && error.status === 429 ? "Too many review requests. Wait before trying again." : "We couldn’t complete that review operation. Your unsaved text is kept. Try again." }); }
    } finally { if (operation === abort) { operation = null; publish({ busy: null }); } if (pending) schedule(); }
    return !abort.signal.aborted && epoch === sensitiveGeneration && owner === generation;
  };
  const current = (signal: AbortSignal, epoch: number) => active && !suspended && !signal.aborted && epoch === sensitiveGeneration;
  return Object.freeze({
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }, getSnapshot: () => state, getServerSnapshot: () => empty, getQuery: () => ({ ...query }),
    start() { if (active) return; active = true; suspended = false; pending = true; schedule(); },
    stop() { conceal(true); active = false; state = empty; listeners.clear(); },
    suspend: () => conceal(false), deny: () => conceal(true),
    resume() { if (!active || state.access === "denied") return; suspended = false; pending = true; schedule(); },
    invalidate,
    reconcileReminders() {
      if (!active || suspended || options.caseId || query.view !== "safeguarding" || !query.reminder) return;
      reminderRevision++; pending = true;
      publish({ queue: null, access: "checking" }); schedule();
    },
    refresh() { if (!active) return; if (paginationNotice && !recoveringPagination) { paginationNotice = false; publish({ notice: "" }); } invalidate(); },
    query(value: RoomModerationQueueInput) { if (paginationNotice) { recoveringPagination = false; paginationNotice = false; publish({ notice: "" }); } query = { ...value, ...(options.roomId ? { roomId: options.roomId } : {}) }; generation++; metadata?.abort(); metadata = null; clearSensitive(); publish({ queue: null, access: "checking" }); pending = true; schedule(); },
    setEvidencePin(){return run("action",async(signal,detail)=>{
      const pin=state.evidence?.pin,epoch=sensitiveGeneration;
      if(!pin || !options.api.setEvidencePin)return;
      const limit=await options.api.setEvidencePin(detail.case.id,pin.revision,!pin.pinned,signal);
      if(!current(signal,epoch))return;
      if(limit)publish({error:`This room already has ${limit} pinned ${limit===1?"message":"messages"}. Unpin a message before pinning another.`});
      else publish({evidence:null,notice:pin.pinned?"Message unpinned.":"Message pinned."});
    });},
    inspect(reason: string, cursor?: string) { return run("inspect", async (signal, detail) => { if (!detail.capabilities.inspect) return; const epoch = sensitiveGeneration, value = await options.api.inspect(detail.case.id, { revision: detail.case.revision, reason, ...(cursor ? { cursor } : {}) }, signal); if (value.message.id !== detail.case.messageId) throw new MessagingClientError(503); if (current(signal, epoch)) { const previous = state.evidence; const actions = cursor && previous?.revision === value.revision ? [...new Map([...previous.actions, ...value.actions].map(action => [action.id, action])).values()].slice(-90) : value.actions; publish({ evidence: { ...value, actions }, notice: "Protected inspection recorded." }); } }); },
    reporters(reason: string, cursor?: string) { return run("reporters", async (signal, detail) => { if (!detail.capabilities.reporterDetails) return; const epoch = sensitiveGeneration, value = await options.api.reporters(detail.case.id, { revision: detail.case.revision, reason, ...(cursor ? { cursor } : {}) }, signal); if (current(signal, epoch)) publish({ reporters: value, notice: "Protected reporter inspection recorded." }); }); },
    candidates() { return run("candidates", async (signal, detail) => { const epoch = sensitiveGeneration, value = await options.api.candidates(detail.case.id, signal); if (current(signal, epoch)) publish({ candidates: value }); }); },
    async action(input: RoomModerationActionInput) { let committed = false; await run("action", async (signal, detail) => { if (!detail.capabilities.actions.includes(input.action)) return; const epoch = sensitiveGeneration, value = await options.api.action(detail.case.id, input, signal); if (!current(signal, epoch)) return; committed = true; if (value.withdrawn) { conceal(true); publish({ notice: "Case escalated. Protected details are available only to authorised platform investigators." }); return; } clearSensitive(); publish({ detail: value.detail, access: "ready", notice: "Moderation decision saved." }); }); return committed; },
    diagnostics: () => ({ timer: timer === null ? 0 : 1, pending: pending ? 1 : 0, metadata: metadata ? 1 : 0, operation: operation ? 1 : 0, listeners: listeners.size, active, suspended }),
  });
}
export type ModerationController = ReturnType<typeof createModerationController>;
