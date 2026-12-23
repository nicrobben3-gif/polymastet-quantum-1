/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { VenueId } from '../../types/market';
import { SignalDirection } from '../../types/signal';
import { OrderType, PredictionOutcome } from '../../types/execution';

export interface IVenueOrderParams {
  symbol: string;
  venue: VenueId;
  direction: SignalDirection;
  orderType: OrderType;
  outcome?: PredictionOutcome;
  size: number;
  price?: number;
  stopPrice?: number;
  takeProfitPrice?: number;
  clientOrderId: string;
  maxSlippageBps: number;
  reduceOnly?: boolean;
}

export interface IVenueExecutionResult {
  success: boolean;
  venueOrderId?: string;
  status: 'SUBMITTED' | 'FILLED' | 'PARTIALLY_FILLED' | 'REJECTED' | 'EXPIRED' | 'CANCELLED';
  filledSize: number;
  avgFillPrice: number;
  feeUsd: number;
  message: string;
  rawResponse?: any;
  latencyMs: number;
}

export interface IVenueCredentialsStatus {
  venue: VenueId;
  configured: boolean;
  missingVariables: string[];
  endpoint: string;
  isTestnet: boolean;
}

export interface IVenuePositionSnapshot {
  symbol: string;
  outcome?: PredictionOutcome;
  size: number;
  entryPrice?: number;
  currentPrice?: number;
  direction?: 'LONG' | 'SHORT';
}

export interface IVenueReconciliationSnapshot {
  positions: IVenuePositionSnapshot[];
  cashUsd?: number;
}

export interface IVenueAdapter {
  venue: VenueId;
  getName(): string;
  getCredentialsStatus(): IVenueCredentialsStatus;
  submitOrder(order: IVenueOrderParams): Promise<IVenueExecutionResult>;
  cancelOrder(venueOrderId: string, symbol: string): Promise<{ success: boolean; message: string }>;
  getOrderStatus(venueOrderId: string, symbol: string): Promise<IVenueExecutionResult | null>;
  ping(): Promise<{ alive: boolean; latencyMs: number }>;
  getReconciliationSnapshot?(): Promise<IVenueReconciliationSnapshot | null>;
}
