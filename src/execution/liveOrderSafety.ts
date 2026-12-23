/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { globalPortfolio } from '../portfolio/portfolioEngine';
import { globalRiskEngine } from '../risk/riskEngine';
import { IMarketData, VenueId } from '../types/market';
import { ITradingSignal, SignalDirection } from '../types/signal';
import { IVenueOrderParams } from './adapters/types';

export interface IPreTradeRiskInputs {
  signal: ITradingSignal;
  market: IMarketData;
}

export function buildPreTradeRiskInputs(params: {
  symbol: string;
  venue: VenueId;
  direction: SignalDirection;
  price: number;
  stopPrice?: number;
  takeProfitPrice?: number;
  strategyId?: string;
}): IPreTradeRiskInputs {
  const marketPrice = params.price;
  const signal: ITradingSignal = {
    id: `SIG_CHECK_${Date.now()}`,
    symbol: params.symbol,
    venue: params.venue,
    timestamp: Date.now(),
    direction: params.direction,
    confidence: 0.85,
    strategy: params.strategyId || 'manual_trade',
    entryPrice: marketPrice,
    stopLoss: params.stopPrice || (params.direction === 'BUY' ? marketPrice * 0.96 : marketPrice * 1.04),
    takeProfit: params.takeProfitPrice || (params.direction === 'BUY' ? marketPrice * 1.08 : marketPrice * 0.92),
    expectedValue: 10.0,
    riskRewardRatio: 2.0,
    liquidityUsd: 50000,
    volatility: 0.015,
    marketRegime: 'TRENDING_BULL',
    signalExpiration: Date.now() + 60000,
    historicalScore: 0.85,
    regimeFit: 0.90,
    executionQualityFactor: 0.90,
    weightedScore: 0.88,
    rationale: 'Pre-flight order risk validation'
  };

  const market: IMarketData = {
    id: params.symbol,
    symbol: params.symbol,
    venue: params.venue,
    assetType: 'prediction',
    baseAsset: params.symbol,
    quoteAsset: 'USDC',
    bid: marketPrice * 0.998,
    ask: marketPrice * 1.002,
    lastPrice: marketPrice,
    midPrice: marketPrice,
    volume24h: 100000,
    spreadBps: 20,
    depthLiquidityUsd: 85000,
    timestamp: Date.now()
  };

  return { signal, market };
}

export interface ILiveOrderSafetyResult {
  allowed: boolean;
  message: string;
}

/**
 * Last hard safety gate before any live order is signed.
 * Checks the order shape, kill switch, order size limit, live cash balance,
 * and the hard risk engine limits against the live portfolio container.
 */
export function checkLiveOrderSafety(order: IVenueOrderParams): ILiveOrderSafetyResult {
  const reject = (message: string): ILiveOrderSafetyResult => ({
    allowed: false,
    message: `[LIVE_ORDER_SAFETY_REJECTED] ${message}`
  });

  if (typeof process === 'undefined' || process.env?.LIVE_TRADING_ENABLED !== 'true') {
    return {
      allowed: false,
      message: '[LIVE_TRADING_DISABLED] Live orders are blocked because LIVE_TRADING_ENABLED is not set to "true" in the server environment.'
    };
  }

  if (order.direction !== 'BUY' && order.direction !== 'SELL') {
    return reject(`Unsupported direction: ${order.direction}.`);
  }
  if (!Number.isFinite(order.size) || order.size <= 0) {
    return reject('Order size must be a positive number.');
  }
  const price = order.price;
  if (price === undefined || !Number.isFinite(price) || price <= 0) {
    return reject('A positive order price is required before a live order can be signed.');
  }

  // Emergency exits must not be blocked by entry limits or the kill switch.
  if (order.reduceOnly) {
    return { allowed: true, message: 'LIVE_ORDER_SAFETY_REDUCE_ONLY: Emergency reduce-only order allowed.' };
  }

  const notionalUsd = Number((order.size * price).toFixed(8));
  if (!Number.isFinite(notionalUsd) || notionalUsd <= 0) {
    return reject('Order notional is invalid.');
  }

  const riskCfg = globalRiskEngine.getConfig();
  if (notionalUsd > riskCfg.maxPositionSizeUsd) {
    return reject(`Order size $${notionalUsd.toFixed(2)} exceeds the max order size limit of $${riskCfg.maxPositionSizeUsd.toFixed(2)}.`);
  }

  const liveState = globalPortfolio.getLiveState();
  if (liveState.cashUsd <= 0 || liveState.availableMarginUsd <= 0) {
    return reject('Zero live balance. Deposit live capital before placing a real order.');
  }
  if (notionalUsd > liveState.availableMarginUsd) {
    return reject(`Insufficient live balance: required $${notionalUsd.toFixed(2)}, available $${liveState.availableMarginUsd.toFixed(2)}.`);
  }

  const { signal, market } = buildPreTradeRiskInputs({
    symbol: order.symbol,
    venue: order.venue,
    direction: order.direction,
    price,
    stopPrice: order.stopPrice,
    takeProfitPrice: order.takeProfitPrice
  });
  const riskCheck = globalRiskEngine.evaluateTrade(signal, market, liveState, notionalUsd);
  if (!riskCheck.approved) {
    return reject(`Risk limits: ${riskCheck.violations.join(', ')}.`);
  }
  if (riskCheck.adjustedSizeUsd !== undefined && riskCheck.adjustedSizeUsd < notionalUsd - 0.01) {
    return reject(`Risk limits allow only $${riskCheck.adjustedSizeUsd.toFixed(2)} of this $${notionalUsd.toFixed(2)} order.`);
  }

  return { allowed: true, message: 'Live order safety checks passed.' };
}
