const BACKSTOP_MS = 10_000;

/** Pushes start newest-page reads at least 1s apart while idle so a bridge's transcript reads
 * stay bounded when an agent is not actively streaming. */
export const INVALIDATION_MS = 1000;

/** When live deltas are absent, file-backed progress can still arrive quickly on push. */
export const LIVE_INVALIDATION_MS = 250;

const POLL_MS = 2000;

export class ConversationRefresh {
  private read: ((signal: AbortSignal) => Promise<void>) | null = null;
  private scope: AbortController | null = null;
  private pending = false;
  private invalidated = false;
  private running = false;
  private current: AbortController | null = null;
  private timer: number | undefined;
  private newestAt = -Infinity;
  private deltaAt = -Infinity;
  private pushes = false;
  private waiting = false;
  private live = false;
  private readonly pages: (() => Promise<void>)[] = [];
  private readonly waiters: (() => void)[] = [];
  /** when the oldest change notice no finished read has answered yet arrived (performance.now()), or null */
  private unanswered: number | null = null;
  /** the oldest notice that came while a read was running: that read may have started before the change */
  private duringRead: number | null = null;
  /** the running read could not read the conversation (readFailed): it answers no notice */
  private failedRead = false;
  private readonly unansweredListeners = new Set<(since: number | null) => void>();

  setRead(read: (signal: AbortSignal) => Promise<void>): void {
    this.scope?.abort();
    this.scope = new AbortController();
    this.clearTimer();
    this.pending = false;
    this.invalidated = false;
    this.newestAt = -Infinity;
    this.deltaAt = -Infinity;
    this.read = read;
    this.answered(null);
    for (const done of this.waiters.splice(0)) done();
  }

  setPushes(available: boolean): void {
    if (this.pushes === available) return;
    this.pushes = available;
    if (this.read !== null && !this.running && !this.invalidated && this.timer !== undefined) {
      this.clearTimer();
      this.timer = window.setTimeout(() => this.refresh(), this.backstop());
    }
  }

  setWaiting(waiting: boolean): void {
    if (this.waiting === waiting) return;
    this.waiting = waiting;
    if (this.read === null || this.running || this.invalidated) return;
    this.clearTimer();
    if (!waiting) this.timer = window.setTimeout(() => this.refresh(), this.backstop());
  }

  setLive(live: boolean): void {
    if (this.live === live) return;
    this.live = live;
    if (!live || this.read === null || this.running || !this.invalidated || this.timer === undefined) return;
    // An invalidation timer may still be waiting on the slower idle cadence: reschedule promptly
    // under LIVE_INVALIDATION_MS (or drain immediately if that shorter interval has already elapsed).
    this.clearTimer();
    void this.drain();
  }

  noteDelta(): void {
    this.deltaAt = performance.now();
  }

  get reading(): boolean {
    return this.running;
  }

  refresh(): void {
    if (this.read === null) return;
    this.clearTimer();
    this.pending = true;
    this.invalidated = false;
    void this.drain();
  }

  refreshed(): Promise<void> {
    if (this.read === null) return Promise.resolve();
    const { promise, resolve } = Promise.withResolvers<void>();
    this.waiters.push(resolve);
    this.refresh();
    return promise;
  }

  /**
   * The connection came back. A newest read sent before it may wait on a connection that died
   * silently until its deadline, holding every push behind it: it is given up and the pane read now.
   */
  restart(): void {
    if (this.read === null) return;
    this.current?.abort(new DOMException("The read was replaced after a reconnect.", "AbortError"));
    this.refresh();
  }

  invalidate(): void {
    if (this.read === null) return;
    const now = performance.now();
    if (this.running) this.duringRead ??= now;
    if (this.unanswered === null) this.answered(now);
    if (this.invalidated) return;
    this.invalidated = true;
    this.clearTimer();
    void this.drain();
  }

  page<T>(read: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const signal = this.scope?.signal;
    this.pages.push(async () => {
      try {
        if (signal === undefined || signal.aborted) throw signal?.reason ?? new DOMException("The read was cancelled.", "AbortError");
        resolve(await read(signal));
      }
      catch (cause) { reject(cause); }
    });
    this.clearTimer();
    void this.drain();
    return promise;
  }

  stop(): void {
    this.read = null;
    this.pending = false;
    this.invalidated = false;
    this.clearTimer();
    this.scope?.abort();
    this.scope = null;
    this.answered(null);
    for (const done of this.waiters.splice(0)) done();
  }

  /**
   * Hears when the conversation is known to have changed on the PC but no read since has come back (`since`, on
   * performance.now()'s clock), and when one has (null): told at once of the current state.
   */
  onUnanswered(listener: (since: number | null) => void): () => void {
    this.unansweredListeners.add(listener);
    listener(this.unanswered);
    return () => { this.unansweredListeners.delete(listener); };
  }

  /** the running read could not read the conversation: the notices it would have answered still wait */
  readFailed(): void {
    this.failedRead = true;
  }

  private answered(since: number | null): void {
    if (since === null) this.duringRead = null;
    if (this.unanswered === since) return;
    this.unanswered = since;
    for (const listener of this.unansweredListeners) listener(since);
  }

  private backstop(): number {
    return this.pushes ? BACKSTOP_MS : POLL_MS;
  }

  private invalidationDelay(): number {
    return this.live && performance.now() >= this.deltaAt + INVALIDATION_MS ? LIVE_INVALIDATION_MS : INVALIDATION_MS;
  }

  private clearTimer(): void {
    window.clearTimeout(this.timer);
    this.timer = undefined;
  }

  private async drain(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (true) {
        const page = this.pages.shift();
        if (page !== undefined) {
          void page();
          continue;
        }
        if (this.read === null || (!this.pending && !this.invalidated)) break;
        if (!this.pending && performance.now() < this.newestAt + this.invalidationDelay()) break;
        this.pending = false;
        this.invalidated = false;
        this.newestAt = performance.now();
        const scope = this.scope!.signal;
        const current = new AbortController();
        const end = (): void => current.abort(scope.reason);
        scope.addEventListener("abort", end, { once: true });
        this.current = current;
        const waiters = this.waiters.splice(0);
        this.duringRead = null;
        this.failedRead = false;
        try { await this.read(current.signal); }
        finally {
          // a finished read answers every notice that came before it started; one that came during it may not be
          if (!current.signal.aborted && !this.failedRead && this.read !== null) {
            const next = this.duringRead;
            this.duringRead = null;
            this.answered(next);
          }
          scope.removeEventListener("abort", end);
          if (this.current === current) this.current = null;
          if (current.signal.aborted && !scope.aborted) this.waiters.unshift(...waiters);
          else for (const done of waiters) done();
        }
      }
    } finally {
      this.running = false;
      if (this.read !== null) {
        this.timer = this.invalidated
          ? window.setTimeout(() => {
            this.timer = undefined;
            void this.drain();
          }, Math.max(0, this.newestAt + this.invalidationDelay() - performance.now()))
          : this.waiting ? undefined : window.setTimeout(() => this.refresh(), this.backstop());
      }
    }
  }
}
