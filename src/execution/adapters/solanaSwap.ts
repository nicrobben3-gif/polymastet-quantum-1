/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Solana spot swap builder.
 * Uses the Jupiter Swap API to find a route and build a transaction, then signs
 * the transaction with the wallet key and broadcasts it through Solana RPC.
 */

const KNOWN_MINTS: Record<string, { mint: string; decimals: number }> = {
  SOL: { mint: 'So11111111111111111111111111111111111111112', decimals: 9 },
  USDC: { mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6 },
  USDT: { mint: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', decimals: 6 },
  BONK: { mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', decimals: 5 },
  WIF: { mint: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm', decimals: 6 },
  JUP: { mint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', decimals: 6 }
};

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export interface ISolanaSwapParams {
  symbol: string;
  direction: 'BUY' | 'SELL';
  size: number;
  price?: number;
  privateKey: string;
  rpcUrl: string;
  jupiterUrl: string;
  jupiterApiKey?: string;
  maxSlippageBps?: number;
}

export interface ISolanaSwapResult {
  signature: string;
  filledSize: number;
  avgFillPrice: number;
  feeUsd: number;
  confirmed: boolean;
}

async function loadWeb3(): Promise<any> {
  const specifier = '@solana' + '/web3.js';
  return import(/* @vite-ignore */ specifier);
}

function decodeBase58(input: string): Uint8Array {
  if (!input) throw new Error('Empty base58 string.');
  let num = 0n;
  for (const char of input) {
    const index = BASE58_ALPHABET.indexOf(char);
    if (index < 0) throw new Error('Invalid base58 character in value.');
    num = num * 58n + BigInt(index);
  }
  const bytes: number[] = [];
  while (num > 0n) {
    bytes.unshift(Number(num & 255n));
    num >>= 8n;
  }
  for (let i = 0; i < input.length && input[i] === '1'; i++) {
    bytes.unshift(0);
  }
  return new Uint8Array(bytes);
}

export function parseSolanaSecretKey(secret: string): Uint8Array {
  const trimmed = secret.trim();
  let bytes: Uint8Array;
  if (trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error('SOLANA_PRIVATE_KEY is not a valid JSON byte array.');
    }
    if (!Array.isArray(parsed) || parsed.some(n => typeof n !== 'number')) {
      throw new Error('SOLANA_PRIVATE_KEY JSON array must contain byte numbers.');
    }
    bytes = Uint8Array.from(parsed as number[]);
  } else {
    bytes = decodeBase58(trimmed);
  }
  if (bytes.length !== 64 && bytes.length !== 32) {
    throw new Error(`SOLANA_PRIVATE_KEY must be 64 bytes (or a 32-byte seed). Got ${bytes.length} bytes.`);
  }
  return bytes;
}

function resolveMint(token: string): { mint: string; decimals?: number } {
  const upper = token.trim().toUpperCase();
  if (KNOWN_MINTS[upper]) {
    return { ...KNOWN_MINTS[upper] };
  }
  const candidate = token.trim();
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(candidate)) {
    return { mint: candidate };
  }
  throw new Error(
    `Unknown Solana token "${token}". Use SOL, USDC, USDT, BONK, WIF, JUP, or a mint address.`
  );
}

export function parseSolanaPair(symbol: string): { base: string; quote: string } {
  const cleaned = symbol.trim().replace(/^SOLANA:/i, '').replace(/^SOL:/i, '');
  const parts = cleaned.split(/[\/\-_:]/).map(p => p.trim()).filter(Boolean);
  if (parts.length === 0) {
    throw new Error('Solana order symbol is empty.');
  }
  return { base: parts[0], quote: parts[1] || 'USDC' };
}

function toRawAmount(amount: number, decimals: number): string {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error(`Invalid swap amount: ${amount}.`);
  }
  const fixed = amount.toFixed(decimals);
  const [whole, frac = ''] = fixed.split('.');
  const digits = whole + frac.padEnd(decimals, '0');
  const raw = BigInt(digits);
  if (raw <= 0n) {
    throw new Error(`Swap amount is too small for ${decimals} decimals.`);
  }
  return raw.toString();
}

function fromRawAmount(raw: string | number, decimals: number): number {
  return Number(raw) / 10 ** decimals;
}

async function getDecimals(connection: any, PublicKey: any, mint: string, known?: number): Promise<number> {
  if (known !== undefined) return known;
  const info = await connection.getParsedAccountInfo(new PublicKey(mint));
  const decimals = info?.value?.data?.parsed?.info?.decimals;
  if (typeof decimals !== 'number') {
    throw new Error(`Could not read decimals for Solana mint ${mint}.`);
  }
  return decimals;
}

export async function executeSolanaSwap(params: ISolanaSwapParams): Promise<ISolanaSwapResult> {
  const { Connection, Keypair, PublicKey, VersionedTransaction } = await loadWeb3();

  const secretBytes = parseSolanaSecretKey(params.privateKey);
  const keypair = secretBytes.length === 64
    ? Keypair.fromSecretKey(secretBytes)
    : Keypair.fromSeed(secretBytes);

  const { base, quote } = parseSolanaPair(params.symbol);
  const baseMintInfo = resolveMint(base);
  const quoteMintInfo = resolveMint(quote);

  const connection = new Connection(params.rpcUrl, 'confirmed');
  const baseDecimals = await getDecimals(connection, PublicKey, baseMintInfo.mint, baseMintInfo.decimals);
  const quoteDecimals = await getDecimals(connection, PublicKey, quoteMintInfo.mint, quoteMintInfo.decimals);

  const isBuy = params.direction === 'BUY';
  if (isBuy && (!Number.isFinite(params.price) || (params.price ?? 0) <= 0)) {
    throw new Error('A positive order price is required to size a Solana BUY order.');
  }

  const inputMint = isBuy ? quoteMintInfo.mint : baseMintInfo.mint;
  const outputMint = isBuy ? baseMintInfo.mint : quoteMintInfo.mint;
  const inputDecimals = isBuy ? quoteDecimals : baseDecimals;
  // BUY: spend `size * price` quote tokens to buy `size` base tokens. SELL: sell `size` base tokens.
  const inputHuman = isBuy ? params.size * (params.price as number) : params.size;
  const amount = toRawAmount(inputHuman, inputDecimals);

  const slippageBps = Math.max(10, Math.min(1000, Math.round(params.maxSlippageBps ?? 50)));
  const baseUrl = params.jupiterUrl.replace(/\/+$/, '');
  const apiHeaders: Record<string, string> = { accept: 'application/json' };
  if (params.jupiterApiKey) {
    apiHeaders['x-api-key'] = params.jupiterApiKey;
  }

  const quoteUrl = `${baseUrl}/quote?${new URLSearchParams({
    inputMint,
    outputMint,
    amount,
    slippageBps: String(slippageBps),
    restrictIntermediateTokens: 'true'
  }).toString()}`;
  const quoteRes = await fetch(quoteUrl, { headers: apiHeaders, signal: AbortSignal.timeout(10000) });
  const quoteJson: any = await quoteRes.json().catch(() => ({}));
  if (!quoteRes.ok || quoteJson.error || !quoteJson.outAmount) {
    throw new Error(`Jupiter quote failed: ${quoteJson.error || quoteJson.message || `HTTP ${quoteRes.status}`}`);
  }

  const swapRes = await fetch(`${baseUrl}/swap`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...apiHeaders },
    body: JSON.stringify({
      quoteResponse: quoteJson,
      userPublicKey: keypair.publicKey.toBase58(),
      wrapAndUnwrapSol: true,
      dynamicComputeUnitLimit: true,
      prioritizationFeeLamports: {
        priorityLevelWithMaxLamports: { maxLamports: 1_000_000, priorityLevel: 'veryHigh' }
      }
    }),
    signal: AbortSignal.timeout(15000)
  });
  const swapJson: any = await swapRes.json().catch(() => ({}));
  if (!swapRes.ok || swapJson.error || !swapJson.swapTransaction) {
    const detail = swapJson.simulationError?.err || swapJson.error || swapJson.message || `HTTP ${swapRes.status}`;
    throw new Error(`Jupiter swap transaction failed: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
  }

  const transaction = VersionedTransaction.deserialize(Buffer.from(swapJson.swapTransaction, 'base64'));
  transaction.sign([keypair]);
  const serialized = transaction.serialize();

  const signature: string = await connection.sendRawTransaction(serialized, {
    skipPreflight: false,
    maxRetries: 2
  });

  const lastValidBlockHeight =
    typeof swapJson.lastValidBlockHeight === 'number'
      ? swapJson.lastValidBlockHeight
      : (await connection.getLatestBlockhash('confirmed')).lastValidBlockHeight;
  let confirmed = true;
  try {
    const confirmation = await connection.confirmTransaction(
      { signature, blockhash: transaction.message.recentBlockhash, lastValidBlockHeight },
      'confirmed'
    );
    if (confirmation?.value?.err) {
      throw new Error(`Solana transaction failed: ${JSON.stringify(confirmation.value.err)} (tx ${signature})`);
    }
  } catch (err: any) {
    if (typeof err?.message === 'string' && err.message.startsWith('Solana transaction failed:')) {
      throw err;
    }
    // The transaction was already sent, so its state is unknown. Report it as
    // unconfirmed instead of failed so the portfolio is not marked as filled.
    confirmed = false;
  }

  const outDecimals = isBuy ? baseDecimals : quoteDecimals;
  const inHumanFinal = fromRawAmount(quoteJson.inAmount, inputDecimals);
  const outHumanFinal = fromRawAmount(quoteJson.outAmount, outDecimals);
  const filledSize = isBuy ? outHumanFinal : inHumanFinal;
  const avgFillPrice = isBuy
    ? inHumanFinal / outHumanFinal
    : outHumanFinal / inHumanFinal;

  return {
    signature,
    filledSize,
    avgFillPrice,
    feeUsd: 0,
    confirmed
  };
}
