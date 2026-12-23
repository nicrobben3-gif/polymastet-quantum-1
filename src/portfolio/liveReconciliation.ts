/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { globalPortfolio, positionKey } from './portfolioEngine';
import { globalVenueRegistry } from '../execution/adapters/venueRegistry';
import { globalLogger } from '../observability/logger';
import type { IPosition } from '../types/portfolio';
import type { VenueId } from '../types/market';
import type { PredictionOutcome } from '../types/execution';
import type { IVenuePositionSnapshot, IVenueReconciliationSnapshot } from '../execution/adapters/types';

export interface IReconciliationReport {
  venuesChecked: VenueId[];
  venuesSkipped: VenueId[];
  added: string[];
  removed: string[];
  resized: string[];
  cashUpdated: boolean;
  cashUsd: number | null;
  errors: string[];
}

function positiveOr(...values: Array<number | undefined>): number {
  for (const value of values) {
    if (value !== undefined && Number.isFinite(value) && value > 0) return value;
  }
  return 0;
}

function normalizeVenuePositions(
  venue: VenueId,
  rawPositions: IVenuePositionSnapshot[]
): Map<string, IVenuePositionSnapshot> {
  const map = new Map<string, IVenuePositionSnapshot>();
  for (const raw of rawPositions || []) {
    if (!raw || typeof raw.symbol !== 'string' || !raw.symbol.trim()) continue;
    const size = Number(raw.size);
    if (!Number.isFinite(size) || size <= 0) continue;
    const outcome: PredictionOutcome | undefined = venue === 'polymarket'
      ? (raw.outcome === 'NO' ? 'NO' : 'YES')
      : raw.outcome;
    const key = positionKey(raw.symbol, venue, outcome);
    const existing = map.get(key);
    if (existing) {
      map.set(key, { ...existing, size: existing.size + size });
    } else {
      map.set(key, { ...raw, outcome, size });
    }
  }
  return map;
}

/**
 * Compares the restored live portfolio with each configured venue snapshot.
 * Venue data wins for position size, entry/current price, and cash. Failed or
 * unsupported venues are skipped so their restored positions stay visible.
 */
export async function reconcileLivePortfolioWithVenues(): Promise<IReconciliationReport> {
  const report: IReconciliationReport = {
    venuesChecked: [],
    venuesSkipped: [],
    added: [],
    removed: [],
    resized: [],
    cashUpdated: false,
    cashUsd: null,
    errors: []
  };

  const snapshots = new Map<VenueId, IVenueReconciliationSnapshot>();
  for (const adapter of globalVenueRegistry.getAllAdapters()) {
    if (!adapter.getReconciliationSnapshot) {
      report.venuesSkipped.push(adapter.venue);
      continue;
    }
    if (!adapter.getCredentialsStatus().configured) {
      report.venuesSkipped.push(adapter.venue);
      continue;
    }
    try {
      const snapshot = await adapter.getReconciliationSnapshot();
      if (!snapshot) {
        report.venuesSkipped.push(adapter.venue);
        report.errors.push(`${adapter.venue}: no venue snapshot returned`);
        continue;
      }
      snapshots.set(adapter.venue, snapshot);
      report.venuesChecked.push(adapter.venue);
    } catch (err: any) {
      report.venuesSkipped.push(adapter.venue);
      report.errors.push(`${adapter.venue}: ${err?.message || String(err)}`);
    }
  }

  if (snapshots.size === 0) {
    globalLogger.warn(`[STARTUP_RECONCILIATION] No venue snapshots available. Kept restored live state unchanged. Skipped: ${report.venuesSkipped.join(', ') || 'none'}.`);
    return report;
  }

  const existingPositions = globalPortfolio.getLivePositions();
  let venuesWithCash = 0;
  let cashTotal = 0;

  for (const [venue, snapshot] of snapshots) {
    if (snapshot.cashUsd !== undefined && Number.isFinite(snapshot.cashUsd) && snapshot.cashUsd >= 0) {
      venuesWithCash++;
      cashTotal += snapshot.cashUsd;
    }

    const venueSnapshotPositions = normalizeVenuePositions(venue, snapshot.positions || []);
    const appPositions = existingPositions.filter(p => p.venue === venue);
    const appPositionMap = new Map(appPositions.map(p => [positionKey(p.symbol, p.venue, p.outcome), p]));

    for (const [key, pos] of appPositionMap) {
      if (!venueSnapshotPositions.has(key)) {
        globalPortfolio.removeLivePosition(pos.symbol, pos.venue, pos.outcome);
        report.removed.push(key);
      }
    }

    for (const [key, venuePos] of venueSnapshotPositions) {
      const prior = appPositionMap.get(key);
      if (!prior) {
        const entryPrice = positiveOr(venuePos.entryPrice, venuePos.currentPrice);
        const currentPrice = positiveOr(venuePos.currentPrice, venuePos.entryPrice);
        const direction = venuePos.direction === 'SHORT' ? 'SHORT' : 'LONG';
        const size = venuePos.size;
        const unrealized = direction === 'LONG'
          ? (currentPrice - entryPrice) * size
          : (entryPrice - currentPrice) * size;
        const position: IPosition = {
          id: `POS_RECON_${Date.now()}_${key}`,
          symbol: venuePos.symbol,
          venue,
          outcome: venuePos.outcome,
          direction,
          size,
          entryPrice,
          currentPrice,
          unrealizedPnl: unrealized,
          unrealizedPnlPct: entryPrice > 0 ? (unrealized / (entryPrice * size)) * 100 : 0,
          realizedPnl: 0,
          notionalUsd: size * currentPrice,
          marginUsd: size * entryPrice,
          leverage: 1,
          strategyId: 'venue_reconciliation',
          openedAt: Date.now(),
          updatedAt: Date.now(),
          accumulatedFundingUsd: 0,
          peakPrice: currentPrice,
          peakPnlPct: 0
        };
        globalPortfolio.setLivePosition(position);
        report.added.push(key);
        continue;
      }

      const newSize = venuePos.size;
      const entryPrice = positiveOr(venuePos.entryPrice, prior.entryPrice, prior.currentPrice);
      const currentPrice = positiveOr(venuePos.currentPrice, prior.currentPrice, entryPrice);
      const direction = venuePos.direction === 'SHORT' ? 'SHORT' : prior.direction;
      const sizeChanged = Math.abs(newSize - prior.size) > 1e-9;
      const priceChanged = Math.abs(entryPrice - prior.entryPrice) > 1e-9 || Math.abs(currentPrice - prior.currentPrice) > 1e-9;
      if (!sizeChanged && !priceChanged) continue;

      const unrealized = direction === 'LONG'
        ? (currentPrice - entryPrice) * newSize
        : (entryPrice - currentPrice) * newSize;
      const leverage = prior.leverage > 0 ? prior.leverage : 1;
      globalPortfolio.setLivePosition({
        ...prior,
        direction,
        size: newSize,
        entryPrice,
        currentPrice,
        unrealizedPnl: unrealized,
        unrealizedPnlPct: entryPrice > 0 ? (unrealized / (entryPrice * newSize)) * 100 : 0,
        notionalUsd: newSize * currentPrice,
        marginUsd: (newSize * entryPrice) / leverage,
        updatedAt: Date.now()
      });
      if (sizeChanged) {
        report.resized.push(`${key}:${prior.size}->${newSize}`);
      }
    }
  }

  if (venuesWithCash === snapshots.size) {
    const cashUsd = Number(cashTotal.toFixed(8));
    globalPortfolio.setLiveCashUsd(cashUsd);
    report.cashUpdated = true;
    report.cashUsd = cashUsd;
  } else if (venuesWithCash > 0) {
    report.errors.push('Cash was not updated because at least one checked venue did not return a balance.');
  }

  globalPortfolio.commitLiveReconciliation();

  globalLogger.info(
    `[STARTUP_RECONCILIATION] Checked=${report.venuesChecked.join(',')} Skipped=${report.venuesSkipped.join(',') || 'none'} ` +
    `added=${report.added.length} removed=${report.removed.length} resized=${report.resized.length} ` +
    `cashUpdated=${report.cashUpdated}${report.cashUpdated ? ` cash=$${report.cashUsd?.toFixed(2)}` : ''}`
  );
  for (const error of report.errors) {
    globalLogger.warn(`[STARTUP_RECONCILIATION] ${error}`);
  }

  return report;
}
