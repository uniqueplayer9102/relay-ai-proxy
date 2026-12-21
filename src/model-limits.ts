import { waitForFreeSlot, type CapacityWaitOptions } from "./key-pool.js";

/**
 * Per-model in-flight request limit.
 *
 * Counts whole requests (including the time they wait for a key) from
 * acceptance until they finish, fail or the client aborts. Waiting requests
 * wake on release and share the key-pool wait helper.
 */
export class ModelConcurrencyLimiter {
  private readonly inFlight = new Map<string, number>();
  private readonly wakers = new Set<() => void>();

  /** Requests in flight for one public model. */
  count(publicModel: string): number {
    return this.inFlight.get(publicModel) ?? 0;
  }

  private hasRoom(publicModel: string, limit: number): boolean {
    return this.count(publicModel) < limit;
  }

  private notify(): void {
    for (const wake of [...this.wakers]) wake();
  }

  /**
   * Take a model slot now. Returns a release function, or undefined when the
   * model is at its limit. A missing or 0 limit means no limit, but the
   * request is still counted.
   */
  tryEnter(publicModel: string, limit: number | undefined): (() => void) | undefined {
    if (limit !== undefined && limit > 0 && !this.hasRoom(publicModel, limit)) return undefined;
    this.inFlight.set(publicModel, this.count(publicModel) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.count(publicModel);
      if (current <= 1) this.inFlight.delete(publicModel);
      else this.inFlight.set(publicModel, current - 1);
      this.notify();
    };
  }

  /** Wait for a free model slot. Callers must tryEnter again after a wake. */
  waitForSlot(publicModel: string, limit: number, options: CapacityWaitOptions): Promise<"capacity" | "timeout"> {
    return waitForFreeSlot(
      () => this.hasRoom(publicModel, limit),
      (wake) => {
        this.wakers.add(wake);
        return () => { this.wakers.delete(wake); };
      },
      options
    );
  }

  /** Reset all counts and waiters, e.g. on server shutdown. */
  clear(): void {
    this.inFlight.clear();
    this.wakers.clear();
  }
}
