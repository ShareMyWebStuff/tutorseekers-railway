export type RoomModerationDeliveryContext = Readonly<{
  /** A receipt belongs to the actual current view and semantic admission epoch.
   * A callback which routed nothing never consumes delivery coverage. */
  publish(view: object, epoch: number, send: () => boolean): boolean;
}>;
export type RoomModerationDeliveryJob = Readonly<{
  context(revision: string, current?: () => boolean): RoomModerationDeliveryContext;
  retire(): void;
}>;

type Receipt = { epoch: number; revision: bigint };
type Job = { active: boolean; cells: number; views: WeakMap<object, Receipt> };

/** Only active opaque jobs retain receipts. View keys are weak, but accounting
 * is conservative: a cell is reclaimed at job retirement, never by relying on
 * GC. Capacity recovery invalidates every outstanding context before callback. */
export function createRoomModerationDeliveryTracker(options: { capacity?: number; onOverflow(): void }) {
  const capacity = options.capacity ?? 512;
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 512) throw new Error("Invalid moderation delivery capacity.");
  const cellLimit = capacity * 128, jobLimit = capacity + 32, jobs = new Set<Job>();
  let cells = 0, maxCells = 0, maxJobs = 0, overflows = 0, blocked = false;
  const retire = (job: Job) => {
    if (!job.active) return;
    job.active = false; jobs.delete(job); cells -= job.cells; job.cells = 0; job.views = new WeakMap();
  };
  const clear = () => { for (const job of [...jobs]) retire(job); blocked = false; };
  const overflow = () => {
    if (blocked) return;
    blocked = true; overflows++;
    for (const job of [...jobs]) retire(job);
    options.onOverflow();
  };
  return Object.freeze({
    createJob(): RoomModerationDeliveryJob | null {
      if (blocked) return null;
      if (jobs.size >= jobLimit) { overflow(); return null; }
      const job: Job = { active: true, cells: 0, views: new WeakMap() };
      jobs.add(job); maxJobs = Math.max(maxJobs, jobs.size);
      return Object.freeze({
        context(value: string, current: () => boolean = () => true): RoomModerationDeliveryContext {
          if (!/^[1-9][0-9]{0,18}$/.test(value) || BigInt(value) > BigInt("9223372036854775807")) throw new Error("Invalid moderation delivery revision.");
          const revision = BigInt(value);
          return Object.freeze({
            publish(view: object, epoch: number, send: () => boolean) {
              if (!job.active || blocked || !Number.isSafeInteger(epoch) || epoch < 0 || !current()) return false;
              const previous = job.views.get(view);
              if (previous && (epoch < previous.epoch || epoch === previous.epoch && revision <= previous.revision)) return false;
              if (!previous && cells >= cellLimit) { overflow(); return false; }
              let sent = false;
              try { sent = send(); } catch { return false; }
              if (!sent || !job.active || blocked || !current()) return false;
              // A synchronous callback may itself re-enter routing. Preserve
              // any newer receipt, and charge each actual weak view once.
              const latest = job.views.get(view);
              if (latest && (epoch < latest.epoch || epoch === latest.epoch && revision <= latest.revision)) return true;
              if (!latest) {
                if (cells >= cellLimit) { overflow(); return false; }
                cells++; job.cells++; maxCells = Math.max(maxCells, cells);
              }
              job.views.set(view, { epoch, revision }); return true;
            },
          });
        },
        retire() { retire(job); },
      });
    },
    clear,
    diagnostics: () => ({ jobs: jobs.size, cells, maxCells, maxJobs, overflows }),
  });
}
