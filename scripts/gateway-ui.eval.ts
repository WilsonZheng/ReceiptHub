// UI check of AI fill against the live gateway, on a phone-sized viewport. GitHub sync is mocked
// (no real data is written); the AI call is real. Not part of verify.sh / CI.
//   EVAL_UI_IDS=<expense invoice billed to your company>,<income invoice you issued>[,...]
//   npx playwright test -c scripts/gateway-eval.config.ts gateway-ui
// The first receipt is saved, so the app learns your own name from its Bill To; the second then
// has to come out as income on a device with no other history. Screenshots go to EVAL_SHOTS.
import { expect, test, type Page } from '@playwright/test';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const DATA = resolve(ROOT, process.env.RH_DATA_DIR ?? '../ReceiptHub-data');
const SHOTS = process.env.EVAL_SHOTS ?? join(tmpdir(), `receipthub-ui-${Date.now()}`);
const MIME: Record<string, string> = {
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  pdf: 'application/pdf',
};

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

function token(): string {
  if (process.env.RH_GATEWAY_TOKEN) return process.env.RH_GATEWAY_TOKEN;
  const line = readFileSync(join(ROOT, '.env.local'), 'utf8')
    .split('\n')
    .find((l) => l.startsWith('RH_GATEWAY_TOKEN='));
  if (!line) throw new Error('RH_GATEWAY_TOKEN missing');
  return line.slice('RH_GATEWAY_TOKEN='.length).trim();
}

interface Rec {
  id: string;
  space: 'company' | 'personal';
  kind?: 'expense' | 'income';
  merchant: string;
  date: string;
  totalCents: number;
  photos: { id: string; kind: string }[];
}

function findRecord(id: string): Rec {
  for (const space of ['company', 'personal']) {
    for (const f of readdirSync(join(DATA, space))) {
      const parsed = JSON.parse(readFileSync(join(DATA, space, f), 'utf8')) as unknown;
      const list = (Array.isArray(parsed) ? parsed : Object.values(parsed as object)) as Rec[];
      const hit = list.find((r) => r.id === id);
      if (hit) return hit;
    }
  }
  throw new Error(`record ${id} not found`);
}

async function mockGithub(page: Page) {
  await page.route('https://api.github.com/**', async (route) => {
    const url = new URL(route.request().url());
    if (!/\/contents\//.test(url.pathname)) return route.fulfill({ json: { id: 1 } });
    if (route.request().method() === 'GET') return route.fulfill({ status: 404, json: {} });
    return route.fulfill({ json: { content: { sha: '1' } } });
  });
}

async function aiFill(page: Page, rec: Rec): Promise<number> {
  const chooser = page.waitForEvent('filechooser');
  await page.getByText('Upload from library').click();
  await (
    await chooser
  ).setFiles(
    rec.photos.map((p) => ({
      name: `${p.id}.${p.kind}`,
      mimeType: MIME[p.kind],
      buffer: readFileSync(join(DATA, 'photos', rec.id, `${p.id}.${p.kind}`)),
    })),
  );
  // Record only whether the AI found a Bill To (the own-name learning depends on it), not its value.
  void page
    .waitForResponse((r) => r.url().endsWith('/chat/completions'), { timeout: 130_000 })
    .then(async (r) => {
      const content = ((await r.json()) as { choices?: { message?: { content?: string } }[] })
        .choices?.[0]?.message?.content;
      const billTo = content ? (JSON.parse(content) as { billTo?: unknown }).billTo : undefined;
      console.log(`billTo ${billTo ? 'present' : 'absent'}`);
    })
    .catch(() => {});
  const button = page.getByRole('button', { name: 'AI fill · Gateway' });
  const t0 = Date.now();
  await button.click();
  await expect(page.getByRole('button', { name: 'Reading receipt…' })).toBeDisabled();
  await page.screenshot({ path: join(SHOTS, `${rec.id}-reading.png`) });
  await expect(button).toBeEnabled({ timeout: 130_000 });
  return Date.now() - t0;
}

test('AI fill on the capture screen against the live gateway', async ({ page }) => {
  test.setTimeout(10 * 60_000);
  const ids = (process.env.EVAL_UI_IDS ?? '').split(',').filter(Boolean);
  expect(ids.length, 'set EVAL_UI_IDS').toBeGreaterThanOrEqual(2);
  if (!existsSync(SHOTS)) mkdirSync(SHOTS, { recursive: true });
  await mockGithub(page);
  await page.goto('./');
  await page.evaluate((t) => localStorage.setItem('rh.gateway', t), token());
  await page.getByPlaceholder('Password').fill('github_pat_test');
  await page.getByRole('button', { name: 'Unlock' }).click();

  const merchant = page.getByPlaceholder('Merchant', { exact: true });
  const total = page.getByPlaceholder('Total (incl. GST)');
  for (const [i, id] of ids.entries()) {
    const rec = findRecord(id);
    const ms = await aiFill(page, rec);
    await page.screenshot({ path: join(SHOTS, `${rec.id}-filled.png`), fullPage: true });
    const got = {
      merchant: await merchant.inputValue(),
      total: await total.inputValue(),
      date: await page.getByRole('button', { name: /^Date: / }).getAttribute('aria-label'),
      income:
        (await page
          .getByRole('button', { name: 'Income', exact: true })
          .getAttribute('aria-pressed')) === 'true',
      error: await page.locator('p.panel').allTextContents(),
    };
    const pass =
      got.total === (rec.totalCents / 100).toFixed(2) &&
      got.income === (rec.kind === 'income') &&
      got.error.length === 0;
    console.log(
      JSON.stringify({
        n: i + 1,
        files: rec.photos.map((p) => p.kind),
        ms,
        pass,
        totalOk: got.total === (rec.totalCents / 100).toFixed(2),
        kindOk: got.income === (rec.kind === 'income'),
        errors: got.error.length,
      }),
    );
    expect(pass, `receipt ${i + 1}`).toBe(true);
    if (i === 0) {
      // Save the first one: the app should now know the Bill To name is the user's own.
      const save = page.getByRole('button', { name: 'Save', exact: true });
      // AI fill normally picks a category; if it did not, Save stays disabled until one is chosen
      if (await save.isDisabled())
        await page.getByRole('button', { name: 'Other', exact: true }).click();
      await save.click();
      await expect(page.getByText(/Saved/)).toBeVisible();
      const own = await page.evaluate(() => localStorage.getItem('rh.ai.own'));
      expect(JSON.parse(own ?? '[]').length, 'learned own name').toBe(1);
      await page.getByRole('button', { name: 'Capture' }).click();
    } else {
      await page.getByRole('button', { name: 'Discard draft' }).click();
    }
  }

  // Error state: a wrong token must say the key is invalid, show the gateway's words, and let
  // the user try again. One bad call only (10 in 10 minutes would block this IP for an hour).
  // EVAL_SKIP_BAD_TOKEN=1 leaves it out (e.g. when re-checking the deployed site).
  if (process.env.EVAL_SKIP_BAD_TOKEN) {
    console.log(`screenshots: ${SHOTS}`);
    return;
  }
  await page.evaluate(() => localStorage.setItem('rh.gateway', 'not-a-real-token'));
  await page.reload();
  const rec = findRecord(ids[0]);
  await aiFill(page, rec);
  await expect(page.getByText(/AI key invalid/)).toBeVisible();
  await page.screenshot({ path: join(SHOTS, 'bad-token.png'), fullPage: true });
  console.log(`screenshots: ${SHOTS}`);
});
