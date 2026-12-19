/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { VenueId } from '../../types/market';
import { IVenueAdapter, IVenueOrderParams, IVenueExecutionResult, IVenueCredentialsStatus } from './types';
import { globalLogger } from '../../observability/logger';
import { executeSolanaSwap } from './solanaSwap';
import { checkLiveOrderSafety } from '../liveOrderSafety';

export class SolanaAdapter implements IVenueAdapter {
  public readonly venue: VenueId = 'solana';
  private rpcUrl: string;
  private jupiterUrl: string;
  private jupiterApiKey: string | undefined;
  private privateKey: string | null = null;
  private isConfigured: boolean = false;
  private missingVariables: string[] = [];

  constructor() {
    this.rpcUrl = (typeof process !== 'undefined' && process.env?.SOLANA_RPC_URL) || 'https://api.mainnet-beta.solana.com';
    this.jupiterUrl = ((typeof process !== 'undefined' && process.env?.JUPITER_API_URL) || 'https://lite-api.jup.ag/swap/v1').replace(/\/+$/, '');
    this.jupiterApiKey = (typeof process !== 'undefined' && process.env?.JUPITER_API_KEY) || undefined;
    this.checkCredentials();
  }

  private checkCredentials(): void {
    this.missingVariables = [];
    if (typeof process === 'undefined' || !process.env) {
      this.isConfigured = false;
      this.missingVariables = ['SOLANA_PRIVATE_KEY'];
      return;
    }

    this.privateKey = process.env.SOLANA_PRIVATE_KEY || null;
    if (!this.privateKey) this.missingVariables.push('SOLANA_PRIVATE_KEY');

    this.isConfigured = this.missingVariables.length === 0;
  }

  public getName(): string {
    return 'Solana DEX Swap (Jupiter Router + Solana RPC)';
  }

  public getCredentialsStatus(): IVenueCredentialsStatus {
    this.checkCredentials();
    return {
      venue: this.venue,
      configured: this.isConfigured,
      missingVariables: [...this.missingVariables],
      endpoint: this.rpcUrl,
      isTestnet: this.rpcUrl.includes('devnet') || this.rpcUrl.includes('testnet')
    };
  }

  public async ping(): Promise<{ alive: boolean; latencyMs: number }> {
    const start = Date.now();
    try {
      const res = await fetch(this.rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getHealth' }),
        signal: AbortSignal.timeout(4000)
      });
      const data = await res.json().catch(() => ({}));
      return { alive: data.result === 'ok' || res.ok, latencyMs: Date.now() - start };
    } catch {
      return { alive: false, latencyMs: Date.now() - start };
    }
  }

  public async submitOrder(order: IVenueOrderParams): Promise<IVenueExecutionResult> {
    const start = Date.now();
    this.checkCredentials();

    if (!this.isConfigured) {
      const missingStr = this.missingVariables.join(', ');
      globalLogger.warn(`[SOLANA_LIVE_REJECTED] Order rejected: Missing authentic credentials (${missingStr})`);
      return {
        success: false,
        status: 'REJECTED',
        filledSize: 0,
        avgFillPrice: 0,
        feeUsd: 0,
        message: `[SOLANA_AUTH_MISSING] Live order blocked: Missing required venue credentials (${missingStr}). Live execution requires a provisioned Solana Keypair.`,
        latencyMs: Date.now() - start
      };
    }

    const safety = checkLiveOrderSafety(order);
    if (!safety.allowed) {
      globalLogger.warn(`[SOLANA_LIVE_REJECTED] ${safety.message}`);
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

    const rawSymbol = order.symbol.replace(/^SOLANA:/i, '').trim();
    if (!rawSymbol) {
      return {
        success: false,
        status: 'REJECTED',
        filledSize: 0,
        avgFillPrice: 0,
        feeUsd: 0,
        message: `[SOLANA_MARKET_MISSING] Market mapping missing: no Solana symbol in "${order.symbol}". Use SOLANA:<base>/<quote>, for example SOLANA:SOL/USDC.`,
        latencyMs: Date.now() - start
      };
    }

    try {
      const result = await executeSolanaSwap({
        symbol: order.symbol,
        direction: order.direction as 'BUY' | 'SELL',
        size: order.size,
        price: order.price,
        privateKey: this.privateKey!,
        rpcUrl: this.rpcUrl,
        jupiterUrl: this.jupiterUrl,
        jupiterApiKey: this.jupiterApiKey,
        maxSlippageBps: order.maxSlippageBps
      });

      const latencyMs = Date.now() - start;
      if (!result.confirmed) {
        const msg = `[SOLANA_UNCONFIRMED] Swap transaction was sent but not confirmed yet (tx: ${result.signature}). Order left pending reconciliation; portfolio is not updated.`;
        globalLogger.warn(msg);
        return {
          success: false,
          venueOrderId: result.signature,
          status: 'SUBMITTED',
          filledSize: 0,
          avgFillPrice: 0,
          feeUsd: 0,
          message: msg,
          rawResponse: result,
          latencyMs
        };
      }
      globalLogger.info(`[SOLANA_SWAP_FILLED] ${order.symbol} ${order.direction} tx=${result.signature}`);

      return {
        success: true,
        venueOrderId: result.signature,
        status: 'FILLED',
        filledSize: Number(result.filledSize.toFixed(6)),
        avgFillPrice: result.avgFillPrice,
        feeUsd: result.feeUsd,
        message: `Solana swap confirmed on-chain (tx: ${result.signature})`,
        rawResponse: result,
        latencyMs
      };
    } catch (err: any) {
      const latencyMs = Date.now() - start;
      const msg = `Solana swap failed: ${err?.message || String(err)}`;
      globalLogger.error(`[SOLANA_SWAP_ERROR] ${msg}`);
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

  public async cancelOrder(_venueOrderId: string, _symbol: string): Promise<{ success: boolean; message: string }> {
    return { success: false, message: 'On-chain Solana AMM transactions are atomic and cannot be canceled post-submission' };
  }

  public async getOrderStatus(venueOrderId: string, _symbol: string): Promise<IVenueExecutionResult | null> {
    this.checkCredentials();
    if (!this.isConfigured) return null;

    const start = Date.now();
    try {
      const res = await fetch(this.rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getSignatureStatuses', params: [[venueOrderId]] }),
        signal: AbortSignal.timeout(5000)
      });
      if (!res.ok) return null;
      const json: any = await res.json().catch(() => ({}));
      const status = json?.result?.value?.[0];
      if (!status) return null;
      const latencyMs = Date.now() - start;
      if (status.err) {
        return {
          success: false,
          venueOrderId,
          status: 'REJECTED',
          filledSize: 0,
          avgFillPrice: 0,
          feeUsd: 0,
          message: `Solana transaction failed: ${JSON.stringify(status.err)}`,
          latencyMs
        };
      }
      const confirmed = status.confirmationStatus === 'confirmed' || status.confirmationStatus === 'finalized';
      return {
        success: true,
        venueOrderId,
        status: confirmed ? 'FILLED' : 'SUBMITTED',
        filledSize: 0,
        avgFillPrice: 0,
        feeUsd: 0,
        message: `Solana transaction status: ${status.confirmationStatus || 'processed'}`,
        latencyMs
      };
    } catch {
      return null;
    }
  }
}
