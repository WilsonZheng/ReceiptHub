import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AI_PROXY_MAX_BODY_CHARS,
  AI_PROXY_URL,
  extractReceipt,
  ExtractError,
  GATEWAY_MODEL,
  GATEWAY_REASONING_EFFORT,
  type ExtractMeta,
} from './extract';
import { rasterizePdf } from './pdfRaster';

// pdf.js needs a real canvas; the gateway path only cares that PDFs become JPEG pages + text.
vi.mock('./pdfRaster', () => ({ rasterizePdf: vi.fn() }));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const CATS = { expense: ['Fuel', 'Equipment', 'Other'], income: ['Sales', 'Other'] };
// What the app sends: the proxy URL and the device's data-repo token.
const OPTS = {
  gateway: { url: AI_PROXY_URL, token: 'github_pat_device', maxBodyChars: AI_PROXY_MAX_BODY_CHARS },
  categories: CATS,
  locale: 'en' as const,
};
const photo = { blob: new Blob(['x'], { type: 'image/webp' }), kind: 'webp' as const };
const jpeg = { blob: new Blob(['j'], { type: 'image/jpeg' }), kind: 'jpeg' as const };
const pdf = { blob: new Blob(['%PDF'], { type: 'application/pdf' }), kind: 'pdf' as const };

const FULL = {
  merchant: 'Z Energy',
  date: '2026-10-05',
  dateText: '05/10/2026',
  total: '57.80',
  gst: '7.54',
  billTo: null,
  kind: 'expense',
  category: 'Fuel',
  items: ['Unleaded 91 ×1'],
  note: 'Visa',
};

/** What the gateway returns: an OpenAI chat completion with usage. */
const gatewayReply = (obj: unknown, usage = { prompt_tokens: 1800, completion_tokens: 90 }) =>
  new Response(
    JSON.stringify({
      id: 'chatcmpl-1',
      object: 'chat.completion',
      model: GATEWAY_MODEL,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: JSON.stringify(obj) },
          finish_reason: 'stop',
        },
      ],
      usage: { ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );

const gatewayError = (status: number, message: string, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ error: { message, type: 'gateway_error', code: null } }), {
    status,
    headers,
  });

function sentBody(spy: { mock: { calls: unknown[][] } }, call = 0) {
  const init = spy.mock.calls[call][1] as RequestInit;
  return JSON.parse(String(init.body));
}

describe('extractReceipt via the AI gateway', () => {
  it('posts an OpenAI chat request with a system prompt, images and a strict schema', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(gatewayReply(FULL));

    const r = await extractReceipt([photo], OPTS);

    const [url, init] = spy.mock.calls[0];
    expect(url).toBe(AI_PROXY_URL);
    expect(String(url)).not.toContain('github_pat_device');
    expect((init?.headers as Record<string, string>).Authorization).toBe(
      'Bearer github_pat_device',
    );
    const body = sentBody(spy);
    expect(body.model).toBe(GATEWAY_MODEL);
    expect(body.reasoning_effort).toBe(GATEWAY_REASONING_EFFORT);
    expect(body.stream).toBe(false);
    // Plain mode: the system message is the whole instruction set.
    expect(body.messages[0].role).toBe('system');
    expect(body.messages[0].content).toContain('New Zealand');
    expect(body.messages[0].content).toContain('Fuel');
    expect(body.messages[0].content).toContain('Use null for any other unknown field');
    const parts = body.messages[1].content;
    expect(body.messages[1].role).toBe('user');
    expect(parts[0]).toMatchObject({ type: 'text' });
    expect(parts[1].type).toBe('image_url');
    expect(parts[1].image_url.url).toMatch(/^data:image\/webp;base64,/);
    expect(body.response_format).toMatchObject({
      type: 'json_schema',
      json_schema: { name: 'receipt_extraction', strict: true },
    });
    const schema = body.response_format.json_schema.schema;
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(Object.keys(schema.properties));

    expect(r).toMatchObject({
      merchant: 'Z Energy',
      date: '2026-10-05',
      totalCents: 5780,
      category: 'Fuel',
      items: ['Unleaded 91 ×1'],
      note: 'Visa',
    });
  });

  it('reports latency and token usage', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      gatewayReply(FULL, { prompt_tokens: 2100, completion_tokens: 120 }),
    );
    const metas: ExtractMeta[] = [];
    await extractReceipt([photo], { ...OPTS, onMeta: (m) => metas.push(m) });
    expect(metas).toHaveLength(1);
    expect(metas[0]).toMatchObject({
      provider: 'gateway',
      model: GATEWAY_MODEL,
      attempts: 1,
      promptTokens: 2100,
      completionTokens: 120,
      totalTokens: 2220,
    });
    expect(metas[0].ms).toBeGreaterThanOrEqual(0);
  });

  it('sends every photo as its own image part in one request, capped at four', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(gatewayReply(FULL));
    await extractReceipt([photo, jpeg, photo, photo, photo], OPTS);
    expect(spy).toHaveBeenCalledTimes(1);
    const parts = sentBody(spy).messages[1].content;
    const images = parts.filter((p: { type: string }) => p.type === 'image_url');
    expect(images).toHaveLength(4);
    expect(images[1].image_url.url).toMatch(/^data:image\/jpeg;base64,/);
    expect(parts[0].text).toContain('these 4 images');
  });

  it('renders PDFs to JPEG pages and adds their text layer', async () => {
    vi.mocked(rasterizePdf).mockResolvedValue({
      pages: [new Blob(['p1'], { type: 'image/jpeg' }), new Blob(['p2'], { type: 'image/jpeg' })],
      text: 'TAX INVOICE INV-0042 Total NZD 115.00',
    });
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(gatewayReply(FULL));
    await extractReceipt([photo, pdf], OPTS);
    // The photo used one slot, so the PDF may fill the other three.
    expect(rasterizePdf).toHaveBeenCalledWith(pdf.blob, 3);
    const parts = sentBody(spy).messages[1].content;
    const urls = parts
      .filter((p: { type: string }) => p.type === 'image_url')
      .map((p: { image_url: { url: string } }) => p.image_url.url);
    expect(urls).toHaveLength(3);
    expect(urls[1]).toMatch(/^data:image\/jpeg;base64,/);
    expect(JSON.stringify(parts)).not.toContain('application/pdf');
    expect(parts[0].text).toContain('INV-0042');
  });

  it('turns an unreadable PDF into a request error without calling the gateway', async () => {
    vi.mocked(rasterizePdf).mockRejectedValue(new Error('Invalid PDF structure'));
    const spy = vi.spyOn(globalThis, 'fetch');
    await expect(extractReceipt([pdf], OPTS)).rejects.toMatchObject({
      reason: 'request',
      detail: 'could not read this PDF',
    });
    expect(spy).not.toHaveBeenCalled();
  });

  it('rejects a body over the proxy limit before sending it', async () => {
    const big = {
      blob: new Blob([new Uint8Array(3_500_000)], { type: 'image/jpeg' }),
      kind: 'jpeg' as const,
    };
    const spy = vi.spyOn(globalThis, 'fetch');
    await expect(extractReceipt([big], OPTS)).rejects.toMatchObject({
      reason: 'request',
      status: 413,
    });
    expect(spy).not.toHaveBeenCalled();
  });

  it('maps a bad app token (401) to auth and does not retry', async () => {
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(gatewayError(401, 'invalid app token'));
    await expect(extractReceipt([photo], OPTS)).rejects.toMatchObject({
      reason: 'auth',
      status: 401,
      detail: 'invalid app token',
    });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('does not wait out a daily cap: a long Retry-After surfaces the 429 at once', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      gatewayError(429, 'daily request cap reached for app receipthub', {
        'Retry-After': '3600',
      }),
    );
    await expect(extractReceipt([photo], OPTS)).rejects.toMatchObject({
      reason: 'rate_limit',
      status: 429,
      detail: 'daily request cap reached for app receipthub',
    });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('treats the ChatGPT subscription limit like a daily cap: no retry, the gateway words shown', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            message:
              'The ChatGPT subscription behind this gateway has reached its usage limit. It resets at 2026-12-05T06:04:00+13:00, in 9000 seconds (2h30m); retry after that.',
            type: 'rate_limit_error',
            code: 'subscription_limit_reached',
          },
        }),
        { status: 429, headers: { 'Retry-After': '9000' } },
      ),
    );
    await expect(extractReceipt([photo], OPTS)).rejects.toMatchObject({
      reason: 'rate_limit',
      status: 429,
      detail:
        'The ChatGPT subscription behind this gateway has reached its usage limit. It resets at 2026-12-05T06:04:00+13:00, in 9000 seconds (2h30m); retry after that.',
    });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('retries a short rate limit once and then succeeds', async () => {
    vi.useFakeTimers();
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(gatewayError(429, 'rate limit', { 'Retry-After': '2' }))
      .mockResolvedValueOnce(gatewayReply(FULL));
    const pending = extractReceipt([photo], OPTS);
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toMatchObject({ merchant: 'Z Energy' });
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('retries a 503 (backend restarting) once, then reports the service as unavailable', async () => {
    vi.useFakeTimers();
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(gatewayError(503, 'codex backend unavailable'));
    const pending = extractReceipt([photo], OPTS);
    const check = expect(pending).rejects.toMatchObject({
      reason: 'unavailable',
      status: 503,
      detail: 'codex backend unavailable',
    });
    await vi.runAllTimersAsync();
    await check;
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('does not repeat a gateway timeout (504): one slow call is enough waiting', async () => {
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(gatewayError(504, 'upstream timeout'));
    await expect(extractReceipt([photo], OPTS)).rejects.toMatchObject({
      reason: 'unavailable',
      status: 504,
    });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('gives up after its own timeout without retrying', async () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        }),
    );
    const pending = extractReceipt([photo], OPTS);
    const check = expect(pending).rejects.toMatchObject({
      reason: 'unavailable',
      detail: 'no reply after 125s',
    });
    await vi.advanceTimersByTimeAsync(125_000);
    await check;
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('maps a request too large for the gateway (413) to request', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(gatewayError(413, 'request body too large'));
    await expect(extractReceipt([photo], OPTS)).rejects.toMatchObject({
      reason: 'request',
      status: 413,
    });
  });

  it('surfaces a refusal or empty content as empty, with the refusal text', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ choices: [{ message: { content: null, refusal: 'cannot read image' } }] }),
        { status: 200 },
      ),
    );
    await expect(extractReceipt([photo], OPTS)).rejects.toMatchObject({
      reason: 'empty',
      detail: 'cannot read image',
    });
  });

  it('applies the same validation as the other providers', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      gatewayReply({
        ...FULL,
        date: '2026-05-10', // model read it US-style; the printed text wins
        dateText: '05/10/2026',
        total: '1,234.50',
        category: 'Services', // income-only category on an expense is dropped
      }),
    );
    const r = await extractReceipt([photo], OPTS);
    expect(r.date).toBe('2026-10-05');
    expect(r.totalCents).toBe(123450);
    expect(r.category).toBeUndefined();
    expect(r.newCategory).toBeUndefined();
  });

  it('rejects a missing token before calling the gateway', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    const noToken = { ...OPTS, gateway: { ...OPTS.gateway, token: ' ' } };
    await expect(extractReceipt([photo], noToken)).rejects.toMatchObject({
      reason: 'request',
    });
    expect(spy).not.toHaveBeenCalled();
  });

  it("limits category to the user's lists and lets the model propose a new one separately", async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(gatewayReply(FULL));
    await extractReceipt([photo], OPTS);
    const schema = sentBody(spy).response_format.json_schema.schema;
    expect(schema.properties.category.anyOf[0].enum).toEqual([
      'Fuel',
      'Equipment',
      'Other',
      'Sales',
    ]);
    expect(schema.properties.newCategory).toBeDefined();
    expect(schema.required).toContain('newCategory');
    expect(sentBody(spy).messages[0].content).toContain('- newCategory: null, unless nothing');
  });

  it('takes newCategory when the list has nothing fitting, and prefers a list hit', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(gatewayReply({ ...FULL, category: null, newCategory: 'Pet Supplies' }))
      .mockResolvedValueOnce(gatewayReply({ ...FULL, category: null, newCategory: 'equipment' }));
    const a = await extractReceipt([photo], OPTS);
    expect(a).toMatchObject({ newCategory: 'Pet Supplies' });
    expect(a.category).toBeUndefined();
    const b = await extractReceipt([photo], OPTS);
    expect(b).toMatchObject({ category: 'Equipment' });
    expect(b.newCategory).toBeUndefined();
  });

  it('never returns a future date: a misprinted year falls back to the year before', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(gatewayReply({ ...FULL, date: '2026-12-27', dateText: '27 Dec 2026' }))
      .mockResolvedValueOnce(gatewayReply({ ...FULL, date: '2027-03-01', dateText: '01/03/2027' }));
    const opts = { ...OPTS, today: '2026-12-05' };
    expect((await extractReceipt([photo], opts)).date).toBe('2025-12-27');
    // A year back is still after today: nothing trustworthy, leave the date for the user.
    const far = await extractReceipt([photo], { ...opts, today: '2026-01-15' });
    expect(far.date).toBeUndefined();
  });

  it("tells the model today's date, the user's own names, clients and merchant spellings", async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(gatewayReply(FULL));
    await extractReceipt([photo], {
      ...OPTS,
      today: '2026-12-05',
      hints: {
        ownNames: ['Acme Holdings Ltd'],
        clients: ['Harbour Build Limited'],
        merchants: ['Z Energy', 'Bunnings'],
      },
    });
    const system = sentBody(spy).messages[0].content as string;
    expect(system).toContain('Today is 2026-12-05');
    expect(system).toMatch(
      /own business and personal names: Acme Holdings Ltd\. A document issued BY/,
    );
    expect(system).toContain('invoiced before: Harbour Build Limited');
    expect(system).toContain('already uses: Z Energy; Bunnings');
    expect(system).toContain('card slip');
  });

  it('leaves the hint section out when there is no history', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(gatewayReply(FULL));
    await extractReceipt([photo], { ...OPTS, hints: { ownNames: [], clients: [], merchants: [] } });
    expect(sentBody(spy).messages[0].content).not.toContain("user's own records");
  });
});

const geminiReply = (obj: unknown) =>
  new Response(
    JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(obj) }] } }] }),
    { status: 200 },
  );
const GEMINI_URL = /generativelanguage\.googleapis\.com/;

describe('Gemini as the automatic backup', () => {
  it('reads the receipt with Gemini when the gateway is down and a key is saved', async () => {
    vi.useFakeTimers();
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (url) =>
        GEMINI_URL.test(String(url))
          ? geminiReply({ merchant: 'Z Energy', total: 57.8, date: '2026-10-05' })
          : gatewayError(503, 'backend restarting'),
      );
    const fallbacks: ExtractError[] = [];
    const metas: ExtractMeta[] = [];
    const pending = extractReceipt([photo], {
      ...OPTS,
      geminiKey: 'g-key',
      onFallback: (e) => fallbacks.push(e),
      onMeta: (m) => metas.push(m),
    });
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toMatchObject({ merchant: 'Z Energy', totalCents: 5780 });
    expect(fallbacks.map((e) => e.reason)).toEqual(['unavailable']);
    expect(metas[0].provider).toBe('gemini');
    const geminiCall = spy.mock.calls.find(([url]) => GEMINI_URL.test(String(url)))!;
    expect(new Headers((geminiCall[1] as RequestInit).headers).get('x-goog-api-key')).toBe('g-key');
  });

  it('falls back when the proxy cannot verify the device too', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) =>
      GEMINI_URL.test(String(url))
        ? geminiReply({ merchant: 'Backup Store' })
        : gatewayError(401, 'This device could not be verified'),
    );
    const r = await extractReceipt([photo], { ...OPTS, geminiKey: 'g-key' });
    expect(r.merchant).toBe('Backup Store');
  });

  it("shows the gateway's error with Gemini's reason when both fail", async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) =>
      GEMINI_URL.test(String(url))
        ? new Response(JSON.stringify({ error: { message: 'API key not valid' } }), {
            status: 400,
          })
        : gatewayError(429, 'usage limit', { 'Retry-After': '9300' }),
    );
    await expect(extractReceipt([photo], { ...OPTS, geminiKey: 'bad' })).rejects.toMatchObject({
      reason: 'rate_limit',
      status: 429,
      detail: 'usage limit · Gemini backup: API key not valid',
    });
  });

  it('without a Gemini key the gateway error is final and Google is never called', async () => {
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(gatewayError(429, 'usage limit', { 'Retry-After': '9300' }));
    await expect(extractReceipt([photo], OPTS)).rejects.toMatchObject({ reason: 'rate_limit' });
    expect(spy.mock.calls.some(([url]) => GEMINI_URL.test(String(url)))).toBe(false);
  });

  it('uses Gemini alone when there is no device token', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(geminiReply({ merchant: 'Solo' }));
    const r = await extractReceipt([photo], {
      ...OPTS,
      gateway: undefined,
      geminiKey: 'g-key',
    });
    expect(r.merchant).toBe('Solo');
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
