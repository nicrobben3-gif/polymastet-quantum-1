/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { IOrder, IFill, OrderStatus, OrderType, ExecutionAlgorithm, PredictionOutcome } from '../types/execution';
import { SignalDirection } from '../types/signal';
import { IMarketData, VenueId } from '../types/market';
import { globalPortfolio } from '../portfolio/portfolioEngine';
import { globalRiskEngine } from '../risk/riskEngine';
import { globalVenueRegistry } from './adapters/venueRegistry';
import { IVenueExecutionResult } from './adapters/types';
import { globalLogger } from '../observability/logger';
import { globalDbPool } from '../db/dbPool';
import { buildPreTradeRiskInputs } from './liveOrderSafety';

export interface ISplitOrderRoute {
  venue: VenueId;
  size: number;
  percentage: number;
  expectedPrice: number;
  expectedSlippageBps: number;
  estimatedFeeUsd: number;
}

export class ExecutionEngine {
  private orders: Map<string, IOrder> = new Map();
  private fills: IFill[] = [];
  private onOrderUpdateCallbacks: ((order: IOrder) => void)[] = [];
  private onFillCallbacks: ((fill: IFill) => void)[] = [];
  private liveTradingEnabled = false;

  // Concurrency & Idempotency guards
  private pendingSubmissions: Set<string> = new Set();
  private recentOrderHashes: Map<string, number> = new Map(); // Hash -> timestamp

  private isEnvLiveEnabled(): boolean {
    return typeof process !== 'undefined' && process.env?.LIVE_TRADING_ENABLED === 'true';
  }

  public setLiveTradingEnabled(enabled: boolean) {
    if (enabled && !this.isEnvLiveEnabled()) {
      globalLogger.warn('[LIVE_TRADING_DISABLED] Live mode was not enabled because LIVE_TRADING_ENABLED is not "true".');
      this.liveTradingEnabled = false;
      return;
    }
    this.liveTradingEnabled = enabled;
  }

  public isLiveMode(): boolean {
    return this.liveTradingEnabled && this.isEnvLiveEnabled();
  }

  public getOrders(): IOrder[] {
    return Array.from(this.orders.values());
  }

  public getFills(): IFill[] {
    return [...this.fills];
  }

  /**
   * Smart Order Router (SOR):
   * Calculates optimal order splitting across fragmented prediction venues.
   */
  public computeSmartRoute(
    symbol: string,
    totalNotionalUsd: number,
    direction: SignalDirection,
    availableMarkets: IMarketData[]
  ): ISplitOrderRoute[] {
    const candidates = availableMarkets.filter(m => 
      m.symbol === symbol || (symbol.includes('US_PRES') && m.symbol.includes('US_PRES'))
    );

    if (candidates.length <= 1) {
      const single = candidates[0] || availableMarkets[0];
      const price = direction === 'BUY' ? single.ask : single.bid;
      return [{
        venue: single.venue,
        size: Number((totalNotionalUsd / price).toFixed(2)),
        percentage: 100,
        expectedPrice: price,
        expectedSlippageBps: 12,
        estimatedFeeUsd: Number((totalNotionalUsd * 0.001).toFixed(2))
      }];
    }

    const totalLiq = candidates.reduce((sum, c) => sum + c.depthLiquidityUsd, 0) || 1;
    return candidates.map(c => {
      const share = c.depthLiquidityUsd / totalLiq;
      const notional = totalNotionalUsd * share;
      const price = direction === 'BUY' ? c.ask : c.bid;
      return {
        venue: c.venue,
        size: Number((notional / price).toFixed(2)),
        percentage: Number((share * 100).toFixed(1)),
        expectedPrice: price,
        expectedSlippageBps: Number((share * 15).toFixed(1)),
        estimatedFeeUsd: Number((notional * 0.001).toFixed(2))
      };
    });
  }

  /**
   * Full Production Order Submission Pipeline:
   * 1. Idempotency & Duplicate Check
   * 2. Quadruple Safety Gate Matrix (Zero-balance, Kill switch, Circuit breaker)
   * 3. Pre-Trade Hard Risk Engine Gate
   * 4. Mode Determination (PAPER vs LIVE)
   * 5. In LIVE mode: Route to authentic venue adapter (Polymarket, Kalshi, Solana)
   *    -> Fail-safe rejection if credentials missing or exchange rejects.
   * 6. In PAPER mode: Execute verified simulated fill with realistic slippage & fee model.
   * 7. Persistence to WAL & DB Pool.
   */
  public async submitOrder(params: {
    symbol: string;
    venue: VenueId;
    direction: SignalDirection;
    orderType: OrderType;
    outcome?: PredictionOutcome;
    size: number;
    price?: number;
    stopPrice?: number;
    takeProfitPrice?: number;
    algorithm?: ExecutionAlgorithm;
    strategyId?: string;
    maxSlippageBps?: number;
    clientOrderId?: string;
  }): Promise<{ success: boolean; orderId?: string; message: string }> {
    if (params.outcome !== undefined && params.outcome !== 'YES' && params.outcome !== 'NO') {
      return {
        success: false,
        message: `[INVALID_ORDER] Outcome must be YES or NO.`
      };
    }
    const marketPrice = params.price || 1.0;
    const notionalUsd = params.size * marketPrice;
    const clientOrderId = params.clientOrderId || `CLI_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    const outcome: PredictionOutcome | undefined = params.outcome || (params.venue === 'polymarket' ? 'YES' : undefined);

    // Live order gate: any live intent requires LIVE_TRADING_ENABLED=true.
    const envLiveEnabled = this.isEnvLiveEnabled();
    const requestedLive = this.liveTradingEnabled
      || globalPortfolio.getTradingMode() === 'LIVE'
      || (typeof process !== 'undefined' && process.env?.TRADING_MODE === 'LIVE');
    if (requestedLive && !envLiveEnabled) {
      globalLogger.warn(`[LIVE_TRADING_DISABLED] Blocked order for ${params.symbol}: LIVE_TRADING_ENABLED is not "true".`);
      return {
        success: false,
        message: `[LIVE_TRADING_DISABLED] Live orders are blocked because LIVE_TRADING_ENABLED is not set to "true" in the server environment. Set LIVE_TRADING_ENABLED=true and restart the server, or keep TRADING_MODE=PAPER.`
      };
    }
    const isLive = requestedLive;

    // -------------------------------------------------------------------------
    // 1. IDEMPOTENCY & DUPLICATE SUBMISSION GUARD
    // -------------------------------------------------------------------------
    const orderHash = `${params.symbol}_${params.venue}_${params.direction}_${outcome || 'YES'}_${params.size}_${marketPrice.toFixed(2)}`;
    const lastSeen = this.recentOrderHashes.get(orderHash);
    const now = Date.now();

    if (lastSeen && (now - lastSeen) < 1500) {
      globalLogger.warn(`[IDEMPOTENCY_REJECTED] Duplicate order detected within 1500ms window: ${orderHash}`);
      return {
        success: false,
        message: `[IDEMPOTENCY_GUARD_REJECTED] Duplicate order detected: Identical order was already submitted within the last 1.5s.`
      };
    }

    if (this.pendingSubmissions.has(clientOrderId)) {
      return {
        success: false,
        message: `[CONCURRENCY_LOCKED] Order with Client ID ${clientOrderId} is already being processed.`
      };
    }

    this.pendingSubmissions.add(clientOrderId);
    this.recentOrderHashes.set(orderHash, now);

    try {
      // -----------------------------------------------------------------------
      // 2. QUADRUPLE SAFETY CHECK MATRIX
      // -----------------------------------------------------------------------
      if (isLive && (!Number.isFinite(params.size) || params.size <= 0)) {
        return {
          success: false,
          message: `[LIVE_ORDER_SAFETY_REJECTED] Order size must be a positive number.`
        };
      }
      if (isLive && (params.price === undefined || !Number.isFinite(params.price) || params.price <= 0)) {
        return {
          success: false,
          message: `[LIVE_ORDER_SAFETY_REJECTED] A positive order price is required before a live order can be signed.`
        };
      }

      const portfolioState = isLive ? globalPortfolio.getLiveState() : globalPortfolio.getState();

      if (isLive) {
        if (portfolioState.cashUsd <= 0 || portfolioState.availableMarginUsd <= 0) {
          return {
            success: false,
            message: `[QUADRUPLE_SAFETY_GATE_1_REJECTED] Zero live capital detected ($0.00). Live trading strictly prohibits order placement without real deposited funds. Please deposit trading capital first.`
          };
        }
        if (notionalUsd > portfolioState.availableMarginUsd) {
          return {
            success: false,
            message: `[QUADRUPLE_SAFETY_GATE_1_REJECTED] Margin Insufficiency: Required $${notionalUsd.toFixed(2)}, available live cash is only $${portfolioState.availableMarginUsd.toFixed(2)}.`
          };
        }
      } else {
        if (notionalUsd > portfolioState.availableMarginUsd) {
          return {
            success: false,
            message: `[QUADRUPLE_SAFETY_GATE_1_REJECTED] Insufficient paper margin: Required $${notionalUsd.toFixed(2)}, available $${portfolioState.availableMarginUsd.toFixed(2)}.`
          };
        }
      }

      // Safety Gate 2: Emergency Kill Switch
      const riskCfg = globalRiskEngine.getConfig();
      if (riskCfg.killSwitchActive) {
        return {
          success: false,
          message: `[QUADRUPLE_SAFETY_GATE_2_REJECTED] Emergency Kill Switch engaged. Execution system halted.`
        };
      }
      if (riskCfg.circuitBreakerTriggered) {
        return {
          success: false,
          message: `[QUADRUPLE_SAFETY_GATE_2_REJECTED] Daily loss circuit breaker active. Trading paused.`
        };
      }

      // Safety Gate 3: Hard Pre-Trade Risk Engine
      const { signal: pseudoSignal, market: pseudoMarket } = buildPreTradeRiskInputs({
        symbol: params.symbol,
        venue: params.venue,
        direction: params.direction,
        price: marketPrice,
        stopPrice: params.stopPrice,
        takeProfitPrice: params.takeProfitPrice,
        strategyId: params.strategyId
      });

      const riskCheck = globalRiskEngine.evaluateTrade(
        pseudoSignal,
        pseudoMarket,
        portfolioState,
        notionalUsd
      );

      if (!riskCheck.approved) {
        return {
          success: false,
          message: `[QUADRUPLE_SAFETY_GATE_3_REJECTED] Pre-Trade Risk Engine: ${riskCheck.violations.join(', ')}`
        };
      }

      // Apply the risk engine's size cap to live orders before signing.
      let effectiveSize = params.size;
      let effectiveNotionalUsd = notionalUsd;
      if (isLive && riskCheck.adjustedSizeUsd !== undefined && riskCheck.adjustedSizeUsd < effectiveNotionalUsd) {
        effectiveNotionalUsd = Number(riskCheck.adjustedSizeUsd.toFixed(2));
        effectiveSize = Number((effectiveNotionalUsd / marketPrice).toFixed(8));
        if (!Number.isFinite(effectiveSize) || effectiveSize <= 0) {
          return {
            success: false,
            message: `[QUADRUPLE_SAFETY_GATE_3_REJECTED] Pre-Trade Risk Engine: adjusted order size is too small.`
          };
        }
        globalLogger.warn(`[LIVE_ORDER_RESIZED] Order resized from $${notionalUsd.toFixed(2)} to $${effectiveNotionalUsd.toFixed(2)} by risk limits.`);
      }

      // Safety Gate 4: Slippage Threshold
      const maxSlippage = params.maxSlippageBps || 30;
      if (maxSlippage > 50) {
        return {
          success: false,
          message: `[QUADRUPLE_SAFETY_GATE_4_REJECTED] Max slippage (${maxSlippage} bps) exceeds protocol safety limit of 50 bps.`
        };
      }

      // Construct Order Object
      const orderId = `ORD_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
      const newOrder: IOrder = {
        id: orderId,
        clientOrderId,
        symbol: params.symbol,
        venue: params.venue,
        direction: params.direction,
        orderType: params.orderType,
        outcome,
        price: params.price,
        size: effectiveSize,
        notionalUsd: effectiveNotionalUsd,
        filledSize: 0,
        avgFillPrice: 0,
        status: 'SUBMITTED',
        algorithm: params.algorithm || 'DIRECT',
        reduceOnly: false,
        postOnly: params.orderType === 'POST_ONLY',
        stopPrice: params.stopPrice,
        takeProfitPrice: params.takeProfitPrice,
        maxSlippageBps: maxSlippage,
        timestamp: Date.now(),
        updatedAt: Date.now(),
        strategyId: params.strategyId || 'manual',
        feesPaidUsd: 0,
        slippageIncurredBps: 0,
        simulatedLatencyMs: 0
      };

      this.orders.set(orderId, newOrder);
      this.notifyOrder(newOrder);
      await globalDbPool.recordOrder(newOrder);

      // -----------------------------------------------------------------------
      // 3. EXECUTION ROUTING: LIVE vs PAPER
      // -----------------------------------------------------------------------
      if (isLive) {
        // LIVE TRADING: Route to real venue adapter
        const adapter = globalVenueRegistry.getAdapter(params.venue);
        if (!adapter) {
          newOrder.status = 'REJECTED';
          newOrder.updatedAt = Date.now();
          this.notifyOrder(newOrder);
          await globalDbPool.recordOrder(newOrder);
          return {
            success: false,
            orderId,
            message: `[VENUE_ROUTER_ERROR] No registered live adapter found for venue: ${params.venue}`
          };
        }

        const creds = adapter.getCredentialsStatus();
        if (!creds.configured) {
          newOrder.status = 'REJECTED';
          newOrder.updatedAt = Date.now();
          this.notifyOrder(newOrder);
          await globalDbPool.recordOrder(newOrder);
          const msg = `[LIVE_EXECUTION_BLOCKED] Missing authentic credentials for ${adapter.getName()} (${creds.missingVariables.join(', ')}). Add these variables to the server environment and restart. Live order rejected; missing credentials cannot be simulated.`;
          globalLogger.error(msg);
          return {
            success: false,
            orderId,
            message: msg
          };
        }

        // Dispatch to real exchange endpoint. If the adapter throws before a
        // response, the exchange state is unknown: keep the order pending.
        let venueRes: IVenueExecutionResult;
        try {
          venueRes = await adapter.submitOrder({
            symbol: params.symbol,
            venue: params.venue,
            direction: params.direction,
            orderType: params.orderType,
            outcome,
            size: effectiveSize,
            price: params.price,
            stopPrice: params.stopPrice,
            takeProfitPrice: params.takeProfitPrice,
            clientOrderId,
            maxSlippageBps: maxSlippage
          });
        } catch (err: any) {
          const msg = `[EXCHANGE_UNCONFIRMED] ${adapter.getName()} threw before a response: ${err?.message || String(err)}. Order left pending reconciliation.`;
          newOrder.status = 'PENDING';
          newOrder.updatedAt = Date.now();
          this.notifyOrder(newOrder);
          await globalDbPool.recordOrder(newOrder);
          globalLogger.error(msg);
          return { success: false, orderId, message: msg };
        }

        const rawStatus = venueRes.status;
        const rawFilled = Number(venueRes.filledSize);
        const rawPrice = Number(venueRes.avgFillPrice);
        const rawFee = Number(venueRes.feeUsd);
        const hasValidFill = Number.isFinite(rawFilled) && rawFilled > 0 && Number.isFinite(rawPrice) && rawPrice > 0;

        const applyVenueFill = async (finalStatus: OrderStatus): Promise<number> => {
          const filledSize = Math.min(rawFilled, effectiveSize);
          const feeUsd = Number.isFinite(rawFee) && rawFee >= 0 ? rawFee : 0;
          const fill: IFill = {
            id: `FILL_${venueRes.venueOrderId || Date.now()}`,
            orderId: newOrder.id,
            symbol: newOrder.symbol,
            venue: newOrder.venue,
            price: rawPrice,
            size: filledSize,
            feeUsd,
            liquidity: 'TAKER',
            timestamp: Date.now()
          };

          newOrder.filledSize = filledSize;
          newOrder.avgFillPrice = rawPrice;
          newOrder.status = finalStatus;
          newOrder.feesPaidUsd = feeUsd;
          newOrder.updatedAt = Date.now();

          this.fills.unshift(fill);
          if (this.fills.length > 200) this.fills.pop();
          await globalDbPool.recordFill(fill);
          globalPortfolio.onFill(fill, newOrder);
          this.notifyOrder(newOrder);
          this.notifyFill(fill);
          await globalDbPool.recordOrder(newOrder);
          return filledSize;
        };

        // Rejected or unconfirmed responses never touch the portfolio.
        // `success: false` with status SUBMITTED means the request timed out or
        // the connection dropped, so the order is left PENDING, not REJECTED.
        if (!venueRes.success) {
          const unconfirmed = rawStatus === 'SUBMITTED';
          newOrder.status = unconfirmed
            ? 'PENDING'
            : rawStatus === 'EXPIRED'
            ? 'EXPIRED'
            : rawStatus === 'CANCELLED'
            ? 'CANCELED'
            : 'REJECTED';
          newOrder.updatedAt = Date.now();
          this.notifyOrder(newOrder);
          await globalDbPool.recordOrder(newOrder);
          const prefix = unconfirmed ? 'EXCHANGE_UNCONFIRMED' : 'EXCHANGE_REJECTION';
          globalLogger.error(`[${prefix}] ${adapter.getName()} order ${clientOrderId}: ${venueRes.message}`);
          return { success: false, orderId, message: `[${prefix}] ${venueRes.message}` };
        }

        if (rawStatus === 'REJECTED') {
          newOrder.status = 'REJECTED';
          newOrder.updatedAt = Date.now();
          this.notifyOrder(newOrder);
          await globalDbPool.recordOrder(newOrder);
          globalLogger.error(`[EXCHANGE_REJECTION] ${adapter.getName()} order ${clientOrderId}: ${venueRes.message}`);
          return { success: false, orderId, message: `[EXCHANGE_REJECTION] ${venueRes.message}` };
        }

        if (rawStatus === 'CANCELLED' || rawStatus === 'EXPIRED') {
          const terminalStatus: OrderStatus = rawStatus === 'CANCELLED' ? 'CANCELED' : 'EXPIRED';
          if (hasValidFill) {
            const filledSize = await applyVenueFill(terminalStatus);
            return {
              success: false,
              orderId,
              message: `[EXCHANGE_ORDER_${rawStatus}] ${adapter.getName()} order ended ${terminalStatus} after a partial fill of ${filledSize}/${effectiveSize}. ${venueRes.message}`
            };
          }
          newOrder.status = terminalStatus;
          newOrder.updatedAt = Date.now();
          this.notifyOrder(newOrder);
          await globalDbPool.recordOrder(newOrder);
          return { success: false, orderId, message: `[EXCHANGE_ORDER_${rawStatus}] ${venueRes.message}` };
        }

        // Accepted order with no fill reported yet (resting order or pending confirmation).
        if (rawStatus === 'SUBMITTED') {
          newOrder.updatedAt = Date.now();
          this.notifyOrder(newOrder);
          await globalDbPool.recordOrder(newOrder);
          return {
            success: true,
            orderId,
            message: `Live order acknowledged on ${adapter.getName()} (awaiting fill): ${venueRes.message}`
          };
        }

        // A fill status without a valid size or price must not update the portfolio.
        if (!hasValidFill) {
          const msg = `[EXCHANGE_UNCONFIRMED] ${adapter.getName()} reported ${rawStatus} without a valid fill size or price. Order left pending reconciliation.`;
          newOrder.status = 'PENDING';
          newOrder.updatedAt = Date.now();
          this.notifyOrder(newOrder);
          await globalDbPool.recordOrder(newOrder);
          globalLogger.error(msg);
          return { success: false, orderId, message: msg };
        }

        const finalStatus: OrderStatus = Math.min(rawFilled, effectiveSize) >= effectiveSize - 1e-9 ? 'FILLED' : 'PARTIALLY_FILLED';
        const filledSize = await applyVenueFill(finalStatus);
        return {
          success: true,
          orderId,
          message: finalStatus === 'FILLED'
            ? `Live order filled on ${adapter.getName()}: ${filledSize} @ $${rawPrice} (${venueRes.message})`
            : `Live order partially filled on ${adapter.getName()}: ${filledSize}/${effectiveSize} @ $${rawPrice}. Portfolio updated for the filled size only. (${venueRes.message})`
        };
      } else {
        // PAPER MODE: Realistic Execution Fill Model
        const slippageBps = Math.min(maxSlippage, Math.floor(4 + (notionalUsd / 20000) * 12));
        const slippageMultiplier = params.direction === 'BUY' ? (1 + slippageBps / 10000) : (1 - slippageBps / 10000);
        const fillPrice = Number((marketPrice * slippageMultiplier).toFixed(3));
        const feeUsd = Number((params.size * fillPrice * 0.0005).toFixed(4));

        const fill: IFill = {
          id: `FILL_PAPER_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
          orderId: newOrder.id,
          symbol: newOrder.symbol,
          venue: newOrder.venue,
          price: fillPrice,
          size: newOrder.size,
          feeUsd,
          liquidity: 'TAKER',
          timestamp: Date.now()
        };

        newOrder.filledSize = newOrder.size;
        newOrder.avgFillPrice = fillPrice;
        newOrder.status = 'FILLED';
        newOrder.feesPaidUsd = feeUsd;
        newOrder.slippageIncurredBps = slippageBps;
        newOrder.updatedAt = Date.now();

        this.fills.unshift(fill);
        if (this.fills.length > 200) this.fills.pop();

        this.notifyOrder(newOrder);
        this.notifyFill(fill);

        await globalDbPool.recordOrder(newOrder);
        await globalDbPool.recordFill(fill);

        globalPortfolio.onFill(fill, newOrder);

        return {
          success: true,
          orderId,
          message: `Paper order executed in sandbox (${newOrder.size} units @ $${fillPrice.toFixed(3)}).`
        };
      }
    } finally {
      this.pendingSubmissions.delete(clientOrderId);
    }
  }

  public cancelOrder(orderId: string): boolean {
    const order = this.orders.get(orderId);
    if (!order || order.status === 'FILLED' || order.status === 'CANCELED' || order.status === 'REJECTED') return false;
    order.status = 'CANCELED';
    order.updatedAt = Date.now();
    this.notifyOrder(order);
    globalDbPool.recordOrder(order);
    return true;
  }

  public cancelAll(): number {
    let count = 0;
    for (const [_, order] of this.orders.entries()) {
      if (order.status === 'SUBMITTED' || order.status === 'PENDING') {
        order.status = 'CANCELED';
        order.updatedAt = Date.now();
        this.notifyOrder(order);
        globalDbPool.recordOrder(order);
        count++;
      }
    }
    return count;
  }

  private notifyOrder(order: IOrder) {
    for (const cb of this.onOrderUpdateCallbacks) cb(order);
  }

  private notifyFill(fill: IFill) {
    for (const cb of this.onFillCallbacks) cb(fill);
  }

  public onOrderUpdate(cb: (order: IOrder) => void) {
    this.onOrderUpdateCallbacks.push(cb);
    return () => {
      this.onOrderUpdateCallbacks = this.onOrderUpdateCallbacks.filter(c => c !== cb);
    };
  }

  public onFill(cb: (fill: IFill) => void) {
    this.onFillCallbacks.push(cb);
    return () => {
      this.onFillCallbacks = this.onFillCallbacks.filter(c => c !== cb);
    };
  }
}

export const globalExecutionEngine = new ExecutionEngine();
