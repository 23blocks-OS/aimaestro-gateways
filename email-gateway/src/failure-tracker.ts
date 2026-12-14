/**
 * Since when deliveries to AI Maestro fail (healthy rule 5). Cleared by a delivery that works, and by the IMAP service
 * when no mail is waiting for a retry any more (a dead-lettered mail must not keep the gateway unhealthy).
 */
export class FailureTracker {
  private since: number | null = null;
  private lastAt: number | null = null;
  ok(): void { this.since = null; this.lastAt = null; }
  failed(now: number): void { this.since ??= now; this.lastAt = now; }
  snapshot(): { since: number; lastAt: number } | null {
    return this.since === null ? null : { since: this.since, lastAt: this.lastAt! };
  }
  /** Run one delivery and record how it went */
  async track<T>(now: () => number, fn: () => Promise<T>): Promise<T> {
    try {
      const r = await fn();
      this.ok();
      return r;
    } catch (err) {
      this.failed(now());
      throw err;
    }
  }
}
