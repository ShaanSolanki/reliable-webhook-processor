import { forward } from '../../../../lib/api';

export const dynamic = 'force-dynamic';

export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  return forward(`/events/${encodeURIComponent((await params).id)}/retry`, { method: 'POST' });
}
