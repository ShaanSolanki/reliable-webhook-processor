'use client';

import { Fragment, useCallback, useEffect, useState } from 'react';

type Status = 'pending' | 'processing' | 'succeeded' | 'failed';

interface EventRow {
  event_id: string;
  type: string;
  status: Status;
  attempts: number;
  budget_base: number;
  last_error: string | null;
  locked_by: string | null;
  simulate: string | null;
  processed: boolean;
  next_attempt_at: string;
  received_at: string;
}

interface Attempt {
  attempt_no: number;
  worker_id: string;
  started_at: string;
  finished_at: string | null;
  result: string;
  error: string | null;
}

interface Stats {
  total: number;
  pending: number;
  processing: number;
  succeeded: number;
  failed: number;
  processed_orders: number;
}

const COLORS: Record<string, string> = {
  pending: '#a16207',
  processing: '#1d4ed8',
  succeeded: '#15803d',
  failed: '#b91c1c',
  running: '#1d4ed8',
  abandoned: '#6b7280',
};

const PAGE_SIZE = 100;

const time = (s: string | null) => (s ? new Date(s).toLocaleTimeString() : '');

export default function OperationsPage() {
  const [events, setEvents] = useState<EventRow[]>([]);
  const [stats, setStats] = useState<Stats | null>(null);
  const [filter, setFilter] = useState<string>('');
  const [open, setOpen] = useState<string | null>(null);
  const [history, setHistory] = useState<Attempt[]>([]);
  const [error, setError] = useState<string | null>(null);

  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [total, setTotal] = useState(0);

  // Wait until typing pauses before searching, and start from the first page on any new filter.
  useEffect(() => {
    const t = setTimeout(() => setQuery(search.trim()), 300);
    return () => clearTimeout(t);
  }, [search]);
  useEffect(() => setLimit(PAGE_SIZE), [filter, query]);

  const load = useCallback(async () => {
    try {
      const params = new URLSearchParams({ limit: String(limit) });
      if (filter) params.set('status', filter);
      if (query) params.set('q', query);
      const res = await fetch(`/api/events?${params}`, { cache: 'no-store' });
      const body = await res.json();
      if (!res.ok) throw new Error(body.message ?? res.statusText);
      setEvents(body.events);
      setStats(body.stats);
      setTotal(body.total);
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    }
  }, [filter, query, limit]);

  const loadHistory = useCallback(async (id: string) => {
    const res = await fetch(`/api/events/${encodeURIComponent(id)}`, { cache: 'no-store' });
    if (res.ok) setHistory((await res.json()).attempts);
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, 2000);
    return () => clearInterval(t);
  }, [load]);

  useEffect(() => {
    if (!open) return;
    loadHistory(open);
    const t = setInterval(() => loadHistory(open), 2000);
    return () => clearInterval(t);
  }, [open, loadHistory]);

  const retry = async (id: string) => {
    const res = await fetch(`/api/events/${encodeURIComponent(id)}/retry`, { method: 'POST' });
    if (!res.ok) alert((await res.json()).message);
    load();
  };

  return (
    <main>
      <h1 style={{ marginTop: 0 }}>Webhook events</h1>
      {stats && (
        <p>
          {stats.total} received · {stats.pending} pending · {stats.processing} processing · {stats.succeeded} succeeded ·{' '}
          {stats.failed} failed · <b>{stats.processed_orders} rows in processed_orders</b>
        </p>
      )}
      <label>
        Status:{' '}
        <select value={filter} onChange={(e) => setFilter(e.target.value)}>
          <option value="">all</option>
          <option value="pending">pending</option>
          <option value="processing">processing</option>
          <option value="succeeded">succeeded</option>
          <option value="failed">failed</option>
        </select>
      </label>{' '}
      <input
        type="search"
        placeholder="Search eventId…"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        style={{ marginLeft: 8, padding: '2px 6px', width: 220 }}
      />{' '}
      <span style={{ color: '#666' }}>
        Showing {events.length} of {total}. Refreshes every 2s. Click a row for its attempt history.
      </span>
      {error && <p style={{ color: COLORS.failed }}>Error: {error}</p>}

      <table style={{ borderCollapse: 'collapse', width: '100%', marginTop: 12, fontSize: 14 }}>
        <thead>
          <tr style={{ textAlign: 'left', borderBottom: '2px solid #ddd' }}>
            <th>Event</th>
            <th>Simulate</th>
            <th>Status</th>
            <th>Attempts</th>
            <th>Worker</th>
            <th>Order row</th>
            <th>Received</th>
            <th>Last error</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {events.map((e) => (
            <Fragment key={e.event_id}>
              <tr
                onClick={() => setOpen(open === e.event_id ? null : e.event_id)}
                style={{ borderBottom: '1px solid #eee', cursor: 'pointer', background: open === e.event_id ? '#f8fafc' : undefined }}
              >
                <td style={{ fontFamily: 'monospace' }}>{e.event_id}</td>
                <td style={{ fontFamily: 'monospace' }}>{e.simulate ?? 'ok'}</td>
                <td style={{ color: COLORS[e.status], fontWeight: 600 }}>{e.status}</td>
                <td>
                  {e.attempts}
                  {e.budget_base > 0 && <span style={{ color: '#666' }}> (budget from #{e.budget_base + 1})</span>}
                </td>
                <td>{e.locked_by ?? ''}</td>
                <td>{e.processed ? 'yes' : ''}</td>
                <td>{time(e.received_at)}</td>
                <td style={{ color: COLORS.failed, maxWidth: 320 }}>{e.last_error ?? ''}</td>
                <td>
                  {e.status === 'failed' && (
                    <button
                      onClick={(ev) => {
                        ev.stopPropagation();
                        retry(e.event_id);
                      }}
                    >
                      Retry
                    </button>
                  )}
                </td>
              </tr>
              {open === e.event_id && (
                <tr>
                  <td colSpan={9} style={{ padding: '8px 24px', background: '#f8fafc' }}>
                    {history.length === 0 ? (
                      <i>No attempts yet.</i>
                    ) : (
                      <table style={{ fontSize: 13, borderCollapse: 'collapse' }}>
                        <thead>
                          <tr style={{ textAlign: 'left' }}>
                            <th>#</th>
                            <th>Worker</th>
                            <th>Started</th>
                            <th>Finished</th>
                            <th>Result</th>
                            <th>Error</th>
                          </tr>
                        </thead>
                        <tbody>
                          {history.map((a) => (
                            <tr key={a.attempt_no}>
                              <td>{a.attempt_no}</td>
                              <td>{a.worker_id}</td>
                              <td>{time(a.started_at)}</td>
                              <td>{time(a.finished_at)}</td>
                              <td style={{ color: COLORS[a.result] }}>{a.result}</td>
                              <td>{a.error ?? ''}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </td>
                </tr>
              )}
            </Fragment>
          ))}
        </tbody>
      </table>
      {events.length === 0 && !error && <p style={{ color: '#666' }}>No events match.</p>}
      {events.length < total && (
        <p>
          <button onClick={() => setLimit((l) => l + PAGE_SIZE)}>Load {Math.min(PAGE_SIZE, total - events.length)} more</button>
        </p>
      )}
    </main>
  );
}
