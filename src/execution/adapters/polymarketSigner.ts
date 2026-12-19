/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Polymarket CLOB order signing (EIP-712) and L2 HMAC auth headers.
 * Follows the Polymarket clob-client format:
 * - Order struct signed with the wallet key against the CTF Exchange contract.
 * - L2 headers: HMAC-SHA256(base64url(secret), timestamp + method + path + body).
 */

export interface IPolyApiCreds {
  key: string;
  secret: string;
  passphrase: string;
}

export interface IPolySignedOrder {
  salt: string;
  maker: string;
  signer: string;
  taker: string;
  tokenId: string;
  makerAmount: string;
  takerAmount: string;
  expiration: string;
  nonce: string;
  feeRateBps: string;
  side: 0 | 1;
  signatureType: number;
  signature: string;
}

export interface IPolySignParams {
  privateKey: string;
  funderAddress?: string;
  signatureType: number;
  chainId: number;
  negRisk: boolean;
  tokenId: string;
  side: 'BUY' | 'SELL';
  price: number;
  size: number;
}

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const PROTOCOL_NAME = 'Polymarket CTF Exchange';
const PROTOCOL_VERSION = '1';

const CONTRACTS: Record<number, { exchange: string; negRiskExchange: string }> = {
  137: {
    exchange: '0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E',
    negRiskExchange: '0xC5d563A36AE78145C45a50134d48A1215220f80a'
  },
  80002: {
    exchange: '0xdFE02Eb6733538f8Ea35D585af8DE5958AD99E40',
    negRiskExchange: '0xC5d563A36AE78145C45a50134d48A1215220f80a'
  }
};

const ORDER_TYPES = [
  { name: 'salt', type: 'uint256' },
  { name: 'maker', type: 'address' },
  { name: 'signer', type: 'address' },
  { name: 'taker', type: 'address' },
  { name: 'tokenId', type: 'uint256' },
  { name: 'makerAmount', type: 'uint256' },
  { name: 'takerAmount', type: 'uint256' },
  { name: 'expiration', type: 'uint256' },
  { name: 'nonce', type: 'uint256' },
  { name: 'feeRateBps', type: 'uint256' },
  { name: 'side', type: 'uint8' },
  { name: 'signatureType', type: 'uint8' }
];

async function loadEthers(): Promise<any> {
  const specifier = 'ethers';
  return import(/* @vite-ignore */ specifier);
}

function base64ToBuffer(input: string): ArrayBuffer {
  const normalized = input
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .replace(/[^A-Za-z0-9+/=]/g, '');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

function bufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export async function derivePolyAddress(privateKey: string): Promise<string> {
  const { Wallet } = await loadEthers();
  return new Wallet(privateKey).address as string;
}

function computePolyAmounts(side: 'BUY' | 'SELL', price: number, size: number): {
  makerAmount: string;
  takerAmount: string;
} {
  if (!Number.isFinite(price) || price <= 0 || price >= 1) {
    throw new Error(`Invalid Polymarket price: ${price}. Price must be between 0.01 and 0.99.`);
  }
  if (!Number.isFinite(size) || size <= 0) {
    throw new Error(`Invalid Polymarket order size: ${size}.`);
  }
  // Tick size 0.01: price has 2 decimals, size has 2 decimals, amounts use 6 decimals.
  const priceCents = Math.max(1, Math.min(99, Math.round(price * 100)));
  const sizeUnits = Math.floor(size * 100);
  if (sizeUnits <= 0) {
    throw new Error('Polymarket order size must be at least 0.01 shares.');
  }
  const shares = BigInt(sizeUnits) * 10000n; // 2 decimals -> 6 decimals
  const usd = BigInt(priceCents) * BigInt(sizeUnits) * 100n; // cents * sizeUnits -> 6 decimals
  return side === 'BUY'
    ? { makerAmount: usd.toString(), takerAmount: shares.toString() }
    : { makerAmount: shares.toString(), takerAmount: usd.toString() };
}

export async function buildPolySignedOrder(params: IPolySignParams): Promise<IPolySignedOrder> {
  const contracts = CONTRACTS[params.chainId];
  if (!contracts) {
    throw new Error(`Unsupported Polymarket chain ID: ${params.chainId}. Use 137 or 80002.`);
  }
  const tokenId = params.tokenId.trim();
  if (!/^\d+$/.test(tokenId)) {
    throw new Error(`Polymarket token ID must be numeric. Got symbol "${params.tokenId}".`);
  }
  if (![0, 1, 2].includes(params.signatureType)) {
    throw new Error(`Invalid POLYMARKET_SIGNATURE_TYPE: ${params.signatureType}. Use 0, 1, or 2.`);
  }

  const { Wallet } = await loadEthers();
  let wallet: any;
  try {
    wallet = new Wallet(params.privateKey);
  } catch {
    throw new Error('POLYMARKET_PRIVATE_KEY is not a valid hex private key.');
  }
  const signer: string = wallet.address;
  const maker = params.funderAddress && params.funderAddress.trim() ? params.funderAddress.trim() : signer;
  const { makerAmount, takerAmount } = computePolyAmounts(params.side, params.price, params.size);

  const salt = Math.round(Math.random() * Date.now()).toString();
  const sideValue: 0 | 1 = params.side === 'BUY' ? 0 : 1;
  const expiration = '0';
  const nonce = '0';
  const feeRateBps = '0';
  const verifyingContract = params.negRisk ? contracts.negRiskExchange : contracts.exchange;

  const signature: string = await wallet.signTypedData(
    { name: PROTOCOL_NAME, version: PROTOCOL_VERSION, chainId: params.chainId, verifyingContract },
    { Order: ORDER_TYPES },
    {
      salt,
      maker,
      signer,
      taker: ZERO_ADDRESS,
      tokenId,
      makerAmount,
      takerAmount,
      expiration,
      nonce,
      feeRateBps,
      side: sideValue,
      signatureType: params.signatureType
    }
  );

  return {
    salt,
    maker,
    signer,
    taker: ZERO_ADDRESS,
    tokenId,
    makerAmount,
    takerAmount,
    expiration,
    nonce,
    feeRateBps,
    side: sideValue,
    signatureType: params.signatureType,
    signature
  };
}

export async function buildPolyL2Headers(
  creds: IPolyApiCreds,
  address: string,
  method: string,
  requestPath: string,
  body?: string
): Promise<Record<string, string>> {
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const message = `${timestamp}${method.toUpperCase()}${requestPath}${body ?? ''}`;
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    base64ToBuffer(creds.secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuffer = await crypto.subtle.sign('HMAC', cryptoKey, new TextEncoder().encode(message));
  // URL-safe base64, keeping the "=" padding.
  const sig = bufferToBase64(sigBuffer).replace(/\+/g, '-').replace(/\//g, '_');

  return {
    POLY_ADDRESS: address,
    POLY_SIGNATURE: sig,
    POLY_TIMESTAMP: timestamp,
    POLY_API_KEY: creds.key,
    POLY_PASSPHRASE: creds.passphrase
  };
}
