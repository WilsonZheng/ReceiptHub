// Where the AI evaluation scripts send requests. Node side only; nothing here reaches the app.
//
//   RH_PAT=<the data-repo token>   go through the deployed AI proxy, exactly like the app
//   RH_GATEWAY_TOKEN=<app token>   call the gateway directly (env or .env.local, untracked)
//   EVAL_PROVIDER=gemini EVAL_KEY=<Gemini key>   Gemini only, to compare
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
export const PROXY_URL = process.env.EVAL_PROXY_URL ?? 'https://receipthub-ai.vercel.app/api/ai';
export const GATEWAY_DIRECT_URL = 'https://158-178-140-162.sslip.io/v1/chat/completions';

/** A value from the environment, else from the untracked .env.local. */
export function secret(name: string): string | undefined {
  if (process.env[name]) return process.env[name];
  const file = join(ROOT, '.env.local');
  if (!existsSync(file)) return undefined;
  const line = readFileSync(file, 'utf8')
    .split('\n')
    .find((l) => l.startsWith(`${name}=`));
  return line?.slice(name.length + 1).trim() || undefined;
}

export interface EvalTarget {
  label: string;
  opts: {
    gateway?: { url: string; token: string; maxBodyChars: number };
    geminiKey?: string;
  };
}

/** The provider options for extractReceipt, from the environment. */
export function evalTarget(): EvalTarget {
  if (process.env.EVAL_PROVIDER === 'gemini') {
    const key = process.env.EVAL_KEY;
    if (!key) throw new Error('EVAL_KEY is not set');
    return { label: 'gemini', opts: { geminiKey: key } };
  }
  const pat = secret('RH_PAT');
  if (pat) {
    return {
      label: 'gateway via proxy',
      opts: { gateway: { url: PROXY_URL, token: pat, maxBodyChars: 4_400_000 } },
    };
  }
  const token = secret('RH_GATEWAY_TOKEN');
  if (!token) throw new Error('set RH_PAT or RH_GATEWAY_TOKEN (env or .env.local)');
  return {
    label: 'gateway direct',
    opts: { gateway: { url: GATEWAY_DIRECT_URL, token, maxBodyChars: 9_500_000 } },
  };
}
