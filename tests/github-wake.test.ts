import { describe, expect, it, vi } from 'vitest';
import { createGitHubWake, readGitHubWakeConfig } from '../src/github-wake.js';

const dispatchCredential = 'github_pat_example';
const defaultConfig = { token: dispatchCredential, repository: 'Stellar-Policy-Pay/backend', ref: 'main' };

describe('GitHub reconciliation wake', () => {
  it('uses trusted configuration and dispatches the reconciliation workflow without payment data', async () => {
    const config = readGitHubWakeConfig({ SPP_GITHUB_WAKE_TOKEN: dispatchCredential });
    expect(config).toEqual(defaultConfig);
    expect(readGitHubWakeConfig({})).toBeUndefined();
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    await createGitHubWake(config!, { fetch: request })();

    expect(request).toHaveBeenCalledTimes(1);
    const [url, init] = request.mock.calls[0]!;
    expect(url).toBe('https://api.github.com/repos/Stellar-Policy-Pay/backend/actions/workflows/reconcile.yml/dispatches');
    expect(init?.method).toBe('POST');
    expect(init?.redirect).toBe('error');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer ' + dispatchCredential);
    expect(init?.body).toBe('{"ref":"main"}');
  });

  it('fails fast on invalid dispatch settings without echoing their values', () => {
    expect(() => readGitHubWakeConfig({ SPP_GITHUB_WAKE_TOKEN: 'bad\r\nsecret' }))
      .toThrow('SPP_GITHUB_WAKE_TOKEN');
    expect(() => readGitHubWakeConfig({ SPP_GITHUB_WAKE_TOKEN: dispatchCredential, SPP_GITHUB_WAKE_REPOSITORY: 'org/../untrusted' }))
      .toThrow('SPP_GITHUB_WAKE_REPOSITORY');
    expect(() => readGitHubWakeConfig({ SPP_GITHUB_WAKE_TOKEN: dispatchCredential, SPP_GITHUB_WAKE_REF: 'branch..tag' }))
      .toThrow('SPP_GITHUB_WAKE_REF');
  });

  it('merges simultaneous wakes and allows another dispatch after the coalescing window', async () => {
    let now = 100;
    const request = vi.fn<typeof fetch>().mockImplementation(async () => new Response(null, { status: 204 }));
    const wake = createGitHubWake(defaultConfig, { fetch: request, now: () => now });

    await Promise.all([wake(), wake(), wake()]);
    await wake();
    expect(request).toHaveBeenCalledTimes(1);
    now += 10_001;
    await wake();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('dispatches each supported Telegram update when the prior run may have already stopped', async () => {
    const request = vi.fn<typeof fetch>().mockImplementation(async () => new Response(null, { status: 204 }));
    const wake = createGitHubWake(defaultConfig, { fetch: request, now: () => 100, coalesce: false });
    await wake();
    await Promise.all([wake(), wake()]);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('retries a transient error with a bounded delay', async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('temporary error', { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const wait = vi.fn(async (_ms: number) => {});

    await createGitHubWake(defaultConfig, { fetch: request, wait })();
    expect(request).toHaveBeenCalledTimes(2);
    expect(wait).toHaveBeenCalledExactlyOnceWith(300);
  });

  it('stops after two unavailable requests and returns a redacted error', async () => {
    const request = vi.fn<typeof fetch>().mockRejectedValue(new Error('upstream supplied ' + dispatchCredential));
    const wake = createGitHubWake(defaultConfig, { fetch: request, wait: async () => {} });
    await expect(wake()).rejects.toMatchObject({
      code: 'GITHUB_WAKE_UNAVAILABLE',
      message: 'GitHub reconciliation wake is unavailable.',
    });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('reports rejected credentials without retrying or reading the upstream body', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(dispatchCredential, { status: 401 }));
    const wake = createGitHubWake(defaultConfig, { fetch: request, wait: async () => {} });
    await expect(wake()).rejects.toMatchObject({
      code: 'GITHUB_WAKE_REJECTED',
      message: 'GitHub rejected the reconciliation wake.',
    });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('defers to subsequent wakes when GitHub asks for a long retry delay', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, {
      status: 429,
      headers: { 'Retry-After': '60' },
    }));
    const wait = vi.fn(async (_ms: number) => {});
    const wake = createGitHubWake(defaultConfig, { fetch: request, wait });
    await expect(wake()).rejects.toMatchObject({ code: 'GITHUB_WAKE_RATE_LIMITED' });
    expect(wait).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('avoids repeated dispatches while the primary GitHub rate limit is exhausted', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, {
      status: 403,
      headers: { 'X-RateLimit-Remaining': '0' },
    }));
    const wait = vi.fn(async (_ms: number) => {});
    const wake = createGitHubWake(defaultConfig, { fetch: request, wait });
    await expect(wake()).rejects.toMatchObject({ code: 'GITHUB_WAKE_RATE_LIMITED' });
    expect(request).toHaveBeenCalledTimes(1);
    expect(wait).not.toHaveBeenCalled();
  });
});
