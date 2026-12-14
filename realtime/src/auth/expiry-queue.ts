// One indexed entry per key. Updates/removals never leave stale heap nodes.
export class ExpiryQueue<Key> {
  private readonly heap: { key: Key; deadline: number }[] = [];
  private readonly positions = new Map<Key, number>();
  private comparisons = 0;

  get size(): number { return this.heap.length; }
  get comparisonCount(): number { return this.comparisons; }

  peek(): Readonly<{ key: Key; deadline: number }> | undefined {
    const first = this.heap[0];
    return first ? { key: first.key, deadline: first.deadline } : undefined;
  }

  set(key: Key, deadline: number): void {
    if (!Number.isFinite(deadline)) throw new Error("Expiry deadlines must be finite numbers.");
    const position = this.positions.get(key);
    if (position === undefined) {
      this.positions.set(key, this.heap.length);
      this.heap.push({ key, deadline });
      this.rise(this.heap.length - 1);
      return;
    }
    const previous = this.heap[position].deadline;
    if (previous === deadline) return;
    this.heap[position].deadline = deadline;
    if (deadline < previous) this.rise(position);
    else this.sink(position);
  }

  delete(key: Key): boolean {
    const position = this.positions.get(key);
    if (position === undefined) return false;
    const last = this.heap.pop()!;
    this.positions.delete(key);
    if (position === this.heap.length) return true;
    this.heap[position] = last;
    this.positions.set(last.key, position);
    if (position > 0 && this.before(position, Math.floor((position - 1) / 2))) this.rise(position);
    else this.sink(position);
    return true;
  }

  clear(): void {
    this.heap.length = 0;
    this.positions.clear();
  }

  private before(first: number, second: number): boolean {
    this.comparisons++;
    return this.heap[first].deadline < this.heap[second].deadline;
  }

  private swap(first: number, second: number): void {
    [this.heap[first], this.heap[second]] = [this.heap[second], this.heap[first]];
    this.positions.set(this.heap[first].key, first);
    this.positions.set(this.heap[second].key, second);
  }

  private rise(start: number): void {
    let index = start;
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (!this.before(index, parent)) break;
      this.swap(index, parent);
      index = parent;
    }
  }

  private sink(start: number): void {
    let index = start;
    while (index * 2 + 1 < this.heap.length) {
      let child = index * 2 + 1;
      if (child + 1 < this.heap.length && this.before(child + 1, child)) child++;
      if (!this.before(child, index)) break;
      this.swap(index, child);
      index = child;
    }
  }
}
