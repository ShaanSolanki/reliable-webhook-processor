import { backoffMs } from '../src/worker/processor';
import { NonRetryableError, parseSimulation, runSimulation } from '../src/worker/simulate';

describe('simulate contract', () => {
  it('parses the four documented values and defaults to ok', () => {
    expect(parseSimulation(undefined)).toEqual({ kind: 'ok' });
    expect(parseSimulation('ok')).toEqual({ kind: 'ok' });
    expect(parseSimulation('always_fail')).toEqual({ kind: 'always_fail' });
    expect(parseSimulation('fail_then_succeed:2')).toEqual({ kind: 'fail_then_succeed', failures: 2 });
    expect(parseSimulation('slow:7')).toEqual({ kind: 'slow', seconds: 7 });
  });

  it('reports values it cannot read as invalid instead of guessing', () => {
    expect(parseSimulation('fail_then_succeed:-1').kind).toBe('invalid');
    expect(parseSimulation('slow:abc').kind).toBe('invalid');
    expect(parseSimulation(42).kind).toBe('invalid');
  });

  it('fail_then_succeed:N fails attempts 1..N by overall attempt number, then succeeds', async () => {
    const sim = parseSimulation('fail_then_succeed:3');
    await expect(runSimulation(sim, 1)).rejects.toThrow(/1 of 3/);
    await expect(runSimulation(sim, 3)).rejects.toThrow(/3 of 3/);
    await expect(runSimulation(sim, 4)).resolves.toBeUndefined();
  });

  it('an invalid value fails as non-retryable', async () => {
    await expect(runSimulation(parseSimulation('boom'), 1)).rejects.toBeInstanceOf(NonRetryableError);
  });

  it('slow:N stops early when the lease is lost', async () => {
    const abort = new AbortController();
    const run = runSimulation(parseSimulation('slow:30'), 1, abort.signal);
    abort.abort();
    await expect(run).rejects.toThrow(/lease lost/);
  });

  it('backoff grows exponentially, is capped, and is jittered to 50-100%', () => {
    for (let i = 0; i < 50; i++) {
      const b1 = backoffMs(1, 1000, 30000);
      const b4 = backoffMs(4, 1000, 30000);
      const b20 = backoffMs(20, 1000, 30000);
      expect(b1).toBeGreaterThanOrEqual(500);
      expect(b1).toBeLessThanOrEqual(1000);
      expect(b4).toBeGreaterThanOrEqual(4000);
      expect(b4).toBeLessThanOrEqual(8000);
      expect(b20).toBeLessThanOrEqual(30000);
    }
  });
});
