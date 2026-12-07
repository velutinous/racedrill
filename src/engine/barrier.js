// A one-shot barrier for staged requests. Each party registers a release
// function once its request is staged (connection open, bytes held back).
// When every expected party has either arrived or dropped out, the barrier
// releases arrivals in the planned order, applying planned offsets.
//
// Offsets of 0 are released synchronously in one loop, so the final bytes are
// written back to back with no event-loop turns in between. Non-zero offsets
// use timers (millisecond resolution); the recorded release times show what
// actually happened.

export class Barrier {
  /**
   * @param {string} id
   * @param {string[]} expected party keys
   * @param {{order: string[], offsets: Record<string, number>}} plan
   * @param {{timeoutMs: number, clock: () => number, signal?: AbortSignal}} opts
   */
  constructor(id, expected, plan, opts) {
    this.id = id;
    this.expected = new Set(expected);
    this.plan = plan;
    this.opts = opts;
    /** @type {Map<string, () => void>} */
    this.arrived = new Map();
    this.dropped = new Set();
    this.opened = false;
    /** @type {number|null} */
    this.openedAt = null;
    /** @type {string[]} */
    this.timedOut = [];
    /** @type {(() => void)[]} */
    this.waiters = [];
    this.timer = setTimeout(() => this.open(true), opts.timeoutMs);
    opts.signal?.addEventListener('abort', () => this.open(true), { once: true });
  }

  /** Register a staged request. @param {string} key @param {() => void} release */
  arrive(key, release) {
    if (this.opened) { release(); return; }
    this.arrived.set(key, release);
    this.check();
  }

  /** A party will not arrive (e.g. its connection failed). @param {string} key */
  drop(key) {
    if (this.opened) return;
    this.dropped.add(key);
    this.check();
  }

  check() {
    for (const k of this.expected) if (!this.arrived.has(k) && !this.dropped.has(k)) return;
    this.open(false);
  }

  /** @param {boolean} timedOut */
  open(timedOut) {
    if (this.opened) return;
    this.opened = true;
    clearTimeout(this.timer);
    this.openedAt = this.opts.clock();
    if (timedOut) this.timedOut = [...this.expected].filter((k) => !this.arrived.has(k) && !this.dropped.has(k));
    const order = this.plan.order.filter((k) => this.arrived.has(k));
    for (const k of this.arrived.keys()) if (!order.includes(k)) order.push(k);
    const immediate = order.filter((k) => !(this.plan.offsets[k] > 0));
    for (const k of immediate) this.arrived.get(k)?.();
    for (const k of order) {
      const off = this.plan.offsets[k];
      if (off > 0) setTimeout(() => this.arrived.get(k)?.(), off);
    }
    for (const w of this.waiters) w();
  }

  /** Resolves when the barrier opens. */
  wait() { return this.opened ? Promise.resolve() : new Promise((r) => this.waiters.push(() => r(undefined))); }
}
