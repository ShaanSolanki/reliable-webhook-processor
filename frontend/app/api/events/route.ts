import { forward } from '../../lib/api';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const qs = new URL(req.url).search;
  return forward(`/events${qs}`);
}
