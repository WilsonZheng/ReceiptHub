import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Receipt } from '../data/types';
import { buildHints, getOwnNames, learnOwnName } from './aiHints';

const mem = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, String(v)),
  removeItem: (k: string) => void mem.delete(k),
});
beforeEach(() => mem.clear());

const rec = (merchant: string, kind: Receipt['kind'], space: Receipt['space'] = 'company') =>
  ({ merchant, kind, space, deleted: false }) as Receipt;

describe('learnOwnName', () => {
  it('an expense billed to X teaches that X is the user', () => {
    learnOwnName(
      { kind: 'expense', merchant: 'Mitre 10' },
      { issuer: 'MITRE 10', billTo: 'Acme Holdings Ltd' },
    );
    expect(getOwnNames()).toEqual(['Acme Holdings Ltd']);
  });

  it('an income invoice issued by X teaches that X is the user', () => {
    learnOwnName(
      { kind: 'income', merchant: 'Client Co' },
      { issuer: 'Acme Holdings Ltd', billTo: 'Client Co' },
    );
    expect(getOwnNames()).toEqual(['Acme Holdings Ltd']);
  });

  it('learns nothing when the user typed another merchant over the AI fill', () => {
    learnOwnName(
      { kind: 'income', merchant: 'Someone Else' },
      { issuer: 'Mitre 10', billTo: 'Client Co' },
    );
    learnOwnName({ kind: 'expense', merchant: 'Typed Shop' }, {});
    expect(getOwnNames()).toEqual([]);
  });

  it('keeps one spelling per name, newest first, at most six', () => {
    for (const n of [
      'A1 Ltd',
      'B2 Ltd',
      'C3 Ltd',
      'D4 Ltd',
      'E5 Ltd',
      'F6 Ltd',
      'G7 Ltd',
      'a1 ltd',
    ]) {
      learnOwnName({ kind: 'expense', merchant: 'Shop' }, { issuer: 'Shop', billTo: n });
    }
    expect(getOwnNames()).toEqual(['a1 ltd', 'G7 Ltd', 'F6 Ltd', 'E5 Ltd', 'D4 Ltd', 'C3 Ltd']);
  });

  it('survives a corrupted stored list', () => {
    mem.set('rh.ai.own', '{oops');
    expect(getOwnNames()).toEqual([]);
  });
});

describe('buildHints', () => {
  it('lists past clients and supplier spellings of this space only, newest first, once each', () => {
    const history = [
      rec('Harbour Build Limited', 'income'),
      rec('Z Energy', 'expense'),
      rec('HARBOUR BUILD LIMITED', 'income'),
      rec('Bunnings', 'expense'),
      rec('Countdown', 'expense', 'personal'),
      { ...rec('Deleted Shop', 'expense'), deleted: true },
      rec('Acme Holdings Ltd', 'expense'),
    ];
    expect(buildHints(history, 'company', ['Acme Holdings Ltd'])).toEqual({
      ownNames: ['Acme Holdings Ltd'],
      clients: ['Harbour Build Limited'],
      merchants: ['Z Energy', 'Bunnings'],
    });
  });
});
