import { MongoServerError } from 'mongodb';
import { hostedRuntime } from '../src/hosted.js';

export default {
  async fetch(request: Request) {
    const url = new URL(request.url);
    const route = url.searchParams.get('route');
    if (!route || !/^(?:healthz|api\/(?:config|chains|telegram\/webhook|demo\/x402\/data|explorer\/requests(?:\/[A-Za-z\d_-]+)?|(?:auth|owner|v1)\/[A-Za-z\d_/-]+))$/.test(route))
      return new Response(null, { status: 404 });
    url.pathname = '/' + route;
    url.searchParams.delete('route');
    try {
      const { app } = await hostedRuntime();
      return await app(new Request(url, request), request.headers.get('x-vercel-forwarded-for') ?? 'vercel');
    } catch (error) {
      const code = error instanceof Error ? error.name : 'UnknownError';
      console.error(JSON.stringify({ event: 'hosted_runtime', code, databaseCode: error instanceof MongoServerError ? error.code : undefined }));
      return Response.json(
        { success: false, error: { code: 'BACKEND_UNAVAILABLE', message: 'The Stellar backend is temporarily unavailable.' } },
        { status: 503, headers: { 'cache-control': 'no-store' } },
      );
    }
  },
};
