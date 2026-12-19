import type { ManagedMemberDetail, ManagedMemberPage, ManagedMemberQuery } from "../../../../shared/chat-room-member-management";
import { isAbort, MessagingClientError } from "../../messaging/client/errors";
import type { MemberManagementApi } from "./member-management-api";

export type MemberManagementState = Readonly<{
  access: "checking" | "ready" | "temporary" | "denied";
  page: ManagedMemberPage | null;
  detail: ManagedMemberDetail | null;
  selectedRef: string | null;
  loading: boolean;
  detailLoading: boolean;
  error: string;
}>;
const empty: MemberManagementState = { access: "checking", page: null, detail: null, selectedRef: null, loading: false, detailLoading: false, error: "" };
const confirmed = (error: unknown) => error instanceof MessagingClientError && [401, 403, 404].includes(error.status);

/** One current page and one explicit detail at most. Query, session and authority
 * epochs reject responses even when a transport ignores AbortSignal. No member
 * cache, history list, background polling or mutation is created. */
export function createMemberManagementController(options: { api: MemberManagementApi; query: ManagedMemberQuery; now?: () => number }) {
  let query = options.query, state = empty, active = false, suspended = true, epoch = 0, detailEpoch = 0;
  let request: AbortController | null = null, detailRequest: AbortController | null = null, retryAt = 0;
  const listeners = new Set<() => void>(), now = options.now ?? (() => performance.now());
  const publish = (patch: Partial<MemberManagementState>) => { if (!active) return; state = { ...state, ...patch }; for (const listener of listeners) listener(); };
  const clearDetail = () => { detailEpoch++; detailRequest?.abort(); detailRequest = null; publish({ detail: null, selectedRef: null, detailLoading: false }); };
  const conceal = (denied = false) => {
    epoch++; detailEpoch++; suspended = true; request?.abort(); request = null; detailRequest?.abort(); detailRequest = null;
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
  const load = async () => {
    if (!active || suspended || now() < retryAt) return;
    epoch++; request?.abort(); clearDetail(); const ownEpoch = epoch, abort = new AbortController(); request = abort;
    publish({ access: "checking", page: null, loading: true, error: "" });
    try {
      const page = await options.api.list(query, abort.signal);
      if (active && !suspended && request === abort && !abort.signal.aborted && epoch === ownEpoch) publish({ access: "ready", page });
    } catch (error) { if (active && !suspended && !abort.signal.aborted && epoch === ownEpoch && !isAbort(error)) failure(error); }
    finally { if (request === abort) { request = null; publish({ loading: false }); } }
  };
  return Object.freeze({
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => state, getServerSnapshot: () => empty,
    start() { active = true; },
    stop() { conceal(); active = false; state = empty; listeners.clear(); },
    suspend: () => conceal(), deny: () => conceal(true),
    resume() { if (!active || state.access === "denied" || !suspended) return; suspended = false; void load(); },
    refresh() { if (active && !suspended) void load(); },
    invalidate() { if (!active || suspended) return; conceal(); suspended = false; void load(); },
    query(next: ManagedMemberQuery) { query = { ...next, roomId: options.query.roomId }; if (active && !suspended) void load(); },
    closeDetail: clearDetail,
    async detail(memberRef: string) {
      if (!active || suspended || state.access !== "ready" || !state.page?.items.some(item => item.memberRef === memberRef) || now() < retryAt) return;
      clearDetail(); const ownEpoch = epoch, ownDetailEpoch = detailEpoch, abort = new AbortController(); detailRequest = abort;
      publish({ selectedRef: memberRef, detailLoading: true, error: "" });
      try {
        const detail = await options.api.detail(memberRef, abort.signal);
        if (active && !suspended && !abort.signal.aborted && detailRequest === abort && epoch === ownEpoch && detailEpoch === ownDetailEpoch) publish({ detail });
      } catch (error) { if (active && !suspended && !abort.signal.aborted && epoch === ownEpoch && detailEpoch === ownDetailEpoch && !isAbort(error)) failure(error, true); }
      finally { if (detailRequest === abort) { detailRequest = null; publish({ detailLoading: false }); } }
    },
    diagnostics: () => ({ active, suspended, pageRequests: request ? 1 : 0, detailRequests: detailRequest ? 1 : 0, retainedMembers: state.page?.items.length ?? 0, retainedDetails: state.detail ? 1 : 0, listeners: listeners.size }),
  });
}
export type MemberManagementController = ReturnType<typeof createMemberManagementController>;
