import { INestApplication } from '@nestjs/common';
import { Pool } from 'pg';
import request from 'supertest';
import { EventsRepository } from '../src/db/events.repository';
import { event, freshDb, makeProcessor, makeRepo, waitForTerminal, TEST_DB_URL } from './helpers';

describe('duplicate protection under concurrency', () => {
  let pool: Pool;
  let repo: EventsRepository;
  let app: INestApplication;

  beforeAll(async () => {
    pool = await freshDb();
    repo = makeRepo(pool);
    process.env.DATABASE_URL = TEST_DB_URL;
    // Import after DATABASE_URL is set, so the API's pool points at the test database.
    const { createApi } = await import('../src/main');
    app = await createApi();
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    await pool.end();
  });

  it('accepts the same eventId sent 25 times at once and stores it once', async () => {
    const body = event('evt_dup');
    const responses = await Promise.all(
      Array.from({ length: 25 }, () => request(app.getHttpServer()).post('/webhooks').send(body)),
    );
    expect(responses.every((r) => r.status === 202)).toBe(true);
    expect(responses.filter((r) => r.body.duplicate === false)).toHaveLength(1);

    const rows = await pool.query(`SELECT count(*)::int AS n FROM webhook_events WHERE event_id = 'evt_dup'`);
    expect(rows.rows[0].n).toBe(1);
  });

  it('keeps the first payload when a later delivery reuses the eventId with different data', async () => {
    await request(app.getHttpServer()).post('/webhooks').send(event('evt_first', undefined, 'ORD-FIRST')).expect(202);
    const second = await request(app.getHttpServer())
      .post('/webhooks')
      .send(event('evt_first', undefined, 'ORD-SECOND'))
      .expect(202);
    expect(second.body.duplicate).toBe(true);

    const stored = await repo.findOne('evt_first');
    expect(stored!.payload.data.orderId).toBe('ORD-FIRST');
  });

  it('lists events with search by eventId and offset pagination', async () => {
    for (const id of ['evt_page_a', 'evt_page_b', 'evt_page_c', 'other_100%']) {
      await request(app.getHttpServer()).post('/webhooks').send(event(id)).expect(202);
    }
    const found = await request(app.getHttpServer()).get('/events').query({ q: 'PAGE_', limit: 2 }).expect(200);
    expect(found.body.total).toBe(3);
    expect(found.body.events).toHaveLength(2);

    const next = await request(app.getHttpServer()).get('/events').query({ q: 'page_', limit: 2, offset: 2 }).expect(200);
    expect(next.body.events).toHaveLength(1);
    const ids = [...found.body.events, ...next.body.events].map((e: { event_id: string }) => e.event_id).sort();
    expect(ids).toEqual(['evt_page_a', 'evt_page_b', 'evt_page_c']);

    // % in the search term is matched literally, not as a wildcard.
    const literal = await request(app.getHttpServer()).get('/events').query({ q: '100%' }).expect(200);
    expect(literal.body.events.map((e: { event_id: string }) => e.event_id)).toEqual(['other_100%']);
  });

  it('rejects a malformed body with 400 and stores nothing', async () => {
    await request(app.getHttpServer()).post('/webhooks').send({ type: 'order.created', data: {} }).expect(400);
    await request(app.getHttpServer()).post('/webhooks').send({ eventId: 'evt_bad', type: 'x', data: 'nope' }).expect(400);
    expect(await repo.findOne('evt_bad')).toBeNull();
  });

  it('two workers racing over the same events write exactly one processed_orders row per event', async () => {
    // 40 distinct events, each delivered 3 times concurrently, some slow so the workers overlap.
    const ids = Array.from({ length: 40 }, (_, i) => `evt_race_${i}`);
    await Promise.all(
      ids.flatMap((id, i) =>
        [0, 1, 2].map(() =>
          request(app.getHttpServer()).post('/webhooks').send(event(id, i % 5 === 0 ? 'slow:0.3' : 'ok')),
        ),
      ),
    );

    const w1 = makeProcessor(repo, 'worker-a');
    const w2 = makeProcessor(repo, 'worker-b');
    w1.start();
    w2.start();
    await waitForTerminal(pool);
    await Promise.all([w1.stop(), w2.stop()]);

    const perEvent = await pool.query(
      `SELECT event_id, count(*)::int AS n FROM processed_orders WHERE event_id LIKE 'evt_race_%' GROUP BY event_id`,
    );
    expect(perEvent.rows).toHaveLength(40);
    expect(perEvent.rows.every((r) => r.n === 1)).toBe(true);

    // No event was ever worked on by two workers at once: each event has exactly one attempt here.
    const attempts = await pool.query(
      `SELECT event_id, count(*)::int AS n FROM event_attempts WHERE event_id LIKE 'evt_race_%' GROUP BY event_id`,
    );
    expect(attempts.rows.every((r) => r.n === 1)).toBe(true);

    // Both workers actually took part.
    const workers = await pool.query(`SELECT DISTINCT worker_id FROM event_attempts WHERE event_id LIKE 'evt_race_%'`);
    expect(workers.rows.map((r) => r.worker_id).sort()).toEqual(['worker-a', 'worker-b']);
  });
});
