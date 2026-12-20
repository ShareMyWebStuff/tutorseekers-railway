import type { ManagedMemberActionCapability, ManagedMemberActionInput, ManagedMemberActionReview, ManagedMemberDetail, ManagedMemberPage, ManagedMemberQuery, ManagedMemberReasonCode } from "../../../../shared/chat-room-member-management";
import { isAbort, MessagingClientError } from "../../messaging/client/errors";
import { MemberManagementClientError, type MemberManagementApi } from "./member-management-api";
import type { ManagedPostingMuteCapability, ManagedPostingMuteInput, ManagedPostingMuteReview, PostingMuteDuration } from "../../../../shared/chat-room-posting-mutes";
import { availablePostingMuteDurations } from "./posting-mutes";

export type MemberManagementState = Readonly<{
  access: "checking" | "ready" | "temporary" | "denied";
  recovery: "none" | "scheduled" | "waiting" | "manual";
  page: ManagedMemberPage | null;
  detail: ManagedMemberDetail | null;
  selectedRef: string | null;
  loading: boolean;
  detailLoading: boolean;
  error: string;
  review: ManagedMemberActionReview | null;
  postingReview: ManagedPostingMuteReview | null;
  postingConfirmation: Readonly<{ capability: ManagedPostingMuteCapability; duration: PostingMuteDuration; reasonCode: ManagedMemberReasonCode | ""; notes: string; confirmed: boolean; clientActionId: string }> | null;
  confirmation: Readonly<{ capability: ManagedMemberActionCapability; reasonCode: ManagedMemberReasonCode | ""; notes: string; confirmed: boolean; clientActionId: string }> | null;
  actionPending: boolean;
  actionError: string;
  notice: string;
}>;
const empty: MemberManagementState = { access: "checking", recovery: "none", page: null, detail: null, selectedRef: null, loading: false, detailLoading: false, error: "", review: null, postingReview: null, postingConfirmation: null, confirmation: null, actionPending: false, actionError: "", notice: "" };
const confirmed = (error: unknown) => error instanceof MessagingClientError && [401, 403, 404].includes(error.status);
type RecoveryTimer = ReturnType<typeof setTimeout> | number;
export type MemberManagementClock = { now(): number; setTimeout(callback: () => void, delay: number): RecoveryTimer; clearTimeout(timer: RecoveryTimer): void };
const automaticRetryLimit = 2;

/** One current page and one explicit detail at most. Query, session and authority
 * epochs reject responses even when a transport ignores AbortSignal. No member
 * cache, history list, background polling or mutation is created. */
export function createMemberManagementController(options: { api: MemberManagementApi; query: ManagedMemberQuery; now?: () => number; clock?: MemberManagementClock }) {
  let query = options.query, state = empty, active = false, suspended = true, epoch = 0, detailEpoch = 0;
  let request: AbortController | null = null, detailRequest: AbortController | null = null, actionRequest: AbortController | null = null, retryAt = 0;
  let detailAuthority: ManagedMemberPage["room"]["authority"] | null = null, detailPostingMutesEnabled = false;
  const clock: MemberManagementClock = options.clock ?? { now: options.now ?? (() => performance.now()), setTimeout: (callback, delay) => setTimeout(callback, delay), clearTimeout: timer => clearTimeout(timer) };
  const listeners = new Set<() => void>(), now = () => clock.now();
  let retryTimer: RecoveryTimer | null = null, retryGeneration = 0, rateLimitGeneration = 0, automaticRetries = 0, recoveryNeeded = false;
  const publish = (patch: Partial<MemberManagementState>) => { if (!active) return; state = { ...state, ...patch }; for (const listener of listeners) listener(); };
  const cancelRetry = () => { retryGeneration++; if (retryTimer !== null) clock.clearTimeout(retryTimer); retryTimer = null; };
  // A mutation acknowledgement/conflict requires a newer authoritative page.
  // Retire prior list ownership even if its transport ignores abort; keep the
  // current cooldown and retry budget for the replacement read.
  const retireList = (): Partial<MemberManagementState> => {
    epoch++; request?.abort(); request = null; cancelRetry();
    return { page: null, access: "checking", loading: false, recovery: "none", error: "" };
  };
  const clearDetail = () => { detailAuthority = null; detailPostingMutesEnabled = false; detailEpoch++; detailRequest?.abort(); detailRequest = null; actionRequest?.abort(); actionRequest = null; publish({ detail: null, selectedRef: null, detailLoading: false, review: null, postingReview: null, postingConfirmation: null, confirmation: null, actionPending: false, actionError: "" }); };
  const conceal = (denied = false) => {
    cancelRetry();
    detailAuthority = null; detailPostingMutesEnabled = false;
    epoch++; detailEpoch++; suspended = true; request?.abort(); request = null; detailRequest?.abort(); detailRequest = null; actionRequest?.abort(); actionRequest = null;
    publish({ ...empty, access: denied || state.access === "denied" ? "denied" : "checking" });
  };
  const recoveryStatus = (recovery: MemberManagementState["recovery"]) => publish({ recovery,
    ...(!state.page ? { access: "temporary" as const } : {}),
    error: recovery === "scheduled" ? "Member access is temporarily rate limited. Current members will be retried automatically after the wait."
      : recovery === "waiting" ? "Member access is temporarily rate limited. Waiting for the current request to finish."
      : "Member access is temporarily rate limited. Use Refresh members after the wait to try again." });
  // A rate-limit episode owns one timer and at most two automatic list reads.
  // Lifecycle/query events retain its deadline and budget; only a current success
  // or an eligible explicit Refresh starts a new budget. Mutations are never replayed.
  const scheduleRecovery = () => {
    if (!active || suspended || state.access === "denied" || !recoveryNeeded) return;
    if (automaticRetries >= automaticRetryLimit) { cancelRetry(); recoveryStatus("manual"); return; }
    if (now() >= retryAt && (request || state.actionPending)) { cancelRetry(); recoveryStatus("waiting"); return; }
    if (retryTimer === null) {
      const generation = ++retryGeneration;
      retryTimer = clock.setTimeout(() => {
        if (!active || suspended || state.access === "denied" || generation !== retryGeneration) return;
        retryTimer = null;
        if (request || state.actionPending) { recoveryStatus("waiting"); return; }
        void load(true, true, "automatic");
      }, Math.max(0, retryAt - now()));
    }
    recoveryStatus("scheduled");
  };
  const rateLimited = (error: MessagingClientError) => {
    const delay = Number.isFinite(error.retryAfterMs) ? error.retryAfterMs || 1000 : 1000;
    retryAt = Math.max(retryAt, now() + Math.max(1000, Math.min(300000, delay)));
    rateLimitGeneration++; recoveryNeeded = true; cancelRetry();
  };
  const failure = (error: unknown, detail = false, preserveDetail = false) => {
    if (confirmed(error)) { conceal(true); return; }
    if (error instanceof MessagingClientError && error.status === 429) rateLimited(error);
    const message = error instanceof MessagingClientError && error.status === 400 ? "These member filters or page reference are invalid. Clear filters to start again."
      : error instanceof MessagingClientError && error.status === 429 ? "Member access is temporarily rate limited. Wait before trying again."
      : "We couldn’t check member access just now. Try again to load current information.";
    if (detail) publish({ detail: null, detailLoading: false, error: message });
    else publish({ access: "temporary", page: null, detail: preserveDetail ? state.detail : null, error: message });
    scheduleRecovery();
  };
  const load = async (preserveDetail = false, resetCursor = true, source: "ordinary" | "automatic" | "manual" = "ordinary") => {
    if (!active || suspended || state.access === "denied") return;
    if (retryAt) {
      if (now() < retryAt || source !== "manual" && automaticRetries >= automaticRetryLimit) { recoveryNeeded = true; scheduleRecovery(); return; }
      if (request || state.actionPending) { recoveryNeeded = true; scheduleRecovery(); return; }
      if (source === "manual") automaticRetries = 0; else automaticRetries++;
    }
    cancelRetry(); recoveryNeeded = false;
    epoch++; request?.abort(); if (!preserveDetail) clearDetail(); const ownEpoch = epoch, abort = new AbortController(); request = abort;
    const ownRateLimitGeneration = rateLimitGeneration;
    publish(preserveDetail ? { loading: true, recovery: "none", error: "" } : { access: "checking", page: null, loading: true, recovery: "none", error: "", notice: "" });
    try {
      const page = await options.api.list(query, abort.signal);
      if (active && !suspended && request === abort && !abort.signal.aborted && epoch === ownEpoch) {
        // A server-observed authority/configuration transition invalidates retained
        // reviews, even when the same query's opaque member references rotate.
        if (state.detail && (detailAuthority !== page.room.authority || detailPostingMutesEnabled && !page.room.postingMutesEnabled)) clearDetail();
        if (ownRateLimitGeneration === rateLimitGeneration) { retryAt = 0; automaticRetries = 0; recoveryNeeded = false; cancelRetry(); publish({ recovery: "none", error: "" }); }
        publish({ access: "ready", page });
      }
    } catch (error) {
      if (active && !suspended && !abort.signal.aborted && epoch === ownEpoch && !isAbort(error)) {
        if (preserveDetail && resetCursor && query.cursor && error instanceof MessagingClientError && error.status === 400) {
          query = { ...query, cursor: undefined }; publish({ notice: `${state.notice} The member page changed; showing the first matching page.` });
          request = null; publish({ loading: false }); await load(true, false, source);
        } else failure(error, false, preserveDetail);
      }
    }
    finally { if (request === abort) { request = null; publish({ loading: false }); scheduleRecovery(); } }
  };
  return Object.freeze({
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => state, getServerSnapshot: () => empty,
    start() { active = true; },
    stop() { conceal(); active = false; state = empty; retryAt = 0; automaticRetries = 0; recoveryNeeded = false; rateLimitGeneration++; listeners.clear(); },
    suspend: () => conceal(), deny: () => conceal(true),
    resume() { if (!active || state.access === "denied" || !suspended) return; suspended = false; void load(); },
    refresh() { if (active && !suspended && !state.actionPending) void load(!!state.confirmation || !!state.postingConfirmation, true, "manual"); },
    invalidate() { if (!active || suspended) return; conceal(); suspended = false; void load(); },
    query(next: ManagedMemberQuery) {
      if (!active || state.access === "denied" || state.actionPending) return false;
      query = { ...next, roomId: options.query.roomId };
      epoch++; request?.abort(); request = null; clearDetail();
      publish({ page: null, loading: false, access: "checking", error: "", notice: "" });
      if (!suspended) void load();
      return true;
    },
    closeDetail: () => { if (!state.actionPending) clearDetail(); },
    async detail(memberRef: string) {
      const page = state.page;
      if (!active || suspended || state.actionPending || state.access !== "ready" || !page?.items.some(item => item.memberRef === memberRef) || now() < retryAt) return;
      clearDetail(); const ownEpoch = epoch, ownDetailEpoch = detailEpoch, abort = new AbortController(); detailRequest = abort;
      publish({ selectedRef: memberRef, detailLoading: true, error: "" });
      try {
        const [review, postingReview] = await Promise.all([options.api.review ? options.api.review(memberRef, abort.signal) : null,
          state.page?.room.postingMutesEnabled && options.api.postingReview ? options.api.postingReview(memberRef, abort.signal) : null]);
        const detail = postingReview?.detail ?? review?.detail ?? await options.api.detail(memberRef, abort.signal);
        if (active && !suspended && !abort.signal.aborted && detailRequest === abort && epoch === ownEpoch && detailEpoch === ownDetailEpoch) {
          detailAuthority = page.room.authority; detailPostingMutesEnabled = !!page.room.postingMutesEnabled;
          publish({ detail, review, postingReview });
        }
      } catch (error) { if (active && !suspended && !abort.signal.aborted && epoch === ownEpoch && detailEpoch === ownDetailEpoch && !isAbort(error)) failure(error, true); }
      finally { abort.abort(); if (detailRequest === abort) { detailRequest = null; publish({ detailLoading: false }); } }
    },
    beginAction(capability: ManagedMemberActionCapability) {
      if (!active || suspended || state.actionPending || !state.selectedRef || !state.review?.actions.some(item => item.token === capability.token)) return;
      publish({ postingConfirmation: null, confirmation: { capability, reasonCode: "", notes: "", confirmed: false, clientActionId: crypto.randomUUID() }, actionError: "", notice: "" });
    },
    cancelAction() { if (!state.actionPending) publish({ confirmation: null, actionError: "" }); },
    updateAction(values: Partial<Pick<NonNullable<MemberManagementState["confirmation"]>, "reasonCode" | "notes" | "confirmed">>) {
      if (!state.confirmation || state.actionPending || suspended) return;
      publish({ confirmation: { ...state.confirmation, ...values, clientActionId: crypto.randomUUID() }, actionError: "" });
    },
    async confirmAction(): Promise<boolean> {
      const form = state.confirmation, memberRef = state.selectedRef, operation = options.api.act;
      if (!active || suspended || state.actionPending || !form || !memberRef || !operation || now() < retryAt) return false;
      const notes = form.notes.trim();
      if (!form.confirmed || !form.reasonCode || !state.review?.reasonCodes.includes(form.reasonCode)
        || [...notes].length > 2000 || form.reasonCode === "other" && !notes || !state.review.actions.some(item => item.token === form.capability.token)) {
        publish({ actionError: "Choose a moderation reason, provide the required information and confirm this action." }); return false;
      }
      const ownEpoch = epoch, ownDetailEpoch = detailEpoch, abort = new AbortController(); actionRequest = abort;
      const input: ManagedMemberActionInput = { token: form.capability.token, clientActionId: form.clientActionId, reasonCode: form.reasonCode, ...(notes ? { notes } : {}), confirmed: true };
      publish({ actionPending: true, actionError: "" });
      try {
        const result = await operation(memberRef, input, abort.signal);
        if (!active || suspended || abort.signal.aborted || actionRequest !== abort || ownEpoch !== epoch || ownDetailEpoch !== detailEpoch) return false;
        const detail = result.review?.detail ?? result.detail;
        const outcome = { removed: "Member removed.", restricted: "Member restricted.", banned: "Member banned.", cleared: "Restriction cleared.", reinstated: "Member reinstated." }[result.outcome];
        const outsideFilter = detail && (query.status && query.status !== detail.membershipStatus || query.role && query.role !== detail.roomRole);
        const notice = `${outcome}${result.outcome === "cleared" && result.remainingRestrictions ? " Another active restriction continues to prevent room access." : ""}${outsideFilter ? " This member no longer matches your current filters." : ""}`;
        actionRequest = null;
        publish({ ...retireList(), detail, review: result.review, postingReview: null, postingConfirmation: null, selectedRef: detail?.memberRef ?? null, confirmation: null, actionPending: false, notice, actionError: "" });
        await load(true); return true;
      } catch (error) {
        if (!active || suspended || abort.signal.aborted || ownEpoch !== epoch || ownDetailEpoch !== detailEpoch || isAbort(error)) return false;
        if (confirmed(error)) { conceal(true); return false; }
        if (error instanceof MessagingClientError && error.status === 409) {
          const message = error instanceof MemberManagementClientError && error.code === "CAPACITY_EXCEEDED"
            ? "The room has no available membership capacity. The restriction was not cleared. Review current members before trying again."
            : "This membership has changed since you opened it. Review the latest information before continuing. The action was not repeated.";
          publish({ ...retireList(), confirmation: null, review: null, postingReview: null, postingConfirmation: null, detail: null, selectedRef: null, actionPending: false, notice: message, actionError: "" });
          actionRequest = null; await load(true); return false;
        }
        if (error instanceof MessagingClientError && error.status === 429) rateLimited(error);
        publish({ actionError: error instanceof MessagingClientError && error.status === 400 ? "Check the moderation reason and additional information before trying again."
          : error instanceof MessagingClientError && error.status === 429 ? "Please wait before trying this action again. Your entered reason has been retained."
          : "We couldn’t confirm this action just now. Your entered reason has been retained; retry to check the same operation safely." });
        return false;
      } finally {
        if (actionRequest === abort) { actionRequest = null; publish({ actionPending: false }); scheduleRecovery(); }
      }
    },
    beginPostingAction(capability: ManagedPostingMuteCapability) {
      if (!active || suspended || state.actionPending || !state.selectedRef || !state.page?.room.postingMutesEnabled
        || !state.postingReview?.actions.some(item => item.token === capability.token)) return;
      const durations = availablePostingMuteDurations(state.postingReview, capability), duration = durations.includes("15_minutes") ? "15_minutes" : durations[0] ?? "15_minutes";
      publish({ confirmation: null, postingConfirmation: { capability, duration, reasonCode: "", notes: "", confirmed: false, clientActionId: crypto.randomUUID() }, actionError: "", notice: "" });
    },
    cancelPostingAction() { if (!state.actionPending) publish({ postingConfirmation: null, actionError: "" }); },
    updatePostingAction(values: Partial<Pick<NonNullable<MemberManagementState["postingConfirmation"]>, "duration" | "reasonCode" | "notes" | "confirmed">>) {
      if (!state.postingConfirmation || state.actionPending || suspended) return;
      publish({ postingConfirmation: { ...state.postingConfirmation, ...values, clientActionId: crypto.randomUUID() }, actionError: "" });
    },
    async confirmPostingAction(): Promise<boolean> {
      const form = state.postingConfirmation, memberRef = state.selectedRef, operation = options.api.postingAct;
      if (!active || suspended || state.actionPending || !form || !memberRef || !operation || now() < retryAt) return false;
      const notes = form.notes.trim(), review = state.postingReview;
      if (!form.confirmed || !form.reasonCode || !review?.reasonCodes.includes(form.reasonCode) || [...notes].length > 2000
        || /\u0000|\p{Cs}/u.test(notes) || form.reasonCode === "other" && !notes || !review.actions.some(item => item.token === form.capability.token)
        || form.capability.action !== "revoke" && !availablePostingMuteDurations(review, form.capability).includes(form.duration)) {
        publish({ actionError: "Choose a supported duration and moderation reason, provide the required information and confirm this action." }); return false;
      }
      const ownEpoch = epoch, ownDetailEpoch = detailEpoch, abort = new AbortController(); actionRequest = abort;
      const input: ManagedPostingMuteInput = { token: form.capability.token, clientActionId: form.clientActionId, reasonCode: form.reasonCode,
        ...(notes ? { notes } : {}), confirmed: true, ...(form.capability.action === "revoke" ? {} : { duration: form.duration }) };
      publish({ actionPending: true, actionError: "" });
      try {
        const result = await operation(memberRef, input, abort.signal);
        if (!active || suspended || abort.signal.aborted || actionRequest !== abort || ownEpoch !== epoch || ownDetailEpoch !== detailEpoch) return false;
        actionRequest = null;
        const notice = `${{ muted: "Posting mute applied.", extended: "Posting mute extended.", revoked: "Posting mute cleared." }[result.outcome]}${result.outcome === "revoked" && result.review.postingMute.muted ? " Another active posting mute remains." : ""}`;
        publish({ ...retireList(), detail: result.detail, postingReview: result.review, selectedRef: result.detail.memberRef, postingConfirmation: null, actionPending: false, notice, actionError: "" });
        await load(true); return true;
      } catch (error) {
        if (!active || suspended || abort.signal.aborted || ownEpoch !== epoch || ownDetailEpoch !== detailEpoch || isAbort(error)) return false;
        if (confirmed(error)) { conceal(true); return false; }
        if (error instanceof MessagingClientError && error.status === 409) {
          publish({ ...retireList(), confirmation: null, postingConfirmation: null, review: null, postingReview: null, detail: null, selectedRef: null, actionPending: false,
            notice: "This membership or posting mute has changed. Review current information before continuing. The action was not repeated.", actionError: "" });
          actionRequest = null; await load(true); return false;
        }
        if (error instanceof MessagingClientError && error.status === 429) rateLimited(error);
        publish({ actionError: error instanceof MessagingClientError && error.status === 400 ? "Check the duration, moderation reason and additional information before trying again."
          : error instanceof MessagingClientError && error.status === 429 ? "Please wait before trying again. Your entered reason has been retained."
          : "We couldn’t confirm this posting action. Your entered reason has been retained; retry to check the same operation safely." });
        return false;
      } finally { if (actionRequest === abort) { actionRequest = null; publish({ actionPending: false }); scheduleRecovery(); } }
    },
    currentQuery: () => query,
    diagnostics: () => ({ active, suspended, pageRequests: request ? 1 : 0, detailRequests: detailRequest ? 1 : 0, retainedMembers: state.page?.items.length ?? 0, retainedDetails: state.detail ? 1 : 0, listeners: listeners.size }),
  });
}
export type MemberManagementController = ReturnType<typeof createMemberManagementController>;
