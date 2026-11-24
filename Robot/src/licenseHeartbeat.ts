export interface LeaseResponse { leaseSeconds?: number }
export interface HeartbeatClock {
  now(): number;
  setTimeout(callback: () => void, delay: number): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
}

const systemClock: HeartbeatClock = {
  now: Date.now,
  setTimeout: (callback, delay) => setTimeout(callback, delay),
  clearTimeout: timer => clearTimeout(timer),
};

/** One renewal at a time. Stopping also invalidates any late network response. */
export class LicenseHeartbeat<T extends LeaseResponse> {
  private timer?: ReturnType<typeof setTimeout>;
  private controller?: AbortController;
  private generation = 0;
  private leaseMs = 300_000;
  private lastSuccess: number | null = null;
  private expiresAt: number | null = null;
  private nextAt: number | null = null;
  private failed = false;

  constructor(private readonly options: {
    renew(signal: AbortSignal): Promise<T>;
    renewed(payload: T): void;
    failed(): void;
    clock?: HeartbeatClock;
  }) {}

  private get clock() { return this.options.clock ?? systemClock; }
  get status() {
    return {
      connected: !this.failed && this.expiresAt !== null && this.expiresAt > this.clock.now(),
      lastHeartbeatAt: this.lastSuccess,
      leaseExpiresAt: this.expiresAt,
      nextHeartbeatAt: this.nextAt,
      heartbeatError: this.failed ? 'Runway heartbeat failed; reconnecting automatically.' : null,
    };
  }

  start(leaseSeconds?: number) {
    this.stop();
    this.leaseMs = 300_000;
    this.acceptLease(leaseSeconds);
    this.schedule(this.interval(), this.generation);
  }

  stop() {
    this.generation++;
    if (this.timer !== undefined) this.clock.clearTimeout(this.timer);
    this.timer = undefined;
    this.controller?.abort();
    this.controller = undefined;
    this.nextAt = null;
    this.expiresAt = null;
  }

  private acceptLease(seconds?: number) {
    if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 1) this.leaseMs = seconds * 1000;
    this.lastSuccess = this.clock.now();
    this.expiresAt = this.lastSuccess + this.leaseMs;
    this.failed = false;
  }

  private interval() { return Math.max(250, Math.min(60_000, this.leaseMs / 3)); }
  private schedule(delay: number, generation: number) {
    this.nextAt = this.clock.now() + delay;
    this.timer = this.clock.setTimeout(() => { void this.tick(generation); }, delay);
    this.timer.unref?.();
  }

  private async tick(generation: number) {
    this.timer = undefined;
    this.nextAt = null;
    const controller = new AbortController();
    this.controller = controller;
    const timeout = this.clock.setTimeout(() => controller.abort(), Math.max(100, Math.min(12_000, this.leaseMs / 4)));
    let delay = this.interval();
    try {
      const payload = await this.options.renew(controller.signal);
      if (generation !== this.generation) return;
      if (controller.signal.aborted) throw Error('Heartbeat timed out.');
      this.acceptLease(payload.leaseSeconds);
      this.options.renewed(payload);
      delay = this.interval();
    } catch {
      if (generation !== this.generation) return;
      this.failed = true;
      delay = Math.max(250, Math.min(5_000, this.leaseMs / 6));
      this.options.failed();
    } finally {
      this.clock.clearTimeout(timeout);
      if (generation === this.generation) {
        this.controller = undefined;
        this.schedule(delay, generation);
      }
    }
  }
}
