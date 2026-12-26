/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Send } from 'lucide-react';
import { globalExecutionEngine } from '../execution/executionEngine';
import { globalDbPool } from '../db/dbPool';
import { getPolymarketToken, resolvePolymarketTokenId } from '../data/polymarketTokenMap';
import { IMarketData, VenueId } from '../types/market';
import { OrderType, PredictionOutcome } from '../types/execution';
import { SignalDirection } from '../types/signal';

interface Props {
  markets: IMarketData[];
  selectedSymbol: string;
}

const VENUES: VenueId[] = [
  'polymarket',
  'kalshi',
  'novig',
  'opinion',
  'binance',
  'bybit',
  'uniswap_v3',
  'hyperliquid',
  'solana',
  'raydium'
];

const INFERRED_VENUES: Record<string, VenueId> = {
  POLY: 'polymarket',
  POLYMARKET: 'polymarket',
  KALSHI: 'kalshi',
  NOVIG: 'novig',
  OPINION: 'opinion',
  BINANCE: 'binance',
  BYBIT: 'bybit',
  UNISWAP_V3: 'uniswap_v3',
  HYPERLIQUID: 'hyperliquid',
  SOLANA: 'solana',
  RAYDIUM: 'raydium'
};

function inferVenue(symbol: string): VenueId | null {
  const prefix = symbol.trim().split(':')[0]?.toUpperCase() ?? '';
  return INFERRED_VENUES[prefix] ?? null;
}

export const OrderTicketForm: React.FC<Props> = ({ markets, selectedSymbol }) => {
  const initialMarket = markets.find(m => m.symbol === selectedSymbol);
  const [symbol, setSymbol] = useState(selectedSymbol);
  const [venue, setVenue] = useState<VenueId>(initialMarket?.venue ?? inferVenue(selectedSymbol) ?? 'polymarket');
  const [direction, setDirection] = useState<SignalDirection>('BUY');
  const [orderType, setOrderType] = useState<OrderType>('MARKET');
  const [outcome, setOutcome] = useState<PredictionOutcome>('YES');
  const [size, setSize] = useState('10');
  const [price, setPrice] = useState(initialMarket ? String(initialMarket.lastPrice) : '');
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{ success: boolean; message: string } | null>(null);
  const [resolvedToken, setResolvedToken] = useState<{ key: string; token: string | null } | null>(null);

  const isPolymarket = venue === 'polymarket';
  const trimmedSymbol = symbol.trim();
  const tokenKey = `${trimmedSymbol.toLowerCase()}|${outcome}`;
  const knownToken = isPolymarket ? getPolymarketToken(trimmedSymbol, outcome) : null;
  const token = knownToken ?? (resolvedToken?.key === tokenKey ? resolvedToken.token : null);
  const tokenLoading = isPolymarket && trimmedSymbol !== '' && !knownToken && resolvedToken?.key !== tokenKey;

  useEffect(() => {
    if (!isPolymarket) return;
    const raw = symbol.trim();
    if (!raw || getPolymarketToken(raw, outcome)) return;
    const key = `${raw.toLowerCase()}|${outcome}`;
    let cancelled = false;
    const timer = setTimeout(() => {
      resolvePolymarketTokenId(raw, outcome)
        .then(tokenId => {
          if (!cancelled) setResolvedToken({ key, token: tokenId });
        })
        .catch(() => {
          if (!cancelled) setResolvedToken({ key, token: null });
        });
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [symbol, outcome, isPolymarket]);

  const handleSymbolChange = (value: string) => {
    setSymbol(value);
    const match = markets.find(m => m.symbol.toLowerCase() === value.trim().toLowerCase());
    if (match) {
      setVenue(match.venue);
      setPrice(String(match.lastPrice));
      return;
    }
    const inferred = inferVenue(value);
    if (inferred) setVenue(inferred);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;

    const parsedSize = Number(size);
    const parsedPrice = Number(price);
    if (!trimmedSymbol) {
      setFeedback({ success: false, message: 'Enter a contract symbol.' });
      return;
    }
    if (!Number.isFinite(parsedSize) || parsedSize <= 0) {
      setFeedback({ success: false, message: 'Size must be a positive number.' });
      return;
    }
    if (!Number.isFinite(parsedPrice) || parsedPrice <= 0) {
      setFeedback({ success: false, message: 'Price must be a positive number.' });
      return;
    }

    setSubmitting(true);
    setFeedback(null);
    try {
      const res = await globalExecutionEngine.submitOrder({
        symbol: trimmedSymbol,
        venue,
        direction,
        orderType,
        outcome: isPolymarket ? outcome : undefined,
        size: parsedSize,
        price: parsedPrice,
        strategyId: 'manual'
      });
      globalDbPool.recordOperatorAction('MANUAL_ORDER_SUBMIT', 'order_ticket_ui', {
        orderId: res.orderId || null,
        symbol: trimmedSymbol,
        venue,
        direction,
        orderType,
        outcome: isPolymarket ? outcome : null,
        size: parsedSize,
        price: parsedPrice,
        success: res.success,
        message: String(res.message || '').slice(0, 200)
      });
      setFeedback({
        success: res.success,
        message: `${res.message}${res.orderId ? ` (Order ${res.orderId})` : ''}`
      });
    } catch (err: any) {
      setFeedback({ success: false, message: err?.message || 'Order submission failed.' });
    } finally {
      setSubmitting(false);
    }
  };

  const inputClass = 'w-full bg-[#0c0f17] border border-[#232d3f] hover:border-[#344158] focus:border-blue-500 rounded px-3 py-1.5 text-sm font-mono text-white placeholder-[#475569] focus:outline-none';
  const labelClass = 'block text-[11px] uppercase tracking-wider text-[#64748b] mb-1';

  return (
    <div className="bg-[#10141e] border border-[#1b2230] p-4 rounded space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Send className="w-4 h-4 text-blue-400" />
          <h3 className="text-sm font-semibold text-white">Manual Order Ticket</h3>
        </div>
        <span className="text-[10px] font-mono text-[#94a3b8] bg-[#0c0f17] px-2 py-1 rounded border border-[#1b2230]">
          {isPolymarket ? `POLYMARKET ${outcome}` : venue.toUpperCase()}
        </span>
      </div>

      <form onSubmit={handleSubmit} className="space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="sm:col-span-2">
            <label htmlFor="order-symbol" className={labelClass}>Contract symbol</label>
            <input
              id="order-symbol"
              list="order-symbol-options"
              value={symbol}
              onChange={(e) => handleSymbolChange(e.target.value)}
              placeholder="POLY:<slug> or select a market"
              className={inputClass}
              autoComplete="off"
            />
            <datalist id="order-symbol-options">
              {markets.map(m => (
                <option key={m.symbol} value={m.symbol} />
              ))}
            </datalist>
          </div>

          <div>
            <label htmlFor="order-venue" className={labelClass}>Venue</label>
            <select
              id="order-venue"
              value={venue}
              onChange={(e) => setVenue(e.target.value as VenueId)}
              className={`${inputClass} cursor-pointer`}
            >
              {VENUES.map(v => (
                <option key={v} value={v}>{v.toUpperCase()}</option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="order-type" className={labelClass}>Order type</label>
            <select
              id="order-type"
              value={orderType}
              onChange={(e) => setOrderType(e.target.value as OrderType)}
              className={`${inputClass} cursor-pointer`}
            >
              <option value="MARKET">MARKET</option>
              <option value="LIMIT">LIMIT</option>
            </select>
          </div>

          <div>
            <span className={labelClass}>Side</span>
            <div className="grid grid-cols-2 gap-1.5">
              <button
                type="button"
                onClick={() => setDirection('BUY')}
                aria-pressed={direction === 'BUY'}
                className={`py-1.5 rounded text-xs font-mono font-bold border transition-colors cursor-pointer ${
                  direction === 'BUY'
                    ? 'bg-emerald-950/60 text-emerald-400 border-emerald-700/60'
                    : 'bg-[#0c0f17] text-[#64748b] border-[#232d3f] hover:text-white'
                }`}
              >
                BUY
              </button>
              <button
                type="button"
                onClick={() => setDirection('SELL')}
                aria-pressed={direction === 'SELL'}
                className={`py-1.5 rounded text-xs font-mono font-bold border transition-colors cursor-pointer ${
                  direction === 'SELL'
                    ? 'bg-rose-950/60 text-rose-400 border-rose-700/60'
                    : 'bg-[#0c0f17] text-[#64748b] border-[#232d3f] hover:text-white'
                }`}
              >
                SELL
              </button>
            </div>
          </div>

          <div>
            <label htmlFor="order-size" className={labelClass}>Size</label>
            <input
              id="order-size"
              type="number"
              min="0"
              step="any"
              value={size}
              onChange={(e) => setSize(e.target.value)}
              className={inputClass}
            />
          </div>

          <div>
            <label htmlFor="order-price" className={labelClass}>Price (USD)</label>
            <input
              id="order-price"
              type="number"
              min="0"
              step="any"
              value={price}
              onChange={(e) => setPrice(e.target.value)}
              className={inputClass}
            />
          </div>
        </div>

        {isPolymarket && (
          <div className="grid grid-cols-1 md:grid-cols-[220px_1fr] gap-3">
            <div>
              <span className={labelClass}>Polymarket outcome</span>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() => setOutcome('YES')}
                  aria-pressed={outcome === 'YES'}
                  className={`py-1.5 rounded text-xs font-mono font-bold border transition-colors cursor-pointer ${
                    outcome === 'YES'
                      ? 'bg-emerald-950/60 text-emerald-400 border-emerald-700/60'
                      : 'bg-[#0c0f17] text-[#64748b] border-[#232d3f] hover:text-white'
                  }`}
                >
                  YES
                </button>
                <button
                  type="button"
                  onClick={() => setOutcome('NO')}
                  aria-pressed={outcome === 'NO'}
                  className={`py-1.5 rounded text-xs font-mono font-bold border transition-colors cursor-pointer ${
                    outcome === 'NO'
                      ? 'bg-rose-950/60 text-rose-400 border-rose-700/60'
                      : 'bg-[#0c0f17] text-[#64748b] border-[#232d3f] hover:text-white'
                  }`}
                >
                  NO
                </button>
              </div>
            </div>

            <div className="p-3 bg-[#0c0f17] border border-[#1b2230] rounded">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] uppercase tracking-wider text-[#64748b]">Token that will be signed</span>
                <span className={`text-[10px] font-mono font-bold px-2 py-0.5 rounded border ${
                  outcome === 'YES'
                    ? 'text-emerald-400 border-emerald-800/60 bg-emerald-950/40'
                    : 'text-rose-400 border-rose-800/60 bg-rose-950/40'
                }`}>
                  {outcome}
                </span>
              </div>
              <div className="font-mono text-xs text-white mt-1.5 break-all">
                {tokenLoading ? (
                  <span className="text-[#94a3b8]">Resolving token from Gamma...</span>
                ) : token ? (
                  token
                ) : (
                  <span className="text-amber-400">No token found for this market and outcome.</span>
                )}
              </div>
              <p className="text-[11px] text-[#64748b] mt-1.5">
                {token
                  ? `The order signs this ${outcome} CLOB token ID.`
                  : 'A live order fails until this token exists in the map or Gamma returns it.'}
              </p>
            </div>
          </div>
        )}

        {feedback && (
          <div className={`flex items-start gap-2 text-xs p-2.5 rounded border ${
            feedback.success
              ? 'bg-emerald-950/40 border-emerald-800/50 text-emerald-300'
              : 'bg-rose-950/40 border-rose-800/50 text-rose-300'
          }`}>
            {feedback.success ? (
              <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400" />
            ) : (
              <AlertTriangle className="w-4 h-4 shrink-0 text-rose-400" />
            )}
            <span className="break-words">{feedback.message}</span>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-end gap-3 pt-2 border-t border-[#1b2230]">
          <span className="text-[11px] text-[#64748b] font-mono mr-auto">
            Live orders require LIVE_TRADING_ENABLED=true. Paper mode keeps the sandbox.
          </span>
          <button
            type="submit"
            disabled={submitting}
            className="flex items-center gap-1.5 px-3 py-1.5 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 disabled:cursor-not-allowed text-white rounded text-xs font-medium transition-colors cursor-pointer"
          >
            <Send className="w-3.5 h-3.5" />
            <span>{submitting ? 'Submitting...' : 'Submit Order'}</span>
          </button>
        </div>
      </form>
    </div>
  );
};
