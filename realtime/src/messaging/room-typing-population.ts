/** Protected, room-local indexes. Nothing here is retained on a viewer or
 * sent over the wire. Approved names are normalized by the room work owner. */
export type TypingAccount = Readonly<{ userId: string; name: string; until: number }>;
export type TypingPresentation = Readonly<{ displayNames: string[]; additionalCount: number; until: number }>;
const collator = new Intl.Collator("en", { sensitivity: "base" });
export const compareTypingAccounts = (a: TypingAccount, b: TypingAccount) => collator.compare(a.name, b.name) || a.userId.localeCompare(b.userId);

/** The usual population has no recovery watermark exclusions. Count is O(B),
 * and each prefix visits at most B+4 entries, rather than the whole room. */
export function typingPresentation(
  named: readonly TypingAccount[], deadlines: readonly TypingAccount[], accounts: ReadonlyMap<string, TypingAccount>,
  userId: string, blocked: ReadonlySet<string> | undefined,
): TypingPresentation {
  const excluded = (id: string) => id === userId || blocked?.has(id) === true;
  let count = named.length - Number(accounts.has(userId));
  for (const id of blocked ?? []) if (id !== userId && accounts.has(id)) count--;
  const displayNames: string[] = [], maximum = count >= 4 ? 2 : 3;
  for (const actor of named) {
    if (!excluded(actor.userId)) displayNames.push(actor.name);
    if (displayNames.length >= maximum) break;
  }
  let until = Infinity;
  if (count) for (const actor of deadlines) if (!excluded(actor.userId)) { until = actor.until; break; }
  return { displayNames, additionalCount: count >= 4 ? count - 2 : 0, until };
}

/** Exceptional recovery watermarks use a descending activity-order sweep.
 * One shared count/min tree is updated as a floor admits older sources. It
 * avoids building or sorting a complete population independently per viewer.
 * A blocked/self account is masked only for that bounded presentation query. */
export class TypingPopulationIndex {
  private readonly base: number;
  private readonly counts: Uint32Array;
  private readonly deadlines: Float64Array;
  private readonly active: Float64Array;
  private readonly positions: Map<string, number>;

  constructor(private readonly named: readonly TypingAccount[]) {
    this.base = 2 ** Math.ceil(Math.log2(Math.max(1, named.length)));
    this.counts = new Uint32Array(this.base * 2);
    this.deadlines = new Float64Array(this.base * 2); this.deadlines.fill(Infinity);
    this.active = new Float64Array(named.length);
    this.positions = new Map(named.map((actor, index) => [actor.userId, index]));
  }

  admit(userId: string, until: number) {
    const index = this.positions.get(userId);
    if (index === undefined || this.active[index] >= until) return;
    this.set(userId, until);
  }

  /** Replace an account's contribution after an indexed source withdrawal.
   * A remaining device may shorten its maximum deadline; the final device
   * removes the account without rebuilding the population or viewer cursor. */
  set(userId: string, until: number | undefined) {
    const index = this.positions.get(userId), value = until ?? 0;
    if (index === undefined || this.active[index] === value) return;
    this.active[index] = value; this.update(index, until ?? Infinity);
  }

  presentation(userId: string, blocked: ReadonlySet<string> | undefined): TypingPresentation {
    const masked: number[] = [];
    const mask = (id: string) => {
      const index = this.positions.get(id);
      if (index === undefined || !this.active[index] || !this.counts[this.base + index]) return;
      masked.push(index); this.update(index, Infinity);
    };
    mask(userId); for (const id of blocked ?? []) mask(id);
    const count = this.counts[1], until = this.deadlines[1], maximum = count >= 4 ? 2 : 3;
    const displayNames: string[] = [], stack = [1];
    while (stack.length && displayNames.length < maximum) {
      const node = stack.pop()!;
      if (!this.counts[node]) continue;
      if (node >= this.base) displayNames.push(this.named[node - this.base].name);
      else stack.push(node * 2 + 1, node * 2);
    }
    for (const index of masked) this.update(index, this.active[index]);
    return { displayNames, additionalCount: count >= 4 ? count - 2 : 0, until };
  }

  private update(index: number, until: number) {
    let node = this.base + index;
    this.counts[node] = Number(until !== Infinity); this.deadlines[node] = until;
    while ((node = Math.floor(node / 2)) > 0) {
      this.counts[node] = this.counts[node * 2] + this.counts[node * 2 + 1];
      this.deadlines[node] = Math.min(this.deadlines[node * 2], this.deadlines[node * 2 + 1]);
    }
  }
}
