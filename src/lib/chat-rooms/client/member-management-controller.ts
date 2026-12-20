import type { ManagedMemberActionCapability, ManagedMemberActionInput, ManagedMemberActionReview, ManagedMemberDetail, ManagedMemberPage, ManagedMemberQuery, ManagedMemberReasonCode } from "../../../../shared/chat-room-member-management";
import { isAbort, MessagingClientError } from "../../messaging/client/errors";
import { MemberManagementClientError, type MemberManagementApi } from "./member-management-api";
import type { ManagedPostingMuteCapability, ManagedPostingMuteInput, ManagedPostingMuteReview, PostingMuteDuration } from "../../../../shared/chat-room-posting-mutes";
import { availablePostingMuteDurations } from "./posting-mutes";

export type MemberManagementState = Readonly<{
  access: "checking" | "ready" | "temporary" | "denied";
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
const empty: MemberManagementState = { access: "checking", page: null, detail: null, selectedRef: null, loading: false, detailLoading: false, error: "", review: null, postingReview: null, postingConfirmation: null, confirmation: null, actionPending: false, actionError: "", notice: "" };
const confirmed = (error: unknown) => error instanceof MessagingClientError && [401, 403, 404].includes(error.status);

/** One current page and one explicit detail at most. Query, session and authority
 * epochs reject responses even when a transport ignores AbortSignal. No member
 * cache, history list, background polling or mutation is created. */
export function createMemberManagementController(options: { api: MemberManagementApi; query: ManagedMemberQuery; now?: () => number }) {
  let query = options.query, state = empty, active = false, suspended = true, epoch = 0, detailEpoch = 0;
  let request: AbortController | null = null, detailRequest: AbortController | null = null, actionRequest: AbortController | null = null, retryAt = 0;
  const listeners = new Set<() => void>(), now = options.now ?? (() => performance.now());
  const publish = (patch: Partial<MemberManagementState>) => { if (!active) return; state = { ...state, ...patch }; for (const listener of listeners) listener(); };
  const clearDetail = () => { detailEpoch++; detailRequest?.abort(); detailRequest = null; actionRequest?.abort(); actionRequest = null; publish({ detail: null, selectedRef: null, detailLoading: false, review: null, postingReview: null, postingConfirmation: null, confirmation: null, actionPending: false, actionError: "" }); };
  const conceal = (denied = false) => {
    epoch++; detailEpoch++; suspended = true; request?.abort(); request = null; detailRequest?.abort(); detailRequest = null; actionRequest?.abort(); actionRequest = null;
    publish({ ...empty, access: denied ? "denied" : "checking" });
  };
  const failure = (error: unknown, detail = false) => {
    if (confirmed(error)) { conceal(true); return; }
    if (error instanceof MessagingClientError && error.status === 429) retryAt = Math.max(retryAt, now() + Math.max(1000, Math.min(300000, error.retryAfterMs || 1000)));
    const message = error instanceof MessagingClientError && error.status === 400 ? "These member filters or page reference are invalid. Clear filters to start again."
      : error instanceof MessagingClientError && error.status === 429 ? "Member access is temporarily rate limited. Wait before trying again."
      : "We couldn’t check member access just now. Try again to load current information.";
    if (detail) publish({ detail: null, detailLoading: false, error: message });
    else publish({ access: "temporary", page: null, detail: null, error: message });
  };
  const load = async (preserveDetail = false, resetCursor = true) => {
    if (!active || suspended || now() < retryAt) return;
    epoch++; request?.abort(); if (!preserveDetail) clearDetail(); const ownEpoch = epoch, abort = new AbortController(); request = abort;
    publish(preserveDetail ? { loading: true, error: "" } : { access: "checking", page: null, loading: true, error: "", notice: "" });
    try {
      const page = await options.api.list(query, abort.signal);
      if (active && !suspended && request === abort && !abort.signal.aborted && epoch === ownEpoch) publish({ access: "ready", page });
    } catch (error) {
      if (active && !suspended && !abort.signal.aborted && epoch === ownEpoch && !isAbort(error)) {
        if (preserveDetail && resetCursor && query.cursor && error instanceof MessagingClientError && error.status === 400) {
          query = { ...query, cursor: undefined }; publish({ notice: `${state.notice} The member page changed; showing the first matching page.` });
          await load(true, false);
        } else failure(error);
      }
    }
    finally { if (request === abort) { request = null; publish({ loading: false }); } }
  };
  return Object.freeze({
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => state, getServerSnapshot: () => empty,
    start() { active = true; },
    stop() { conceal(); active = false; state = empty; listeners.clear(); },
    suspend: () => conceal(), deny: () => conceal(true),
    resume() { if (!active || state.access === "denied" || !suspended) return; suspended = false; void load(); },
    refresh() { if (active && !suspended && !state.actionPending) void load(); },
    invalidate() { if (!active || suspended) return; conceal(); suspended = false; void load(); },
    query(next: ManagedMemberQuery) { if (state.actionPending) return; query = { ...next, roomId: options.query.roomId }; if (active && !suspended) void load(); },
    closeDetail: () => { if (!state.actionPending) clearDetail(); },
    async detail(memberRef: string) {
      if (!active || suspended || state.actionPending || state.access !== "ready" || !state.page?.items.some(item => item.memberRef === memberRef) || now() < retryAt) return;
      clearDetail(); const ownEpoch = epoch, ownDetailEpoch = detailEpoch, abort = new AbortController(); detailRequest = abort;
      publish({ selectedRef: memberRef, detailLoading: true, error: "" });
      try {
        const [review, postingReview] = await Promise.all([options.api.review ? options.api.review(memberRef, abort.signal) : null,
          state.page?.room.postingMutesEnabled && options.api.postingReview ? options.api.postingReview(memberRef, abort.signal) : null]);
        const detail = postingReview?.detail ?? review?.detail ?? await options.api.detail(memberRef, abort.signal);
        if (active && !suspended && !abort.signal.aborted && detailRequest === abort && epoch === ownEpoch && detailEpoch === ownDetailEpoch) publish({ detail, review, postingReview });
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
        publish({ detail, review: result.review, postingReview: null, postingConfirmation: null, selectedRef: detail?.memberRef ?? null, confirmation: null, actionPending: false, notice, actionError: "" });
        await load(true); return true;
      } catch (error) {
        if (!active || suspended || abort.signal.aborted || ownEpoch !== epoch || ownDetailEpoch !== detailEpoch || isAbort(error)) return false;
        if (confirmed(error)) { conceal(true); return false; }
        if (error instanceof MessagingClientError && error.status === 409) {
          const message = error instanceof MemberManagementClientError && error.code === "CAPACITY_EXCEEDED"
            ? "The room has no available membership capacity. The restriction was not cleared. Review current members before trying again."
            : "This membership has changed since you opened it. Review the latest information before continuing. The action was not repeated.";
          publish({ confirmation: null, review: null, postingReview: null, postingConfirmation: null, detail: null, selectedRef: null, actionPending: false, notice: message, actionError: "" });
          actionRequest = null; await load(true); return false;
        }
        if (error instanceof MessagingClientError && error.status === 429) retryAt = Math.max(retryAt, now() + Math.max(1000, Math.min(300000, error.retryAfterMs || 1000)));
        publish({ actionError: error instanceof MessagingClientError && error.status === 400 ? "Check the moderation reason and additional information before trying again."
          : error instanceof MessagingClientError && error.status === 429 ? "Please wait before trying this action again. Your entered reason has been retained."
          : "We couldn’t confirm this action just now. Your entered reason has been retained; retry to check the same operation safely." });
        return false;
      } finally {
        if (actionRequest === abort) { actionRequest = null; publish({ actionPending: false }); }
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
        const notice = `${{ muted: "Posting mute applied.", extended: "Posting mute extended.", revoked: "Posting mute cleared." }[result.outcome]}${result.outcome === "revoked" && result.review.postingMute.muted ? " Another active posting restriction remains." : ""}`;
        publish({ detail: result.detail, postingReview: result.review, selectedRef: result.detail.memberRef, postingConfirmation: null, actionPending: false, notice, actionError: "" });
        await load(true); return true;
      } catch (error) {
        if (!active || suspended || abort.signal.aborted || ownEpoch !== epoch || ownDetailEpoch !== detailEpoch || isAbort(error)) return false;
        if (confirmed(error)) { conceal(true); return false; }
        if (error instanceof MessagingClientError && error.status === 409) {
          publish({ confirmation: null, postingConfirmation: null, review: null, postingReview: null, detail: null, selectedRef: null, actionPending: false,
            notice: "This membership or posting mute has changed. Review current information before continuing. The action was not repeated.", actionError: "" });
          actionRequest = null; await load(true); return false;
        }
        if (error instanceof MessagingClientError && error.status === 429) retryAt = Math.max(retryAt, now() + Math.max(1000, Math.min(300000, error.retryAfterMs || 1000)));
        publish({ actionError: error instanceof MessagingClientError && error.status === 400 ? "Check the duration, moderation reason and additional information before trying again."
          : error instanceof MessagingClientError && error.status === 429 ? "Please wait before trying again. Your entered reason has been retained."
          : "We couldn’t confirm this posting action. Your entered reason has been retained; retry to check the same operation safely." });
        return false;
      } finally { if (actionRequest === abort) { actionRequest = null; publish({ actionPending: false }); } }
    },
    currentQuery: () => query,
    diagnostics: () => ({ active, suspended, pageRequests: request ? 1 : 0, detailRequests: detailRequest ? 1 : 0, retainedMembers: state.page?.items.length ?? 0, retainedDetails: state.detail ? 1 : 0, listeners: listeners.size }),
  });
}
export type MemberManagementController = ReturnType<typeof createMemberManagementController>;
