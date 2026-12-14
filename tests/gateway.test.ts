import { readFileSync } from 'node:fs';
import { beforeEach, expect, test, vi } from 'vitest';
import gateway from '../api/gateway.js';

const { app } = vi.hoisted(() => ({ app: vi.fn<(request: Request) => Promise<Response>>() }));
vi.mock('../src/hosted.js', () => ({ hostedRuntime: async () => ({ app }) }));

beforeEach(() => { app.mockReset(); });

test.each([
  ['/api/telegram/webhook', 'POST', 'x-telegram-bot-api-secret-token'],
  ['/api/demo/x402/data', 'GET', 'payment-signature'],
] as const)('routes %s through the hosted gateway with the required headers', async (path, method, header) => {
  const config = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8')) as {
    rewrites: { source: string; destination: string }[];
  };
  const rewrite = config.rewrites.find(item => item.source === path);
  const body = method === 'POST' ? JSON.stringify({ update_id: 42 }) : undefined;
  app.mockImplementationOnce(async request => {
    expect(new URL(request.url).pathname).toBe(path);
    expect(new URL(request.url).search).toBe('');
    expect(request.method).toBe(method);
    expect(request.headers.get(header)).toBe('fixture');
    if (body) expect(await request.text()).toBe(body);
    return new Response(null, { status: 204 });
  });
  const request = new Request('https://backend.example' + (rewrite?.destination ?? `/api/gateway?route=${path.slice(1)}`), {
    method, headers: { [header]: 'fixture' }, body,
  });
  expect((await gateway.fetch(request)).status).toBe(204);
  expect(rewrite?.destination).toBe(`/api/gateway?route=${path.slice(1)}`);
});

test('only allows the published endpoints for the Telegram and demo areas', async () => {
  const request = new Request('https://backend.example/api/gateway?route=api/telegram/internal');
  expect((await gateway.fetch(request)).status).toBe(404);
  expect(app).not.toHaveBeenCalled();
});
