import { Claim, EventsRepository, LeaseLostError } from '../db/events.repository';
import { NonRetryableError, parseSimulation, runSimulation } from './simulate';

export interface ProcessorOptions {
  workerId: string;
  concurrency: number;
  pollIntervalMs: number;
  heartbeatMs: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
}

/** Exponential backoff with jitter: base * 2^(attempt-1), capped, then scaled by 50-100%. */
export function backoffMs(attemptInBudget: number, baseMs: number, maxMs: number): number {
  const exp = Math.min(maxMs, baseMs * 2 ** Math.max(0, attemptInBudget - 1));
  return Math.round(exp * (0.5 + Math.random() * 0.5));
}

export type AttemptOutcome = 'succeeded' | 'retry' | 'failed' | 'lease_lost';

/**
 * Pulls events from Postgres and processes them. Each worker container runs one Processor with
 * `concurrency` loops; every loop handles one event at a time.
 */
export class Processor {
  private running = false;
  private loops: Promise<void>[] = [];
  private readonly log: (msg: string) => void;

  constructor(private readonly repo: EventsRepository, private readonly opts: ProcessorOptions, log?: (msg: string) => void) {
    this.log = log ?? ((msg) => console.log(`[worker ${opts.workerId}] ${msg}`));
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    for (let i = 0; i < this.opts.concurrency; i++) this.loops.push(this.loop(i));
    this.log(`started with concurrency ${this.opts.concurrency}`);
  }

  /** Stops claiming new work and waits for in-flight events to finish (graceful shutdown). */
  async stop(): Promise<void> {
    this.running = false;
    await Promise.all(this.loops);
    this.loops = [];
  }

  private async loop(slot: number): Promise<void> {
    while (this.running) {
      try {
        const claim = await this.repo.claimNext(this.opts.workerId);
        if (!claim) {
          await sleep(this.opts.pollIntervalMs);
          continue;
        }
        await this.processClaim(claim);
      } catch (err) {
        // A DB blip should not kill the loop. Anything claimed is protected by its lease.
        this.log(`slot ${slot} error: ${(err as Error).message}`);
        await sleep(this.opts.pollIntervalMs * 2);
      }
    }
  }

  /** Runs one attempt for a claimed event and records the result. */
  async processClaim(claim: Claim): Promise<AttemptOutcome> {
    const { event, attemptNo } = claim;
    const id = event.event_id;
    const abort = new AbortController();

    // Keep the lease alive while we work, so slow events are not reclaimed by another worker.
    // If renewal fails, someone else owns the event now: stop and write nothing.
    const heartbeat = setInterval(() => {
      this.repo
        .renewLease(id, this.opts.workerId, attemptNo)
        .then((ok) => {
          if (!ok) abort.abort();
        })
        .catch((err) => this.log(`heartbeat for ${id} failed: ${(err as Error).message}`));
    }, this.opts.heartbeatMs);

    try {
      this.log(`processing ${id} attempt ${attemptNo}`);
      const data = event.payload?.data ?? {};
      const orderId = typeof data.orderId === 'string' && data.orderId ? data.orderId : null;
      if (!orderId) throw new NonRetryableError('payload has no data.orderId');

      await runSimulation(parseSimulation(data.simulate), attemptNo, abort.signal);
      if (abort.signal.aborted) throw new LeaseLostError(id, attemptNo);

      await this.repo.complete(id, this.opts.workerId, attemptNo, orderId);
      this.log(`succeeded ${id} on attempt ${attemptNo}`);
      return 'succeeded';
    } catch (err) {
      if (err instanceof LeaseLostError || abort.signal.aborted) {
        this.log(`lost lease on ${id} attempt ${attemptNo}; leaving it to the new owner`);
        return 'lease_lost';
      }
      const retryable = !(err instanceof NonRetryableError);
      const inBudget = attemptNo - event.budget_base;
      const delay = backoffMs(inBudget, this.opts.backoffBaseMs, this.opts.backoffMaxMs);
      const status = await this.repo.fail(id, this.opts.workerId, attemptNo, (err as Error).message, delay, retryable);
      if (status === null) {
        this.log(`lost lease on ${id} while recording failure`);
        return 'lease_lost';
      }
      this.log(`attempt ${attemptNo} of ${id} failed: ${(err as Error).message} -> ${status}${status === 'pending' ? ` (retry in ${delay}ms)` : ''}`);
      return status === 'failed' ? 'failed' : 'retry';
    } finally {
      clearInterval(heartbeat);
    }
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
