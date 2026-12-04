// ReceiptHub AI proxy (Vercel function): the browser never holds the gateway's app token.
//
// The app already stores one secret on every device it is used on: the fine-grained GitHub
// token that syncs with the private data repo (the lock-screen "password"). The browser sends
// that token here; this function proves it can push to the data repo, then forwards the
// OpenAI-style chat request to Wilson's AI gateway with the receipthub app token, which only
// lives in this function's environment (RH_GATEWAY_TOKEN).
//
// Everything is in this one file on purpose: Vercel compiles each function file on its own,
// and relative ESM imports without extensions break at runtime.

const DATA_REPO = 'WilsonZheng/ReceiptHub-data';
const DEFAULT_GATEWAY_URL = 'https://158-178-140-162.sslip.io/v1';
const GITHUB_API = 'https://api.github.com';
// The gateway answers 504 after 120 s; wait a little longer so its own words come back.
const GATEWAY_TIMEOUT_MS = 125_000;
// Runs in syd1 (vercel.json): next to the gateway (Oracle ap-sydney-1) and close to NZ.
// Vercel rejects request bodies over 4.5 MB before this code runs; the client checks first.
const MAX_BODY_BYTES = 4_500_000;
// A verified token is trusted for a while so each receipt costs one GitHub call at most.
const OK_TTL_MS = 10 * 60_000;
const BAD_TTL_MS = 60_000;
const ALLOWED_ORIGINS = ['https://wilsonzheng.github.io'];
const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
// Models the app may ask for. gpt-5.6-luna is not to be used for this app.
const BLOCKED_MODEL = /luna/i;

export interface ProxyEnv {
  RH_GATEWAY_TOKEN?: string;
  RH_GATEWAY_URL?: string;
}

export interface ProxyDeps {
  fetch: typeof fetch;
  env: ProxyEnv;
  now: () => number;
}

type Verdict = 'ok' | 'denied' | 'unavailable';

function corsHeaders(origin: string | null): Record<string, string> {
  if (!origin || !(ALLOWED_ORIGINS.includes(origin) || LOCAL_ORIGIN.test(origin))) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Expose-Headers': 'Retry-After',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

/** An OpenAI-shaped error, so the app reads it like any gateway error. */
function errorResponse(
  status: number,
  code: string,
  message: string,
  headers: Record<string, string>,
): Response {
  return new Response(JSON.stringify({ error: { message, type: 'proxy_error', code } }), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  });
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// GitHub token formats (fine-grained, classic). Anything else is refused without asking GitHub,
// so junk requests cannot use up this function's GitHub rate limit.
const GITHUB_TOKEN = /^(github_pat_|ghp_)[A-Za-z0-9_]{20,255}$/;

function bearer(req: Request): string | null {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get('Authorization') ?? '');
  return m && GITHUB_TOKEN.test(m[1]) ? m[1] : null;
}

export function createHandler(deps: ProxyDeps) {
  // Per warm instance; keyed by a hash so the token itself is never kept around.
  const verdicts = new Map<string, { verdict: Verdict; until: number }>();

  /** Can this GitHub token push to the private data repo? Only Wilson's own tokens can. */
  async function verify(token: string): Promise<Verdict> {
    const key = await sha256(token);
    const cached = verdicts.get(key);
    if (cached && cached.until > deps.now()) return cached.verdict;
    let verdict: Verdict;
    try {
      const res = await deps.fetch(`${GITHUB_API}/repos/${DATA_REPO}`, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'receipthub-ai-proxy',
          'X-GitHub-Api-Version': '2022-11-28',
        },
      });
      if (res.ok) {
        const repo = (await res.json()) as {
          full_name?: string;
          private?: boolean;
          permissions?: { push?: boolean };
        };
        verdict =
          repo.full_name?.toLowerCase() === DATA_REPO.toLowerCase() &&
          repo.private === true &&
          repo.permissions?.push === true
            ? 'ok'
            : 'denied';
      } else if (res.status === 401 || res.status === 404) {
        verdict = 'denied';
      } else {
        // 403 is also GitHub's rate limit, 5xx is GitHub being down: not the user's fault.
        verdict = 'unavailable';
      }
    } catch {
      verdict = 'unavailable';
    }
    if (verdict !== 'unavailable') {
      verdicts.set(key, {
        verdict,
        until: deps.now() + (verdict === 'ok' ? OK_TTL_MS : BAD_TTL_MS),
      });
    }
    return verdict;
  }

  return async function handle(req: Request): Promise<Response> {
    const cors = corsHeaders(req.headers.get('Origin'));
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (req.method !== 'POST') {
      return errorResponse(405, 'method_not_allowed', 'Use POST.', { ...cors, Allow: 'POST' });
    }

    const token = bearer(req);
    if (!token) {
      return errorResponse(401, 'device_not_verified', 'This device is not signed in.', cors);
    }
    const verdict = await verify(token);
    if (verdict === 'denied') {
      return errorResponse(
        401,
        'device_not_verified',
        'This device could not be verified: unlock the app again with your password.',
        cors,
      );
    }
    if (verdict === 'unavailable') {
      return errorResponse(
        503,
        'verification_unavailable',
        'Could not reach GitHub to verify this device.',
        { ...cors, 'Retry-After': '30' },
      );
    }

    const gatewayToken = deps.env.RH_GATEWAY_TOKEN?.trim();
    if (!gatewayToken) {
      return errorResponse(502, 'proxy_not_configured', 'The AI proxy has no gateway token.', cors);
    }

    const raw = await req.text();
    if (raw.length > MAX_BODY_BYTES) {
      return errorResponse(413, 'request_too_large', 'Request body is too large.', cors);
    }
    let body: { model?: unknown; messages?: unknown; stream?: unknown };
    try {
      body = JSON.parse(raw) as typeof body;
    } catch {
      return errorResponse(400, 'invalid_json', 'Request body is not JSON.', cors);
    }
    if (!body || typeof body !== 'object' || !Array.isArray(body.messages)) {
      return errorResponse(400, 'invalid_request', 'messages is required.', cors);
    }
    if (typeof body.model === 'string' && BLOCKED_MODEL.test(body.model)) {
      return errorResponse(400, 'model_not_allowed', 'This model is not allowed.', cors);
    }
    // One JSON answer per receipt; streaming would only complicate the pass-through.
    body.stream = false;

    const base = (deps.env.RH_GATEWAY_URL?.trim() || DEFAULT_GATEWAY_URL).replace(/\/+$/, '');
    let upstream: Response;
    try {
      // No Origin header: the gateway skips its browser CORS check for server-side callers.
      upstream = await deps.fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${gatewayToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      return errorResponse(
        504,
        timedOut ? 'gateway_timeout' : 'gateway_unreachable',
        timedOut ? 'The AI gateway did not answer in time.' : 'Could not reach the AI gateway.',
        cors,
      );
    }

    // A rejected app token is this proxy's problem, not the device's: never report it as 401,
    // or the app would tell the user to re-enter their password.
    if (upstream.status === 401 || upstream.status === 403) {
      return errorResponse(
        502,
        'gateway_rejected_proxy',
        `The AI gateway rejected the proxy (${upstream.status}).`,
        cors,
      );
    }

    const headers: Record<string, string> = {
      ...cors,
      'Content-Type': upstream.headers.get('Content-Type') ?? 'application/json',
      'Cache-Control': 'no-store',
    };
    const retryAfter = upstream.headers.get('Retry-After');
    if (retryAfter) headers['Retry-After'] = retryAfter;
    return new Response(await upstream.text(), { status: upstream.status, headers });
  };
}

const handler = createHandler({
  fetch: (...args) => fetch(...args),
  env: process.env as ProxyEnv,
  now: () => Date.now(),
});

export const OPTIONS = handler;
export const POST = handler;
export const GET = handler;
