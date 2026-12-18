import { isRoomOccupancySummary, isRoomOccupancyUnavailableEvent, isRoomParticipantsAcknowledgement, type RoomOccupancySummary, type RoomOccupancyVisibility, type RoomVisibilityAcknowledgement, type RoomParticipant, type RoomParticipantsAcknowledgement, type RoomParticipantsInput } from "../../../shared/realtime/room-occupancy-events";
import { createRoomVisibilitySynchronizer } from "./room-visibility-synchronizer";

export type RoomOccupancySource = Readonly<{ roomId: string; subscriptionId: string; scope: number }>;
export type RoomOccupancyState = Readonly<{
  source: string; status: "checking" | "available" | "unavailable" | "reconnecting";
  summary: RoomOccupancySummary | null; participants: readonly RoomParticipant[];
  nextCursor: string | null; offset: number; loading: boolean; error: string;
}>;
type Clock = Readonly<{ now(): number; setTimeout(callback: () => void, delay: number): ReturnType<typeof setTimeout>; clearTimeout(timer: ReturnType<typeof setTimeout>): void }>;
type Port = Readonly<{ publish(input: RoomOccupancyVisibility): boolean; synchronise?(input: RoomOccupancyVisibility): Promise<RoomVisibilityAcknowledgement | null>; participants(input: RoomParticipantsInput): Promise<RoomParticipantsAcknowledgement | null> }>;
const initial: RoomOccupancyState = { source: "", status: "checking", summary: null, participants: [], nextCursor: null, offset: 0, loading: false, error: "" };
const key = (source: RoomOccupancySource | null) => source ? JSON.stringify([source.scope, source.roomId, source.subscriptionId]) : "";
const defaultClock: Clock = { now: () => Date.now(), setTimeout: (callback, delay) => globalThis.setTimeout(callback, delay), clearTimeout: timer => globalThis.clearTimeout(timer) };
const maximumLeaseMs = 60_000;

/** Occupancy has its own bounded, ephemeral view. It never refreshes messages,
 * owns no socket/subscription, and retains at most one fifty-person page. */
export function createRoomOccupancyController(initialPort: Port, clock: Clock = defaultClock) {
  let port = initialPort, lifetime = 0;
  let state: RoomOccupancyState = initial, source: RoomOccupancySource | null = null;
  let visible = false, opened = false, disposed = false, epoch = 0, pageEpoch = 0;
  let active = false, pending = false, floorRevision: string | null = null, floorLease = 0;
  let awaitingSummary = false, staleRefreshUsed = false;
  let lease: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();
  const publish = (patch: Partial<RoomOccupancyState>) => {
    if (disposed) return;
    state = { ...state, ...patch }; for (const listener of listeners) listener();
  };
  const cancelLease = () => { if (lease !== undefined) clock.clearTimeout(lease); lease = undefined; };
  const matches = (value: { roomId: string; subscriptionId: string }) => source && value.roomId === source.roomId && value.subscriptionId === source.subscriptionId;
  const clear = (status: RoomOccupancyState["status"]) => {
    epoch++; pageEpoch++; pending = false; awaitingSummary = false; staleRefreshUsed = false; cancelLease();
    publish({ status, summary: null, participants: [], nextCursor: null, offset: 0, loading: false, error: "" });
  };
  const visibility = createRoomVisibilitySynchronizer(() => port, clock,
    () => { if (!state.summary) publish({ status: "unavailable" }); }, () => clear("unavailable"));
  const synchronise = () => { if (visible && source) visibility.request({ roomId: source.roomId, subscriptionId: source.subscriptionId, visible: true }); };
  const requestPage = async (cursor?: string, offset = 0): Promise<void> => {
    if (disposed || !visible || !opened || !source || !state.summary || state.summary.onlineCount === 0 || state.summary.validUntil <= clock.now()) return;
    if (active) { if (!cursor) { pending = true; publish({ loading: true }); } return; }
    active = true; pending = false;
    const current = source, at = epoch, pageAt = pageEpoch, revision = state.summary.revision;
    publish({ loading: true, error: "" });
    try {
      const result = await port.participants({ roomId: current.roomId, subscriptionId: current.subscriptionId, revision, limit: 50, ...(cursor ? { cursor } : {}) });
      if (disposed || at !== epoch || pageAt !== pageEpoch || !visible || !opened || key(current) !== key(source)) return;
      if (!result || !isRoomParticipantsAcknowledgement(result)) throw new Error("Unavailable occupancy page.");
      if (!result.ok) {
        if (result.code === "NOT_AVAILABLE") { clear("unavailable"); return; }
        if (result.code === "STALE") {
          pageEpoch++; publish({ participants: [], nextCursor: null, offset: 0, error: "The online list changed. Updating online information…" });
          if (!staleRefreshUsed) {
            staleRefreshUsed = true; awaitingSummary = true;
            synchronise();
          } else publish({ error: "The online list changed. Try online information again." });
          return;
        }
        throw new Error("Unavailable occupancy page.");
      }
      if (!matches(result) || result.revision !== state.summary?.revision || result.validUntil <= clock.now() || result.validUntil > clock.now() + maximumLeaseMs
        || result.onlineCount !== state.summary.onlineCount || result.participants.length > 50
        || !state.summary.sharing && result.participants.some(person => person.isSelf)
        || offset + result.participants.length > result.onlineCount || !result.participants.length && result.nextCursor !== null) throw new Error("Obsolete occupancy page.");
      publish({ participants: result.participants, nextCursor: result.nextCursor, offset, error: "" });
    } catch {
      if (!disposed && at === epoch && pageAt === pageEpoch) publish({ participants: [], nextCursor: null, offset: 0, error: "Online information is temporarily unavailable. Try again." });
    } finally {
      active = false;
      if (!disposed && at === epoch) publish({ loading: false });
      if (!disposed && pending) { pending = false; void requestPage(); }
    }
  };
  const dispose = () => {
    if (disposed) return;
    if (source && visible) port.publish({ roomId: source.roomId, subscriptionId: source.subscriptionId, visible: false });
    visibility.dispose();
    clear("unavailable"); disposed = true; listeners.clear(); source = null; opened = false;
  };
  return Object.freeze({
    port(value: Port) { port = value; },
    retain() { const epoch = ++lifetime; return () => queueMicrotask(() => { if (lifetime === epoch) dispose(); }); },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => state,
    getServerSnapshot: () => initial,
    context(next: RoomOccupancySource | null, enabled: boolean, reconnecting = false) {
      if (disposed) return;
      const changed = key(next) !== key(source), wasVisible = visible;
      if (!changed && enabled === visible) return;
      visibility.cancel();
      if (source && wasVisible) port.publish({ roomId: source.roomId, subscriptionId: source.subscriptionId, visible: false });
      source = next; visible = enabled && !!next;
      if (changed) { floorRevision = null; floorLease = 0; }
      clear(reconnecting ? "reconnecting" : visible ? "checking" : "unavailable");
      publish({ source: key(next) });
      synchronise();
    },
    summary(value: unknown) {
      if (disposed || !visible || !isRoomOccupancySummary(value) || !matches(value) || value.validUntil <= clock.now() || value.validUntil > clock.now() + maximumLeaseMs) return;
      if (floorRevision !== null && (BigInt(value.revision) < BigInt(floorRevision)
        || value.revision === floorRevision && (value.validUntil < floorLease || state.summary === null && value.validUntil === floorLease))) return;
      if (state.summary?.revision === value.revision && (state.summary.onlineCount !== value.onlineCount || state.summary.sharing !== value.sharing)) { clear("unavailable"); return; }
      const changed = value.revision !== state.summary?.revision;
      const renewed = value.validUntil > (state.summary?.validUntil ?? 0);
      floorLease = value.revision === floorRevision ? Math.max(floorLease, value.validUntil) : value.validUntil;
      floorRevision = value.revision;
      cancelLease();
      lease = clock.setTimeout(() => { lease = undefined; clear("unavailable"); }, Math.max(0, value.validUntil - clock.now()));
      if (changed) { pageEpoch++; pending = false; staleRefreshUsed = false; publish({ participants: [], nextCursor: null, offset: 0, loading: false, error: "" }); }
      publish({ status: "available", summary: value });
      const refresh = awaitingSummary; awaitingSummary = false;
      if (opened && (changed || refresh || renewed && !state.participants.length && !active)) void requestPage();
    },
    unavailable(value: unknown) { if (!disposed && isRoomOccupancyUnavailableEvent(value) && matches(value)) clear("unavailable"); },
    open(value: boolean) {
      if (disposed || value === opened) return;
      opened = value; pageEpoch++; pending = false;
      // Closing removes the UI, not the one bounded, still-authorised page.
      // Scope/revision/visibility/lease invalidation clears that page separately.
      publish({ loading: false, error: "" });
      if (opened && state.summary && state.summary.validUntil <= clock.now()) { clear("unavailable"); return; }
      if (opened && !state.participants.length) void requestPage();
    },
    next() { if (state.nextCursor && !state.loading) void requestPage(state.nextCursor, state.offset + state.participants.length); },
    first() { if (!state.loading) { pageEpoch++; void requestPage(); } },
    retry() { if (visible && source) { staleRefreshUsed = false; awaitingSummary = true; synchronise(); } },
    getVisibilityDiagnostics: visibility.getDiagnostics,
    dispose,
  });
}

export type RoomOccupancyController = ReturnType<typeof createRoomOccupancyController>;
