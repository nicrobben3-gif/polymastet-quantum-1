/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { VenueId } from '../../types/market';
import {
  IVenueAdapter,
  IVenueOrderParams,
  IVenueExecutionResult,
  IVenueCredentialsStatus,
  IVenuePositionSnapshot,
  IVenueReconciliationSnapshot
} from './types';
import { globalLogger } from '../../observability/logger';
import {
  IPolyApiCreds,
  buildPolyL2Headers,
  buildPolySignedOrder,
  derivePolyAddress
} from './polymarketSigner';
import { findPolymarketTokenMatch, resolvePolymarketTokenId } from '../../data/polymarketTokenMap';
import { checkLiveOrderSafety } from '../liveOrderSafety';

export class PolymarketClobAdapter implements IVenueAdapter {
  public readonly venue: VenueId = 'polymarket';
  private apiUrl: string;
  private dataApiUrl: string;
  private apiKey: string | null = null;
  private apiSecret: string | null = null;
  private passphrase: string | null = null;
  private privateKey: string | null = null;
  private funderAddress: string | undefined;
  private signatureType: number = 0;
  private chainId: number = 137;
  private negRisk: boolean = false;
  private isConfigured: boolean = false;
  private missingVariables: string[] = [];

  constructor() {
    this.apiUrl = ((typeof process !== 'undefined' && process.env?.POLYMARKET_CLOB_API_URL) || 'https://clob.polymarket.com').replace(/\/+$/, '');
    this.dataApiUrl = ((typeof process !== 'undefined' && process.env?.POLYMARKET_DATA_API_URL) || 'https://data-api.polymarket.com').replace(/\/+$/, '');
    this.checkCredentials();
  }

  private checkCredentials(): void {
    this.missingVariables = [];
    if (typeof process === 'undefined' || !process.env) {
      this.isConfigured = false;
      this.missingVariables = [
        'POLYMARKET_API_KEY',
        'POLYMARKET_API_SECRET',
        'POLYMARKET_PASSPHRASE',
        'POLYMARKET_PRIVATE_KEY'
      ];
      return;
    }

    this.apiKey = process.env.POLYMARKET_API_KEY || null;
    this.apiSecret = process.env.POLYMARKET_API_SECRET || null;
    this.passphrase = process.env.POLYMARKET_PASSPHRASE || null;
    this.privateKey = process.env.POLYMARKET_PRIVATE_KEY || null;
    this.funderAddress = process.env.POLYMARKET_FUNDER_ADDRESS || undefined;
    this.signatureType = Number(process.env.POLYMARKET_SIGNATURE_TYPE || 0);
    this.chainId = Number(process.env.POLYMARKET_CHAIN_ID || 137);
    this.negRisk = process.env.POLYMARKET_NEG_RISK === 'true';

    if (!this.apiKey) this.missingVariables.push('POLYMARKET_API_KEY');
    if (!this.apiSecret) this.missingVariables.push('POLYMARKET_API_SECRET');
    if (!this.passphrase) this.missingVariables.push('POLYMARKET_PASSPHRASE');
    if (!this.privateKey) this.missingVariables.push('POLYMARKET_PRIVATE_KEY');

    this.isConfigured = this.missingVariables.length === 0;
  }

  private get apiCreds(): IPolyApiCreds {
    return { key: this.apiKey!, secret: this.apiSecret!, passphrase: this.passphrase! };
  }

  private async l2Headers(method: string, path: string, body?: string): Promise<Record<string, string>> {
    const address = await derivePolyAddress(this.privateKey!);
    return buildPolyL2Headers(this.apiCreds, address, method, path, body);
  }

  public getName(): string {
    return 'Polymarket Central Limit Order Book (CLOB)';
  }

  public getCredentialsStatus(): IVenueCredentialsStatus {
    this.checkCredentials();
    return {
      venue: this.venue,
      configured: this.isConfigured,
      missingVariables: [...this.missingVariables],
      endpoint: this.apiUrl,
      isTestnet: this.apiUrl.includes('mumbai') || this.apiUrl.includes('test') || this.chainId === 80002
    };
  }

  public async ping(): Promise<{ alive: boolean; latencyMs: number }> {
    const start = Date.now();
    try {
      const res = await fetch(`${this.apiUrl}/time`, {
        method: 'GET',
        headers: { 'Accept': 'application/json' },
        signal: AbortSignal.timeout(4000)
      });
      const latencyMs = Date.now() - start;
      return { alive: res.ok, latencyMs };
    } catch {
      return { alive: false, latencyMs: Date.now() - start };
    }
  }

  public async submitOrder(order: IVenueOrderParams): Promise<IVenueExecutionResult> {
    const start = Date.now();
    this.checkCredentials();

    // FAIL-SAFE: Missing credentials must NEVER be replaced with fake values
    if (!this.isConfigured) {
      const missingStr = this.missingVariables.join(', ');
      globalLogger.warn(`[POLYMARKET_LIVE_REJECTED] Order rejected: Missing authentic credentials (${missingStr})`);
      return {
        success: false,
        status: 'REJECTED',
        filledSize: 0,
        avgFillPrice: 0,
        feeUsd: 0,
        message: `[POLYMARKET_AUTH_MISSING] Live order blocked: Missing required venue credentials (${missingStr}). Live execution requires authentic API keys.`,
        latencyMs: Date.now() - start
      };
    }

    const safety = checkLiveOrderSafety(order);
    if (!safety.allowed) {
      globalLogger.warn(`[POLYMARKET_LIVE_REJECTED] ${safety.message}`);
      return {
        success: false,
        status: 'REJECTED',
        filledSize: 0,
        avgFillPrice: 0,
        feeUsd: 0,
        message: safety.message,
        latencyMs: Date.now() - start
      };
    }

    try {
      const outcome = order.outcome === 'NO' ? 'NO' : 'YES';
      const tokenId = await resolvePolymarketTokenId(order.symbol, outcome);
      if (!tokenId) {
        return {
          success: false,
          status: 'REJECTED',
          filledSize: 0,
          avgFillPrice: 0,
          feeUsd: 0,
          message: `[POLYMARKET_TOKEN_NOT_FOUND] Market mapping missing for ${order.symbol} (${outcome} outcome): no CLOB token ID found. Wait for the Polymarket live feed to load, use a live POLY:<slug> market, or use a numeric POLY:<tokenId> symbol.`,
          latencyMs: Date.now() - start
        };
      }

      const signed = await buildPolySignedOrder({
        privateKey: this.privateKey!,
        funderAddress: this.funderAddress,
        signatureType: this.signatureType,
        chainId: this.chainId,
        negRisk: this.negRisk,
        tokenId,
        side: order.direction as 'BUY' | 'SELL',
        price: order.price!,
        size: order.size
      });

      const orderType = order.orderType === 'POST_ONLY' ? 'GTC' : 'FOK';
      const payload = {
        deferExec: false,
        order: {
          salt: Number(signed.salt),
          maker: signed.maker,
          signer: signed.signer,
          taker: signed.taker,
          tokenId: signed.tokenId,
          makerAmount: signed.makerAmount,
          takerAmount: signed.takerAmount,
          side: signed.side,
          expiration: signed.expiration,
          nonce: signed.nonce,
          feeRateBps: signed.feeRateBps,
          signatureType: signed.signatureType,
          signature: signed.signature
        },
        owner: this.apiKey,
        orderType
      };
      const body = JSON.stringify(payload);
      const path = '/order';
      const headers = {
        'Content-Type': 'application/json',
        ...(await this.l2Headers('POST', path, body))
      };

      let res: Response;
      try {
        res = await fetch(`${this.apiUrl}${path}`, {
          method: 'POST',
          headers,
          body,
          signal: AbortSignal.timeout(8000)
        });
      } catch (err: any) {
        // The request may have reached the exchange before the error. Keep the
        // result unconfirmed so the engine does not mark it rejected.
        const isTimeout = err?.name === 'TimeoutError' || err?.message?.includes('timeout');
        const msg = `[POLYMARKET_UNCONFIRMED] ${isTimeout ? 'Order request timed out after 8000ms' : `Order request failed (${err?.message || String(err)})`}. Order state is unknown at the exchange; left pending reconciliation.`;
        globalLogger.error(msg);
        return {
          success: false,
          status: 'SUBMITTED',
          filledSize: 0,
          avgFillPrice: 0,
          feeUsd: 0,
          message: msg,
          latencyMs: Date.now() - start
        };
      }

      const latencyMs = Date.now() - start;
      const responseData = await res.json().catch(() => ({}));

      if (!res.ok || responseData.success === false || responseData.errorMsg) {
        let errMsg = responseData.errorMsg || responseData.error || responseData.message || `HTTP ${res.status} ${res.statusText}`;
        if (res.status === 429) {
          errMsg = 'Polymarket rate limit exceeded (HTTP 429). Bounded backoff active.';
        } else if (res.status === 400 && String(errMsg).includes('balance')) {
          errMsg = 'Polymarket rejected: Insufficient collateral balance in proxy wallet.';
        }
        globalLogger.error(`[POLYMARKET_CLOB_REJECTION] Order ${order.clientOrderId} failed: ${errMsg}`);
        return {
          success: false,
          status: 'REJECTED',
          filledSize: 0,
          avgFillPrice: 0,
          feeUsd: 0,
          message: `Polymarket CLOB rejected order: ${errMsg}`,
          rawResponse: responseData,
          latencyMs
        };
      }

      const venueOrderId = responseData.orderID || responseData.orderId || responseData.id || `POLY_${Date.now()}`;
      const rawStatus = String(responseData.status || '').toUpperCase();
      let status: IVenueExecutionResult['status'] = 'SUBMITTED';
      if (rawStatus === 'MATCHED' || rawStatus === 'FILLED') status = 'FILLED';
      else if (rawStatus === 'PARTIALLY_FILLED' || rawStatus === 'PARTIAL') status = 'PARTIALLY_FILLED';
      else if (rawStatus === 'UNMATCHED' || rawStatus === 'EXPIRED') status = 'EXPIRED';
      else if (rawStatus === 'CANCELED' || rawStatus === 'CANCELLED') status = 'CANCELLED';

      const taking = parseFloat(responseData.takingAmount);
      const reportedSize = Number.isFinite(taking) && taking > 0 ? taking : (status === 'FILLED' ? order.size : 0);
      const filledSize = Math.min(Math.max(0, reportedSize), order.size);
      const parsedPrice = parseFloat(responseData.price);
      const avgFillPrice = Number.isFinite(parsedPrice) && parsedPrice > 0 ? parsedPrice : order.price!;
      const feeUsd = Number((filledSize * avgFillPrice * 0.0005).toFixed(4));

      return {
        success: true,
        venueOrderId,
        status,
        filledSize,
        avgFillPrice: filledSize > 0 ? avgFillPrice : 0,
        feeUsd: filledSize > 0 ? feeUsd : 0,
        message: `Polymarket CLOB order ${status} (ID: ${venueOrderId})`,
        rawResponse: responseData,
        latencyMs
      };
    } catch (err: any) {
      const latencyMs = Date.now() - start;
      const msg = `Polymarket CLOB error: ${err?.message || String(err)}`;

      globalLogger.error(`[POLYMARKET_CLOB_ERROR] ${msg}`);
      return {
        success: false,
        status: 'REJECTED',
        filledSize: 0,
        avgFillPrice: 0,
        feeUsd: 0,
        message: msg,
        latencyMs
      };
    }
  }

  public async cancelOrder(venueOrderId: string, _symbol: string): Promise<{ success: boolean; message: string }> {
    this.checkCredentials();
    if (!this.isConfigured) {
      return { success: false, message: 'Missing credentials for Polymarket cancellation' };
    }

    try {
      const path = '/order';
      const body = JSON.stringify({ orderID: venueOrderId });
      const headers = {
        'Content-Type': 'application/json',
        ...(await this.l2Headers('DELETE', path, body))
      };
      const res = await fetch(`${this.apiUrl}${path}`, {
        method: 'DELETE',
        headers,
        body,
        signal: AbortSignal.timeout(5000)
      });
      return { success: res.ok, message: res.ok ? 'Order canceled on Polymarket' : `Cancel failed: ${res.statusText}` };
    } catch (err: any) {
      return { success: false, message: `Cancel exception: ${err.message}` };
    }
  }

  public async getReconciliationSnapshot(): Promise<IVenueReconciliationSnapshot | null> {
    this.checkCredentials();
    if (!this.isConfigured) return null;
    try {
      const address = this.funderAddress || await derivePolyAddress(this.privateKey!);
      const url = `${this.dataApiUrl}/v2/positions?user=${encodeURIComponent(address)}&limit=500`;
      const res = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(6000)
      });
      if (!res.ok) {
        globalLogger.warn(`[POLYMARKET_RECONCILE] Positions request failed: HTTP ${res.status}`);
        return null;
      }
      const raw: any = await res.json().catch(() => null);
      const rows: any[] = Array.isArray(raw) ? raw : Array.isArray(raw?.data) ? raw.data : [];
      const positions: IVenuePositionSnapshot[] = [];
      for (const row of rows) {
        const size = Number(row?.current_size ?? row?.size ?? 0);
        if (!Number.isFinite(size) || size <= 0) continue;
        const tokenId = String(row?.token_id ?? row?.asset ?? '').trim();
        const match = tokenId ? findPolymarketTokenMatch(tokenId) : null;
        const slug = typeof row?.slug === 'string' && row.slug
          ? row.slug
          : typeof row?.event_slug === 'string' && row.event_slug
          ? row.event_slug
          : '';
        const symbol = slug ? `POLY:${slug}` : match?.symbol || (tokenId ? `POLY:${tokenId}` : '');
        if (!symbol) continue;
        const outcomeRaw = String(row?.outcome ?? '').toLowerCase();
        const outcome = outcomeRaw === 'no' ? 'NO' : outcomeRaw === 'yes' ? 'YES' : (match?.outcome || 'YES');
        const rawEntry = Number(row?.avg_price ?? row?.avgPrice);
        const rawCurrent = Number(row?.current_price ?? row?.curPrice);
        positions.push({
          symbol,
          outcome,
          size,
          entryPrice: Number.isFinite(rawEntry) && rawEntry > 0 ? rawEntry : undefined,
          currentPrice: Number.isFinite(rawCurrent) && rawCurrent > 0 ? rawCurrent : undefined,
          direction: 'LONG'
        });
      }

      let cashUsd: number | undefined;
      try {
        const path = '/balance-allowance?asset_type=COLLATERAL';
        const headers = { Accept: 'application/json', ...(await this.l2Headers('GET', path)) };
        const balRes = await fetch(`${this.apiUrl}${path}`, { headers, signal: AbortSignal.timeout(5000) });
        if (balRes.ok) {
          const balData: any = await balRes.json().catch(() => ({}));
          const rawBalance = Number(balData?.balance);
          if (Number.isFinite(rawBalance) && rawBalance >= 0) {
            cashUsd = Number((rawBalance / 1_000_000).toFixed(6));
          }
        }
      } catch {}

      return { positions, cashUsd };
    } catch (err: any) {
      globalLogger.warn(`[POLYMARKET_RECONCILE] ${err?.message || String(err)}`);
      return null;
    }
  }

  public async getOrderStatus(venueOrderId: string, _symbol: string): Promise<IVenueExecutionResult | null> {
    this.checkCredentials();
    if (!this.isConfigured) return null;

    const start = Date.now();
    try {
      const path = `/data/order/${venueOrderId}`;
      const headers = { ...(await this.l2Headers('GET', path)) };
      const res = await fetch(`${this.apiUrl}${path}`, {
        headers,
        signal: AbortSignal.timeout(5000)
      });
      if (!res.ok) return null;
      const data = await res.json();
      const rawStatus = String(data.status || '').toUpperCase();
      return {
        success: true,
        venueOrderId,
        status:
          rawStatus === 'MATCHED' || rawStatus === 'FILLED'
            ? 'FILLED'
            : rawStatus === 'CANCELED' || rawStatus === 'CANCELLED'
            ? 'CANCELLED'
            : 'SUBMITTED',
        filledSize: parseFloat(data.size_matched || data.sizeMatched || '0'),
        avgFillPrice: parseFloat(data.price || '0'),
        feeUsd: 0,
        message: `Order status: ${data.status}`,
        latencyMs: Date.now() - start
      };
    } catch {
      return null;
    }
  }
}
