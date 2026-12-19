/**
 * One-at-a-time background job status, shared by slow admin actions
 * (proxy checks, proxy imports, token minting) so requests return at once.
 */
export type BackgroundJobState = "idle" | "running" | "success" | "error";

export interface BackgroundJobStatus<T = unknown> {
  state: BackgroundJobState;
  startedAt?: string;
  finishedAt?: string;
  message?: string;
  result?: T;
}

export class BackgroundJob<T = unknown> {
  private status: BackgroundJobStatus<T> = { state: "idle" };

  constructor(private readonly label: string) {}

  getStatus(): BackgroundJobStatus<T> {
    return { ...this.status };
  }

  get running(): boolean {
    return this.status.state === "running";
  }

  /** Start the work in the background. Returns the running status; throws a 409-tagged error if busy. */
  start(runningMessage: string, work: () => Promise<{ message?: string; result: T }>): BackgroundJobStatus<T> {
    if (this.status.state === "running") {
      const error = new Error(`A ${this.label} job is already running. Wait for it to finish.`) as Error & { statusCode?: number };
      error.statusCode = 409;
      throw error;
    }
    const startedAt = this.status.startedAt = new Date().toISOString();
    this.status = { state: "running", startedAt, message: runningMessage };
    void (async () => {
      try {
        const { message, result } = await work();
        this.status = {
          state: "success",
          startedAt,
          finishedAt: new Date().toISOString(),
          ...(message ? { message } : {}),
          result
        };
      } catch (error) {
        this.status = {
          state: "error",
          startedAt,
          finishedAt: new Date().toISOString(),
          message: error instanceof Error ? error.message : `The ${this.label} job failed.`
        };
      }
    })();
    return this.getStatus();
  }
}
