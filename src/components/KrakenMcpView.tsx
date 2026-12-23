/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useState } from 'react';
import { AlertTriangle, RefreshCw, ShieldCheck, Waves } from 'lucide-react';

interface IMcpStatus {
  command: string;
  services: string[];
  connected: boolean;
  serverInfo: { name?: string; version?: string } | null;
  toolCount: number;
  lastError: string | null;
}

interface IMcpTool {
  name: string;
  title?: string;
  description: string;
  readOnly: boolean;
  destructive: boolean;
  callable: boolean;
}

interface ITickerRow {
  pair: string;
  last: number;
  bid: number;
  ask: number;
  high24h: number;
  low24h: number;
  vwap24h: number;
  volume24h: number;
  changePct: number;
}

const formatNumber = (value: number, digits: number): string => {
  if (!Number.isFinite(value)) return '—';
  return value.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });
};

export const KrakenMcpView: React.FC = () => {
  const [status, setStatus] = useState<IMcpStatus | null>(null);
  const [tools, setTools] = useState<IMcpTool[]>([]);
  const [loading, setLoading] = useState(true);
  const [bridgeError, setBridgeError] = useState<string | null>(null);
  const [pair, setPair] = useState('BTC/USD');
  const [apiToken, setApiToken] = useState(() => {
    try {
      return sessionStorage.getItem('pm_api_auth_token') || '';
    } catch {
      return '';
    }
  });
  const [ticker, setTicker] = useState<ITickerRow | null>(null);
  const [tickerLoading, setTickerLoading] = useState(false);
  const [tickerError, setTickerError] = useState<string | null>(null);

  const loadStatus = async () => {
    setLoading(true);
    setBridgeError(null);
    try {
      const statusRes = await fetch('/api/kraken/mcp/status');
      if (!statusRes.ok || !statusRes.headers.get('content-type')?.includes('application/json')) {
        throw new Error('Bridge API not available');
      }
      const nextStatus: IMcpStatus = await statusRes.json();
      setStatus(nextStatus);

      if (nextStatus.connected) {
        const toolsRes = await fetch('/api/kraken/mcp/tools');
        const toolsJson = await toolsRes.json();
        setTools(Array.isArray(toolsJson.tools) ? toolsJson.tools : []);
      } else {
        setTools([]);
      }
    } catch {
      setStatus(null);
      setTools([]);
      setBridgeError('The Kraken MCP bridge API is not reachable. Start the full app with npm start.');
    } finally {
      setLoading(false);
    }
  };

  const loadTicker = async (targetPair?: string) => {
    const wanted = (targetPair ?? pair).trim().toUpperCase();
    if (!wanted) return;
    const token = apiToken.trim();
    if (!token) {
      setTicker(null);
      setTickerError('Enter the server API token to fetch live Kraken prices.');
      return;
    }
    setTickerLoading(true);
    setTickerError(null);
    try {
      const res = await fetch('/api/kraken/mcp/call', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': token },
        body: JSON.stringify({ name: 'kraken_ticker', arguments: { pairs: [wanted] } })
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json.message || `Ticker request failed (${res.status})`);
      }
      const data: Record<string, any> = json.data || {};
      const key = Object.keys(data)[0];
      const row = key ? data[key] : null;
      if (!row) {
        throw new Error(`No ticker data returned for ${wanted}.`);
      }
      const last = Number(row.last_price);
      const open = Number(row.open);
      setTicker({
        pair: key,
        last,
        bid: Number(row.bid_price),
        ask: Number(row.ask_price),
        high24h: Number(row.high_24h),
        low24h: Number(row.low_24h),
        vwap24h: Number(row.vwap_24h),
        volume24h: Number(row.volume_24h),
        changePct: open > 0 ? ((last - open) / open) * 100 : 0
      });
    } catch (err: any) {
      setTicker(null);
      setTickerError(err?.message || 'Ticker request failed.');
    } finally {
      setTickerLoading(false);
    }
  };

  useEffect(() => {
    void loadStatus();
  }, []);

  useEffect(() => {
    if (status?.connected && apiToken.trim()) {
      void loadTicker('BTC/USD');
    }
  }, [status?.connected]);

  const callableCount = tools.filter(t => t.callable).length;
  const priceDigits = ticker && ticker.last < 10 ? 4 : 2;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4 bg-[#10141e] border border-[#1b2230] p-4 rounded-xl">
        <div>
          <h2 className="text-base font-semibold text-white flex items-center gap-2">
            <Waves className="w-5 h-5 text-cyan-400" />
            <span>Kraken MCP Bridge</span>
          </h2>
          <p className="text-xs text-[#94a3b8] mt-0.5">
            Reads live Kraken data through the local kraken-mcp server. The bridge allows read-only tools only.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <span className={`text-[10px] font-mono font-bold px-2 py-1 rounded border ${
            loading
              ? 'bg-slate-900 text-slate-300 border-slate-700'
              : status?.connected
              ? 'bg-emerald-950 text-emerald-300 border-emerald-800'
              : 'bg-amber-950 text-amber-300 border-amber-800'
          }`}>
            {loading ? 'CHECKING' : status?.connected ? 'CONNECTED' : 'OFFLINE'}
          </span>
          <button
            onClick={() => void loadStatus()}
            disabled={loading}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-mono bg-[#101726] hover:bg-[#162136] disabled:opacity-50 border border-[#232d3f] rounded-lg text-[#cbd5e1] hover:text-white transition-colors cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {bridgeError && (
        <div className="flex items-start gap-2 bg-rose-950/30 border border-rose-800/60 text-rose-200 text-xs rounded-xl p-3">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{bridgeError}</span>
        </div>
      )}

      {status && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <div className="bg-[#10141e] border border-[#1b2230] rounded-xl p-4 space-y-3 font-mono text-xs">
            <h3 className="text-sm font-semibold text-white">MCP Server</h3>
            <div className="space-y-2 text-[#94a3b8]">
              <div className="flex items-center justify-between gap-2">
                <span>Server</span>
                <span className="text-white">
                  {status.serverInfo ? `${status.serverInfo.name || 'kraken-cli'} ${status.serverInfo.version || ''}`.trim() : '—'}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span>Services</span>
                <span className="text-white">{status.services.join(', ') || '—'}</span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span>Read-only tools</span>
                <span className="text-emerald-400 font-bold">{callableCount}</span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span>Total tools</span>
                <span className="text-white">{status.toolCount}</span>
              </div>
            </div>

            {!status.connected && (
              <div className="p-2.5 rounded-lg bg-amber-950/30 border border-amber-800/50 text-amber-200 space-y-1.5 font-mono text-[11px]">
                <p className="font-bold">kraken-mcp is not connected.</p>
                {status.lastError && <p className="break-words">{status.lastError}</p>}
                <p className="text-amber-200/80">
                  Install kraken-cli so kraken-mcp is on PATH, then set KRAKEN_MCP_COMMAND if it lives elsewhere.
                </p>
                <code className="block bg-[#080a0f] border border-amber-900/50 rounded p-2 text-[10px] break-all text-amber-100">
                  curl --proto '=https' --tlsv1.2 -LsSf https://github.com/krakenfx/kraken-cli/releases/latest/download/kraken-cli-installer.sh | sh
                </code>
              </div>
            )}
          </div>

          <div className="bg-[#10141e] border border-[#1b2230] rounded-xl p-4 space-y-3 font-mono text-xs lg:col-span-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-white">Live Kraken Ticker (kraken_ticker)</h3>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void loadTicker();
                }}
                className="flex items-center gap-2"
              >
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
                  className="w-28 bg-[#0c0f17] border border-[#232d3f] rounded px-2 py-1 text-white text-xs focus:outline-none focus:border-cyan-500/60"
                />
                <input
                  list="kraken-mcp-pairs"
                  value={pair}
                  onChange={(e) => setPair(e.target.value)}
                  placeholder="BTC/USD"
                  className="w-28 bg-[#0c0f17] border border-[#232d3f] rounded px-2 py-1 text-white text-xs focus:outline-none focus:border-cyan-500/60"
                />
                <datalist id="kraken-mcp-pairs">
                  <option value="BTC/USD" />
                  <option value="ETH/USD" />
                  <option value="SOL/USD" />
                  <option value="XRP/USD" />
                  <option value="DOGE/USD" />
                </datalist>
                <button
                  type="submit"
                  disabled={tickerLoading || !status.connected}
                  className="px-3 py-1 bg-cyan-600 hover:bg-cyan-500 disabled:opacity-50 text-white rounded text-xs font-bold transition-colors cursor-pointer"
                >
                  {tickerLoading ? 'Fetching…' : 'Fetch Ticker'}
                </button>
              </form>
            </div>

            {tickerError && (
              <div className="flex items-start gap-2 bg-rose-950/30 border border-rose-800/60 text-rose-200 rounded-lg p-2.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span>{tickerError}</span>
              </div>
            )}

            {!ticker && !tickerError && (
              <p className="text-[#64748b] text-[11px]">
                {!apiToken.trim()
                  ? 'Enter the server API token to fetch live Kraken prices.'
                  : status.connected
                  ? 'Fetching live Kraken prices…'
                  : 'Connect kraken-mcp to fetch live prices.'}
              </p>
            )}

            {ticker && (
              <div className="space-y-3">
                <div className="flex items-baseline gap-2">
                  <span className="text-white font-bold text-lg">{ticker.pair}</span>
                  <span className="text-cyan-400 font-bold text-lg">{formatNumber(ticker.last, priceDigits)}</span>
                  <span className={`text-xs font-bold ${ticker.changePct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                    {ticker.changePct >= 0 ? '+' : ''}{ticker.changePct.toFixed(2)}% today
                  </span>
                </div>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
                  {[
                    { label: 'Bid', value: formatNumber(ticker.bid, priceDigits) },
                    { label: 'Ask', value: formatNumber(ticker.ask, priceDigits) },
                    { label: '24h High', value: formatNumber(ticker.high24h, priceDigits) },
                    { label: '24h Low', value: formatNumber(ticker.low24h, priceDigits) },
                    { label: '24h VWAP', value: formatNumber(ticker.vwap24h, priceDigits) },
                    { label: '24h Volume', value: `${formatNumber(ticker.volume24h, 2)} ${ticker.pair.split('/')[0]}` }
                  ].map(item => (
                    <div key={item.label} className="bg-[#0c0f17] border border-[#1b2230] rounded-lg p-2">
                      <div className="text-[10px] text-[#64748b] uppercase">{item.label}</div>
                      <div className="text-white font-semibold mt-0.5 break-words">{item.value}</div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {status?.connected && tools.length > 0 && (
        <div className="bg-[#10141e] border border-[#1b2230] rounded-xl p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-white flex items-center gap-1.5">
              <ShieldCheck className="w-4 h-4 text-emerald-400" />
              <span>Kraken MCP Tools</span>
            </h3>
            <span className="text-[11px] font-mono text-[#94a3b8]">
              {callableCount} read-only of {tools.length} tools can be called
            </span>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2 max-h-80 overflow-y-auto font-mono text-xs">
            {tools.map(tool => (
              <div key={tool.name} className="p-2 bg-[#0c0f17] border border-[#1b2230] rounded">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-white font-semibold truncate">{tool.name}</span>
                  <span className={`text-[10px] font-bold px-1.5 py-0.2 rounded border shrink-0 ${
                    tool.callable
                      ? 'bg-emerald-950 text-emerald-300 border-emerald-800'
                      : 'bg-amber-950 text-amber-300 border-amber-800'
                  }`}>
                    {tool.callable ? 'CALLABLE' : 'BLOCKED'}
                  </span>
                </div>
                <p className="text-[11px] text-[#94a3b8] mt-1">{tool.description}</p>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
