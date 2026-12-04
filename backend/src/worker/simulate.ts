/** Thrown for failures that retrying cannot fix, such as an unknown simulate value. */
export class NonRetryableError extends Error {}

export type Simulation =
  | { kind: 'ok' }
  | { kind: 'fail_then_succeed'; failures: number }
  | { kind: 'always_fail' }
  | { kind: 'slow'; seconds: number }
  | { kind: 'invalid'; raw: string };

/**
 * Parses data.simulate. Missing or "ok" means succeed.
 * Anything we cannot read is reported as invalid instead of guessed at.
 */
export function parseSimulation(raw: unknown): Simulation {
  if (raw === undefined || raw === null || raw === '' || raw === 'ok') return { kind: 'ok' };
  if (typeof raw !== 'string') return { kind: 'invalid', raw: JSON.stringify(raw) };
  if (raw === 'always_fail') return { kind: 'always_fail' };

  const fail = /^fail_then_succeed:(\d+)$/.exec(raw);
  if (fail) return { kind: 'fail_then_succeed', failures: Number(fail[1]) };

  const slow = /^slow:(\d+(?:\.\d+)?)$/.exec(raw);
  if (slow) return { kind: 'slow', seconds: Number(slow[1]) };

  return { kind: 'invalid', raw };
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('aborted: lease lost'));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(new Error('aborted: lease lost'));
    }, { once: true });
  });

/**
 * Runs the simulated downstream call for one attempt.
 * `attemptNo` is the event's overall attempt number (it never resets),
 * so fail_then_succeed:N fails attempts 1..N and succeeds from N+1 on.
 */
export async function runSimulation(sim: Simulation, attemptNo: number, signal?: AbortSignal): Promise<void> {
  switch (sim.kind) {
    case 'ok':
      return;
    case 'always_fail':
      throw new Error('simulated failure (always_fail)');
    case 'fail_then_succeed':
      if (attemptNo <= sim.failures) {
        throw new Error(`simulated failure ${attemptNo} of ${sim.failures} (fail_then_succeed)`);
      }
      return;
    case 'slow':
      await sleep(sim.seconds * 1000, signal);
      return;
    case 'invalid':
      throw new NonRetryableError(`unknown simulate value: ${sim.raw}`);
  }
}
