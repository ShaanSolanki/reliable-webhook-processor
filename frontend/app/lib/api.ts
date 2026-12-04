// Server-side only. The browser talks to our own /api routes, which forward to the NestJS API,
// so the API's address (http://api:3001 inside Docker) never has to be exposed to the browser.
const API_URL = process.env.API_URL ?? 'http://localhost:3001';

export async function forward(path: string, init?: RequestInit): Promise<Response> {
  try {
    const res = await fetch(`${API_URL}${path}`, { ...init, cache: 'no-store' });
    const body = await res.text();
    return new Response(body, { status: res.status, headers: { 'content-type': 'application/json' } });
  } catch (err) {
    return Response.json({ message: `API unreachable: ${(err as Error).message}` }, { status: 502 });
  }
}
