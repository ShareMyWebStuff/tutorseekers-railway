/** A recorded monotonic offset and the wall-clock epoch actually observed by
 * the native driver. Replay never samples either clock itself. */
export type ReplayTime = Readonly<{ at: number; epoch: number }>;
export type DeepReadonly<Value> = Value extends object ? { readonly [Field in keyof Value]: DeepReadonly<Value[Field]> } : Value;
type Kind<Events> = Extract<keyof Events, string>;
export type ReplayRecord<Events extends object> = {
  [Event in Kind<Events>]: Readonly<{ sequence: number; kind: Event; data: DeepReadonly<Events[Event]>; at: number; epoch: number }>
}[Kind<Events>];
export type ReplaySnapshotters<Events extends object> = Partial<{
  [Event in Kind<Events>]: (data: Events[Event]) => DeepReadonly<Events[Event]>
}>;

/** Default snapshots are detached, frozen plain-data graphs. Rich mutable
 * classes/Map/Set are deliberately rejected: Object.freeze would not freeze
 * their internal state. Native descriptors use data-only DTOs instead. */
function snapshot<Value>(value: Value): DeepReadonly<Value> {
  const copied = structuredClone(value), seen = new Set<object>();
  const freeze = (entry: unknown): void => {
    if (entry === null || typeof entry !== "object" || seen.has(entry)) return;
    const prototype: unknown = Object.getPrototypeOf(entry);
    if (!Array.isArray(entry) && prototype !== Object.prototype && prototype !== null) throw new Error("Replay snapshots require plain data.");
    seen.add(entry);
    for (const item of Object.values(entry)) freeze(item);
    Object.freeze(entry);
  };
  freeze(copied); return copied as DeepReadonly<Value>;
}

/** Bounded capture is intentionally separate from model computation. Calls
 * made inside optional production emit handlers cannot throw capture errors;
 * replay surfaces the first failure after native cleanup has completed.
 *
 * Custom snapshotters must return an owned immutable snapshot. They permit a
 * small frame-specific copy instead of generic cloning on the hot path.
 * recordImmutable explicitly transfers an already immutable payload reference:
 * callers must neither mutate it nor retain mutable aliases. It performs no
 * payload copy/freeze and does not promise to freeze a caller-owned object. */
export class TimestampedReplay<Initial, Events extends object> {
  private descriptor: DeepReadonly<Initial> | undefined;
  private readonly maximumRecords: number;
  private records: ReplayRecord<Events>[] = [];
  private snapshotters: ReplaySnapshotters<Events> | undefined;
  private sealedAt: ReplayTime | undefined;
  private lastAt = -Infinity;
  private attempted = 0;
  private captured = 0;
  private overflow = false;
  private overflowedRecords = 0;
  private captureFailures = 0;
  private replayFailures = 0;
  private postCutoffRejected = 0;
  private postDisposeRejected = 0;
  private disposed = false;
  private capturing = false;
  private failed = false;
  private failure: unknown;

  constructor(options: { initial: Initial; maximumRecords: number; snapshotters?: ReplaySnapshotters<Events> }) {
    if (!Number.isSafeInteger(options.maximumRecords) || options.maximumRecords <= 0) throw new Error("Replay maximumRecords must be a positive safe integer.");
    this.maximumRecords = options.maximumRecords;
    this.descriptor = snapshot(options.initial);
    this.snapshotters = options.snapshotters ? { ...options.snapshotters } : undefined;
  }

  get initial(): DeepReadonly<Initial> {
    if (this.disposed) throw new Error("Replay collector has been disposed.");
    return this.descriptor!;
  }

  get cutoff(): ReplayTime | undefined { return this.sealedAt; }

  get diagnostics() {
    return Object.freeze({ records: this.records.length, maximumRecords: this.maximumRecords, attempted: this.attempted, captured: this.captured,
      overflow: this.overflow, overflowedRecords: this.overflowedRecords, captureFailures: this.captureFailures, replayFailures: this.replayFailures,
      sealed: this.sealedAt !== undefined, postCutoffRejected: this.postCutoffRejected, postDisposeRejected: this.postDisposeRejected,
      failed: this.failed, disposed: this.disposed, initialDescriptors: Number(this.descriptor !== undefined) });
  }

  record<Event extends Kind<Events>>(kind: Event, data: Events[Event], time: ReplayTime): boolean {
    return this.append(kind, data, time, false);
  }

  recordImmutable<Event extends Kind<Events>>(kind: Event, data: DeepReadonly<Events[Event]>, time: ReplayTime): boolean {
    return this.append(kind, data, time, true);
  }

  private fail(error: unknown): void {
    if (this.failed) return;
    this.failed = true; this.failure = error;
  }

  private validate(time: ReplayTime): void {
    if (!Number.isFinite(time.at) || time.at < 0 || !Number.isFinite(time.epoch) || time.epoch < 0) throw new Error("Replay requires finite non-negative recorded times.");
    if (time.at < this.lastAt) throw new Error("Replay monotonic offsets must preserve recording order.");
  }

  private append<Event extends Kind<Events>>(kind: Event, data: Events[Event] | DeepReadonly<Events[Event]>, time: ReplayTime, immutable: boolean): boolean {
    if (this.disposed) { this.postDisposeRejected++; return false; }
    if (this.sealedAt !== undefined) { this.postCutoffRejected++; return false; }
    this.attempted++;
    if (this.failed) { if (this.overflow) this.overflowedRecords++; return false; }
    if (this.capturing) { this.captureFailures++; this.fail(new Error("Replay capture cannot be reentrant.")); return false; }
    if (this.records.length >= this.maximumRecords) {
      this.overflow = true; this.overflowedRecords++; this.fail(new Error(`Replay record capacity ${this.maximumRecords} exceeded.`)); return false;
    }
    try {
      this.capturing = true;
      this.validate(time);
      const copy = immutable ? data as DeepReadonly<Events[Event]>
        : this.snapshotters?.[kind] ? this.snapshotters[kind]!(data as Events[Event]) : snapshot(data);
      if (this.failed || this.disposed) return false;
      const entry = Object.freeze({ sequence: this.captured, kind, data: copy, at: time.at, epoch: time.epoch }) as ReplayRecord<Events>;
      this.records.push(entry); this.lastAt = time.at; this.captured++; return true;
    } catch (error) { this.captureFailures++; this.fail(error); return false; }
    finally { this.capturing = false; }
  }

  /** Seal synchronously at the live cutoff. Even a later callback carrying an
   * equal/backdated timestamp is excluded; its sequence occurred after seal. */
  seal(time: ReplayTime): boolean {
    if (this.disposed) { this.postDisposeRejected++; return false; }
    if (this.capturing) { this.captureFailures++; this.fail(new Error("Replay capture cannot seal reentrantly.")); return false; }
    if (this.sealedAt !== undefined) {
      if (this.sealedAt.at !== time.at || this.sealedAt.epoch !== time.epoch) {
        this.captureFailures++; this.fail(new Error("A sealed replay cutoff cannot be changed."));
      }
      return !this.failed;
    }
    try { this.validate(time); this.sealedAt = Object.freeze({ at: time.at, epoch: time.epoch }); }
    catch (error) { this.captureFailures++; this.fail(error); }
    return !this.failed;
  }

  replay(visitor: (record: ReplayRecord<Events>, initial: DeepReadonly<Initial>, cutoff: ReplayTime) => void): void {
    if (this.disposed) throw new Error("Replay collector has been disposed.");
    if (this.failed) throw this.failure;
    if (this.sealedAt === undefined) { const error = new Error("Replay must be sealed before model evaluation."); this.fail(error); throw error; }
    try { for (const record of this.records) visitor(record, this.descriptor!, this.sealedAt); }
    catch (error) { this.replayFailures++; this.fail(error); throw error; }
  }

  dispose(): void {
    this.records.length = 0; this.descriptor = undefined; this.snapshotters = undefined; this.failure = undefined; this.disposed = true;
  }
}
