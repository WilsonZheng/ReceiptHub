// Real-receipt evaluation of AI extraction. See gateway-eval.config.ts for how to run it.
// Ground truth = the saved records in ReceiptHub-data (what the user confirmed after AI fill).
// The summary printed here has no receipt contents; per-receipt details (personal data) go to
// EVAL_OUT, which defaults to the OS temp dir, never into the repo.
import { test } from '@playwright/test';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DEFAULT_CONFIG, type Receipt } from '../src/data/types';
import { buildHints } from '../src/lib/aiHints';
import { knownMerchantSpelling, lastCategoryFor } from '../src/lib/merchants';

type Kind = 'expense' | 'income';
type Space = 'company' | 'personal';
interface Rec {
  id: string;
  space: Space;
  kind?: Kind;
  merchant: string;
  date: string;
  totalCents: number;
  gstCents: number;
  category?: string;
  deleted?: boolean;
  updatedAt?: string;
  photos: { id: string; kind: 'jpeg' | 'webp' | 'pdf' }[];
}
interface Out {
  merchant?: string;
  date?: string;
  totalCents?: number;
  gstCents?: number;
  kind?: Kind;
  category?: string;
  newCategory?: string;
  items?: string[];
}
interface Meta {
  ms: number;
  attempts: number;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}
type Result =
  | { ok: true; out: Out; meta?: Meta; ms: number }
  | { ok: false; reason?: string; status?: number; detail?: string; message: string; ms: number };

const ROOT = resolve(import.meta.dirname, '..');
const DATA = resolve(ROOT, process.env.RH_DATA_DIR ?? '../ReceiptHub-data');
const PROVIDER = process.env.EVAL_PROVIDER ?? 'gateway';
const CONCURRENCY = Number(process.env.EVAL_CONCURRENCY ?? 2);
// The app token allows 20 requests a minute; stay under it so the run measures extraction.
const MIN_GAP_MS = 60_000 / Number(process.env.EVAL_PER_MINUTE ?? 18);
// Names the app would have learned from saved AI fills (aiHints.learnOwnName); empty = a new device.
const OWN_NAMES = (process.env.EVAL_OWN_NAMES ?? '')
  .split(';')
  .map((x) => x.trim())
  .filter(Boolean);
const MIME = { jpeg: 'image/jpeg', webp: 'image/webp', pdf: 'application/pdf' } as const;

function readToken(): string {
  if (process.env.RH_GATEWAY_TOKEN) return process.env.RH_GATEWAY_TOKEN;
  const file = join(ROOT, '.env.local');
  const line = existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .find((l) => l.startsWith('RH_GATEWAY_TOKEN='))
    : undefined;
  const value = line?.slice('RH_GATEWAY_TOKEN='.length).trim();
  if (!value) throw new Error('RH_GATEWAY_TOKEN is not set (env or .env.local)');
  return value;
}

function loadRecords(): Rec[] {
  const recs: Rec[] = [];
  for (const space of ['company', 'personal'] as const) {
    const dir = join(DATA, space);
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).filter((n) => n.endsWith('.json'))) {
      const parsed = JSON.parse(readFileSync(join(dir, f), 'utf8')) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : ((parsed as { receipts?: Rec[] }).receipts ?? Object.values(parsed as object));
      recs.push(...(list as Rec[]));
    }
  }
  return recs
    .filter((r) => !r.deleted && r.photos?.length)
    .filter((r) =>
      r.photos.every((p) => existsSync(join(DATA, 'photos', r.id, `${p.id}.${p.kind}`))),
    )
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** Evenly spaced sample so every run sees the same mix of years, spaces and PDFs. */
function pick(recs: Rec[]): Rec[] {
  const ids = process.env.EVAL_IDS?.split(',').filter(Boolean);
  if (ids?.length) return recs.filter((r) => ids.includes(r.id));
  const n = Number(process.env.EVAL_SAMPLE ?? recs.length);
  if (n >= recs.length) return recs;
  return Array.from({ length: n }, (_, i) => recs[Math.floor((i * recs.length) / n)]);
}

/** What a real device would have: the default lists plus every category the records use. */
function categoriesFor(recs: Rec[], space: Space): Record<Kind, string[]> {
  const out = {
    expense: [...DEFAULT_CONFIG.categories[space].expense],
    income: [...DEFAULT_CONFIG.categories[space].income],
  };
  for (const r of recs) {
    const k = r.kind ?? 'expense';
    if (r.space === space && r.category && !out[k].includes(r.category)) out[k].push(r.category);
  }
  return out;
}

const normName = (s: string) =>
  s
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/\b(limited|ltd|nz|new zealand|co|company|the|inc)\b/g, '')
    .replace(/[^a-z0-9一-鿿]/g, '');
function sameMerchant(a: string | undefined, b: string): boolean {
  if (!a) return false;
  const [x, y] = [normName(a), normName(b)];
  return x === y || (x.length >= 4 && y.includes(x)) || (y.length >= 4 && x.includes(y));
}

const pct = (n: number, d: number) => (d ? `${Math.round((n / d) * 100)}% (${n}/${d})` : 'n/a');
function quantile(xs: number[], q: number): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
}

test('AI extraction against real receipts', async ({ page }) => {
  const all = loadRecords();
  const recs = pick(all);
  const apiKey = PROVIDER === 'gateway' ? readToken() : (process.env.EVAL_KEY ?? '');
  const cats = { company: categoriesFor(all, 'company'), personal: categoriesFor(all, 'personal') };
  await page.goto('./');
  // Vite may reload the page once while it pre-bundles dependencies; wait until the module loads.
  for (let i = 0; ; i++) {
    try {
      await page.evaluate(
        (p) => import(/* @vite-ignore */ p).then(() => true),
        '/ReceiptHub/src/lib/extract.ts',
      );
      break;
    } catch (e) {
      if (i >= 5) throw e;
      await page.waitForTimeout(2_000);
      await page.goto('./');
    }
  }

  const results: { rec: Rec; res: Result }[] = [];
  let next = 0;
  let lastStart = 0;
  // History as the device would have it when this receipt is captured: everything else,
  // newest first. Leaving the receipt itself out keeps its own answer out of the hints.
  const historyWithout = (rec: Rec) =>
    all
      .filter((r) => r.id !== rec.id)
      .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '')) as unknown as Receipt[];
  async function worker() {
    while (next < recs.length) {
      const rec = recs[next++];
      const wait = lastStart + MIN_GAP_MS - Date.now();
      lastStart = Date.now() + Math.max(0, wait);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      const files = rec.photos.map((p) => ({
        b64: readFileSync(join(DATA, 'photos', rec.id, `${p.id}.${p.kind}`)).toString('base64'),
        kind: p.kind,
        mime: MIME[p.kind],
      }));
      const res = await page.evaluate(
        async ({ files, opts, modulePath }) => {
          const { extractReceipt } = (await import(/* @vite-ignore */ modulePath)) as {
            extractReceipt: (
              f: { blob: Blob; kind: string }[],
              o: Record<string, unknown>,
            ) => Promise<unknown>;
          };
          const blobs = files.map((f) => ({
            blob: new Blob([Uint8Array.from(atob(f.b64), (c) => c.charCodeAt(0))], {
              type: f.mime,
            }),
            kind: f.kind,
          }));
          let meta: unknown;
          const t0 = performance.now();
          try {
            const out = await extractReceipt(blobs, {
              ...opts,
              onMeta: (m: unknown) => (meta = m),
            });
            return { ok: true, out, meta, ms: performance.now() - t0 };
          } catch (e) {
            const err = e as { reason?: string; status?: number; detail?: string };
            return {
              ok: false,
              reason: err.reason,
              status: err.status,
              detail: err.detail,
              message: String(e),
              ms: performance.now() - t0,
            };
          }
        },
        {
          files,
          modulePath: '/ReceiptHub/src/lib/extract.ts',
          opts: {
            apiKey,
            provider: PROVIDER,
            categories: cats[rec.space],
            locale: 'zh',
            hints: buildHints(historyWithout(rec), rec.space, OWN_NAMES),
          },
        },
      );
      results.push({ rec, res: res as Result });
      const r = res as Result;
      console.log(
        `${results.length}/${recs.length} ${r.ok ? 'ok' : `ERR ${r.reason ?? ''} ${r.status ?? ''}`} ${Math.round(r.ms)}ms`,
      );
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  // ---- scoring ----
  const ok = results.filter((x): x is { rec: Rec; res: Extract<Result, { ok: true }> } => x.res.ok);
  // What the capture screen shows after its own history corrections (CaptureScreen.handleExtract).
  const shown = (x: (typeof ok)[number]) => {
    const history = historyWithout(x.rec);
    const kind = x.res.out.kind ?? 'expense';
    const merchant =
      x.res.out.merchant &&
      (knownMerchantSpelling(x.res.out.merchant, history) ?? x.res.out.merchant);
    const past = merchant ? lastCategoryFor(merchant, x.rec.space, kind, history) : undefined;
    return { merchant, category: past ?? x.res.out.category ?? x.res.out.newCategory ?? '' };
  };
  const score = {
    total: ok.filter((x) => x.res.out.totalCents === x.rec.totalCents).length,
    date: ok.filter((x) => x.res.out.date === x.rec.date).length,
    merchant: ok.filter((x) => sameMerchant(x.res.out.merchant, x.rec.merchant)).length,
    kind: ok.filter((x) => (x.res.out.kind ?? 'expense') === (x.rec.kind ?? 'expense')).length,
    category: ok.filter(
      (x) =>
        !!x.rec.category &&
        (x.res.out.category ?? x.res.out.newCategory ?? '').toLowerCase() ===
          x.rec.category.toLowerCase(),
    ).length,
  };
  const gstCases = ok.filter(
    (x) => x.rec.space === 'company' && x.res.out.totalCents === x.rec.totalCents,
  );
  const gstOk = gstCases.filter(
    (x) => (x.res.out.gstCents ?? Math.round((x.res.out.totalCents! * 3) / 23)) === x.rec.gstCents,
  ).length;
  const allFour = ok.filter(
    (x) =>
      x.res.out.totalCents === x.rec.totalCents &&
      x.res.out.date === x.rec.date &&
      sameMerchant(x.res.out.merchant, x.rec.merchant) &&
      (x.res.out.kind ?? 'expense') === (x.rec.kind ?? 'expense'),
  ).length;
  const ms = ok.map((x) => x.res.meta?.ms ?? x.res.ms);
  const tokens = ok.map((x) => x.res.meta).filter((m): m is Meta => !!m?.totalTokens);
  const avg = (xs: number[]) =>
    xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : NaN;
  const errors: Record<string, number> = {};
  for (const x of results.filter((y) => !y.res.ok)) {
    const r = x.res as Extract<Result, { ok: false }>;
    const key = `${r.reason ?? 'thrown'} ${r.status ?? ''} ${r.detail ?? ''}`.trim();
    errors[key] = (errors[key] ?? 0) + 1;
  }
  const pdfs = results.filter((x) => x.rec.photos.some((p) => p.kind === 'pdf'));

  const summary = {
    provider: PROVIDER,
    receipts: results.length,
    pdfReceipts: pdfs.length,
    succeeded: ok.length,
    errors,
    accuracy: {
      total: pct(score.total, ok.length),
      date: pct(score.date, ok.length),
      merchant: pct(score.merchant, ok.length),
      kind: pct(score.kind, ok.length),
      category: pct(score.category, ok.length),
      gstCompany: pct(gstOk, gstCases.length),
      totalDateMerchantKindAllRight: pct(allFour, ok.length),
      merchantAsShown: pct(
        ok.filter((x) => sameMerchant(shown(x).merchant, x.rec.merchant)).length,
        ok.length,
      ),
      categoryAsShown: pct(
        ok.filter(
          (x) =>
            !!x.rec.category && shown(x).category.toLowerCase() === x.rec.category.toLowerCase(),
        ).length,
        ok.length,
      ),
      pdfTotal: pct(
        pdfs.filter((x) => x.res.ok && x.res.out.totalCents === x.rec.totalCents).length,
        pdfs.length,
      ),
    },
    latencyMs: {
      p50: Math.round(quantile(ms, 0.5)),
      p95: Math.round(quantile(ms, 0.95)),
      max: Math.round(Math.max(...ms)),
    },
    tokens: {
      avgPrompt: avg(tokens.map((m) => m.promptTokens ?? 0)),
      avgCompletion: avg(tokens.map((m) => m.completionTokens ?? 0)),
      avgTotal: avg(tokens.map((m) => m.totalTokens ?? 0)),
      sum: tokens.reduce((a, m) => a + (m.totalTokens ?? 0), 0),
    },
    retried: ok.filter((x) => (x.res.meta?.attempts ?? 1) > 1).length,
  };
  console.log(JSON.stringify(summary, null, 2));

  const outFile = process.env.EVAL_OUT ?? join(tmpdir(), `receipthub-eval-${Date.now()}.json`);
  writeFileSync(
    outFile,
    JSON.stringify(
      {
        summary,
        receipts: results.map(({ rec, res }) => ({
          id: rec.id,
          space: rec.space,
          files: rec.photos.map((p) => p.kind),
          expected: {
            merchant: rec.merchant,
            date: rec.date,
            totalCents: rec.totalCents,
            gstCents: rec.gstCents,
            kind: rec.kind ?? 'expense',
            category: rec.category,
          },
          got: res,
        })),
      },
      null,
      2,
    ),
  );
  console.log(`details (contain personal data, keep out of the repo): ${outFile}`);
});
