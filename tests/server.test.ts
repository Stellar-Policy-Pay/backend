import { once } from 'node:events';
import { get } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test, vi } from 'vitest';
import { createHttpServer } from '../src/server.js';

test('the loopback server forwards request data and preserves all response cookies', async () => {
  const handler = vi.fn(async (request: Request, remote: string) => {
    expect(new URL(request.url).pathname).toBe('/session');
    expect(request.method).toBe('POST');
    expect(request.headers.get('content-type')).toBe('application/json');
    expect(await request.json()).toEqual({ value: 42 });
    expect(remote).toBe('127.0.0.1');
    return Response.json({ success: true }, { status: 201, headers: [
      ['set-cookie', 'session=one; HttpOnly'], ['set-cookie', 'scope=two; Secure'],
    ] });
  });
  const server = createHttpServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/session`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value: 42 }),
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ success: true });
    expect(response.headers.getSetCookie()).toEqual(['session=one; HttpOnly', 'scope=two; Secure']);

    const invalid = await new Promise<number | undefined>((resolve, reject) => {
      get({ hostname: '127.0.0.1', port, path: '//ignored' }, response => {
        response.resume();
        response.on('end', () => resolve(response.statusCode));
      }).on('error', reject);
    });
    expect(invalid).toBe(400);
    expect(handler).toHaveBeenCalledOnce();
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
