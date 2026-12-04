// Demo scenarios against a running stack (docker compose up).
// Usage (repo root): npm install && npm run demo -- <duplicate|temporary|permanent|parallel|crash|burst|all>
// Needs Node 18+ (built-in fetch). API defaults to http://localhost:3001.

import { execSync } from 'node:child_process';

const API = process.env.API_URL ?? 'http://localhost:3001';
const run = Date.now().toString(36); // unique suffix so the demo can be run repeatedly
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Attempt { attempt_no: number; worker_id: string; result: string; error: string | null }
interface Detail {
  event: { event_id: string; status: string; attempts: number; last_error: string | null; locked_by: string | null; payload: { data: { orderId: string } } };
  attempts: Attempt[];
}

async function send(eventId: string, simulate?: string, orderId = `ORD-${eventId}`) {
  const res = await fetch(`${API}/webhooks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ eventId, type: 'order.created', data: { orderId, customerId: 'CUS-42', ...(simulate ? { simulate } : {}) } }),
  });
  return { status: res.status, body: (await res.json()) as { duplicate: boolean } };
}

async function get(eventId: string): Promise<Detail> {
  return (await fetch(`${API}/events/${encodeURIComponent(eventId)}`)).json() as Promise<Detail>;
}

async function waitDone(ids: string[], timeoutMs = 120000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const states = await Promise.all(ids.map(async (id) => (await get(id)).event.status));
    if (states.every((s) => s === 'succeeded' || s === 'failed')) return;
    await sleep(500);
  }
  throw new Error('timed out waiting for events to finish');
}

function sql(query: string): string {
  return execSync(`docker compose exec -T db psql -U postgres -d webhooks -At -c "${query}"`, { encoding: 'utf8' }).trim();
}

function show(detail: Detail) {
  const e = detail.event;
  console.log(`  ${e.event_id}: ${e.status}, ${e.attempts} attempt(s)${e.last_error ? `, last error: ${e.last_error}` : ''}`);
  for (const a of detail.attempts) {
    console.log(`    #${a.attempt_no} ${a.worker_id.padEnd(9)} ${a.result.padEnd(9)} ${a.error ?? ''}`);
  }
}

const scenarios: Record<string, () => Promise<void>> = {
  async duplicate() {
    const id = `evt_dup_${run}`;
    console.log(`\n== Duplicate: ${id} sent 10 times at once, then once more with a different orderId`);
    const res = await Promise.all(Array.from({ length: 10 }, () => send(id)));
    await send(id, undefined, 'ORD-DIFFERENT');
    console.log(`  responses: ${res.map((r) => r.status).join(' ')} (first-time deliveries: ${res.filter((r) => !r.body.duplicate).length})`);
    await waitDone([id]);
    show(await get(id));
    console.log(`  processed_orders rows for ${id}: ${sql(`SELECT count(*) FROM processed_orders WHERE event_id = '${id}'`)}`);
    console.log(`  stored orderId (first payload kept): ${(await get(id)).event.payload.data.orderId}`);
  },

  async temporary() {
    const id = `evt_flaky_${run}`;
    console.log(`\n== Temporary failure: ${id} with fail_then_succeed:2`);
    await send(id, 'fail_then_succeed:2');
    await waitDone([id]);
    show(await get(id));
  },

  async permanent() {
    const id = `evt_never_${run}`;
    console.log(`\n== Permanent failure: ${id} with always_fail (retries stop at MAX_ATTEMPTS)`);
    await send(id, 'always_fail');
    await waitDone([id]);
    show(await get(id));
    console.log(`  Retry it from the UI or: curl -X POST ${API}/events/${id}/retry`);
  },

  async parallel() {
    const ids = Array.from({ length: 6 }, (_, i) => `evt_slow_${run}_${i}`);
    console.log(`\n== Parallel: 6 events with slow:5, spread over both workers`);
    const t0 = Date.now();
    await Promise.all(ids.map((id) => send(id, 'slow:5')));
    await waitDone(ids);
    const details = await Promise.all(ids.map(get));
    details.forEach(show);
    const workers = new Set(details.flatMap((d) => d.attempts.map((a) => a.worker_id)));
    console.log(`  finished in ${((Date.now() - t0) / 1000).toFixed(1)}s (one at a time would take 30s+), workers used: ${[...workers].join(', ')}`);
  },

  async crash() {
    const id = `evt_crash_${run}`;
    console.log(`\n== Worker crash: ${id} with slow:20`);
    await send(id, 'slow:20');
    let holder: string | null = null;
    for (let i = 0; i < 40 && !holder; i++) {
      await sleep(250);
      holder = (await get(id)).event.locked_by;
    }
    if (!holder) throw new Error('no worker picked the event up');
    console.log(`  ${holder} is processing it; running: docker compose kill ${holder}`);
    execSync(`docker compose kill ${holder}`, { stdio: 'inherit' });
    console.log('  waiting for the lease to expire and the other worker to take over...');
    await waitDone([id], 180000);
    show(await get(id));
    console.log(`  processed_orders rows: ${sql(`SELECT count(*) FROM processed_orders WHERE event_id = '${id}'`)}`);
    console.log(`  restarting ${holder}`);
    execSync(`docker compose start ${holder}`, { stdio: 'inherit' });
  },

  async burst() {
    const n = Number(process.env.BURST ?? 500);
    const sims = ['ok', 'ok', 'ok', 'fail_then_succeed:1', 'always_fail', 'slow:1'];
    const ids = Array.from({ length: n }, (_, i) => `evt_burst_${run}_${i}`);
    console.log(`\n== Burst: ${n} events at once`);
    const t0 = Date.now();
    const res = await Promise.all(ids.map((id, i) => send(id, sims[i % sims.length])));
    console.log(`  all accepted: ${res.every((r) => r.status === 202)} in ${Date.now() - t0}ms`);
    const t1 = Date.now();
    const health = await fetch(`${API}/health`);
    console.log(`  API still responsive during processing: ${health.status} in ${Date.now() - t1}ms`);
    const until = Date.now() + 600000;
    for (;;) {
      const left = Number(sql(`SELECT count(*) FROM webhook_events WHERE event_id LIKE 'evt_burst_${run}_%' AND status IN ('pending','processing')`));
      process.stdout.write(`\r  still in flight: ${left}     `);
      if (left === 0) break;
      if (Date.now() > until) throw new Error('burst did not finish');
      await sleep(1000);
    }
    console.log('');
    console.log(`  terminal states: ${sql(`SELECT string_agg(status || '=' || n, ', ') FROM (SELECT status, count(*) n FROM webhook_events WHERE event_id LIKE 'evt_burst_${run}_%' GROUP BY status) s`)}`);
    console.log(`  duplicate order rows: ${sql(`SELECT count(*) - count(DISTINCT event_id) FROM processed_orders WHERE event_id LIKE 'evt_burst_${run}_%'`)}`);
    console.log(`  total time: ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  },
};

async function main() {
  const which = process.argv[2] ?? 'all';
  const order = which === 'all' ? ['duplicate', 'temporary', 'permanent', 'parallel', 'crash'] : [which];
  for (const name of order) {
    if (!scenarios[name]) {
      console.error(`unknown scenario "${name}". Use: ${Object.keys(scenarios).join(', ')}, all`);
      process.exit(1);
    }
    await scenarios[name]();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
