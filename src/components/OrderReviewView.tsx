/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, RefreshCw, ShieldAlert } from 'lucide-react';
import type { IOrder } from '../types/execution';

const formatUsd = (value: number | undefined): string => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return `$${value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

const formatTime = (value: number | undefined): string => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return new Date(value).toLocaleString();
};

const fieldClass = 'bg-[#0c0f17] border border-[#1b2230] rounded-lg p-2';
const labelClass = 'text-[10px] text-[#64748b] uppercase';

export const OrderReviewView: React.FC = () => {
  const [flaggedOrders, setFlaggedOrders] = useState<IOrder[]>([]);
  const [clearedOrders, setClearedOrders] = useState<IOrder[]>([]);
  const [outcomeInputs, setOutcomeInputs] = useState<Record<string, { filledSize: string; avgFillPrice: string }>>({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [apiToken, setApiToken] = useState(() => {
    try {
      return sessionStorage.getItem('pm_api_auth_token') || '';
    } catch {
      return '';
    }
  });
  const [busyId, setBusyId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const loadOrders = async (silent = false) => {
    if (!silent) setLoading(true);
    setLoadError(null);
    try {
      const res = await fetch('/api/orders');
      const json = await res.json();
      if (!res.ok) throw new Error('Orders API not available');
      const orders: IOrder[] = Array.isArray(json) ? json : [];
      const flagged = orders.filter(order => order.requiresManualReview === true);
      const cleared = orders.filter(order =>
        order.reconciliationPaused === true &&
        order.requiresManualReview !== true &&
        !order.operatorOutcome
      );
      setFlaggedOrders(flagged);
      setClearedOrders(cleared);
      setOutcomeInputs(prev => {
        const next = { ...prev };
        for (const order of cleared) {
          if (!next[order.id]) {
            next[order.id] = {
              filledSize: String(order.size),
              avgFillPrice: String(order.avgFillPrice > 0 ? order.avgFillPrice : (order.price ?? ''))
            };
          }
        }
        return next;
      });
    } catch {
      setFlaggedOrders([]);
      setClearedOrders([]);
      setLoadError('The orders API is not reachable. Start the full app with npm start.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadOrders();
    const timer = setInterval(() => void loadOrders(true), 10000);
    return () => clearInterval(timer);
  }, []);

  const recordOutcome = async (order: IOrder, outcome: 'FILLED' | 'CANCELLED' | 'IGNORED') => {
    const token = apiToken.trim();
    if (!token) {
      setFeedback({ ok: false, text: 'Enter the server API token to record an outcome.' });
      return;
    }
    setBusyId(`${order.id}:${outcome}`);
    setFeedback(null);
    try {
      const body: Record<string, unknown> = { outcome };
      if (outcome === 'FILLED') {
        const input = outcomeInputs[order.id];
        const filledSize = Number(input?.filledSize);
        const priceText = (input?.avgFillPrice ?? '').trim();
        const avgFillPrice = priceText ? Number(priceText) : undefined;
        if (!Number.isFinite(filledSize) || filledSize <= 0) {
          throw new Error('Enter a filled size greater than 0.');
        }
        if (avgFillPrice !== undefined && (!Number.isFinite(avgFillPrice) || avgFillPrice <= 0)) {
          throw new Error('Enter a positive fill price.');
        }
        body.filledSize = filledSize;
        if (avgFillPrice !== undefined) body.avgFillPrice = avgFillPrice;
      }
      const res = await fetch(`/api/orders/${encodeURIComponent(order.id)}/record-outcome`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': token, 'X-Operator-Source': 'order_review_ui' },
        body: JSON.stringify(body)
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) {
        throw new Error(json.message || `Record outcome failed (${res.status})`);
      }
      setFeedback({ ok: true, text: json.message || `Outcome ${outcome} recorded for order ${order.id}.` });
      await loadOrders(true);
    } catch (err: any) {
      setFeedback({ ok: false, text: err?.message || 'Record outcome failed.' });
    } finally {
      setBusyId(null);
    }
  };

  const clearFlag = async (orderId: string) => {
    const token = apiToken.trim();
    if (!token) {
      setFeedback({ ok: false, text: 'Enter the server API token to clear a manual review flag.' });
      return;
    }
    setBusyId(orderId);
    setFeedback(null);
    try {
      const res = await fetch(`/api/orders/${encodeURIComponent(orderId)}/clear-manual-review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': token, 'X-Operator-Source': 'order_review_ui' },
        body: '{}'
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) {
        throw new Error(json.message || `Clear flag failed (${res.status})`);
      }
      setFeedback({ ok: true, text: json.message || `Manual review flag cleared for order ${orderId}.` });
      await loadOrders(true);
    } catch (err: any) {
      setFeedback({ ok: false, text: err?.message || 'Clear flag failed.' });
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4 bg-[#10141e] border border-[#1b2230] p-4 rounded-xl">
        <div>
          <h2 className="text-base font-semibold text-white flex items-center gap-2">
            <ShieldAlert className="w-5 h-5 text-amber-400" />
            <span>Orders Flagged for Manual Review</span>
          </h2>
          <p className="text-xs text-[#94a3b8] mt-0.5">
            Orders the reconciliation worker could not resolve. Check each order at the venue, then clear the flag when you are done. Clearing the flag stops auto-reconciliation for that order.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <span className={`text-[10px] font-mono font-bold px-2 py-1 rounded border ${
            flaggedOrders.length > 0
              ? 'bg-amber-950 text-amber-300 border-amber-800'
              : 'bg-emerald-950 text-emerald-300 border-emerald-800'
          }`}>
            {flaggedOrders.length} FLAGGED
          </span>
          <button
            onClick={() => void loadOrders()}
            disabled={loading}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-mono bg-[#101726] hover:bg-[#162136] disabled:opacity-50 border border-[#232d3f] rounded-lg text-[#cbd5e1] hover:text-white transition-colors cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {loadError && (
        <div className="flex items-start gap-2 bg-rose-950/30 border border-rose-800/60 text-rose-200 text-xs rounded-xl p-3">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{loadError}</span>
        </div>
      )}

      <div className="bg-[#10141e] border border-[#1b2230] rounded-xl p-4 space-y-3 font-mono text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-white">Server API Token</h3>
          <input
            type="password"
            value={apiToken}
            onChange={(e) => {
              const next = e.target.value;
              setApiToken(next);
              try {
                sessionStorage.setItem('pm_api_auth_token', next);
              } catch {}
            }}
            placeholder="API token"
            aria-label="Server API token"
            autoComplete="off"
            className="w-56 bg-[#0c0f17] border border-[#232d3f] rounded px-2 py-1 text-white text-xs focus:outline-none focus:border-amber-500/60"
          />
        </div>
        <p className="text-[11px] text-[#64748b]">
          Required to clear a flag or record an outcome. Sent as the X-API-Key header. It stays in this browser session only.
        </p>
      </div>

      {feedback && (
        <div className={`flex items-start gap-2 border text-xs rounded-xl p-3 ${
          feedback.ok
            ? 'bg-emerald-950/30 border-emerald-800/60 text-emerald-200'
            : 'bg-rose-950/30 border-rose-800/60 text-rose-200'
        }`}>
          {feedback.ok
            ? <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
            : <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />}
          <span>{feedback.text}</span>
        </div>
      )}

      {loading && flaggedOrders.length === 0 && !loadError && (
        <div className="bg-[#10141e] border border-[#1b2230] rounded-xl p-6 text-center text-xs text-[#94a3b8] font-mono">
          Loading orders…
        </div>
      )}

      {!loading && !loadError && flaggedOrders.length === 0 && (
        <div className="bg-[#10141e] border border-[#1b2230] rounded-xl p-6 text-center text-xs text-[#94a3b8] font-mono">
          No orders are flagged for manual review.
        </div>
      )}

      {flaggedOrders.map(order => (
        <div key={order.id} className="bg-[#10141e] border border-amber-800/60 rounded-xl p-4 space-y-3 font-mono text-xs">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-white font-bold text-sm">{order.symbol}</span>
                <span className="text-[10px] font-bold px-1.5 py-0.5 rounded border bg-amber-950 text-amber-300 border-amber-800">
                  MANUAL REVIEW
                </span>
                {order.outcome && (
                  <span className="text-[10px] font-bold px-1.5 py-0.5 rounded border bg-blue-950 text-blue-300 border-blue-800">
                    {order.outcome}
                  </span>
                )}
              </div>
              <div className="text-[11px] text-[#94a3b8]">
                Order {order.id} · Venue {order.venue} · {order.direction} {order.orderType}
              </div>
            </div>

            <button
              onClick={() => void clearFlag(order.id)}
              disabled={busyId === order.id}
              className="px-3 py-1.5 bg-amber-600 hover:bg-amber-500 disabled:opacity-50 text-white rounded text-xs font-bold transition-colors cursor-pointer"
            >
              {busyId === order.id ? 'Clearing…' : 'Clear Flag'}
            </button>
          </div>

          <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
            <div className={fieldClass}>
              <div className={labelClass}>Status</div>
              <div className="text-white font-semibold mt-0.5">{order.status}</div>
            </div>
            <div className={fieldClass}>
              <div className={labelClass}>Size / Filled</div>
              <div className="text-white font-semibold mt-0.5">{order.size} / {order.filledSize}</div>
            </div>
            <div className={fieldClass}>
              <div className={labelClass}>Limit Price</div>
              <div className="text-white font-semibold mt-0.5">{formatUsd(order.price)}</div>
            </div>
            <div className={fieldClass}>
              <div className={labelClass}>Avg Fill Price</div>
              <div className="text-white font-semibold mt-0.5">{formatUsd(order.avgFillPrice)}</div>
            </div>
            <div className={fieldClass}>
              <div className={labelClass}>Venue Order ID</div>
              <div className="text-white font-semibold mt-0.5 break-all">{order.venueOrderId || 'none'}</div>
            </div>
            <div className={fieldClass}>
              <div className={labelClass}>Check Attempts</div>
              <div className="text-white font-semibold mt-0.5">{order.reconciliationAttempts ?? 0}</div>
            </div>
            <div className={fieldClass}>
              <div className={labelClass}>Last Update</div>
              <div className="text-white font-semibold mt-0.5">{formatTime(order.updatedAt)}</div>
            </div>
          </div>

          <div className="bg-[#0c0f17] border border-amber-900/50 rounded-lg p-2.5">
            <div className="text-[10px] text-amber-400 uppercase mb-1">Review Note</div>
            <p className="text-amber-100 whitespace-pre-wrap break-words">{order.reconciliationNote || '—'}</p>
          </div>
        </div>
      ))}

      {clearedOrders.length > 0 && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 bg-[#10141e] border border-[#1b2230] p-4 rounded-xl">
            <div>
              <h3 className="text-sm font-semibold text-white flex items-center gap-2">
                <ShieldAlert className="w-4 h-4 text-blue-400" />
                <span>Cleared Orders: Record Real Outcome</span>
              </h3>
              <p className="text-xs text-[#94a3b8] mt-0.5">
                Record what happened at the venue. A filled outcome books the size so positions and cash match the venue.
              </p>
            </div>
            <span className="text-[10px] font-mono font-bold px-2 py-1 rounded border bg-blue-950 text-blue-300 border-blue-800">
              {clearedOrders.length} AWAITING OUTCOME
            </span>
          </div>

          {clearedOrders.map(order => {
            const input = outcomeInputs[order.id] || { filledSize: String(order.size), avgFillPrice: '' };
            const inputClass = 'w-32 bg-[#0c0f17] border border-[#232d3f] rounded px-2 py-1 text-white text-xs focus:outline-none focus:border-blue-500/60';
            const busy = busyId !== null;
            return (
              <div key={order.id} className="bg-[#10141e] border border-blue-800/60 rounded-xl p-4 space-y-3 font-mono text-xs">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-white font-bold text-sm">{order.symbol}</span>
                    <span className="text-[10px] font-bold px-1.5 py-0.5 rounded border bg-blue-950 text-blue-300 border-blue-800">
                      CLEARED
                    </span>
                    {order.outcome && (
                      <span className="text-[10px] font-bold px-1.5 py-0.5 rounded border bg-[#1b2230] text-[#cbd5e1] border-[#2b3648]">
                        {order.outcome}
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] text-[#94a3b8]">
                    Order {order.id} · Venue {order.venue} · {order.direction} {order.orderType} · Status {order.status} · Size / Filled {order.size} / {order.filledSize}
                  </div>
                </div>

                <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
                  <div className={fieldClass}>
                    <div className={labelClass}>Limit Price</div>
                    <div className="text-white font-semibold mt-0.5">{formatUsd(order.price)}</div>
                  </div>
                  <div className={fieldClass}>
                    <div className={labelClass}>Avg Fill Price</div>
                    <div className="text-white font-semibold mt-0.5">{formatUsd(order.avgFillPrice)}</div>
                  </div>
                  <div className={fieldClass}>
                    <div className={labelClass}>Venue Order ID</div>
                    <div className="text-white font-semibold mt-0.5 break-all">{order.venueOrderId || 'none'}</div>
                  </div>
                  <div className={fieldClass}>
                    <div className={labelClass}>Last Update</div>
                    <div className="text-white font-semibold mt-0.5">{formatTime(order.updatedAt)}</div>
                  </div>
                </div>

                <div className="bg-[#0c0f17] border border-[#1b2230] rounded-lg p-2.5">
                  <div className="text-[10px] text-[#64748b] uppercase mb-1">Review Note</div>
                  <p className="text-[#cbd5e1] whitespace-pre-wrap break-words">{order.reconciliationNote || '—'}</p>
                </div>

                <div className="flex flex-wrap items-end gap-3">
                  <div>
                    <label htmlFor={`outcome-size-${order.id}`} className={labelClass}>Total filled size</label>
                    <input
                      id={`outcome-size-${order.id}`}
                      type="number"
                      min="0"
                      step="any"
                      value={input.filledSize}
                      onChange={(e) => setOutcomeInputs(prev => ({
                        ...prev,
                        [order.id]: { ...input, filledSize: e.target.value }
                      }))}
                      className={inputClass}
                    />
                  </div>
                  <div>
                    <label htmlFor={`outcome-price-${order.id}`} className={labelClass}>Avg fill price</label>
                    <input
                      id={`outcome-price-${order.id}`}
                      type="number"
                      min="0"
                      step="any"
                      value={input.avgFillPrice}
                      onChange={(e) => setOutcomeInputs(prev => ({
                        ...prev,
                        [order.id]: { ...input, avgFillPrice: e.target.value }
                      }))}
                      className={inputClass}
                    />
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      onClick={() => void recordOutcome(order, 'FILLED')}
                      disabled={busy}
                      className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white rounded text-xs font-bold transition-colors cursor-pointer"
                    >
                      {busyId === `${order.id}:FILLED` ? 'Saving…' : 'Record Filled'}
                    </button>
                    <button
                      onClick={() => void recordOutcome(order, 'CANCELLED')}
                      disabled={busy}
                      className="px-3 py-1.5 bg-amber-700 hover:bg-amber-600 disabled:opacity-50 text-white rounded text-xs font-bold transition-colors cursor-pointer"
                    >
                      {busyId === `${order.id}:CANCELLED` ? 'Saving…' : 'Record Cancelled'}
                    </button>
                    <button
                      onClick={() => void recordOutcome(order, 'IGNORED')}
                      disabled={busy}
                      className="px-3 py-1.5 bg-[#1b2230] hover:bg-[#243044] disabled:opacity-50 text-[#cbd5e1] border border-[#2b3648] rounded text-xs font-bold transition-colors cursor-pointer"
                    >
                      {busyId === `${order.id}:IGNORED` ? 'Saving…' : 'Record Ignored'}
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
