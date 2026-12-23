/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Maps app market symbols (`POLY:<slug>`) to the numeric Polymarket CLOB YES
 * and NO token IDs that the order signer needs.
 *
 * Live feed markets register both token IDs as soon as Gamma data is loaded.
 * If a token is missing from the map, we look the slug up on the Gamma API.
 */

import { PredictionOutcome } from '../types/execution';

const GAMMA_API_URL = 'https://gamma-api.polymarket.com';

interface IPolymarketTokenPair {
  yes?: string;
  no?: string;
}

const tokenMap = new Map<string, IPolymarketTokenPair>();

function slugFor(symbol: string): string {
  return symbol.trim().replace(/^POLY:/i, '').trim().toLowerCase();
}

function normalizeOutcome(outcome?: PredictionOutcome): PredictionOutcome {
  return outcome === 'NO' ? 'NO' : 'YES';
}

export function parseClobTokenIds(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map(v => String(v).trim()).filter(v => /^\d+$/.test(v));
  }
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map(v => String(v).trim()).filter(v => /^\d+$/.test(v));
  } catch {
    return [];
  }
}

export function registerPolymarketTokens(slug: string, yesTokenId?: string, noTokenId?: string): void {
  const key = slugFor(slug);
  if (!key) return;
  const pair = tokenMap.get(key) ?? {};
  if (typeof yesTokenId === 'string' && /^\d+$/.test(yesTokenId.trim())) {
    pair.yes = yesTokenId.trim();
  }
  if (typeof noTokenId === 'string' && /^\d+$/.test(noTokenId.trim())) {
    pair.no = noTokenId.trim();
  }
  if (pair.yes || pair.no) {
    tokenMap.set(key, pair);
  }
}

export function findPolymarketTokenMatch(tokenId: string): { symbol: string; outcome: PredictionOutcome } | null {
  const wanted = tokenId.trim();
  if (!wanted) return null;
  for (const [slug, pair] of tokenMap.entries()) {
    if (pair.yes === wanted) return { symbol: `POLY:${slug}`, outcome: 'YES' };
    if (pair.no === wanted) return { symbol: `POLY:${slug}`, outcome: 'NO' };
  }
  return null;
}

export function getPolymarketToken(symbol: string, outcome?: PredictionOutcome): string | null {
  const raw = slugFor(symbol);
  // A plain numeric symbol is already a CLOB token ID for one outcome.
  if (/^\d+$/.test(raw)) return raw;
  const pair = tokenMap.get(raw);
  if (!pair) return null;
  return (normalizeOutcome(outcome) === 'NO' ? pair.no : pair.yes) ?? null;
}

export async function resolvePolymarketTokenId(symbol: string, outcome?: PredictionOutcome): Promise<string | null> {
  const wanted = normalizeOutcome(outcome);
  const known = getPolymarketToken(symbol, wanted);
  if (known) return known;

  const slug = slugFor(symbol);
  if (!slug || /[\s/]/.test(slug)) return null;

  try {
    const res = await fetch(`${GAMMA_API_URL}/markets?slug=${encodeURIComponent(slug)}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) return null;
    const data: unknown = await res.json();
    const market: any = Array.isArray(data) ? data[0] : data;
    const tokenIds = parseClobTokenIds(market?.clobTokenIds);
    if (tokenIds.length === 0) return null;
    const resolvedSlug = typeof market?.slug === 'string' && market.slug ? market.slug : slug;
    registerPolymarketTokens(resolvedSlug, tokenIds[0], tokenIds[1]);
    return getPolymarketToken(resolvedSlug, wanted);
  } catch {
    return null;
  }
}
