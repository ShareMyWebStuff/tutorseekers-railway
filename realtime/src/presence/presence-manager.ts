import type { AccountRole, PresenceChanged, PresencePreference, PresenceRemoved, PresenceSnapshot, PresenceStatus } from "../../../shared/realtime";
import { isPresenceActivity, isPresenceSubscribe, isPresenceVisibility, presenceTiming } from "../../../shared/realtime";
import type { PresencePermissionState } from "../notifications/messaging-store";
import { ExpiryQueue } from "../auth/expiry-queue";

export type PresenceTimer = ReturnType<typeof setTimeout> | number;
export type PresenceClock = Readonly<{ now(): number; setTimeout(callback: () => void, delayMs: number): PresenceTimer; clearTimeout(timer: PresenceTimer): void }>;
export type PresenceSource = Readonly<{ socketId: string; userId: string; sessionId: string; role: AccountRole; isCurrent(): boolean }>;
export type PresencePayloads = { "presence:snapshot": PresenceSnapshot; "presence:changed": PresenceChanged; "presence:removed": PresenceRemoved; "presence:preference": PresencePreference };
type Bucket = { tokens: number; at: number };
type Source = {
  type: "source"; identity: PresenceSource; revision: number; visible: boolean; hiddenAt: number; lastActivity: number; lastOrdinaryActivity: number;
  bucket: Bucket; owner?: PresencePermissionState; freshUntil: number; renewAt: number; subscriptionId?: string; conversationIds: readonly string[];
  grants: Map<string, Set<string>>; targets: Map<string, string>; published: Map<string, PresenceStatus>; work?: Work; noGrace: boolean;
  relatedUsers: Set<string>;
};
type Account = {
  type: "account"; userId: string; sources: Set<Source>; watchers: Set<Source>; version: string; allowed?: boolean; eligible?: boolean; order: number;
  lastStatus?: PresenceStatus; graceStatus?: PresenceStatus; graceSessionId?: string; graceUntil: number; idleUntil: number;
  publishedStatus?: PresenceStatus; publishedVersion?: string;
};
type Work = { type: "work"; key: string; epoch: number; order: number; expired: boolean; sources: Map<Source, number>; conversationIds: readonly string[]; identity: PresenceSource };

export function createPresenceManager(options: {
  lookup(conversationIds: readonly string[], userId: string, sessionId: string): Promise<PresencePermissionState | null>;
  emit<Event extends keyof PresencePayloads>(socketId: string, event: Event, payload: PresencePayloads[Event]): void;
  isHealthy(): boolean;
  hasConnections?(userId: string): boolean;
  clock?: PresenceClock;
  wallNow?: () => number;
  concurrency?: number;
  queueMax?: number;
  maxSources?: number;
  maxAccounts?: number;
  maxSubscriptions?: number;
  maxParticipants?: number;
  maxRelationships?: number;
  lookupTimeoutMs?: number;
}) {
  const clock: PresenceClock = options.clock ?? { now: () => performance.now(), setTimeout: (callback, delay) => setTimeout(callback, delay), clearTimeout: (timer) => clearTimeout(timer) };
  const wallNow = options.wallNow ?? Date.now;
  const concurrency = options.concurrency ?? 8, queueMax = options.queueMax ?? 256, maxSources = options.maxSources ?? 20_000;
  const maxAccounts = options.maxAccounts ?? 40_000, maxSubscriptions = options.maxSubscriptions ?? 100_000, maxParticipants = options.maxParticipants ?? 100_000, maxRelationships = options.maxRelationships ?? 200_000, lookupTimeoutMs = options.lookupTimeoutMs ?? 2_200;
  const limits = [concurrency, queueMax, maxSources, maxAccounts, maxSubscriptions, maxParticipants, maxRelationships, lookupTimeoutMs];
  if (!limits.every((value) => Number.isSafeInteger(value) && value > 0) || concurrency > 8 || queueMax > 256 || maxSources > 20_000 || maxAccounts > 40_000 || maxSubscriptions > 100_000 || maxParticipants > 100_000 || maxRelationships > 200_000 || lookupTimeoutMs > 5_000) throw new Error("Invalid presence limits.");
  const sources = new Map<string, Source>(), accounts = new Map<string, Account>(), bySession = new Map<string, Set<Source>>(), byConversation = new Map<string, Set<Source>>();
  const pending = new Map<string, Work>(), running = new Map<string, Work>(), expiries = new ExpiryQueue<Source | Account | Work>();
  const byRelatedUser = new Map<string, Set<Source>>();
  const byGraceSession = new Map<string, Set<Account>>();
  let stopped = false, epoch = 0, order = 0, sequence = BigInt(0), timer: PresenceTimer | undefined, timerAt = Infinity, subscriptions = 0, participants = 0, relationships = 0;
  const counts = { received: 0, rejected: 0, outgoing: 0, queries: 0, watcherVisits: 0, maximumActiveLookups: 0, maximumPending: 0 };
  const healthy = () => !stopped && options.isHealthy();
  const current = (source: Source) => !stopped && sources.get(source.identity.socketId) === source && source.identity.isCurrent();
  const index = (map: Map<string, Set<Source>>, key: string, source: Source) => { const entries = map.get(key) ?? new Set<Source>(); entries.add(source); map.set(key, entries); };
  const unindex = (map: Map<string, Set<Source>>, key: string, source: Source) => { const entries = map.get(key); entries?.delete(source); if (!entries?.size) map.delete(key); };
  const jitter = (source: Source) => { let hash = 0; for (const character of source.identity.socketId) hash = (hash * 31 + character.charCodeAt(0)) >>> 0; return hash % (presenceTiming.renewJitterMs + 1); };
  const consume = (source: Source) => { const now = clock.now(); source.bucket.tokens = Math.min(12, source.bucket.tokens + Math.max(0, now - source.bucket.at) / 2_000); source.bucket.at = now; if (source.bucket.tokens < 1) return false; source.bucket.tokens--; return true; };
  const emit = <Event extends keyof PresencePayloads>(source: Source, event: Event, payload: PresencePayloads[Event]) => {
    if (!current(source)) return;
    try { options.emit(source.identity.socketId, event, payload); counts.outgoing++; } catch { /* Optional presence never interrupts messaging. */ }
  };
  const nextSequence = () => String(++sequence);
  const account = (userId: string): Account | undefined => {
    const existing = accounts.get(userId); if (existing) return existing;
    if (accounts.size >= maxAccounts) return undefined;
    const created: Account = { type: "account", userId, sources: new Set(), watchers: new Set(), version: "0", order: 0, graceUntil: 0, idleUntil: clock.now() + presenceTiming.permissionLeaseMs };
    accounts.set(userId, created); return created;
  };
  const scheduleAccount = (entry: Account) => {
    if (accounts.get(entry.userId) !== entry) return;
    const now = clock.now();
    const deadline = entry.graceUntil > now ? entry.graceUntil : !entry.sources.size && !entry.watchers.size ? entry.idleUntil : Infinity;
    if (deadline === Infinity) expiries.delete(entry); else expiries.set(entry, deadline);
  };
  const clearGrace = (entry: Account) => {
    if (entry.graceSessionId) { const entries = byGraceSession.get(entry.graceSessionId); entries?.delete(entry); if (!entries?.size) byGraceSession.delete(entry.graceSessionId); }
    entry.graceSessionId = undefined; entry.graceUntil = 0; entry.graceStatus = undefined; scheduleAccount(entry);
  };
  const validOwnerMetadata = (source: Source) => source.owner !== undefined && source.owner.sessionExpiresAt > wallNow() && source.freshUntil > clock.now();
  const activeOwner = (source: Source) => current(source) && validOwnerMetadata(source);
  const state = (entry: Account, expectedVersion: string, disconnecting?: Source): PresenceStatus | undefined => {
    if (!healthy() || entry.allowed !== true || entry.version !== expectedVersion) return undefined;
    const owned = [...entry.sources].filter((source) => current(source) || source === disconnecting);
    if (!owned.length) {
      // The existing authenticated registry also covers optional-manager overload.
      if (options.hasConnections?.(entry.userId)) return undefined;
      return entry.graceUntil > clock.now() ? entry.graceStatus : "offline";
    }
    const eligible = owned.filter((source) => validOwnerMetadata(source) && source.owner!.shareOnlinePresence && source.owner!.preferenceVersion === expectedVersion);
    if (!eligible.length) return undefined;
    const now = clock.now();
    return eligible.some((source) => source.lastActivity + presenceTiming.inactivityMs > now && (source.visible || source.hiddenAt + presenceTiming.backgroundGraceMs > now)) ? "online" : "away";
  };
  const snapshot = (source: Source) => {
    if (!source.subscriptionId || !current(source)) return;
    const statuses = new Map<string, PresenceStatus>();
    if (activeOwner(source) && healthy()) for (const [userId, version] of source.targets) {
      const entry = accounts.get(userId), value = entry && state(entry, version);
      if (value !== undefined) statuses.set(userId, value);
    }
    const conversations = [...source.grants].map(([conversationId, ids]) => ({ conversationId, participantIds: [...ids].filter((id) => statuses.has(id)) })).filter((grant) => grant.participantIds.length > 0);
    source.published = statuses;
    emit(source, "presence:snapshot", { version: 1, subscriptionId: source.subscriptionId, sequence: nextSequence(), conversations, participants: [...statuses].map(([participantId, status]) => ({ participantId, status })) });
  };
  const publishAccount = (entry: Account) => {
    const aggregate = state(entry, entry.version); if (aggregate) entry.lastStatus = aggregate;
    // Fresh/changed subscriptions receive their own authoritative full
    // snapshot. Repeated identical metadata must not rescan all other viewers.
    // Version changes still visit old grants even when status text is unchanged.
    if (entry.publishedVersion === entry.version && entry.publishedStatus === aggregate) return;
    entry.publishedVersion = entry.version; entry.publishedStatus = aggregate;
    for (const watcher of [...entry.watchers]) {
      counts.watcherVisits++;
      if (!watcher.subscriptionId || !current(watcher)) continue;
      const expected = watcher.targets.get(entry.userId), value = expected && activeOwner(watcher) ? state(entry, expected) : undefined;
      const previous = watcher.published.get(entry.userId);
      if (value === undefined && previous !== undefined) {
        watcher.published.delete(entry.userId);
        emit(watcher, "presence:removed", { version: 1, subscriptionId: watcher.subscriptionId, sequence: nextSequence(), participantIds: [entry.userId] });
      } else if (value !== undefined && previous === undefined) snapshot(watcher);
      else if (value !== undefined && value !== previous) {
        watcher.published.set(entry.userId, value);
        emit(watcher, "presence:changed", { version: 1, subscriptionId: watcher.subscriptionId, sequence: nextSequence(), participantId: entry.userId, status: value });
      }
    }
  };
  const clearGrants = (source: Source) => {
    for (const userId of source.targets.keys()) {
      const entry = accounts.get(userId); if (entry) { entry.watchers.delete(source); entry.idleUntil = clock.now() + presenceTiming.permissionLeaseMs; scheduleAccount(entry); }
      participants--;
    }
    source.targets.clear(); source.grants.clear(); source.published.clear();
  };
  const clearRelationships = (source: Source) => { for (const userId of source.relatedUsers) { unindex(byRelatedUser, userId, source); relationships--; } source.relatedUsers.clear(); };
  const detach = (source: Source) => {
    const work = source.work; source.work = undefined; work?.sources.delete(source);
    if (work && !work.sources.size && pending.get(work.key) === work) pending.delete(work.key);
  };
  const scheduleSource = (source: Source) => {
    if (!current(source)) { expiries.delete(source); return; }
    const now = clock.now();
    const activity = source.lastActivity + presenceTiming.inactivityMs, hidden = source.hiddenAt + presenceTiming.backgroundGraceMs;
    const deadline = Math.min(source.renewAt, source.owner ? source.freshUntil : Infinity, activity > now ? activity : Infinity, !source.visible && hidden > now ? hidden : Infinity);
    if (deadline === Infinity) expiries.delete(source); else expiries.set(source, deadline);
  };
  const suppress = (source: Source) => {
    source.owner = undefined; source.freshUntil = 0; clearGrants(source); snapshot(source);
    const entry = accounts.get(source.identity.userId); if (entry) publishAccount(entry);
  };
  const metadata = (entry: Account, version: string, allowed: boolean, lookupOrder: number, eligible = true) => {
    if (BigInt(version) < BigInt(entry.version) || version === entry.version && lookupOrder < entry.order) return false;
    entry.version = version; entry.allowed = allowed; entry.eligible = eligible; entry.order = lookupOrder;
    entry.idleUntil = clock.now() + presenceTiming.permissionLeaseMs; scheduleAccount(entry); return true;
  };
  const pump = () => {
    if (stopped) return;
    for (const work of pending.values()) {
      if (running.size >= concurrency) break;
      if (running.has(work.key)) continue;
      pending.delete(work.key); if (!work.sources.size) continue;
      running.set(work.key, work); work.order = ++order; counts.queries++; counts.maximumActiveLookups = Math.max(counts.maximumActiveLookups, running.size);
      expiries.set(work, clock.now() + lookupTimeoutMs); arm();
      void Promise.resolve().then(() => options.lookup(work.conversationIds, work.identity.userId, work.identity.sessionId)).then((result) => {
        if (stopped || work.expired || work.epoch !== epoch || !healthy()) return;
        const touched = new Set<Account>();
        for (const [source, revision] of work.sources) {
          if (!current(source) || source.work !== work || source.revision !== revision) continue;
          source.work = undefined;
          if (!result || result.role !== source.identity.role || !Number.isFinite(result.sessionExpiresAt) || result.sessionExpiresAt <= wallNow()) { suppress(source); counts.rejected++; scheduleSource(source); continue; }
          const owner = accounts.get(source.identity.userId)!;
          const previousOwner = { version: owner.version, eligible: owner.eligible, allowed: owner.allowed };
          const accepted = metadata(owner, result.preferenceVersion, result.eligible && result.shareOnlinePresence, work.order, result.eligible);
          // Independent sessions may both contribute an older same-policy
          // result, but a newer eligibility/privacy denial also fences private
          // owner hints. A stale result cannot enable client activity listeners.
          if (!accepted && (result.preferenceVersion !== owner.version || owner.allowed !== (result.eligible && result.shareOnlinePresence) || owner.eligible !== result.eligible)) { suppress(source); scheduleSource(source); continue; }
          source.owner = result; source.freshUntil = clock.now() + presenceTiming.permissionLeaseMs;
          source.noGrace = false; clearGrace(owner); touched.add(owner);
          const changedOwner = accepted && (previousOwner.version !== owner.version || previousOwner.eligible !== owner.eligible || previousOwner.allowed !== owner.allowed);
          for (const sibling of changedOwner ? owner.sources : [source]) if (sibling.identity.role === result.role || !result.shareOnlinePresence) emit(sibling, "presence:preference", { version: 1, eligible: result.eligible, shareOnlinePresence: result.shareOnlinePresence, preferenceVersion: result.preferenceVersion });
          clearRelationships(source);
          for (const userId of new Set(result.relationshipUserIds ?? result.participants.map((target) => target.userId))) {
            if (userId === source.identity.userId || source.relatedUsers.size >= 100 || relationships >= maxRelationships) continue;
            source.relatedUsers.add(userId); index(byRelatedUser, userId, source); relationships++;
          }
          clearGrants(source);
          for (const target of result.participants) {
            if (!source.conversationIds.includes(target.conversationId) || target.userId === source.identity.userId) continue;
            const entry = account(target.userId); if (!entry) continue;
            metadata(entry, target.preferenceVersion, true, work.order);
            if (entry.allowed !== true || entry.version !== target.preferenceVersion || !source.targets.has(target.userId) && participants >= maxParticipants) continue;
            if (!source.targets.has(target.userId)) { source.targets.set(target.userId, target.preferenceVersion); entry.watchers.add(source); participants++; }
            const members = source.grants.get(target.conversationId) ?? new Set<string>(); if (members.size < 2) members.add(target.userId);
            source.grants.set(target.conversationId, members); touched.add(entry); scheduleAccount(entry);
          }
          snapshot(source); scheduleSource(source);
        }
        for (const entry of touched) publishAccount(entry);
      }).catch(() => {
        if (!stopped && work.epoch === epoch) for (const [source, revision] of work.sources) if (source.work === work && source.revision === revision) { source.work = undefined; suppress(source); scheduleSource(source); }
      }).finally(() => {
        if (running.get(work.key) === work) running.delete(work.key);
        expiries.delete(work); work.sources.clear(); pump(); arm();
      });
    }
  };
  const lookup = (source: Source) => {
    source.revision++; detach(source); source.renewAt = clock.now() + presenceTiming.renewMs + jitter(source);
    if (!current(source) || !healthy()) { suppress(source); scheduleSource(source); return; }
    const key = JSON.stringify([epoch, source.identity.userId, source.identity.sessionId, [...source.conversationIds].sort()]);
    let work = pending.get(key) ?? running.get(key);
    if (!work || work.expired) {
      if (pending.size >= queueMax) { counts.rejected++; suppress(source); scheduleSource(source); return; }
      work = { type: "work", key, epoch, order: 0, expired: false, sources: new Map(), conversationIds: source.conversationIds, identity: source.identity };
      pending.set(key, work); counts.maximumPending = Math.max(counts.maximumPending, pending.size);
    }
    source.work = work; work.sources.set(source, source.revision); scheduleSource(source); pump(); arm();
  };
  const fence = () => {
    epoch++; const canceled = new Set<Source>();
    for (const work of [...pending.values(), ...running.values()]) {
      work.expired = true;
      for (const source of work.sources.keys()) { canceled.add(source); source.revision++; source.work = undefined; source.renewAt = Math.min(source.renewAt, clock.now() + 1_000 + jitter(source)); scheduleSource(source); }
      work.sources.clear();
    }
    pending.clear();
    return canceled;
  };
  const remove = (source: Source, grace: boolean) => {
    if (sources.get(source.identity.socketId) !== source) return;
    const entry = accounts.get(source.identity.userId), former = entry && state(entry, entry.version, source);
    sources.delete(source.identity.socketId); source.revision++; detach(source); expiries.delete(source); clearGrants(source); clearRelationships(source);
    unindex(bySession, source.identity.sessionId, source);
    for (const id of source.conversationIds) { unindex(byConversation, id, source); subscriptions--; }
    if (!entry) return;
    entry.sources.delete(source); entry.idleUntil = clock.now() + presenceTiming.permissionLeaseMs;
    if (!entry.sources.size && grace && !source.noGrace && former !== undefined && former !== "offline") {
      clearGrace(entry); entry.graceUntil = clock.now() + presenceTiming.disconnectGraceMs; entry.graceStatus = former; entry.graceSessionId = source.identity.sessionId;
      const entries = byGraceSession.get(source.identity.sessionId) ?? new Set<Account>(); entries.add(entry); byGraceSession.set(source.identity.sessionId, entries);
    } else if (!entry.sources.size) clearGrace(entry);
    publishAccount(entry); scheduleAccount(entry); arm();
  };
  const arm = () => {
    const next = expiries.peek()?.deadline ?? Infinity;
    if (timer !== undefined && timerAt === next) return;
    if (timer !== undefined) clock.clearTimeout(timer); timer = undefined; timerAt = next;
    if (stopped || next === Infinity) return;
    timer = clock.setTimeout(() => {
      timer = undefined; timerAt = Infinity;
      let remaining = 500;
      while (remaining-- > 0 && expiries.peek() && expiries.peek()!.deadline <= clock.now()) {
        const item = expiries.peek()!.key; expiries.delete(item);
        if (item.type === "work") {
          item.expired = true;
          for (const source of item.sources.keys()) if (source.work === item) { source.revision++; source.work = undefined; suppress(source); scheduleSource(source); counts.rejected++; }
          item.sources.clear();
        } else if (item.type === "account") {
          if (item.graceUntil <= clock.now()) { clearGrace(item); publishAccount(item); }
          if (!item.sources.size && !item.watchers.size && item.idleUntil <= clock.now()) accounts.delete(item.userId); else scheduleAccount(item);
        } else {
          if (!current(item)) { remove(item, false); continue; }
          if (item.owner && item.freshUntil <= clock.now()) suppress(item);
          const entry = accounts.get(item.identity.userId); if (entry) publishAccount(entry);
          if (item.renewAt <= clock.now()) lookup(item); scheduleSource(item);
        }
      }
      arm();
    }, Math.max(0, next - clock.now()));
  };
  const invalidate = (affected: ReadonlySet<Source>, ownUser?: string, revokedSession?: string) => {
    const canceled = fence();
    if (ownUser) { const entry = accounts.get(ownUser); if (entry) { entry.allowed = undefined; entry.eligible = undefined; clearGrace(entry); } }
    for (const source of affected) {
      if (!current(source)) continue;
      clearGrants(source); snapshot(source);
      if (source.identity.userId === ownUser || source.identity.sessionId === revokedSession) { source.owner = undefined; source.freshUntil = 0; source.noGrace = true; }
      if (source.identity.sessionId === revokedSession) { source.visible = false; source.lastActivity = -Infinity; }
      lookup(source);
    }
    // Consecutive access signals may fence an earlier owner's fresh lookup.
    // Requeue every canceled decision through the same bounded lane, so an
    // unrelated final signal cannot strand that owner until periodic renewal.
    for (const source of canceled) if (!affected.has(source) && current(source)) lookup(source);
    if (ownUser) { const entry = accounts.get(ownUser); if (entry) publishAccount(entry); }
    arm();
  };

  return {
    register(identity: PresenceSource) {
      if (stopped || !identity.isCurrent() || sources.size >= maxSources || sources.has(identity.socketId)) return () => undefined;
      const entry = account(identity.userId); if (!entry) return () => undefined;
      const source: Source = { type: "source", identity, revision: 0, visible: false, hiddenAt: -Infinity, lastActivity: -Infinity, lastOrdinaryActivity: -Infinity,
        bucket: { tokens: 12, at: clock.now() }, freshUntil: 0, renewAt: clock.now(), conversationIds: [], grants: new Map(), targets: new Map(), published: new Map(), relatedUsers: new Set(), noGrace: false };
      sources.set(identity.socketId, source); entry.sources.add(source); index(bySession, identity.sessionId, source); clearGrace(entry);
      lookup(source); return (grace = true) => remove(source, grace);
    },
    subscribe(socketId: string, payload: unknown) {
      counts.received++; const source = sources.get(socketId);
      if (!source || !current(source) || !isPresenceSubscribe(payload)) { counts.rejected++; return false; }
      const admitted = consume(source);
      if (!admitted && payload.conversationIds.length > 0) { counts.rejected++; return false; }
      for (const id of source.conversationIds) { unindex(byConversation, id, source); subscriptions--; }
      source.subscriptionId = payload.subscriptionId; source.conversationIds = payload.conversationIds.slice(0, Math.max(0, maxSubscriptions - subscriptions));
      for (const id of source.conversationIds) { index(byConversation, id, source); subscriptions++; }
      clearGrants(source);
      clearRelationships(source);
      // Replacing/unsubscribing is an immediate owner/revision boundary, even
      // when its fresh metadata lookup is queued or fails.
      source.revision++; detach(source);
      // Releasing subscriptions always succeeds, even after admission is
      // exhausted. Empty replacements cannot create unlimited SQL or replies.
      if (!source.conversationIds.length) {
        if (admitted) snapshot(source);
        if (admitted && !activeOwner(source)) lookup(source); else { scheduleSource(source); arm(); }
        return true;
      }
      snapshot(source); lookup(source); return true;
    },
    activity(socketId: string, payload: unknown) {
      counts.received++; const source = sources.get(socketId), now = clock.now();
      if (!source || !current(source) || !isPresenceActivity(payload) || !source.visible || !activeOwner(source) || !source.owner!.shareOnlinePresence || now - source.lastOrdinaryActivity < presenceTiming.activityMs || !consume(source)) { counts.rejected++; return false; }
      source.lastActivity = now; source.lastOrdinaryActivity = now;
      const entry = accounts.get(source.identity.userId); if (entry) publishAccount(entry); scheduleSource(source); arm(); return true;
    },
    visibility(socketId: string, payload: unknown) {
      counts.received++; const source = sources.get(socketId);
      if (!source || !current(source) || !isPresenceVisibility(payload) || !consume(source)) { counts.rejected++; return false; }
      if (source.visible === payload.visible) return true;
      source.visible = payload.visible;
      if (payload.visible) source.lastActivity = clock.now(); else source.hiddenAt = clock.now();
      const entry = accounts.get(source.identity.userId); if (entry) publishAccount(entry); scheduleSource(source); arm(); return true;
    },
    invalidateUser(userId: string) {
      const entry = accounts.get(userId); const affected = new Set<Source>([...(entry?.sources ?? []), ...(entry?.watchers ?? []), ...(byRelatedUser.get(userId) ?? [])]);
      invalidate(affected, userId);
    },
    invalidateConversation(conversationId: string) { invalidate(new Set(byConversation.get(conversationId) ?? [])); },
    invalidateSession(sessionId: string) {
      const abandoned = [...(byGraceSession.get(sessionId) ?? [])];
      for (const entry of abandoned) { clearGrace(entry); publishAccount(entry); }
      const owned = new Set(bySession.get(sessionId) ?? []), affected = new Set<Source>(owned);
      for (const source of owned) { const entry = accounts.get(source.identity.userId); if (entry) { clearGrace(entry); for (const watcher of entry.watchers) affected.add(watcher); } }
      invalidate(affected, undefined, sessionId);
      for (const source of owned) { const entry = accounts.get(source.identity.userId); if (entry) publishAccount(entry); }
    },
    invalidateAll() {
      const affected = new Set(sources.values());
      for (const entry of accounts.values()) { entry.allowed = undefined; entry.eligible = undefined; clearGrace(entry); }
      for (const source of affected) { source.owner = undefined; source.freshUntil = 0; }
      invalidate(affected);
    },
    stop() {
      if (stopped) return; stopped = true; fence();
      if (timer !== undefined) clock.clearTimeout(timer); timer = undefined; timerAt = Infinity;
      sources.clear(); accounts.clear(); bySession.clear(); byConversation.clear(); byRelatedUser.clear(); byGraceSession.clear(); pending.clear(); expiries.clear(); subscriptions = 0; participants = 0; relationships = 0;
    },
    getDiagnostics: () => Object.freeze({ ...counts, sources: sources.size, accounts: accounts.size, subscriptions, participants, relationships, graceSessions: byGraceSession.size, activeLookups: running.size, pending: pending.size, expiryEntries: expiries.size, timerActive: timer !== undefined }),
  };
}
