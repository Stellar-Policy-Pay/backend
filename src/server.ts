import { createServer } from 'node:http';
import { Readable } from 'node:stream';

type Handler = (request: Request, remoteAddress: string) => Promise<Response>;

export function createHttpServer(handler: Handler) {
  return createServer({ headersTimeout: 10_000, requestTimeout: 25_000, keepAliveTimeout: 10_000 }, async (req, reply) => {
    try {
      if (!req.url?.startsWith('/') || req.url.startsWith('//')) throw new Error('Invalid target.');
      const headers = new Headers();
      for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i]!, req.rawHeaders[i + 1]!);
      const method = req.method ?? 'GET';
      const options: RequestInit & { duplex?: 'half' } = { method, headers };
      if (method !== 'GET' && method !== 'HEAD') {
        options.body = Readable.toWeb(req) as ReadableStream<Uint8Array>;
        options.duplex = 'half';
      }
      const request = new Request('http://localhost' + req.url, options);
      const response = await handler(request, req.socket.remoteAddress ?? 'unknown');
      for (const [name, value] of response.headers) {
        if (name !== 'set-cookie') reply.setHeader(name, value);
      }
      const cookies = response.headers.getSetCookie();
      if (cookies.length) reply.setHeader('set-cookie', cookies);
      reply.statusCode = response.status;
      reply.end(Buffer.from(await response.arrayBuffer()));
    } catch {
      if (!reply.headersSent) reply.writeHead(400, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      reply.end(JSON.stringify({ success: false, error: { code: 'INVALID_REQUEST', message: 'The request could not be read.' } }));
    } finally {
      if (!req.complete) req.resume();
    }
  });
}
