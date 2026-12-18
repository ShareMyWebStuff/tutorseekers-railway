import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import type { RoomOccupancySummary, RoomOccupancyUnavailableEvent, RoomParticipant, RoomParticipantsAcknowledgement, RoomParticipantsInput } from "../../../shared/realtime/room-occupancy-events";
import type { RoomOccupancyCandidate, RoomOccupancyGrant, RoomOccupancyMember, RoomOccupancySnapshot } from "../notifications/room-store";
import { ExpiryQueue } from "../auth/expiry-queue";

type Timer = ReturnType<typeof setTimeout> | number;
export type RoomOccupancyClock = Readonly<{ now(): number; setTimeout(callback: () => void, delay: number): Timer; clearTimeout(timer: Timer): void }>;
export type RoomOccupancyStamp = { revision: bigint; fingerprint: string; available?: boolean; lastSentAt?: number; lastSentRevision?: string };
export type RoomOccupancySource = RoomOccupancyCandidate & Readonly<{
  socketId: string; roomId: string; subscriptionId: string; visible: boolean; noGrace: boolean;
  sessionExpiresAt: number; expiresAt: number | null; stamp: RoomOccupancyStamp; current(): boolean;
}>;
export type RoomOccupancyPayloads = { "chat:room:occupancy": RoomOccupancySummary; "chat:room:occupancy-unavailable": RoomOccupancyUnavailableEvent };
type Grace = RoomOccupancyCandidate & { kind: "grace"; key: string; roomId: string; deadline: number };
type Cache = { members: Map<string, RoomOccupancyMember>; grants: Map<string, RoomOccupancyGrant>; blocks: Map<string, Set<string>>; freshUntil: number; expiresAt: number | null };
type Room = { id: string; epoch: number; needsLookup: boolean; cache?: Cache; graces: Map<string, Grace> };
type Work = { kind: "work"; room: Room; epoch: number; expired: boolean };
type PopulationMember = { userId: string; value: Omit<RoomParticipant, "isSelf">; digest: Buffer };
type Population = { members: Map<string, PopulationMember>; digest: Buffer };
const keyFor = (value: Pick<RoomOccupancyCandidate, "userId" | "sessionId" | "fence">) => JSON.stringify([value.userId, value.sessionId, value.fence]);
const xor = (target: Buffer, value: Buffer) => { for (let index = 0; index < target.length; index++) target[index] ^= value[index]; };

/** Ephemeral single-replica room occupancy. Live sources remain owned/indexed by
 * the existing room manager. Only shared authorised snapshots and bounded,
 * socket-free disconnect proofs are retained here. */
export function createRoomOccupancyManager(options: {
  lookup(roomId: string, candidates: readonly RoomOccupancyCandidate[]): Promise<RoomOccupancySnapshot | null>;
  sources(roomId: string): readonly RoomOccupancySource[];
  emit<Event extends keyof RoomOccupancyPayloads>(socketId: string, event: Event, value: RoomOccupancyPayloads[Event]): void;
  isHealthy(): boolean;
  clock?: RoomOccupancyClock;
  concurrency?: number; queueMax?: number; maxRooms?: number; maxGraces?: number;
}) {
  const clock: RoomOccupancyClock = options.clock ?? { now: () => Date.now(), setTimeout: (callback, wait) => setTimeout(callback, wait), clearTimeout: timer => clearTimeout(timer) };
  const concurrency = options.concurrency ?? 4, queueMax = options.queueMax ?? 1_000, maxRooms = options.maxRooms ?? 20_000, maxGraces = options.maxGraces ?? 20_000;
  if (![concurrency, queueMax, maxRooms, maxGraces].every(value => Number.isSafeInteger(value) && value > 0)
    || concurrency > 4 || queueMax > 1_000 || maxRooms > 20_000 || maxGraces > 20_000) throw new Error("Invalid room occupancy limits.");
  const secret = randomBytes(32), rooms = new Map<string, Room>(), pending = new Map<string, Room>(), running = new Map<string, Work>();
  const graceByUser = new Map<string, Set<Grace>>(), graceBySession = new Map<string, Set<Grace>>(), expiries = new ExpiryQueue<Grace | Work>();
  let stopped = false, timer: Timer | undefined, coalesce: Timer | undefined, graceCount = 0;
  const counts = { queries: 0, outgoing: 0, rejected: 0, maximumActive: 0, maximumPending: 0 };
  const now = () => clock.now();
  const live = (roomId: string) => options.sources(roomId).filter(source => source.current());
  const emit = <Event extends keyof RoomOccupancyPayloads>(source: RoomOccupancySource, event: Event, value: RoomOccupancyPayloads[Event]) => {
    if (stopped || !source.current()) return;
    if (event === "chat:room:occupancy-unavailable" && source.stamp.available === false) return;
    try {
      options.emit(source.socketId, event, value); counts.outgoing++;
      source.stamp.available = event === "chat:room:occupancy";
      if (event === "chat:room:occupancy") { source.stamp.lastSentAt = now(); source.stamp.lastSentRevision = (value as RoomOccupancySummary).revision; }
    } catch { /* Occupancy cannot interrupt chat. */ }
  };
  const unavailable = (roomId: string) => { for (const source of live(roomId)) emit(source, "chat:room:occupancy-unavailable", { version: 1, roomId, subscriptionId: source.subscriptionId }); };
  const grant = (cache: Cache, source: RoomOccupancyCandidate) => { const value = cache.grants.get(keyFor(source)); return value && value.sessionExpiresAt > now() ? value : undefined; };
  const validCache = (entry: Room) => entry.cache && entry.cache.freshUntil > now() && (entry.cache.expiresAt === null || entry.cache.expiresAt > now()) ? entry.cache : undefined;
  const population = (entry: Room, cache: Cache): Population => {
    const users = new Set<string>();
    for (const source of live(entry.id)) if (source.visible && source.sessionExpiresAt > now() && grant(cache, source)) users.add(source.userId);
    for (const grace of entry.graces.values()) if (grace.deadline > now() && grant(cache, grace)) users.add(grace.userId);
    const members = new Map<string, PopulationMember>(), digest = Buffer.alloc(32);
    for (const userId of users) {
      const member = cache.members.get(userId); if (!member?.shareRoomPresence || member.displayName === null) continue;
      const participantId = createHmac("sha256", secret).update(JSON.stringify(["participant", entry.id, userId])).digest("base64url");
      const value = { participantId, displayName: member.displayName, roomRole: member.roomRole };
      const hash = createHash("sha256").update(JSON.stringify(value)).digest(); xor(digest, hash);
      members.set(userId, { userId, value, digest: hash });
    }
    return { members, digest };
  };
  const summary = (source: RoomOccupancySource, cache: Cache, current: Population): RoomOccupancySummary | undefined => {
    const authority = grant(cache, source), member = cache.members.get(source.userId);
    if (!source.visible || !source.current() || !authority || !member) return undefined;
    let onlineCount = current.members.size;
    const digest = Buffer.from(current.digest);
    for (const userId of cache.blocks.get(source.userId) ?? []) { const hidden = current.members.get(userId); if (hidden) { onlineCount--; xor(digest, hidden.digest); } }
    const fingerprint = createHash("sha256").update(digest).update(JSON.stringify([onlineCount, member.shareRoomPresence])).digest("base64url");
    if (source.stamp.fingerprint !== fingerprint) { source.stamp.fingerprint = fingerprint; source.stamp.revision++; }
    return { version: 1, roomId: source.roomId, subscriptionId: source.subscriptionId, revision: String(source.stamp.revision), onlineCount,
      sharing: member.shareRoomPresence, validUntil: Math.floor(Math.min(cache.freshUntil, cache.expiresAt ?? Infinity, authority.sessionExpiresAt, source.sessionExpiresAt)) };
  };
  const publish = (entry: Room) => {
    const cache = validCache(entry);
    if (!cache || !options.isHealthy()) { unavailable(entry.id); return; }
    const current = population(entry, cache);
    for (const source of live(entry.id)) {
      if (!source.visible) continue;
      const value = summary(source, cache, current);
      if (value) {
        if (source.stamp.available !== true || source.stamp.lastSentRevision !== value.revision || now() - (source.stamp.lastSentAt ?? 0) >= 30_000) emit(source, "chat:room:occupancy", value);
      } else emit(source, "chat:room:occupancy-unavailable", { version: 1, roomId: source.roomId, subscriptionId: source.subscriptionId });
    }
  };
  const unindexGrace = (map: Map<string, Set<Grace>>, id: string, grace: Grace) => { const entries = map.get(id); entries?.delete(grace); if (!entries?.size) map.delete(id); };
  const removeGrace = (grace: Grace) => {
    const entry = rooms.get(grace.roomId); if (entry?.graces.get(grace.key) !== grace) return;
    entry.graces.delete(grace.key); expiries.delete(grace); graceCount--;
    unindexGrace(graceByUser, grace.userId, grace); unindexGrace(graceBySession, grace.sessionId, grace);
  };
  const removeRoom = (entry: Room) => {
    entry.epoch++; entry.cache = undefined; pending.delete(entry.id);
    for (const grace of [...entry.graces.values()]) removeGrace(grace);
    if (rooms.get(entry.id) === entry) rooms.delete(entry.id);
    if (!pending.size && coalesce !== undefined) { clock.clearTimeout(coalesce); coalesce = undefined; }
  };
  const candidates = (entry: Room) => {
    const unique = new Map<string, RoomOccupancyCandidate>();
    for (const source of live(entry.id)) if (source.visible) unique.set(keyFor(source), { userId: source.userId, sessionId: source.sessionId, role: source.role, fence: source.fence });
    for (const grace of entry.graces.values()) if (grace.deadline > now()) unique.set(grace.key, { userId: grace.userId, sessionId: grace.sessionId, role: grace.role, fence: grace.fence });
    return [...unique.values()];
  };
  function arm() {
    if (timer !== undefined) clock.clearTimeout(timer); timer = undefined;
    if (stopped || !expiries.peek()) return;
    timer = clock.setTimeout(() => {
      timer = undefined;
      for (let index = 0; index < 500; index++) {
        const next = expiries.peek(); if (!next || next.deadline > now()) break;
        expiries.delete(next.key);
        if (next.key.kind === "grace") { const roomId = next.key.roomId; removeGrace(next.key); refresh(roomId); }
        else { next.key.expired = true; next.key.room.cache = undefined; unavailable(next.key.room.id); }
      }
      arm();
    }, Math.max(0, expiries.peek()!.deadline - now()));
    if (typeof timer !== "number") timer.unref?.();
  }
  const cacheFor = (snapshot: RoomOccupancySnapshot): Cache => {
    const blocks = new Map<string, Set<string>>();
    for (const [first, second] of snapshot.blockedPairs) { const a = blocks.get(first) ?? new Set<string>(), b = blocks.get(second) ?? new Set<string>(); a.add(second); b.add(first); blocks.set(first, a); blocks.set(second, b); }
    return { members: new Map(snapshot.members.map(value => [value.userId, value])), grants: new Map(snapshot.grants.map(value => [keyFor(value), value])), blocks, freshUntil: now() + 45_000, expiresAt: snapshot.expiresAt };
  };
  function pump() {
    if (stopped) return;
    for (const entry of pending.values()) {
      if (running.size >= concurrency) return;
      if (running.has(entry.id)) continue;
      pending.delete(entry.id);
      const current = candidates(entry);
      if (!current.length) { removeRoom(entry); continue; }
      if (current.length > 2_000 || new Set(current.map(value => value.userId)).size > 1_000 || !options.isHealthy()) { entry.cache = undefined; unavailable(entry.id); continue; }
      const cache = validCache(entry);
      if (cache && !entry.needsLookup && current.every(source => grant(cache, source))) { publish(entry); continue; }
      entry.needsLookup = false;
      const work: Work = { kind: "work", room: entry, epoch: entry.epoch, expired: false };
      running.set(entry.id, work); counts.queries++; counts.maximumActive = Math.max(counts.maximumActive, running.size);
      expiries.set(work, now() + 2_500); arm();
      void Promise.resolve().then(() => options.lookup(entry.id, current)).then(snapshot => {
        if (stopped || work.expired || rooms.get(entry.id) !== entry || entry.epoch !== work.epoch || !options.isHealthy()) return;
        entry.cache = snapshot ? cacheFor(snapshot) : undefined; publish(entry);
      }).catch(() => { if (!stopped && rooms.get(entry.id) === entry && entry.epoch === work.epoch) { entry.cache = undefined; unavailable(entry.id); } })
        .finally(() => { if (running.get(entry.id) === work) running.delete(entry.id); expiries.delete(work); pump(); arm(); });
    }
  }
  function refresh(roomId: string, force = false) {
    if (stopped) return;
    let entry = rooms.get(roomId);
    if (!entry) {
      if (rooms.size >= maxRooms) { unavailable(roomId); return; }
      entry = { id: roomId, epoch: 0, needsLookup: false, graces: new Map() }; rooms.set(roomId, entry);
    }
    if (!candidates(entry).length) { removeRoom(entry); arm(); return; }
    entry.needsLookup ||= force;
    if (!pending.has(roomId) && pending.size >= queueMax) { entry.cache = undefined; unavailable(roomId); return; }
    pending.set(roomId, entry); counts.maximumPending = Math.max(counts.maximumPending, pending.size);
    if (coalesce === undefined) {
      coalesce = clock.setTimeout(() => { coalesce = undefined; pump(); }, 40);
      if (typeof coalesce !== "number") coalesce.unref?.();
    }
  }
  const invalidateRoom = (roomId: string) => {
    const entry = rooms.get(roomId); if (!entry) { refresh(roomId, true); return; }
    entry.epoch++; entry.cache = undefined;
    for (const grace of [...entry.graces.values()]) removeGrace(grace);
    unavailable(roomId); refresh(roomId, true); arm();
  };
  const cursorScope = (source: RoomOccupancySource, revision: string) => Buffer.from(JSON.stringify([source.roomId, source.userId, source.sessionId, source.subscriptionId, source.fence, revision]));
  const encodeCursor = (source: RoomOccupancySource, revision: string, offset: number) => {
    const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", secret, iv); cipher.setAAD(cursorScope(source, revision));
    const data = Buffer.concat([cipher.update(JSON.stringify({ offset }), "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64url");
  };
  const decodeCursor = (source: RoomOccupancySource, revision: string, cursor: string): number | null => {
    try {
      const raw = Buffer.from(cursor, "base64url"); if (raw.length < 29 || raw.length > 256) return null;
      const decipher = createDecipheriv("aes-256-gcm", secret, raw.subarray(0, 12)); decipher.setAAD(cursorScope(source, revision)); decipher.setAuthTag(raw.subarray(12, 28));
      const value: unknown = JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8"));
      return value && typeof value === "object" && "offset" in value && typeof value.offset === "number" && Number.isSafeInteger(value.offset) && value.offset >= 0 && value.offset <= 1_000 ? value.offset : null;
    } catch { return null; }
  };
  return Object.freeze({
    refresh,
    invalidateRoom,
    invalidateAll() { for (const entry of [...rooms.values()]) invalidateRoom(entry.id); },
    invalidateUser(userId: string) { const roomIds = new Set<string>(); for (const grace of [...graceByUser.get(userId) ?? []]) { roomIds.add(grace.roomId); removeGrace(grace); } for (const roomId of roomIds) invalidateRoom(roomId); arm(); },
    invalidateSession(sessionId: string) { const roomIds = new Set<string>(); for (const grace of [...graceBySession.get(sessionId) ?? []]) { roomIds.add(grace.roomId); removeGrace(grace); } for (const roomId of roomIds) invalidateRoom(roomId); arm(); },
    hide(source: RoomOccupancySource) {
      const entry = rooms.get(source.roomId);
      for (const grace of [...entry?.graces.values() ?? []]) if (grace.userId === source.userId && grace.sessionId === source.sessionId) removeGrace(grace);
      emit(source, "chat:room:occupancy-unavailable", { version: 1, roomId: source.roomId, subscriptionId: source.subscriptionId }); refresh(source.roomId); arm();
    },
    disconnect(source: RoomOccupancySource, unexpected: boolean) {
      const entry = rooms.get(source.roomId), cache = entry && validCache(entry), authority = cache && grant(cache, source);
      if (entry && cache && unexpected && !source.noGrace && source.visible && authority && cache.members.get(source.userId)?.shareRoomPresence && graceCount < maxGraces) {
        const key = keyFor(source), previous = entry.graces.get(key); if (previous) removeGrace(previous);
        const grace: Grace = { kind: "grace", key, roomId: source.roomId, userId: source.userId, sessionId: source.sessionId, role: source.role, fence: source.fence,
          deadline: Math.min(now() + 7_500, authority.sessionExpiresAt, cache.freshUntil, cache.expiresAt ?? Infinity) };
        entry.graces.set(key, grace); graceCount++;
        for (const [map, id] of [[graceByUser, source.userId], [graceBySession, source.sessionId]] as const) { const entries = map.get(id) ?? new Set<Grace>(); entries.add(grace); map.set(id, entries); }
        expiries.set(grace, grace.deadline); arm();
      }
    },
    participants(source: RoomOccupancySource, input: RoomParticipantsInput): RoomParticipantsAcknowledgement {
      const entry = rooms.get(source.roomId), cache = entry && validCache(entry);
      if (!entry || !cache || !source.visible || !source.current() || !options.isHealthy()) return { ok: false, code: "UNAVAILABLE" };
      const current = population(entry, cache), value = summary(source, cache, current);
      if (!value) return { ok: false, code: "NOT_AVAILABLE" };
      if (value.revision !== input.revision) return { ok: false, code: "STALE" };
      const offset = input.cursor === undefined ? 0 : decodeCursor(source, value.revision, input.cursor);
      if (offset === null) return { ok: false, code: "INVALID_INPUT" };
      const blocked = cache.blocks.get(source.userId), rank = { owner: 0, moderator: 1, member: 2 };
      const visible = [...current.members.values()].filter(member => !blocked?.has(member.userId)).sort((a, b) => rank[a.value.roomRole] - rank[b.value.roomRole]
        || a.value.displayName.localeCompare(b.value.displayName, "en", { sensitivity: "base" }) || a.value.participantId.localeCompare(b.value.participantId));
      if (offset > visible.length) return { ok: false, code: "INVALID_INPUT" };
      const limit = input.limit ?? 50, slice = visible.slice(offset, offset + limit);
      return { ok: true, roomId: source.roomId, subscriptionId: source.subscriptionId, revision: value.revision, onlineCount: value.onlineCount,
        participants: slice.map(member => ({ ...member.value, isSelf: member.userId === source.userId })),
        nextCursor: offset + slice.length < visible.length ? encodeCursor(source, value.revision, offset + slice.length) : null, validUntil: value.validUntil };
    },
    getDiagnostics: () => Object.freeze({ ...counts, rooms: rooms.size, pending: pending.size, active: running.size, graces: graceCount,
      subscriptions: [...rooms.keys()].reduce((count, roomId) => count + live(roomId).filter(source => source.visible).length, 0),
      expiryEntries: expiries.size, timerCount: Number(timer !== undefined) + Number(coalesce !== undefined) }),
    stop() { if (stopped) return; stopped = true; if (timer !== undefined) clock.clearTimeout(timer); if (coalesce !== undefined) clock.clearTimeout(coalesce); timer = coalesce = undefined; for (const entry of [...rooms.values()]) removeRoom(entry); pending.clear(); graceByUser.clear(); graceBySession.clear(); expiries.clear(); },
  });
}
