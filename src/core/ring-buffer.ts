export class RingBuffer<T> {
  private readonly items: T[] = [];

  private bytes = 0;
  constructor(private readonly capacity: number, private readonly maxBytes = Infinity,
    private readonly sizeOf: (item: T) => number = () => 0) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new RangeError('RingBuffer capacity must be a positive integer');
    }
  }

  push(item: T): T | undefined {
    const size = this.sizeOf(item);
    if (size > this.maxBytes) return item;
    let evicted: T | undefined;
    while (this.items.length && (this.items.length >= this.capacity || this.bytes + size > this.maxBytes)) {
      evicted = this.items.shift()!;
      this.bytes -= this.sizeOf(evicted);
    }
    this.bytes += size;
    this.items.push(item);
    return evicted;
  }

  values(limit?: number): T[] {
    const selected = limit === undefined ? this.items : this.items.slice(-Math.max(0, limit));
    return [...selected];
  }

  get size(): number {
    return this.items.length;
  }
}
