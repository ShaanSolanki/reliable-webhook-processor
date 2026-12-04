import { forward } from '../../../../lib/api';

export const dynamic = 'force-dynamic';

export async function POST(_req: Request, { params }: { params: { id: string } }) {
  return forward(`/events/${encodeURIComponent(params.id)}/retry`, { method: 'POST' });
}
