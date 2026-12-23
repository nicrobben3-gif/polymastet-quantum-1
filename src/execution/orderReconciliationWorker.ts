/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { globalExecutionEngine } from './executionEngine';
import { globalVenueRegistry } from './adapters/venueRegistry';
import { globalLogger } from '../observability/logger';
import type { IOrder, OrderStatus } from '../types/execution';
import type { IVenueExecutionResult } from './adapters/types';

export interface IOrderReconciliationSummary {
  checked: number;
  updated: number;
  filled: number;
  flagged: number;
  pending: number;
  errors: number;
}

type OrderReconciliationOutcome = 'updated' | 'filled' | 'flagged' | 'pending';

const EPSILON = 1e-9;

/**
 * Periodically asks the venue for the status of PENDING and unconfirmed
 * orders. Confirmed fills update the order and portfolio. Orders that cannot
 * be resolved are marked for manual review.
 */
export class OrderReconciliationWorker {
  private timer: any = null;
  private ticking = false;
  private maxAttempts: number;

  constructor(maxAttempts = 3) {
    this.maxAttempts = maxAttempts;
  }

  public start(intervalMs = 10000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, intervalMs);
    if (this.timer && typeof this.timer.unref === 'function') {
      this.timer.unref();
    }
    globalLogger.info(`Order reconciliation worker started (interval ${intervalMs}ms, max attempts ${this.maxAttempts}).`);
  }

  public stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    globalLogger.info('Order reconciliation worker stopped.');
  }

  public async tick(): Promise<IOrderReconciliationSummary> {
    const summary: IOrderReconciliationSummary = { checked: 0, updated: 0, filled: 0, flagged: 0, pending: 0, errors: 0 };
    if (this.ticking) return summary;
    this.ticking = true;
    try {
      const candidates = globalExecutionEngine.getOrders().filter(order =>
        (order.status === 'PENDING' || order.unconfirmed === true) &&
        !order.requiresManualReview && !order.reconciliationPaused
      );
      for (const order of candidates) {
        summary.checked++;
        try {
          const outcome = await this.reconcileOrder(order);
          summary[outcome]++;
        } catch (err: any) {
          summary.errors++;
          globalLogger.error(`[ORDER_RECONCILIATION] ${order.venue} ${order.symbol} order=${order.id}: ${err?.message || String(err)}`);
        }
      }
    } finally {
      this.ticking = false;
    }
    return summary;
  }

  private async reconcileOrder(order: IOrder): Promise<OrderReconciliationOutcome> {
    const adapter = globalVenueRegistry.getAdapter(order.venue);
    if (!adapter) {
      return this.flagManualReview(order, 'No venue adapter is registered.');
    }
    const creds = adapter.getCredentialsStatus();
    if (!creds.configured) {
      return this.flagManualReview(order, `Venue credentials are missing (${creds.missingVariables.join(', ')}).`);
    }
    if (!order.venueOrderId) {
      return this.flagManualReview(order, 'No venue order ID is stored; cannot query the venue. Check the venue manually.');
    }

    let res: IVenueExecutionResult | null = null;
    let queryError = '';
    try {
      res = await adapter.getOrderStatus(order.venueOrderId, order.symbol);
    } catch (err: any) {
      queryError = err?.message || String(err);
    }
    if (!res) {
      return this.handleUnavailable(order, queryError
        ? `Venue status query failed (${queryError}).`
        : 'Venue status query returned no data.');
    }

    const reportedFilled = Number(res.filledSize);
    const reportedPrice = Number(res.avgFillPrice);
    const feeRaw = Number(res.feeUsd);
    const feeUsd = Number.isFinite(feeRaw) && feeRaw >= 0 ? feeRaw : 0;
    const hasFill = Number.isFinite(reportedFilled) && reportedFilled > 0 && Number.isFinite(reportedPrice) && reportedPrice > 0;

    if (res.status === 'FILLED' || res.status === 'PARTIALLY_FILLED') {
      if (!hasFill) {
        return this.handleUnavailable(order, `Venue reports ${res.status} without a valid fill size or price.`);
      }
      if (res.status === 'PARTIALLY_FILLED' && Math.min(reportedFilled, order.size) <= order.filledSize + EPSILON) {
        return this.handleUnavailable(order, `Venue reports PARTIALLY_FILLED at ${order.filledSize}/${order.size}; no new fill to apply.`);
      }
      const fullyFilled = await this.bookFill(order, reportedFilled, reportedPrice, feeUsd, 'Partial fill reconciled');
      if (fullyFilled) return 'filled';
      if (res.status === 'FILLED') {
        return this.flagManualReview(
          order,
          `Venue reports FILLED with size ${reportedFilled}, but order size is ${order.size}; applied ${order.filledSize}. Review the remainder.`
        );
      }
      return 'filled';
    }

    if (res.status === 'SUBMITTED') {
      if (reportedFilled > EPSILON) {
        if (!hasFill) {
          return this.handleUnavailable(order, `Venue reports SUBMITTED with filled size ${reportedFilled} but no valid fill price.`);
        }
        await this.bookFill(order, reportedFilled, reportedPrice, feeUsd, 'Partial fill booked from SUBMITTED status');
        return 'filled';
      }
      await globalExecutionEngine.applyReconciledOrderState(order, {
        status: 'SUBMITTED',
        unconfirmed: false,
        requiresManualReview: false,
        reconciliationAttempts: 0,
        reconciliationNote: 'Reconciled: venue confirms the order is working (SUBMITTED).'
      });
      globalLogger.info(`[ORDER_RECONCILIATION] Working order confirmed at venue: ${order.venue} ${order.symbol} order=${order.id}.`);
      return 'updated';
    }

    if (res.status === 'CANCELLED' || res.status === 'EXPIRED' || res.status === 'REJECTED') {
      if (hasFill) {
        await globalExecutionEngine.applyReconciledFill(order, reportedFilled, reportedPrice, feeUsd);
      }
      const finalStatus: OrderStatus = res.status === 'CANCELLED' ? 'CANCELED' : res.status === 'EXPIRED' ? 'EXPIRED' : 'REJECTED';
      await globalExecutionEngine.applyReconciledOrderState(order, {
        status: finalStatus,
        unconfirmed: false,
        requiresManualReview: false,
        reconciliationAttempts: 0,
        reconciliationNote: `Reconciled with venue: ${finalStatus}${order.filledSize > 0 ? ` after fill ${order.filledSize}/${order.size}` : ''}.`
      });
      globalLogger.info(`[ORDER_RECONCILIATION] Terminal venue status ${finalStatus}: ${order.venue} ${order.symbol} order=${order.id}.`);
      return 'updated';
    }

    return this.handleUnavailable(order, `Venue returned an unhandled status (${res.status}).`);
  }

  /**
   * Books the new fill size and sets FILLED or PARTIALLY_FILLED. A partial
   * fill stays unconfirmed so the worker checks the order again.
   */
  private async bookFill(
    order: IOrder,
    reportedFilled: number,
    reportedPrice: number,
    feeUsd: number,
    partialNote: string
  ): Promise<boolean> {
    const delta = await globalExecutionEngine.applyReconciledFill(order, reportedFilled, reportedPrice, feeUsd);
    if (order.filledSize >= order.size - EPSILON) {
      await globalExecutionEngine.applyReconciledOrderState(order, {
        status: 'FILLED',
        unconfirmed: false,
        requiresManualReview: false,
        reconciliationAttempts: 0,
        reconciliationNote: `Reconciled: venue reports filled ${order.filledSize}/${order.size}.`
      });
      globalLogger.info(`[ORDER_RECONCILIATION] Filled ${order.venue} ${order.symbol} order=${order.id} size=${order.filledSize} @ $${order.avgFillPrice}.`);
      return true;
    }
    await globalExecutionEngine.applyReconciledOrderState(order, {
      status: 'PARTIALLY_FILLED',
      unconfirmed: true,
      requiresManualReview: false,
      reconciliationAttempts: 0,
      reconciliationNote: `${partialNote}: ${order.filledSize}/${order.size}. Waiting for the rest.`
    });
    globalLogger.info(`[ORDER_RECONCILIATION] ${partialNote}: ${order.venue} ${order.symbol} order=${order.id} ${order.filledSize}/${order.size} (delta ${delta}).`);
    return false;
  }

  private async handleUnavailable(order: IOrder, note: string): Promise<OrderReconciliationOutcome> {
    const attempts = (order.reconciliationAttempts || 0) + 1;
    if (attempts >= this.maxAttempts) {
      return this.flagManualReview(order, `${note} Auto-check stopped after ${attempts} attempts.`, attempts);
    }
    await globalExecutionEngine.applyReconciledOrderState(order, {
      reconciliationAttempts: attempts,
      reconciliationNote: `${note} Retry ${attempts}/${this.maxAttempts}.`
    });
    return 'pending';
  }

  private async flagManualReview(order: IOrder, note: string, attempts = order.reconciliationAttempts || 0): Promise<OrderReconciliationOutcome> {
    await globalExecutionEngine.applyReconciledOrderState(order, {
      requiresManualReview: true,
      unconfirmed: true,
      reconciliationAttempts: attempts,
      reconciliationNote: `[MANUAL_REVIEW] ${note}`
    });
    globalLogger.error(
      `[ORDER_RECONCILIATION_MANUAL_REVIEW] ${order.venue} ${order.symbol} order=${order.id} venueOrderId=${order.venueOrderId || 'none'}: ${note}`
    );
    return 'flagged';
  }
}

export const globalOrderReconciliationWorker = new OrderReconciliationWorker();
