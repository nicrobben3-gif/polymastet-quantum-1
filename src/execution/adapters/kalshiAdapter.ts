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
import { kalshiAuthHeaders } from './kalshiSigner';
import { checkLiveOrderSafety } from '../liveOrderSafety';

export class KalshiAdapter implements IVenueAdapter {
  public readonly venue: VenueId = 'kalshi';
  private apiUrl: string;
  private apiKey: string | null = null;
  private apiSecret: string | null = null;
  private isConfigured: boolean = false;
  private missingVariables: string[] = [];

  constructor() {
    this.apiUrl = ((typeof process !== 'undefined' && process.env?.KALSHI_API_URL) || 'https://external-api.kalshi.com/trade-api/v2').replace(/\/+$/, '');
    this.checkCredentials();
  }

  private checkCredentials(): void {
    this.missingVariables = [];
    if (typeof process === 'undefined' || !process.env) {
      this.isConfigured = false;
      this.missingVariables = ['KALSHI_API_KEY', 'KALSHI_RSA_PRIVATE_KEY'];
      return;
    }

    this.apiKey = process.env.KALSHI_API_KEY || null;
    this.apiSecret = process.env.KALSHI_RSA_PRIVATE_KEY || process.env.KALSHI_API_SECRET || null;

    if (!this.apiKey) this.missingVariables.push('KALSHI_API_KEY');
    if (!this.apiSecret) this.missingVariables.push('KALSHI_RSA_PRIVATE_KEY');

    this.isConfigured = this.missingVariables.length === 0;
  }

  private async signedHeaders(method: string, url: string, withJsonBody: boolean = false): Promise<Record<string, string>> {
    const auth = await kalshiAuthHeaders(this.apiKey!, this.apiSecret!, method, url);
    return withJsonBody ? { 'Content-Type': 'application/json', ...auth } : auth;
  }

  private formatApiError(data: any, status: number, statusText?: string): string {
    const err = data?.error || {};
    const base = [err.code, err.message].filter(Boolean).join(': ') || data?.message || statusText || 'request failed';
    const details = err.details ? ` (${err.details})` : '';
    return `${base}${details} [HTTP ${status}]`;
  }

  public getName(): string {
    return 'Kalshi CFTC-Regulated Exchange';
  }

  public getCredentialsStatus(): IVenueCredentialsStatus {
    this.checkCredentials();
    return {
      venue: this.venue,
      configured: this.isConfigured,
      missingVariables: [...this.missingVariables],
      endpoint: this.apiUrl,
      isTestnet: this.apiUrl.includes('demo')
    };
  }

  public async ping(): Promise<{ alive: boolean; latencyMs: number }> {
    const start = Date.now();
    try {
      const res = await fetch(`${this.apiUrl}/exchange/status`, {
        method: 'GET',
        headers: { 'Accept': 'application/json' },
        signal: AbortSignal.timeout(4000)
      });
      return { alive: res.ok, latencyMs: Date.now() - start };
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
      globalLogger.warn(`[KALSHI_LIVE_REJECTED] Order rejected: Missing authentic credentials (${missingStr})`);
      return {
        success: false,
        status: 'REJECTED',
        filledSize: 0,
        avgFillPrice: 0,
        feeUsd: 0,
        message: `[KALSHI_AUTH_MISSING] Live order blocked: Missing required venue credentials (${missingStr}). Live execution requires authentic API keys.`,
        latencyMs: Date.now() - start
      };
    }

    const safety = checkLiveOrderSafety(order);
    if (!safety.allowed) {
      globalLogger.warn(`[KALSHI_LIVE_REJECTED] ${safety.message}`);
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

    const reject = (message: string): IVenueExecutionResult => ({
      success: false,
      status: 'REJECTED',
      filledSize: 0,
      avgFillPrice: 0,
      feeUsd: 0,
      message,
      latencyMs: Date.now() - start
    });

    const ticker = order.symbol.replace(/^KALSHI:/, '').trim();
    if (!ticker) {
      return reject(`[KALSHI_TICKER_MISSING] Market mapping missing for "${order.symbol}". Use KALSHI:<market-ticker>, for example KALSHI:KXBTCD-...`);
    }

    const clientOrderId = (order.clientOrderId || '').trim();
    if (clientOrderId && !/^[A-Za-z0-9_\-:+=/]{1,64}$/.test(clientOrderId)) {
      return reject('[KALSHI_INVALID_ORDER] clientOrderId must be 1-64 characters using letters, digits, and _ - : + = /.');
    }

    const countValue = Math.round(order.size * 100) / 100;
    if (!Number.isFinite(countValue) || countValue < 0.01) {
      return reject('[KALSHI_INVALID_ORDER] Order size must be at least 0.01 contracts.');
    }
    const priceCents = Math.round(order.price! * 100);
    if (priceCents < 1 || priceCents > 99) {
      return reject('[KALSHI_INVALID_ORDER] Order price must be between $0.01 and $0.99.');
    }

    // V2 order shape: fixed-point count and dollar strings, bid/ask YES side.
    const count = countValue.toFixed(2);
    const price = (priceCents / 100).toFixed(4);
    const side = order.direction === 'BUY' ? 'bid' : 'ask';
    let timeInForce: 'good_till_canceled' | 'immediate_or_cancel' | 'fill_or_kill' = 'immediate_or_cancel';
    if (order.orderType === 'LIMIT' || order.orderType === 'POST_ONLY') timeInForce = 'good_till_canceled';
    else if (order.orderType === 'FOK') timeInForce = 'fill_or_kill';

    const payload: Record<string, unknown> = {
      ticker,
      side,
      count,
      price,
      time_in_force: timeInForce,
      self_trade_prevention_type: 'taker_at_cross'
    };
    if (clientOrderId) payload.client_order_id = clientOrderId;
    if (order.orderType === 'POST_ONLY') payload.post_only = true;

    try {
      const url = `${this.apiUrl}/portfolio/events/orders`;
      const headers = await this.signedHeaders('POST', url, true);
      let res: Response;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(8000)
        });
      } catch (err: any) {
        // The request may have reached Kalshi before the error. Keep the
        // result unconfirmed so the engine does not mark it rejected.
        const isTimeout = err?.name === 'TimeoutError' || err?.message?.includes('timeout');
        const msg = `[KALSHI_UNCONFIRMED] ${isTimeout ? 'Order request timed out after 8000ms' : `Order request failed (${err?.message || String(err)})`}. Order state is unknown at Kalshi; left pending reconciliation.`;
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
      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        const errMsg = this.formatApiError(data, res.status, res.statusText);
        globalLogger.error(`[KALSHI_ORDER_REJECTION] Order ${clientOrderId || ticker} failed: ${errMsg}`);
        return {
          success: false,
          status: 'REJECTED',
          filledSize: 0,
          avgFillPrice: 0,
          feeUsd: 0,
          message: `Kalshi rejected order: ${errMsg}`,
          rawResponse: data,
          latencyMs
        };
      }

      // CreateOrderV2Response is returned at the top level (fallback to .order for compatibility).
      const orderData = data.order || data || {};
      const venueOrderId = typeof orderData.order_id === 'string' ? orderData.order_id.trim() : '';
      if (!venueOrderId || orderData.fill_count === undefined) {
        return {
          success: true,
          venueOrderId: venueOrderId || undefined,
          status: 'SUBMITTED',
          filledSize: 0,
          avgFillPrice: 0,
          feeUsd: 0,
          message: 'Kalshi V2 order accepted but the response was incomplete; awaiting reconciliation.',
          rawResponse: data,
          latencyMs
        };
      }

      const reportedFill = Number(orderData.fill_count);
      const filledSize = Math.min(Number.isFinite(reportedFill) && reportedFill > 0 ? reportedFill : 0, countValue);
      const reportedRemaining = Number(orderData.remaining_count);
      const remainingCount = Number.isFinite(reportedRemaining) && reportedRemaining >= 0
        ? reportedRemaining
        : Math.max(0, countValue - filledSize);

      let status: IVenueExecutionResult['status'];
      if (filledSize >= countValue) status = 'FILLED';
      else if (filledSize > 0) status = 'PARTIALLY_FILLED';
      else if (remainingCount > 0) status = 'SUBMITTED';
      else status = 'EXPIRED';

      const v2Avg = Number(orderData.average_fill_price);
      const avgFillPrice = Number.isFinite(v2Avg) && v2Avg > 0 ? v2Avg : priceCents / 100;

      const averageFeePaid = Number(orderData.average_fee_paid);
      const feeUsd = Number.isFinite(averageFeePaid) && averageFeePaid > 0 && filledSize > 0
        ? Number((averageFeePaid * filledSize).toFixed(4))
        : 0;

      return {
        success: true,
        venueOrderId,
        status,
        filledSize,
        avgFillPrice: filledSize > 0 ? avgFillPrice : 0,
        feeUsd,
        message: `Kalshi V2 order ${status}: filled ${filledSize.toFixed(2)}/${countValue.toFixed(2)}, remaining ${remainingCount.toFixed(2)}.`,
        rawResponse: data,
        latencyMs
      };
    } catch (err: any) {
      const latencyMs = Date.now() - start;
      const msg = `Kalshi order error: ${err?.message || String(err)}`;
      globalLogger.error(`[KALSHI_ORDER_ERROR] ${msg}`);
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

  public async cancelOrder(venueOrderId: string, symbol: string): Promise<{ success: boolean; message: string }> {
    this.checkCredentials();
    if (!this.isConfigured) {
      return { success: false, message: '[KALSHI_AUTH_MISSING] Missing credentials for Kalshi cancellation.' };
    }

    const orderId = venueOrderId.trim();
    if (!orderId) {
      return { success: false, message: '[KALSHI_INVALID_ORDER] Missing Kalshi order ID for cancellation.' };
    }

    try {
      const ticker = (symbol || '').replace(/^KALSHI:/, '').trim();
      const query = ticker ? `?market_ticker=${encodeURIComponent(ticker)}` : '';
      // Cancel Order (V2) auto-routes by market_ticker; signatures strip the query string.
      const url = `${this.apiUrl}/portfolio/events/orders/${encodeURIComponent(orderId)}${query}`;
      const headers = await this.signedHeaders('DELETE', url);
      const res = await fetch(url, {
        method: 'DELETE',
        headers,
        signal: AbortSignal.timeout(5000)
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const errMsg = this.formatApiError(data, res.status, res.statusText);
        globalLogger.error(`[KALSHI_CANCEL_REJECTION] Order ${orderId} failed: ${errMsg}`);
        return { success: false, message: `Kalshi cancel rejected: ${errMsg}` };
      }
      return { success: true, message: 'Order canceled on Kalshi (V2).' };
    } catch (err: any) {
      return { success: false, message: `Kalshi cancel error: ${err?.message || String(err)}` };
    }
  }

  public async getReconciliationSnapshot(): Promise<IVenueReconciliationSnapshot | null> {
    this.checkCredentials();
    if (!this.isConfigured) return null;
    try {
      const positionsUrl = `${this.apiUrl}/portfolio/positions?limit=500`;
      const posRes = await fetch(positionsUrl, {
        headers: await this.signedHeaders('GET', positionsUrl),
        signal: AbortSignal.timeout(6000)
      });
      if (!posRes.ok) {
        globalLogger.warn(`[KALSHI_RECONCILE] Positions request failed: HTTP ${posRes.status}`);
        return null;
      }
      const data: any = await posRes.json().catch(() => ({}));
      const rows: any[] = Array.isArray(data?.market_positions)
        ? data.market_positions
        : Array.isArray(data?.positions)
        ? data.positions
        : [];
      const positions: IVenuePositionSnapshot[] = [];
      for (const row of rows) {
        const netPosition = Number(row?.position ?? row?.net_position ?? 0);
        if (!Number.isFinite(netPosition) || netPosition === 0) continue;
        const ticker = String(row?.ticker ?? row?.market_ticker ?? '').trim();
        if (!ticker) continue;
        const explicitAvg = Number(row?.average_price ?? row?.avg_price ?? 0);
        const totalTraded = Number(row?.total_traded ?? 0);
        const totalTradedDollars = Number(row?.total_traded_dollars ?? 0);
        const impliedAvg = totalTraded > 0 && totalTradedDollars > 0 ? totalTradedDollars / totalTraded : 0;
        const entryPrice = Number.isFinite(explicitAvg) && explicitAvg > 0
          ? (explicitAvg > 1 ? explicitAvg / 100 : explicitAvg)
          : Number.isFinite(impliedAvg) && impliedAvg > 0
          ? impliedAvg
          : undefined;
        positions.push({
          symbol: `KALSHI:${ticker}`,
          size: Math.abs(netPosition),
          direction: netPosition > 0 ? 'LONG' : 'SHORT',
          entryPrice
        });
      }

      let cashUsd: number | undefined;
      try {
        const balanceUrl = `${this.apiUrl}/portfolio/balance`;
        const balRes = await fetch(balanceUrl, {
          headers: await this.signedHeaders('GET', balanceUrl),
          signal: AbortSignal.timeout(5000)
        });
        if (balRes.ok) {
          const balData: any = await balRes.json().catch(() => ({}));
          const rawBalance = Number(balData?.balance);
          if (Number.isFinite(rawBalance) && rawBalance >= 0) {
            cashUsd = Number((rawBalance / 100).toFixed(2));
          }
        }
      } catch {}

      return { positions, cashUsd };
    } catch (err: any) {
      globalLogger.warn(`[KALSHI_RECONCILE] ${err?.message || String(err)}`);
      return null;
    }
  }

  public async getOrderStatus(venueOrderId: string, _symbol: string): Promise<IVenueExecutionResult | null> {
    this.checkCredentials();
    if (!this.isConfigured) return null;

    const start = Date.now();
    try {
      // Single-order reads remain on GET /portfolio/orders/{order_id} in the V2 API.
      const url = `${this.apiUrl}/portfolio/orders/${encodeURIComponent(venueOrderId)}`;
      const headers = await this.signedHeaders('GET', url);
      const res = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(5000)
      });
      if (!res.ok) return null;
      const data = await res.json();
      const o = data.order || {};
      const orderStatus = String(o.status || '').toLowerCase();
      const status: IVenueExecutionResult['status'] =
        orderStatus === 'executed' || orderStatus === 'filled'
          ? 'FILLED'
          : orderStatus === 'canceled' || orderStatus === 'cancelled'
          ? 'CANCELLED'
          : orderStatus === 'expired'
          ? 'EXPIRED'
          : 'SUBMITTED';
      const filledSize = Number(o.fill_count ?? o.fill_count_fp ?? 0) || 0;
      const v2Avg = Number(o.average_fill_price);
      const legacyAvg = Number(o.avg_fill_price);
      const avgFillPrice = Number.isFinite(v2Avg) && v2Avg > 0
        ? v2Avg
        : Number.isFinite(legacyAvg) && legacyAvg > 0
        ? (legacyAvg > 1 ? legacyAvg / 100 : legacyAvg)
        : 0;
      return {
        success: true,
        venueOrderId,
        status,
        filledSize,
        avgFillPrice,
        feeUsd: 0,
        message: `Status: ${o.status || 'unknown'}`,
        latencyMs: Date.now() - start
      };
    } catch {
      return null;
    }
  }
}
