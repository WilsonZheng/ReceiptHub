import { describe, expect, it, vi } from 'vitest';
import { createHandler, type ProxyEnv } from './api/ai';

// Fake tokens in GitHub's format, built at runtime so no token-shaped literal sits in the repo.
const fakePat = (name: string) => `${'github'}_pat_${name.padEnd(40, 'x')}`;
const GOOD = fakePat('good');
const WRONG = fakePat('wrong');
const READ_ONLY = fakePat('readonly');
const ORIGIN = 'https://wilsonzheng.github.io';
const REPO_URL = 'https://api.github.com/repos/WilsonZheng/ReceiptHub-data';
const GATEWAY = 'https://gw.test/v1/chat/completions';

const repoReply = (over: Record<string, unknown> = {}) =>
  new Response(
    JSON.stringify({
      full_name: 'WilsonZheng/ReceiptHub-data',
      private: true,
      permissions: { push: true },
      ...over,
    }),
    { status: 200 },
  );

const completion = () =>
  new Response(JSON.stringify({ choices: [{ message: { content: '{}' } }] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

function setup(
  github: (token: string) => Response = (t) =>
    t === GOOD ? repoReply() : new Response('{}', { status: 401 }),
  gateway: () => Response | Promise<Response> = completion,
  env: ProxyEnv = { RH_GATEWAY_TOKEN: 'app-token', RH_GATEWAY_URL: 'https://gw.test/v1/' },
) {
  let now = 1_000;
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const auth = new Headers(init?.headers).get('Authorization') ?? '';
    if (url === REPO_URL) return github(auth.replace(/^Bearer /, ''));
    if (url === GATEWAY) return gateway();
    throw new Error(`unexpected ${url}`);
  });
  const handle = createHandler({ fetch: fetch as typeof globalThis.fetch, env, now: () => now });
  return { handle, fetch, advance: (ms: number) => (now += ms) };
}

const post = (token: string | null, body: unknown = { model: 'gpt-6.1-terra', messages: [] }) =>
  new Request('https://receipthub-ai.vercel.app/api/ai', {
    method: 'POST',
    headers: {
      Origin: ORIGIN,
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

const gatewayCalls = (fetch: ReturnType<typeof setup>['fetch']) =>
  fetch.mock.calls.filter(([url]) => String(url) === GATEWAY);

describe('ReceiptHub AI proxy', () => {
  it('forwards a verified device to the gateway with the app token, never the device token', async () => {
    const { handle, fetch } = setup();
    const res = await handle(post(GOOD));
    expect(res.status).toBe(200);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN);
    const [, init] = gatewayCalls(fetch)[0];
    const headers = new Headers(init?.headers);
    expect(headers.get('Authorization')).toBe('Bearer app-token');
    // No Origin: the gateway treats the proxy as a server-side caller.
    expect(headers.get('Origin')).toBeNull();
    expect(JSON.parse(String(init?.body))).toMatchObject({ model: 'gpt-6.1-terra', stream: false });
  });

  it('refuses without a token, with a wrong token, and with a token that cannot push', async () => {
    const { handle, fetch } = setup((t) =>
      t === READ_ONLY
        ? repoReply({ permissions: { push: false } })
        : t === GOOD
          ? repoReply()
          : new Response('{}', { status: 401 }),
    );
    for (const token of [null, WRONG, READ_ONLY]) {
      const res = await handle(post(token));
      expect(res.status).toBe(401);
      const json = (await res.json()) as { error: { code: string } };
      expect(json.error.code).toBe('device_not_verified');
    }
    expect(gatewayCalls(fetch)).toHaveLength(0);
  });

  it('refuses anything that is not a GitHub token without calling GitHub', async () => {
    const { handle, fetch } = setup();
    for (const token of ['not-a-real-token', fakePat('a').slice(0, 15)]) {
      expect((await handle(post(token))).status).toBe(401);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses a token for a different or public repository', async () => {
    for (const over of [{ full_name: 'someone/ReceiptHub-data' }, { private: false }]) {
      const { handle } = setup(() => repoReply(over));
      expect((await handle(post(GOOD))).status).toBe(401);
    }
  });

  it('checks GitHub once per token for ten minutes', async () => {
    const { handle, fetch, advance } = setup();
    await handle(post(GOOD));
    await handle(post(GOOD));
    const repoCalls = () => fetch.mock.calls.filter(([url]) => String(url) === REPO_URL).length;
    expect(repoCalls()).toBe(1);
    advance(11 * 60_000);
    await handle(post(GOOD));
    expect(repoCalls()).toBe(2);
  });

  it('answers 503 when GitHub cannot be reached, and does not cache that', async () => {
    let down = true;
    const { handle } = setup(() =>
      down ? new Response('rate limited', { status: 403 }) : repoReply(),
    );
    const res = await handle(post(GOOD));
    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBe('30');
    down = false;
    expect((await handle(post(GOOD))).status).toBe(200);
  });

  it('passes gateway errors through with Retry-After', async () => {
    const { handle } = setup(undefined, () =>
      Response.json(
        { error: { message: 'usage limit', code: 'subscription_limit_reached' } },
        { status: 429, headers: { 'Retry-After': '9300' } },
      ),
    );
    const res = await handle(post(GOOD));
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('9300');
    expect(res.headers.get('Access-Control-Expose-Headers')).toBe('Retry-After');
    expect(await res.text()).toContain('subscription_limit_reached');
  });

  it('never reports a rejected app token as the device being signed out', async () => {
    const { handle } = setup(undefined, () => new Response('{}', { status: 401 }));
    const res = await handle(post(GOOD));
    expect(res.status).toBe(502);
  });

  it('fails clearly when the gateway token is not configured', async () => {
    const { handle } = setup(undefined, undefined, {});
    const res = await handle(post(GOOD));
    expect(res.status).toBe(502);
    expect(await res.text()).toContain('proxy_not_configured');
  });

  it('rejects malformed bodies and the blocked model before calling the gateway', async () => {
    const { handle, fetch } = setup();
    expect((await handle(post(GOOD, 'not json'))).status).toBe(400);
    expect((await handle(post(GOOD, { model: 'x' }))).status).toBe(400);
    expect((await handle(post(GOOD, { model: 'gpt-5.6-luna', messages: [] }))).status).toBe(400);
    expect(gatewayCalls(fetch)).toHaveLength(0);
  });

  it('answers preflight for the app origins only', async () => {
    const { handle } = setup();
    const preflight = (origin: string) =>
      handle(new Request('https://x/api/ai', { method: 'OPTIONS', headers: { Origin: origin } }));
    const ok = await preflight(ORIGIN);
    expect(ok.status).toBe(204);
    expect(ok.headers.get('Access-Control-Allow-Headers')).toContain('Authorization');
    expect(
      (await preflight('http://localhost:5173')).headers.get('Access-Control-Allow-Origin'),
    ).toBe('http://localhost:5173');
    expect(
      (await preflight('https://evil.example')).headers.get('Access-Control-Allow-Origin'),
    ).toBe(null);
  });

  it('turns a gateway timeout into 504', async () => {
    const { handle } = setup(undefined, () => {
      throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
    });
    const res = await handle(post(GOOD));
    expect(res.status).toBe(504);
    expect(await res.text()).toContain('gateway_timeout');
  });
});
