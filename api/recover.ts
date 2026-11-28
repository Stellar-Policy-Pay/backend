import { timingSafeEqual } from 'node:crypto';
import { wakeWorker } from '../src/hosted.js';

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  const token = request.headers.get('authorization');
  if (!secret || !token) return new Response(null, { status: 401 });
  const supplied = Buffer.from(token, 'utf8');
  const expected = Buffer.from('Bearer ' + secret, 'utf8');
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
    return new Response(null, { status: 401 });
  await wakeWorker();
  return new Response(null, { status: 204 });
}
