// Context from the user's own records that the receipt itself cannot tell the model.
// Real case (2026-12-05 gateway validation): all 7 sales invoices the user issued were read as
// expenses, because nothing on the page says which of the two companies is the user's.
import { kindOf, type Receipt, type Space } from '../data/types';

export interface ExtractHints {
  /** The user's own business / personal names, learned from AI fills the user saved. */
  ownNames: string[];
  /** Customers the user has invoiced before (merchants of income records). */
  clients: string[];
  /** Spellings the user already uses for suppliers in this space. */
  merchants: string[];
}

const OWN_KEY = 'rh.ai.own';
const MAX_OWN = 6;
const MAX_CLIENTS = 20;
const MAX_MERCHANTS = 40;

export function getOwnNames(): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(OWN_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

const sameName = (a: string, b: string) =>
  a.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '') === b.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/**
 * After an AI fill is saved, the party that is not the merchant is the user:
 * an expense billed to X means X is the user; an income invoice issued by X means X is the user.
 */
export function learnOwnName(
  saved: { kind: 'expense' | 'income'; merchant: string },
  parties: { issuer?: string; billTo?: string },
): void {
  const counterpart = saved.kind === 'expense' ? parties.issuer : parties.billTo;
  const name = (saved.kind === 'expense' ? parties.billTo : parties.issuer)?.trim();
  // Only when the saved merchant is still the AI's other party: an edited draft proves nothing.
  if (!name || !counterpart || !sameName(counterpart, saved.merchant)) return;
  if (name.length > 120 || sameName(name, saved.merchant)) return;
  const own = getOwnNames().filter((n) => !sameName(n, name));
  try {
    localStorage.setItem(OWN_KEY, JSON.stringify([name, ...own].slice(0, MAX_OWN)));
  } catch {
    // Storage full or blocked: the hint is a nice-to-have.
  }
}

function distinct(names: string[], limit: number): string[] {
  const out: string[] = [];
  for (const n of names.map((x) => x.trim()).filter(Boolean)) {
    if (!out.some((o) => sameName(o, n))) out.push(n);
    if (out.length >= limit) break;
  }
  return out;
}

/** history is newest first, like CaptureScreen's. */
export function buildHints(history: Receipt[], space: Space, ownNames: string[]): ExtractHints {
  const live = history.filter((r) => !r.deleted && r.space === space);
  const clients = distinct(
    live.filter((r) => kindOf(r) === 'income').map((r) => r.merchant),
    MAX_CLIENTS,
  );
  const merchants = distinct(
    live.filter((r) => kindOf(r) === 'expense').map((r) => r.merchant),
    MAX_MERCHANTS,
  ).filter((m) => !ownNames.some((o) => sameName(o, m)));
  return { ownNames, clients, merchants };
}
