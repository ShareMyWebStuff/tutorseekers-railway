import type { AccountRole, ConversationTypingChanged } from "../../../shared/realtime";
import { isConversationTypingInput, typingTiming } from "../../../shared/realtime";
import { ExpiryQueue } from "../auth/expiry-queue";

export type TypingPermissionState = Readonly<{ participantUserIds: readonly string[]; role: AccountRole; sessionExpiresAt: number }>;
export type TypingSource = Readonly<{ socketId: string; userId: string; sessionId: string; role: AccountRole; isCurrent(): boolean }>;
export type TypingTimer = ReturnType<typeof setTimeout> | number;
export type TypingClock = Readonly<{ now(): number; setTimeout(callback: () => void, delayMs: number): TypingTimer; clearTimeout(timer: TypingTimer): void }>;
type Bucket = { tokens: number; updatedAt: number };
type Account = { sources: number; bucket: Bucket };
type Source = { type: "source"; identity: TypingSource; revision: number; bucket: Bucket; acceptedAt: number; requestedConversation?: string; work?: Work; activity?: Activity };
type Activity = { source: Source; aggregate: Aggregate; expiresAt: number };
type Aggregate = { conversationId: string; userId: string; sources: Set<Source>; recipients: Set<string>; lastEmittedAt: number; authorizationOrder: number };
type Work = { type: "work"; key: string; conversationId: string; userId: string; sessionId: string; epoch: number; requests: Map<Source, number>; expired: boolean; order: number };

export function createTypingManager(options: {
  lookup(conversationId: string, userId: string, sessionId: string): Promise<TypingPermissionState | null>;
  emit(userId: string, payload: ConversationTypingChanged): void;
  isHealthy(): boolean;
  clock?: TypingClock;
  wallNow?: () => number;
  concurrency?: number;
  queueMax?: number;
  maxSources?: number;
  lookupTimeoutMs?: number;
}) {
  const clock: TypingClock = options.clock ?? { now: () => performance.now(), setTimeout: (callback, delay) => setTimeout(callback, delay), clearTimeout: (timer) => clearTimeout(timer) };
  const wallNow = options.wallNow ?? Date.now;
  const concurrency = options.concurrency ?? 8, queueMax = options.queueMax ?? 256, maxSources = options.maxSources ?? 20_000, lookupTimeoutMs = options.lookupTimeoutMs ?? 2_200;
  if (![concurrency, queueMax, maxSources, lookupTimeoutMs].every((value) => Number.isSafeInteger(value) && value > 0) || concurrency > 8 || queueMax > 256 || maxSources > 20_000 || lookupTimeoutMs > 5_000) throw new Error("Invalid typing limits.");
  const sources = new Map<string, Source>(), accounts = new Map<string, Account>();
  const aggregates = new Map<string, Aggregate>(), byUser = new Map<string, Set<Aggregate>>(), byConversation = new Map<string, Set<Aggregate>>();
  const queued = new Map<string, Work>(), running = new Map<string, Work>();
  const expiries = new ExpiryQueue<Source | Work>();
  let timer: TypingTimer | undefined, timerAt = Infinity, stopped = false, epoch = 0, sequence = BigInt(0), activeSources = 0, lookupOrder = 0;
  const counts = { queries: 0, outgoing: 0, received: 0, rejected: 0, expired: 0, maximumActiveLookups: 0 };
  const aggregateKey = (conversationId: string, userId: string) => JSON.stringify([conversationId, userId]);
  const index = (map: Map<string, Set<Aggregate>>, key: string, aggregate: Aggregate) => { const values = map.get(key) ?? new Set<Aggregate>(); values.add(aggregate); map.set(key, values); };
  const unindex = (map: Map<string, Set<Aggregate>>, key: string, aggregate: Aggregate) => { const values = map.get(key); values?.delete(aggregate); if (values?.size === 0) map.delete(key); };
  const consume = (bucket: Bucket, capacity: number, perSecond: number) => {
    const now = clock.now(); bucket.tokens = Math.min(capacity, bucket.tokens + Math.max(0, now - bucket.updatedAt) * perSecond / 1_000); bucket.updatedAt = now;
    if (bucket.tokens < 1) return false; bucket.tokens--; return true;
  };
  const publish = (aggregate: Aggregate, isTyping: boolean, recipients: ReadonlySet<string> = aggregate.recipients) => {
    if (stopped) return;
    const payload: ConversationTypingChanged = Object.freeze({ version: 1, conversationId: aggregate.conversationId, participantId: aggregate.userId, isTyping, sequence: String(++sequence) });
    for (const recipient of recipients) {
      if (recipient === aggregate.userId) continue;
      try { options.emit(recipient, payload); counts.outgoing++; } catch { /* Optional activity cannot interrupt messaging. */ }
    }
    aggregate.lastEmittedAt = clock.now();
  };
  const removeActivity = (source: Source) => {
    const activity = source.activity; if (!activity) return;
    source.activity = undefined; activeSources--; activity.aggregate.sources.delete(source);
    if (activity.aggregate.sources.size) return;
    const aggregate = activity.aggregate;
    aggregates.delete(aggregateKey(aggregate.conversationId, aggregate.userId));
    unindex(byConversation, aggregate.conversationId, aggregate); unindex(byUser, aggregate.userId, aggregate);
    for (const userId of aggregate.recipients) unindex(byUser, userId, aggregate);
    publish(aggregate, false);
  };
  const scheduleSource = (source: Source) => {
    const deadline = Math.min(source.activity?.expiresAt ?? Infinity, source.work ? source.acceptedAt + typingTiming.serverExpiryMs : Infinity);
    if (deadline === Infinity) expiries.delete(source); else expiries.set(source, deadline);
  };
  const detach = (source: Source) => {
    const work = source.work; source.work = undefined;
    work?.requests.delete(source);
    if (work && !work.requests.size && queued.get(work.key) === work) queued.delete(work.key);
    scheduleSource(source);
  };
  const clear = (source: Source) => { source.revision++; detach(source); removeActivity(source); expiries.delete(source); source.requestedConversation = undefined; };
  const clearAggregate = (aggregate: Aggregate) => { for (const source of [...aggregate.sources]) clear(source); };
  const fence = () => {
    epoch++;
    for (const work of [...queued.values(), ...running.values()]) {
      work.expired = true;
      for (const source of [...work.requests.keys()]) { source.revision++; detach(source); }
    }
    queued.clear();
  };
  const healthy = () => !stopped && options.isHealthy();
  const current = (source: Source) => sources.get(source.identity.socketId) === source && source.identity.isCurrent();
  const arm = () => {
    const next = expiries.peek()?.deadline ?? Infinity;
    if (timer !== undefined && next === timerAt) return;
    if (timer !== undefined) clock.clearTimeout(timer);
    timer = undefined; timerAt = next;
    if (stopped || next === Infinity) return;
    timer = clock.setTimeout(() => {
      timer = undefined; timerAt = Infinity;
      let remaining = 500;
      while (remaining-- > 0 && expiries.peek() && expiries.peek()!.deadline <= clock.now()) {
        const item = expiries.peek()!.key; expiries.delete(item);
        if (item.type === "work") {
          item.expired = true;
          for (const source of [...item.requests.keys()]) { clear(source); counts.rejected++; }
        } else {
          if (item.work && item.acceptedAt + typingTiming.serverExpiryMs <= clock.now()) { item.revision++; detach(item); }
          if (item.activity && item.activity.expiresAt <= clock.now()) { removeActivity(item); counts.expired++; }
          scheduleSource(item);
        }
      }
      arm();
    }, Math.max(0, next - clock.now()));
  };
  const pump = () => {
    if (stopped) return;
    for (const work of queued.values()) {
      if (running.size >= concurrency) break;
      if (running.has(work.key)) continue;
      queued.delete(work.key);
      if (!work.requests.size) continue;
      running.set(work.key, work); work.order = ++lookupOrder; counts.queries++; counts.maximumActiveLookups = Math.max(counts.maximumActiveLookups, running.size);
      expiries.set(work, clock.now() + lookupTimeoutMs); arm();
      // Never release this physical concurrency slot merely on an outer timer:
      // an adapter ignoring cancellation must not create unbounded SQL work.
      void Promise.resolve().then(() => options.lookup(work.conversationId, work.userId, work.sessionId)).then((state) => {
        if (stopped || work.expired || work.epoch !== epoch || !healthy()) return;
        const touched = new Set<Aggregate>();
        for (const [source, revision] of work.requests) {
          if (source.work !== work || source.revision !== revision || !current(source) || source.acceptedAt + typingTiming.serverExpiryMs <= clock.now()) continue;
          source.work = undefined;
          if (!state || state.role !== source.identity.role || !Number.isFinite(state.sessionExpiresAt) || state.sessionExpiresAt <= wallNow() || state.participantUserIds.length < 2 || state.participantUserIds.length > 3 || !state.participantUserIds.includes(source.identity.userId)) {
            const aggregate = source.activity?.aggregate; if (aggregate) clearAggregate(aggregate); else clear(source);
            counts.rejected++; continue;
          }
          const key = aggregateKey(work.conversationId, source.identity.userId);
          let aggregate = aggregates.get(key);
          const recipients = new Set(state.participantUserIds.filter((userId) => userId !== source.identity.userId));
          const older = aggregate !== undefined && work.order < aggregate.authorizationOrder;
          // Each session is checked independently. An older result can still
          // contribute to the same current audience, but cannot replace it.
          if (older && aggregate && (recipients.size !== aggregate.recipients.size || [...aggregate.recipients].some((userId) => !recipients.has(userId)))) { clear(source); continue; }
          if (!aggregate) {
            aggregate = { conversationId: work.conversationId, userId: source.identity.userId, sources: new Set(), recipients, lastEmittedAt: -Infinity, authorizationOrder: work.order };
            aggregates.set(key, aggregate); index(byConversation, aggregate.conversationId, aggregate); index(byUser, aggregate.userId, aggregate);
            for (const userId of aggregate.recipients) index(byUser, userId, aggregate);
          } else if (!older) {
            aggregate.authorizationOrder = work.order;
            const previousRecipients = aggregate.recipients;
            if (recipients.size !== previousRecipients.size || [...recipients].some((userId) => !previousRecipients.has(userId))) {
              const removed = new Set([...previousRecipients].filter((userId) => !recipients.has(userId)));
              if (removed.size) publish(aggregate, false, removed);
              for (const userId of aggregate.recipients) unindex(byUser, userId, aggregate);
              aggregate.recipients = recipients;
              for (const userId of recipients) index(byUser, userId, aggregate);
              aggregate.lastEmittedAt = -Infinity;
            }
          }
          if (!source.activity) { activeSources++; aggregate.sources.add(source); }
          source.activity = { source, aggregate, expiresAt: Math.min(source.acceptedAt + typingTiming.serverExpiryMs, clock.now() + state.sessionExpiresAt - wallNow()) };
          scheduleSource(source); touched.add(aggregate);
        }
        for (const aggregate of touched) if (clock.now() - aggregate.lastEmittedAt >= typingTiming.minAcceptedRefreshMs) publish(aggregate, true);
      }).catch(() => {
        if (!stopped && work.epoch === epoch) for (const source of [...work.requests.keys()]) if (source.work === work) { clear(source); counts.rejected++; }
      }).finally(() => {
        expiries.delete(work); if (running.get(work.key) === work) running.delete(work.key);
        for (const source of work.requests.keys()) if (source.work === work) { source.work = undefined; scheduleSource(source); }
        work.requests.clear(); arm(); pump();
      });
    }
  };
  const stopSocket = (socketId: string, conversationId?: string) => {
    const source = sources.get(socketId);
    if (source && (conversationId === undefined || source.requestedConversation === conversationId || source.activity?.aggregate.conversationId === conversationId)) { clear(source); arm(); }
  };
  return {
    register(identity: TypingSource): () => void {
      if (stopped || sources.has(identity.socketId) || sources.size >= maxSources) return () => undefined;
      const source: Source = { type: "source", identity, revision: 0, bucket: { tokens: 12, updatedAt: clock.now() }, acceptedAt: -Infinity };
      sources.set(identity.socketId, source);
      const account = accounts.get(identity.userId) ?? { sources: 0, bucket: { tokens: 30, updatedAt: clock.now() } }; account.sources++; accounts.set(identity.userId, account);
      return () => {
        if (sources.get(identity.socketId) !== source) return;
        clear(source); sources.delete(identity.socketId); account.sources--; if (!account.sources) accounts.delete(identity.userId); arm();
      };
    },
    start(socketId: string, payload: unknown): void {
      counts.received++;
      const source = sources.get(socketId);
      if (!source || !isConversationTypingInput(payload) || !current(source)) { counts.rejected++; return; }
      if (!healthy()) { fence(); for (const aggregate of [...aggregates.values()]) clearAggregate(aggregate); arm(); counts.rejected++; return; }
      const same = source.requestedConversation === payload.conversationId;
      if (same && (source.work || source.activity) && clock.now() - source.acceptedAt < typingTiming.minAcceptedRefreshMs) { counts.rejected++; return; }
      const account = accounts.get(source.identity.userId)!;
      if (!consume(source.bucket, 12, 1.2) || !consume(account.bucket, 30, 3)) { counts.rejected++; return; }
      if (!same) clear(source); else { source.revision++; detach(source); }
      source.acceptedAt = clock.now(); source.requestedConversation = payload.conversationId;
      const key = JSON.stringify([source.identity.userId, source.identity.sessionId, payload.conversationId]);
      let work = queued.get(key) ?? running.get(key);
      if (!work || work.expired || work.epoch !== epoch) {
        if (queued.size >= queueMax) { counts.rejected++; scheduleSource(source); arm(); return; }
        work = { type: "work", key, conversationId: payload.conversationId, userId: source.identity.userId, sessionId: source.identity.sessionId, epoch, requests: new Map(), expired: false, order: 0 };
        queued.set(key, work);
      }
      source.work = work; work.requests.set(source, source.revision); scheduleSource(source); arm(); pump();
    },
    stopSocket,
    invalidateConversation(conversationId: string) { fence(); for (const aggregate of [...(byConversation.get(conversationId) ?? [])]) clearAggregate(aggregate); arm(); },
    invalidateUser(userId: string) { fence(); for (const aggregate of [...(byUser.get(userId) ?? [])]) clearAggregate(aggregate); arm(); },
    invalidateSession(sessionId: string) { fence(); for (const source of sources.values()) if (source.identity.sessionId === sessionId) clear(source); arm(); },
    invalidateAll() { fence(); for (const aggregate of [...aggregates.values()]) clearAggregate(aggregate); arm(); },
    stop() {
      if (stopped) return;
      stopped = true; fence(); if (timer !== undefined) clock.clearTimeout(timer); timer = undefined; timerAt = Infinity;
      for (const source of sources.values()) clear(source);
      sources.clear(); accounts.clear(); aggregates.clear(); byUser.clear(); byConversation.clear(); queued.clear(); running.clear(); expiries.clear();
    },
    getDiagnostics: () => ({ ...counts, sources: sources.size, accounts: accounts.size, activeSources, participants: aggregates.size, pending: queued.size, activeLookups: running.size, expiryEntries: expiries.size, timerActive: timer !== undefined }),
  };
}
