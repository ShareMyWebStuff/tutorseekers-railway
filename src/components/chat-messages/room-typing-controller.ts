import { isRoomTypingChanged, type RoomTypingInput } from "../../../shared/realtime/room-typing-events";
import { typingTiming } from "../../../shared/realtime/typing-events";
import { roomPresenceDisplayName } from "../../../shared/room-occupancy";
import { createTypingActivity, type TypingClock } from "../../lib/messaging/client/typing-state";
import type { RoomOccupancySource } from "./room-occupancy-controller";

type Port = Readonly<{ publish(input: RoomTypingInput, active: boolean): boolean }>;
export type RoomTypingState = Readonly<{ source: string; wording: string; announcement: string; canPublish: boolean }>;
const initial: RoomTypingState = Object.freeze({ source: "", wording: "", announcement: "", canPublish: false });
const defaultClock: TypingClock = { now: () => Date.now(), setTimeout: (run, delay) => globalThis.setTimeout(run, delay), clearTimeout: timer => globalThis.clearTimeout(timer) };
const key = (source: RoomOccupancySource | null) => source ? JSON.stringify([source.scope, source.roomId, source.subscriptionId]) : "";

/** Labels are already authorised/account-deduplicated by the server. The UI
 * never receives participant identifiers or tries to reconstruct a roster. */
export function roomTypingWording(displayNames: readonly string[], additionalCount: number): string {
  const names = displayNames.map(roomPresenceDisplayName);
  if (!names.length) return "";
  if (additionalCount > 0) return `${names[0]}, ${names[1]} and ${additionalCount} ${additionalCount === 1 ? "other" : "others"} are typing…`;
  if (names.length === 1) return `${names[0]} is typing…`;
  if (names.length === 2) return `${names[0]} and ${names[1]} are typing…`;
  return `${names[0]}, ${names[1]} and ${names[2]} are typing…`;
}

/** Owns only the current source, one local inactivity timer, one incoming
 * expiry and one coalesced announcement. No draft text, socket, query or room
 * subscription is retained. A permission/reconnection recovery never edits. */
export function createRoomTypingController(initialPort: Port, clock: TypingClock = defaultClock) {
  let port = initialPort, source: RoomOccupancySource | null = null;
  let enabled = false, posting = false, disposed = false, lifetime = 0;
  let state = initial, floor = BigInt(0), lastAnnounced = -Infinity;
  let confirmingWhileChecking = false, permissionEpoch = 0;
  let pendingPermission: { canPublish: boolean; validUntil: number; epoch: number } | null = null;
  let expiry: ReturnType<TypingClock["setTimeout"]> | undefined, announcement: ReturnType<TypingClock["setTimeout"]> | undefined;
  let announcementAt: number | undefined;
  const listeners = new Set<() => void>();
  const publish = (patch: Partial<RoomTypingState>) => {
    const next = { ...state, ...patch };
    if (next.source === state.source && next.wording === state.wording && next.announcement === state.announcement && next.canPublish === state.canPublish) return;
    state = next;
    for (const listener of listeners) listener();
  };
  const activity = createTypingActivity(active => {
    if (!source || active && (!enabled || !posting || !state.canPublish || disposed)) return false;
    try { return port.publish({ version: 1, roomId: source.roomId, subscriptionId: source.subscriptionId }, active) === true; }
    catch { return false; }
  }, clock);
  const apply = () => activity.setEnabled(!disposed && enabled && posting && state.canPublish);
  const cancelExpiry = () => { if (expiry !== undefined) clock.clearTimeout(expiry); expiry = undefined; };
  const cancelAnnouncement = () => { if (announcement !== undefined) clock.clearTimeout(announcement); announcement = undefined; announcementAt = undefined; };
  const clear = (permission = true) => {
    cancelExpiry(); cancelAnnouncement();
    publish({ wording: "", announcement: "", ...(permission ? { canPublish: false } : {}) });
    apply();
  };
  const announce = (pendingAt?: number) => {
    if (announcement !== undefined || !state.wording || state.wording === state.announcement) return;
    announcementAt = Math.max(clock.now(), pendingAt ?? clock.now() + 250, lastAnnounced + 1_000);
    announcement = clock.setTimeout(() => {
      announcement = undefined; announcementAt = undefined;
      if (!disposed && enabled && state.wording) { lastAnnounced = clock.now(); publish({ announcement: state.wording }); }
    }, announcementAt - clock.now());
  };
  const forgetPermission = () => { pendingPermission = null; permissionEpoch++; };
  const deactivate = () => { activity.setEnabled(false); enabled = false; posting = false; confirmingWhileChecking = false; forgetPermission(); clear(); };
  const dispose = () => {
    if (disposed) return;
    deactivate(); activity.dispose(); disposed = true; source = null; listeners.clear();
  };
  return Object.freeze({
    port(value: Port) { port = value; },
    retain() {
      const at = ++lifetime;
      return () => { deactivate(); queueMicrotask(() => { if (lifetime === at) dispose(); }); };
    },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => state,
    getServerSnapshot: () => initial,
    context(next: RoomOccupancySource | null, readable: boolean, canPost: boolean, checking = false) {
      if (disposed) return;
      const changed = key(next) !== key(source);
      // A foreground HTTP recheck may complete after the shared socket has
      // already confirmed this exact source. Retain only that own boolean,
      // never peer labels, while waiting for current HTTP reading authority.
      if (changed || !readable && (enabled || checking && !confirmingWhileChecking || !checking)) forgetPermission();
      if (changed || !readable) activity.setEnabled(false);
      if (changed) { source = next; floor = BigInt(0); clear(); publish({ source: key(next) }); }
      enabled = readable && !!next;
      posting = canPost;
      confirmingWhileChecking = !enabled && checking && !!next;
      if (!enabled) clear();
      else if (pendingPermission) {
        if (pendingPermission.epoch === permissionEpoch && pendingPermission.validUntil > clock.now()) publish({ canPublish: pendingPermission.canPublish });
        pendingPermission = null;
      }
      apply();
    },
    receive(value: unknown, observedSource?: RoomOccupancySource | null) {
      if (disposed || !enabled && !confirmingWhileChecking || !source || observedSource !== undefined && key(observedSource) !== key(source)
        || !isRoomTypingChanged(value) || value.roomId !== source.roomId || value.subscriptionId !== source.subscriptionId || value.validUntil <= clock.now()) return;
      const revision = BigInt(value.revision);
      if (revision <= floor) return;
      floor = revision;
      if (!enabled) {
        pendingPermission = { canPublish: value.canPublish, validUntil: Math.min(value.validUntil, clock.now() + typingTiming.clientExpiryMs), epoch: permissionEpoch };
        return;
      }
      pendingPermission = null;
      cancelExpiry();
      const wording = roomTypingWording(value.displayNames, value.additionalCount);
      const changed = wording !== state.wording, pendingAt = announcementAt;
      if (changed) cancelAnnouncement();
      // A healthy correction can precede the old browser expiry callback.
      // Clear obsolete aria text atomically with its visual replacement; the
      // replacement keeps the existing coalescing deadline and pacing limit.
      publish({ wording, canPublish: value.canPublish, ...(changed ? { announcement: "" } : {}) });
      apply();
      if (!wording) { cancelAnnouncement(); publish({ announcement: "" }); }
      else {
        announce(pendingAt);
        // The server deadline can shorten, never extend, the independent
        // ten-second safety limit. Identical revision replays cannot renew it.
        expiry = clock.setTimeout(() => { expiry = undefined; clear(false); }, Math.max(1, Math.min(typingTiming.clientExpiryMs, value.validUntil - clock.now())));
      }
    },
    invalidate() { if (!disposed) { forgetPermission(); clear(); } },
    suspend: deactivate,
    input: activity.input,
    stop: activity.stop,
    dispose,
    getDiagnostics: () => ({ disposed, incomingExpiry: expiry !== undefined, announcementTimer: announcement !== undefined, listeners: listeners.size }),
  });
}

export type RoomTypingController = ReturnType<typeof createRoomTypingController>;
