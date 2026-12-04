// 三家都由浏览器直连（App 没有后端），key/token 只放请求头且不进 URL：
// - gateway：Wilson 自己的 OpenAI 兼容网关（ChatGPT 订阅），per-app token，默认提供商
// - mistral / gemini：旧提供商，保留作网关挂掉时的备用，在设置里切换
// 服务端响应始终视为不可信数据；统一在本文件完成校验和归一化。
import { toBase64 } from '../sync/github';
import { rasterizePdf } from './pdfRaster';
import type { Locale } from './i18n';
import type { Kind, PhotoKind } from '../data/types';
import type { AiProvider } from './settings';
import { gstFromTotalCents } from './money';
import { isIncomeOnlyCategory, knownCategoryNames } from './categories';
import { localToday } from './dates';
import type { ExtractHints } from './aiHints';

const GEMINI_MODEL = 'gemini-2.5-flash';
const GEMINI_ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
// 免费订阅层不含任何 OCR 模型：`/v1/ocr` 下每个 mistral-ocr-* 的
// `x-ratelimit-limit-req-minute` 都是 0，请求一律 429。带视觉能力的 ministral 系列可用。
// 钉死版本号，避免 `latest` 漂移到这一层用不了的模型上。
const MISTRAL_MODEL = 'ministral-14b-2512';
const MISTRAL_ENDPOINT = 'https://api.mistral.ai/v1/chat/completions';
// 网关：OpenAI 兼容的 /v1/chat/completions，背后是 codex app-server。plain 模式下 system 消息就是指令。
// 地址可在构建时用 VITE_AI_GATEWAY_URL 覆盖（网关搬家时不用改代码）。
export const GATEWAY_BASE_URL = (
  (import.meta.env.VITE_AI_GATEWAY_URL as string | undefined) ||
  'https://158-178-140-162.sslip.io/v1'
).replace(/\/+$/, '');
// 钉死模型（同 Mistral 的理由：默认值漂移会悄悄改变识别质量）。选型依据见 CLAUDE.md「AI 提取」。
// gpt-6.1-terra：真实票据上和 gpt-6.2-sol 一样准（同 12 张金额/日期/收支全对），
// 但 p50 4.5 秒对 7.4 秒、最慢 5.8 秒对 11.4 秒。构建时可用 VITE_AI_GATEWAY_MODEL 换模型。
export const GATEWAY_MODEL =
  (import.meta.env.VITE_AI_GATEWAY_MODEL as string | undefined) || 'gpt-6.1-terra';
export const GATEWAY_REASONING_EFFORT = 'low';
// 网关的 app token 请求体上限约 10 MB；留余量给 JSON 外壳。
const GATEWAY_MAX_BODY_CHARS = 9_500_000;

interface RequestPolicy {
  attempts: number;
  timeoutMs: number;
  // 504 / 客户端超时要不要重试：网关一次识别本来就要十几秒，超时再重来只会让人干等几分钟
  retryTimeouts: boolean;
}
const DIRECT_POLICY: RequestPolicy = { attempts: 3, timeoutMs: 45_000, retryTimeouts: true };
// 网关自己 120 秒后回 504；客户端多等 5 秒，让用户看到网关的原话而不是本地超时
const GATEWAY_POLICY: RequestPolicy = { attempts: 2, timeoutMs: 125_000, retryTimeouts: false };
const RETRY_DELAYS_MS = [0, 1_000, 2_500];
// Retry-After 比这长（网关的日额度用完会给几小时）就不等了，直接报限流。
const MAX_RETRY_WAIT_MS = 10_000;
const MAX_FILES = 4;
// 客户端兜底上限；两家的服务端上限都没文档化，真超了会由 ExtractError.detail 带回原话。
const MAX_REQUEST_BODY_CHARS = 18_500_000;

export type ExtractReason =
  | 'auth'
  | 'billing'
  | 'rate_limit'
  | 'unavailable' // 服务端 502/503/504 或超时：服务挂了或太慢，不是你的网络
  | 'network'
  | 'request'
  | 'parse'
  | 'empty';

export class ExtractError extends Error {
  override name = 'ExtractError';
  constructor(
    public reason: ExtractReason,
    public status?: number,
    // 服务端自己的说明。限流头在浏览器里被 CORS 挡住，响应体是唯一能读到的线索。
    public detail?: string,
  ) {
    super(`extract failed: ${reason}`);
  }
}

export interface Extraction {
  merchant?: string; // 收入发票是客户名（billTo），支出是开票方
  issuer?: string; // 开票方；切换收支时用来换回商家名
  billTo?: string; // 票面上的客户（Bill To）
  date?: string; // YYYY-MM-DD
  totalCents?: number;
  gstCents?: number; // 只在票面 GST 和 3/23 推算值不一样时给（不含 GST、混合票据）
  kind?: Kind;
  category?: string; // 命中现有分类（规范名）
  newCategory?: string; // 现有分类都不合适时，AI 提名的新分类（待加入）
  items?: string[];
  note?: string;
}

/** 每次成功识别的耗时和用量：验证脚本记录用，UI 不依赖 */
export interface ExtractMeta {
  provider: AiProvider;
  model: string;
  ms: number;
  attempts: number;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

interface ExtractOpts {
  apiKey: string;
  provider: AiProvider;
  categories: Record<Kind, string[]>;
  locale: Locale;
  /** The user's own names, past clients and merchant spellings (see aiHints.ts). */
  hints?: ExtractHints;
  /** YYYY-MM-DD; defaults to localToday(). Receipts are never dated in the future. */
  today?: string;
  onMeta?: (meta: ExtractMeta) => void;
}

interface RawExtraction {
  merchant?: unknown;
  date?: unknown;
  dateText?: unknown;
  newCategory?: unknown;
  total?: unknown;
  gst?: unknown;
  billTo?: unknown;
  kind?: unknown;
  category?: unknown;
  items?: unknown;
  note?: unknown;
}

const GEMINI_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    merchant: { type: 'STRING' },
    date: { type: 'STRING', description: 'ISO date YYYY-MM-DD' },
    dateText: { type: 'STRING', description: 'the date exactly as printed on the receipt' },
    total: { type: 'NUMBER', description: 'total amount incl. GST in dollars' },
    gst: { type: 'NUMBER', description: 'GST amount printed on the document, in dollars' },
    billTo: { type: 'STRING', description: 'customer name under Bill To / Invoice To' },
    kind: { type: 'STRING', enum: ['expense', 'income'] },
    category: { type: 'STRING' },
    items: { type: 'ARRAY', items: { type: 'STRING' } },
    note: { type: 'STRING' },
  },
};

// OpenAI 风格的 strict JSON schema（Mistral 和网关共用）：每个字段都 required，未知给 null。
const STRICT_RESPONSE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    merchant: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    date: {
      anyOf: [{ type: 'string' }, { type: 'null' }],
      description: 'ISO date YYYY-MM-DD',
    },
    dateText: {
      anyOf: [{ type: 'string' }, { type: 'null' }],
      description: 'the date exactly as printed on the receipt, e.g. "05/10/2026"',
    },
    // Strict constrained decoding has had float expansion failures for JSON `number` fields.
    // A decimal string is exact for money and normalizeExtraction already validates/parses it.
    total: {
      anyOf: [{ type: 'string' }, { type: 'null' }],
      description: 'final total including GST as a decimal dollar string, e.g. "57.80"',
    },
    gst: {
      anyOf: [{ type: 'string' }, { type: 'null' }],
      description: 'GST amount printed on the document as a decimal dollar string, e.g. "7.54"',
    },
    billTo: {
      anyOf: [{ type: 'string' }, { type: 'null' }],
      description: 'customer name under Bill To / Invoice To',
    },
    kind: {
      anyOf: [{ type: 'string', enum: ['expense', 'income'] }, { type: 'null' }],
    },
    category: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    items: { type: 'array', items: { type: 'string' }, maxItems: 12 },
    note: { anyOf: [{ type: 'string' }, { type: 'null' }] },
  },
  required: [
    'merchant',
    'date',
    'dateText',
    'total',
    'gst',
    'billTo',
    'kind',
    'category',
    'items',
    'note',
  ],
};

/**
 * The strict schema for one request: category is an enum of the user's own lists, so the model
 * cannot invent "Dining" next to an existing "Meals & Entertainment" (seen in validation);
 * a genuinely new category has to go into newCategory on purpose.
 */
function strictSchema(categories: Record<Kind, string[]>) {
  const listed = [
    ...new Set([
      ...categories.expense.filter((c) => !isIncomeOnlyCategory(c)),
      ...categories.income,
    ]),
  ];
  return {
    ...STRICT_RESPONSE_SCHEMA,
    properties: {
      ...STRICT_RESPONSE_SCHEMA.properties,
      category: listed.length
        ? { anyOf: [{ type: 'string', enum: listed }, { type: 'null' }] }
        : { anyOf: [{ type: 'string' }, { type: 'null' }] },
      newCategory: {
        anyOf: [{ type: 'string' }, { type: 'null' }],
        description: 'only when no listed category fits; otherwise null',
      },
    },
    required: [...STRICT_RESPONSE_SCHEMA.required, 'newCategory'],
  };
}

const CATEGORY_RULES =
  'Never give an expense an income category such as Services or Sales: a service the user paid for (design, consulting, legal) is Professional Fees unless a closer one fits, and a repair or maintenance service is Repairs, not Equipment, and government levies, the company annual return and registration fees are Government Fees.';

function hintLines(hints: ExtractHints | undefined): string[] {
  if (!hints) return [];
  const lines: string[] = [];
  if (hints.ownNames.length) {
    lines.push(
      `- The user's own business and personal names: ${hints.ownNames.join('; ')}. A document issued BY one of them is income (an invoice the user sent to a client): kind 'income'. A document billed TO one of them is an expense.`,
    );
  }
  if (hints.clients.length) {
    lines.push(
      `- Clients the user has invoiced before: ${hints.clients.join('; ')}. A document billed to one of them is an income invoice the user issued.`,
    );
  }
  if (hints.merchants.length) {
    lines.push(
      `- Merchant names the user already uses: ${hints.merchants.join('; ')}. If the document shows one of these names (also in different case, punctuation or abbreviation, or as the full legal name behind a branch or brand name printed on the same document), copy that exact spelling as merchant. Never swap in a different business whose name only looks similar or that appears in the user's client list; otherwise use the issuer's name on the document.`,
    );
  }
  return lines.length ? ["Context from the user's own records:", ...lines] : [];
}

function buildPrompt(
  categories: Record<Kind, string[]>,
  locale: Locale,
  provider: AiProvider,
  hints?: ExtractHints,
  today: string = localToday(),
): string {
  const noteLang = locale === 'zh' ? 'Chinese' : 'English';
  // 支出列表里混进的收入分类（以前同步收进来的 Services）不给 AI 看
  const expense = categories.expense.filter((c) => !isIncomeOnlyCategory(c));
  const standard = (kind: Kind, listed: string[]) =>
    knownCategoryNames(kind)
      .filter((c) => !listed.includes(c))
      .join(', ');
  return [
    'Extract structured data from this receipt or invoice (New Zealand context).',
    `Today is ${today}. A receipt or invoice is never dated in the future: if the printed date is later than today, the year is a typo, so use the year that is not in the future (a due date or other dates on the page can confirm it).`,
    'Rules:',
    '- merchant: the name of the business that issued the document, cleaned up (no slogans/addresses).',
    '- billTo: the customer the document is addressed to: the name under "Bill To", "Invoice To", "Customer" or "Sold To", or the unlabelled addressee block of an invoice (often right under the TAX INVOICE title or on the left of the issuer details). null only if there is none.',
    '- date: the transaction/invoice date as YYYY-MM-DD. New Zealand writes numeric dates DAY first: DD/MM/YYYY, DD/MM/YY, DD.MM.YYYY or DD-MM-YYYY. So 05/10/2026 is 5 October 2026, never May 10. Never read a numeric date in US month-first order. Two-digit years are 20YY.',
    '- dateText: the transaction/invoice date copied exactly as printed (digits, separators and month words unchanged, without the time).',
    '- total: the final total amount including GST, in dollars. If a card/EFTPOS slip is shown next to the itemised bill and its amount is a bit higher (a card surcharge or a tip), use the card slip amount. A purchase split across several payments (gift card, voucher or cash plus card) still has the full purchase total, not one payment.',
    '- gst: the total GST amount printed on the document. Use 0 when it explicitly says no GST is charged or the seller is not GST registered, and for government fines or infringement notices (they carry no GST). If GST is simply not shown, leave it unknown.',
    "- kind: 'expense' for receipts/bills the user paid; 'income' only if this is clearly an invoice the user issued to a client. Default 'expense'.",
    provider === 'gemini'
      ? `- category: use the best match from the existing list for the kind. For expense: ${expense.join(', ')}; if none is a good match, one of these standard names: ${standard('expense', expense)}. For income: ${categories.income.join(', ')}; if none is a good match, one of: ${standard('income', categories.income)}. ${CATEGORY_RULES} Only if nothing fits, output a NEW concise category name (1-3 English words, Title Case).`
      : `- category: the best match from the user's list for the kind (prefer a listed one whenever it reasonably fits, e.g. a restaurant is Meals & Entertainment if listed). For expense: ${expense.join(', ')}. For income: ${categories.income.join(', ')}. ${CATEGORY_RULES}\n- newCategory: null, unless nothing in the list fits; then category is null and newCategory is one of these standard names: expense: ${standard('expense', expense)}; income: ${standard('income', categories.income)}; or, if none fits either, a NEW concise name (1-3 English words, Title Case).`,
    '- items: the main line items/services as a list, each entry like "Name ×qty" (keep original product names in any language, e.g. Chinese dish names, max 10 entries; merge trivial ones). If the quantity column is hard to read, qty = line amount ÷ unit price. A receipt with a single line still has one item. An EFTPOS/card terminal slip that lists no products has no items: Purchase, Sale or EFTPOS is the transaction type, not an item, so return [].',
    `- note: other useful info in ${noteLang}: invoice number if present, payment method if visible (not the GST number). Max 80 characters. Separate parts with " · ". Do NOT repeat the items here.`,
    'If multiple attachments are provided, they are photos/pages of the SAME single receipt or invoice — combine them into one record.',
    ...hintLines(hints),
    provider !== 'gemini'
      ? 'Return total as a decimal string. Use null for any other unknown field and [] for unknown items.'
      : 'Omit any field you cannot determine confidently.',
  ].join('\n');
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function isTransientStatus(status: number): boolean {
  return (
    status === 408 ||
    status === 425 ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504
  );
}

/** Retry-After 的毫秒数；没有或读不到（CORS 没暴露这个头）时返回 null */
function retryAfterMs(res: Response): number | null {
  const retryAfter = res.headers.get('Retry-After');
  if (retryAfter === null) return null;
  const seconds = Number(retryAfter);
  if (Number.isFinite(seconds)) return Math.max(seconds * 1_000, 0);
  const at = Date.parse(retryAfter);
  return Number.isFinite(at) ? Math.max(at - Date.now(), 0) : null;
}

class RequestTimeout extends Error {}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (error) {
    if (timedOut) throw new RequestTimeout();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function postJson(
  url: string,
  headers: Record<string, string>,
  body: string,
  policy: RequestPolicy,
): Promise<{ res: Response; attempts: number }> {
  for (let attempt = 0; attempt < policy.attempts; attempt++) {
    const last = attempt === policy.attempts - 1;
    try {
      const res = await fetchWithTimeout(
        url,
        { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body },
        policy.timeoutMs,
      );
      if (!last && isTransientStatus(res.status)) {
        if (res.status === 504 && !policy.retryTimeouts) return { res, attempts: attempt + 1 };
        const wait = retryAfterMs(res);
        // 日额度用完之类的长等待：重试也没用，立刻把服务端原话报出来
        if (wait !== null && wait > MAX_RETRY_WAIT_MS) return { res, attempts: attempt + 1 };
        await delay(wait ?? RETRY_DELAYS_MS[attempt + 1]);
        continue;
      }
      return { res, attempts: attempt + 1 };
    } catch (error) {
      if (error instanceof RequestTimeout) {
        if (last || !policy.retryTimeouts) {
          throw new ExtractError(
            'unavailable',
            undefined,
            `no reply after ${Math.round(policy.timeoutMs / 1_000)}s`,
          );
        }
      } else if (last) {
        throw new ExtractError('network');
      }
      await delay(RETRY_DELAYS_MS[attempt + 1]);
    }
  }
  throw new ExtractError('network');
}

// Mistral 用顶层 `message`/`code`，Gemini 和网关（OpenAI 形状）用嵌套 `error.message`；都提取成一句话。
function errorDetail(text: string): string | undefined {
  const raw = text.trim();
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as { message?: unknown; code?: unknown; error?: { message?: unknown } };
      const message =
        typeof obj.message === 'string'
          ? obj.message
          : typeof obj.error?.message === 'string'
            ? obj.error.message
            : undefined;
      if (message) {
        const code =
          typeof obj.code === 'string' || typeof obj.code === 'number' ? String(obj.code) : '';
        return (code ? `${message} (${code})` : message).slice(0, 200);
      }
    }
  } catch {
    // 非 JSON 的错误体照样有诊断价值，原样截断带出去。
  }
  return raw.slice(0, 200);
}

async function throwForStatus(res: Response): Promise<void> {
  if (res.ok) return;
  const raw = await res
    .clone()
    .text()
    .catch(() => '');
  const detail = errorDetail(raw);
  // 账号没有有效订阅/付费计划：Mistral 给 402 `You need a subscription to access this API. (2314)`，
  // 层级不含该模型时给 403 `...not available in your subscription tier`。key 本身没错、网络也没错，
  // 以前落进兜底被说成"网络仍然失败"，用户只会去查网络。
  // 429 永远是「到上限了」，不是「没有付费计划」：网关的订阅限额原话里也有 subscription 一词
  // （"The ChatGPT subscription behind this gateway has reached its usage limit…"），先归限流。
  if (res.status === 429) throw new ExtractError('rate_limit', res.status, detail);
  if (res.status === 402 || /subscription|billing|payment required/i.test(raw)) {
    throw new ExtractError('billing', res.status, detail);
  }
  if (res.status === 401 || res.status === 403) throw new ExtractError('auth', res.status, detail);
  if (res.status === 400) {
    // Gemini 的无效 key 历史上会返回 400，而格式/模型错误也是 400；不能再一刀切。
    if (/API_KEY_INVALID|API key not valid|invalid[^\n]{0,30}api.?key/i.test(raw)) {
      throw new ExtractError('auth', res.status, detail);
    }
    throw new ExtractError('request', res.status, detail);
  }
  if (res.status === 413 || res.status === 415 || res.status === 422) {
    throw new ExtractError('request', res.status, detail);
  }
  if (res.status === 502 || res.status === 503 || res.status === 504) {
    throw new ExtractError('unavailable', res.status, detail);
  }
  throw new ExtractError('network', res.status, detail);
}

function parseJsonText(value: unknown): RawExtraction {
  if (value && typeof value === 'object') return value as RawExtraction;
  if (typeof value !== 'string' || !value.trim()) throw new ExtractError('empty');
  const cleaned = value
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '');
  try {
    const parsed: unknown = JSON.parse(cleaned);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ExtractError('parse');
    }
    return parsed as RawExtraction;
  } catch (error) {
    if (error instanceof ExtractError) throw error;
    throw new ExtractError('parse');
  }
}

const pad2 = (n: number) => String(n).padStart(2, '0');

function isCalendarDate(iso: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/** 票面数字日期 → ISO。YYYY/MM/DD 年在前；其余一律按 NZ 日在前（DD/MM/YYYY、DD.MM.YY…）。带月份单词的返回 undefined，交给模型 */
function parsePrintedDate(text: unknown): string | undefined {
  if (typeof text !== 'string') return undefined;
  const ymd = /(?:^|\D)(\d{4})[/.-](\d{1,2})[/.-](\d{1,2})(?!\d)/.exec(text);
  if (ymd) return `${ymd[1]}-${pad2(Number(ymd[2]))}-${pad2(Number(ymd[3]))}`;
  const dmy = /(?:^|\D)(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})(?!\d)/.exec(text);
  if (!dmy) return undefined;
  const year = dmy[3].length === 2 ? 2000 + Number(dmy[3]) : Number(dmy[3]);
  return `${year}-${pad2(Number(dmy[2]))}-${pad2(Number(dmy[1]))}`;
}

// 金额可能是 JSON number，也可能是 "1,234.50" / "$7.54" 这样的字符串
function parseDollars(v: unknown): number | null {
  const n =
    typeof v === 'number' ? v : typeof v === 'string' ? Number(v.replace(/[$,\s]/g, '')) : NaN;
  return typeof v === 'string' && !v.trim() ? null : Number.isFinite(n) ? n : null;
}

const QTY_ONLY = /^[×x]\s*(\d+(?:\.\d+)?)$/i; // "×1"
const QTY_AT_PRICE = /(?:^|\s)(\d+(?:\.\d+)?)\s*@\s*\$?\d[\d,.]*$/; // "1 @ $12.69"
const HAS_QTY = /×\s*\d/;
// 只有交易类型、没有商品的 EFTPOS 小票，模型会把 "Purchase" 当成一项
const TRANSACTION_TYPE = /^(purchase|sale|eftpos|payment|card payment)(\s*×\s*1)?$/i;

/**
 * 模型偶尔把票面一行拆成几项：["LG M/WAVE", "×1"]、["SPARK PLUG", "130940", "1 @ $12.69"]。
 * 单独的数量并回上一项，纯数字的商品编号丢掉，"数量 @ 单价" 改写成 "×数量"。
 */
function joinItemLines(lines: string[]): string[] {
  const out: string[] = [];
  for (const line of lines.map((x) => x.replace(/\s+/g, ' ').trim())) {
    if (/^\d+$/.test(line) || TRANSACTION_TYPE.test(line)) continue;
    const at = QTY_AT_PRICE.exec(line);
    const qty =
      QTY_ONLY.exec(line)?.[1] ?? (at && line.slice(0, at.index).trim() === '' ? at[1] : undefined);
    if (qty !== undefined) {
      const prev = out.length - 1;
      if (prev >= 0 && !HAS_QTY.test(out[prev])) out[prev] = `${out[prev]} ×${qty}`;
      continue;
    }
    out.push(at ? `${line.slice(0, at.index).trim()} ×${at[1]}` : line);
  }
  return out;
}

/** A date after today is a misprinted or misread year: try the year before, else drop it. */
function notInFuture(iso: string, today: string): string | undefined {
  if (iso <= today) return iso;
  const earlier = `${Number(iso.slice(0, 4)) - 1}${iso.slice(4)}`;
  return isCalendarDate(earlier) && earlier <= today ? earlier : undefined;
}

function normalizeExtraction(
  raw: RawExtraction,
  categories: Record<Kind, string[]>,
  today: string,
): Extraction {
  const kind: Kind = raw.kind === 'income' ? 'income' : 'expense';
  const out: Extraction = {};
  if (typeof raw.merchant === 'string' && raw.merchant.trim()) {
    out.merchant = out.issuer = raw.merchant.trim().slice(0, 120);
  }
  if (typeof raw.billTo === 'string' && raw.billTo.trim()) {
    out.billTo = raw.billTo.trim().slice(0, 120);
  }
  // 自己开出的发票，开票方是自己的公司——商家记客户，不然每笔收入都显示成自己公司的名字
  if (kind === 'income' && out.billTo) out.merchant = out.billTo;
  // 优先按 NZ 习惯（日在前）重新解析票面原文：模型偶尔会把 05/10 当成美式 5 月 10 日
  // 原文按日在前解析出不存在的日期（如海外单据 05/13/2026）时，退回模型给的 ISO 日期
  const printed = parsePrintedDate(raw.dateText);
  const read =
    printed && isCalendarDate(printed)
      ? printed
      : typeof raw.date === 'string' && isCalendarDate(raw.date)
        ? raw.date
        : undefined;
  // 票据不会是未来的日期：发票把年份印错（实测 27 Dec 2026 的发票，到期日是 2025）或读错了年份
  const date = read && notInFuture(read, today);
  if (date) out.date = date;
  const total = parseDollars(raw.total);
  if (total !== null && total > 0 && total < 1_000_000) {
    out.totalCents = Math.round(total * 100);
  }
  const gst = parseDollars(raw.gst);
  if (out.totalCents !== undefined && gst !== null) {
    const gstCents = Math.round(gst * 100);
    const auto = gstFromTotalCents(out.totalCents);
    // 差几分钱是四舍五入，照常按 3/23；比 3/23 还多说明读错了（例如读成了不含税小计）
    if (gstCents >= 0 && gstCents < auto - 2) out.gstCents = gstCents;
  }
  if (raw.kind === 'income' || raw.kind === 'expense') out.kind = raw.kind;
  // category 来自用户自己的列表（strict schema 里是枚举），newCategory 是模型特意提名的新分类；
  // Gemini 只有 category。两个都按同一套规则落到「命中现有分类」或「提名新分类」
  for (const candidate of [raw.category, raw.newCategory]) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    if (kind === 'expense' && isIncomeOnlyCategory(candidate)) continue;
    const name = candidate.trim();
    const hit = categories[kind].find((c) => c.toLowerCase() === name.toLowerCase());
    if (hit) {
      out.category = hit;
      delete out.newCategory;
      break;
    }
    if (!out.newCategory && name.length <= 30) out.newCategory = name;
  }
  if (Array.isArray(raw.items)) {
    const items = joinItemLines(
      raw.items.filter((x): x is string => typeof x === 'string' && !!x.trim()),
    )
      .map((x) => x.slice(0, 60))
      .slice(0, 12);
    if (items.length) out.items = items;
  }
  if (typeof raw.note === 'string' && raw.note.trim()) {
    out.note = raw.note.replace(/\s+/g, ' ').trim().slice(0, 200);
  }
  return out;
}

function hasExtraction(out: Extraction): boolean {
  // kind 默认就是 expense，只有 kind 不代表真的识别出了任何票据信息。
  return !!(
    out.merchant ||
    out.date ||
    out.totalCents !== undefined ||
    out.category ||
    out.newCategory ||
    out.items?.length ||
    out.note
  );
}

async function extractGemini(
  files: { blob: Blob; kind: PhotoKind }[],
  opts: ExtractOpts,
): Promise<Extraction> {
  const inlineParts = await Promise.all(
    files.map(async (f) => ({
      inline_data: {
        mime_type: f.kind === 'pdf' ? 'application/pdf' : f.blob.type || 'image/webp',
        data: await toBase64(f.blob),
      },
    })),
  );

  const body = JSON.stringify({
    contents: [
      {
        parts: [
          ...inlineParts,
          { text: buildPrompt(opts.categories, opts.locale, 'gemini', opts.hints, opts.today) },
        ],
      },
    ],
    generationConfig: {
      response_mime_type: 'application/json',
      response_schema: GEMINI_RESPONSE_SCHEMA,
      temperature: 0,
    },
  });

  if (body.length > MAX_REQUEST_BODY_CHARS) throw new ExtractError('request');
  const started = Date.now();
  const { res, attempts } = await postJson(
    GEMINI_ENDPOINT,
    { 'x-goog-api-key': opts.apiKey },
    body,
    DIRECT_POLICY,
  );
  await throwForStatus(res);
  let json: {
    candidates?: { content?: { parts?: { text?: string }[] }; finishReason?: string }[];
    promptFeedback?: { blockReason?: string };
    usageMetadata?: {
      promptTokenCount?: number;
      candidatesTokenCount?: number;
      totalTokenCount?: number;
    };
  };
  try {
    json = (await res.json()) as typeof json;
  } catch {
    throw new ExtractError('parse');
  }
  const text = json.candidates?.[0]?.content?.parts
    ?.map((part) => part.text ?? '')
    .join('')
    .trim();
  if (!text) throw new ExtractError('empty');
  const out = normalizeExtraction(parseJsonText(text), opts.categories, opts.today ?? localToday());
  if (!hasExtraction(out)) throw new ExtractError('empty');
  opts.onMeta?.({
    provider: 'gemini',
    model: GEMINI_MODEL,
    ms: Date.now() - started,
    attempts,
    promptTokens: json.usageMetadata?.promptTokenCount,
    completionTokens: json.usageMetadata?.candidatesTokenCount,
    totalTokens: json.usageMetadata?.totalTokenCount,
  });
  return out;
}

async function extractMistral(
  files: { blob: Blob; kind: PhotoKind }[],
  opts: ExtractOpts,
): Promise<Extraction> {
  // 全部页面放进同一个请求：模型自己跨页合并（商家/日期取首页、总额取末页），
  // 比过去按文件顺序请求再在客户端合并更准，也少占限额。
  const attachments = await Promise.all(
    files.map(async (f) => {
      const mime = f.kind === 'pdf' ? 'application/pdf' : f.blob.type || 'image/webp';
      const dataUrl = `data:${mime};base64,${await toBase64(f.blob)}`;
      return f.kind === 'pdf'
        ? { type: 'document_url', document_url: dataUrl }
        : { type: 'image_url', image_url: dataUrl };
    }),
  );

  const body = JSON.stringify({
    model: MISTRAL_MODEL,
    temperature: 0,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: buildPrompt(opts.categories, opts.locale, 'mistral', opts.hints, opts.today),
          },
          ...attachments,
        ],
      },
    ],
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: 'receipt_extraction',
        description: 'Structured fields from a New Zealand receipt or invoice',
        schema: strictSchema(opts.categories),
        strict: true,
      },
    },
  });

  if (body.length > MAX_REQUEST_BODY_CHARS) throw new ExtractError('request');
  const started = Date.now();
  const { res, attempts } = await postJson(
    MISTRAL_ENDPOINT,
    { Authorization: `Bearer ${opts.apiKey}` },
    body,
    DIRECT_POLICY,
  );
  return readChatCompletion(res, opts, (usage) => ({
    provider: 'mistral',
    model: MISTRAL_MODEL,
    ms: Date.now() - started,
    attempts,
    ...usage,
  }));
}

interface ChatCompletion {
  choices?: { message?: { content?: string | null; refusal?: string | null } }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
}

/** OpenAI 形状的回复（Mistral、网关）→ 校验后的 Extraction，顺便报告用量 */
async function readChatCompletion(
  res: Response,
  opts: ExtractOpts,
  meta: (
    usage: Pick<ExtractMeta, 'promptTokens' | 'completionTokens' | 'totalTokens'>,
  ) => ExtractMeta,
): Promise<Extraction> {
  await throwForStatus(res);
  let json: ChatCompletion;
  try {
    json = (await res.json()) as ChatCompletion;
  } catch {
    throw new ExtractError('parse');
  }
  const message = json.choices?.[0]?.message;
  const text = message?.content?.trim();
  if (!text) {
    throw new ExtractError('empty', undefined, message?.refusal?.slice(0, 200) || undefined);
  }
  const out = normalizeExtraction(parseJsonText(text), opts.categories, opts.today ?? localToday());
  if (!hasExtraction(out)) throw new ExtractError('empty');
  opts.onMeta?.(
    meta({
      promptTokens: json.usage?.prompt_tokens,
      completionTokens: json.usage?.completion_tokens,
      totalTokens: json.usage?.total_tokens,
    }),
  );
  return out;
}

/**
 * 网关只收图片：照片原样送，PDF 先在浏览器里渲染成 JPEG（每份最多占满剩下的名额），
 * 数字 PDF 的文字层一并附上，金额和发票号能逐字对上。
 */
async function gatewayAttachments(
  files: { blob: Blob; kind: PhotoKind }[],
): Promise<{ images: string[]; pdfText: string[] }> {
  const images: string[] = [];
  const pdfText: string[] = [];
  for (const f of files) {
    const room = MAX_FILES - images.length;
    if (room <= 0) break;
    if (f.kind === 'pdf') {
      let pdf;
      try {
        pdf = await rasterizePdf(f.blob, room);
      } catch {
        throw new ExtractError('request', undefined, 'could not read this PDF');
      }
      if (pdf.text) pdfText.push(pdf.text);
      for (const page of pdf.pages) {
        images.push(`data:image/jpeg;base64,${await toBase64(page)}`);
      }
    } else {
      images.push(`data:${f.blob.type || 'image/webp'};base64,${await toBase64(f.blob)}`);
    }
  }
  return { images, pdfText };
}

async function extractGateway(
  files: { blob: Blob; kind: PhotoKind }[],
  opts: ExtractOpts,
): Promise<Extraction> {
  const { images, pdfText } = await gatewayAttachments(files);
  if (!images.length) throw new ExtractError('request');
  const intro =
    images.length > 1
      ? `Extract the receipt or invoice shown in these ${images.length} images.`
      : 'Extract the receipt or invoice shown in this image.';
  const text = pdfText.length
    ? `${intro}\nText layer of the PDF pages (exact characters; trust it for numbers, the images for layout):\n${pdfText.join('\n---\n')}`
    : intro;
  const body = JSON.stringify({
    model: GATEWAY_MODEL,
    reasoning_effort: GATEWAY_REASONING_EFFORT,
    stream: false,
    messages: [
      {
        role: 'system',
        content: buildPrompt(opts.categories, opts.locale, 'gateway', opts.hints, opts.today),
      },
      {
        role: 'user',
        content: [
          { type: 'text', text },
          ...images.map((url) => ({ type: 'image_url', image_url: { url } })),
        ],
      },
    ],
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: 'receipt_extraction',
        schema: strictSchema(opts.categories),
        strict: true,
      },
    },
  });
  if (body.length > GATEWAY_MAX_BODY_CHARS) throw new ExtractError('request', 413);
  const started = Date.now();
  const { res, attempts } = await postJson(
    `${GATEWAY_BASE_URL}/chat/completions`,
    { Authorization: `Bearer ${opts.apiKey}` },
    body,
    GATEWAY_POLICY,
  );
  return readChatCompletion(res, opts, (usage) => ({
    provider: 'gateway',
    model: GATEWAY_MODEL,
    ms: Date.now() - started,
    attempts,
    ...usage,
  }));
}

export async function extractReceipt(
  inputFiles: { blob: Blob; kind: PhotoKind }[],
  opts: ExtractOpts,
): Promise<Extraction> {
  const files = inputFiles.slice(0, MAX_FILES);
  if (!files.length || !opts.apiKey.trim()) throw new ExtractError('request');
  if (opts.provider === 'gateway') return extractGateway(files, opts);
  return opts.provider === 'mistral' ? extractMistral(files, opts) : extractGemini(files, opts);
}
