import { setTimeout as sleep } from 'node:timers/promises';

const DEFAULT_REPOSITORY = 'Stellar-Policy-Pay/backend';
const WORKFLOW = 'reconcile.yml';
const REQUEST_TIMEOUT_MS = 2_000;
const RETRY_DELAY_MS = 300;
const MAX_RETRY_DELAY_MS = 1_000;
const COALESCE_MS = 10_000;

export interface GitHubWakeConfig {
  token: string;
  repository: string;
  ref: string;
}

export function readGitHubWakeConfig(env: NodeJS.ProcessEnv): GitHubWakeConfig | undefined {
  const token = env.SPP_GITHUB_WAKE_TOKEN?.trim();
  if (!token) return undefined;
  const repository = env.SPP_GITHUB_WAKE_REPOSITORY?.trim() || DEFAULT_REPOSITORY;
  const ref = env.SPP_GITHUB_WAKE_REF?.trim() || 'main';
  if (!/^[A-Za-z0-9_-]{1,512}$/.test(token)) throw new Error('SPP_GITHUB_WAKE_TOKEN is invalid.');
  if (!/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/.test(repository) ||
      repository.endsWith('/.') || repository.endsWith('/..'))
    throw new Error('SPP_GITHUB_WAKE_REPOSITORY must be in owner/repository format.');
  if (!/^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$/.test(ref) ||
      ref.includes('..') || ref.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.lock')) ||
      ref.endsWith('.'))
    throw new Error('SPP_GITHUB_WAKE_REF must be a valid branch or tag.');
  return { token, repository, ref };
}

const failureMessages = {
  GITHUB_WAKE_REJECTED: 'GitHub rejected the reconciliation wake.',
  GITHUB_WAKE_UNAVAILABLE: 'GitHub reconciliation wake is unavailable.',
  GITHUB_WAKE_RATE_LIMITED: 'GitHub is rate limiting reconciliation wakes.',
};

type WakeFailure = keyof typeof failureMessages;

class GitHubWakeError extends Error {
  constructor(readonly code: WakeFailure) {
    super(failureMessages[code]);
  }
}

type WakeOptions = {
  fetch?: typeof fetch;
  wait?: (durationMs: number) => Promise<void>;
  now?: () => number;
  coalesce?: boolean;
};

function classify(response: Response): WakeFailure {
  if (response.status === 429 || (response.status === 403 &&
      (response.headers.has('retry-after') || response.headers.get('x-ratelimit-remaining') === '0')))
    return 'GITHUB_WAKE_RATE_LIMITED';
  if (response.status >= 500) return 'GITHUB_WAKE_UNAVAILABLE';
  return 'GITHUB_WAKE_REJECTED';
}

export function createGitHubWake(config: GitHubWakeConfig, options: WakeOptions = {}) {
  const fetcher = options.fetch ?? fetch;
  const wait = options.wait ?? sleep;
  const now = options.now ?? (() => performance.now());
  const url = 'https://api.github.com/repos/' + config.repository + '/actions/workflows/' + WORKFLOW + '/dispatches';
  let inFlight: Promise<void> | undefined;
  let lastAcceptedAt = -Infinity;

  async function request() {
    try {
      return await fetcher(url, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: 'Bearer ' + config.token,
          'Content-Type': 'application/json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        body: JSON.stringify({ ref: config.ref }),
      });
    } catch {
      return undefined;
    }
  }

  async function dispatch() {
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await request();
      void response?.body?.cancel().catch(() => {});
      if (response?.ok) {
        lastAcceptedAt = now();
        return;
      }
      const failure = response ? classify(response) : 'GITHUB_WAKE_UNAVAILABLE';
      if (attempt || failure === 'GITHUB_WAKE_REJECTED') throw new GitHubWakeError(failure);
      const retryAfter = response?.headers.get('retry-after');
      if (retryAfter == null && response?.headers.get('x-ratelimit-remaining') === '0')
        throw new GitHubWakeError(failure);
      const delay = retryAfter == null ? RETRY_DELAY_MS : Number(retryAfter) * 1000;
      if (!Number.isFinite(delay) || delay > MAX_RETRY_DELAY_MS) throw new GitHubWakeError(failure);
      await wait(Math.max(RETRY_DELAY_MS, delay));
    }
  }

  return function wake(): Promise<void> {
    if (options.coalesce === false) return dispatch();
    if (now() - lastAcceptedAt < COALESCE_MS) return Promise.resolve();
    inFlight ??= dispatch().finally(() => { inFlight = undefined; });
    return inFlight;
  };
}
