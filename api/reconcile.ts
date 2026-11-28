import { handleCallback } from '@vercel/queue';
import { hostedRuntime } from '../src/hosted.js';

class ReviewPending extends Error {}

export const POST = handleCallback(async () => {
  if (await (await hostedRuntime()).reconcile()) throw new ReviewPending();
}, {
  visibilityTimeoutSeconds: 90,
  retry: error => ({ afterSeconds: error instanceof ReviewPending ? 9 : 30 }),
});
