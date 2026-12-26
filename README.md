# PolyMaster Quantum - Unified Master Trading & Prediction Market Engine

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](LICENSE)
[![Status: Production-Ready](https://img.shields.io/badge/Status-Production--Ready-emerald.svg)]()
[![Type: Quantitative-Terminal](https://img.shields.io/badge/Architecture-Modular-indigo.svg)]()
[![Tests: 22 Passed](https://img.shields.io/badge/Tests-22%20Passed-brightgreen.svg)]()

> **Institutional-grade quantitative multi-strategy trading engine unifying PredictEngine, PolyCop, Polycool, PolyGun, TurbineFi, Stand, Fireplace, FORS Market, PolyClaw, and PolyBot into one risk-governed platform.**

---

## 1. System Overview & Execution Lifecycle

PolyMaster Quantum strictly implements an authoritative multi-stage execution pipeline:

```
[ Market Data Bus (Multi-Venue Normalizer & Public Live Feed) ]
           │
           ├─► [ Multi-Strategy Engine (16 Strategies) ]
           ├─► [ Real-Time Market Scanner (Ranked by EV) ]
           ├─► [ Arbitrage Engine (True Executable Net Spread) ]
           ├─► [ Flash-Loan Module (Atomic Pre-Flight Sim) ]
           ├─► [ Logical Hedge Engine (PolyClaw Formal Implication) ]
           │
           ▼
[ Master Signal Engine (Multi-Factor Scoring & Regime Fit) ]
           │
           ▼
[ Portfolio Context & Covariance Engine ]
           │
           ▼
[ HARD PRE-TRADE RISK ENGINE (Supreme Gatekeeper) ] ──► [ REJECT / BLOCKED ]
           │ (Approved)
           ▼
[ Smart Order Router (FORS Market Depth Splitter) ]
           │
           ├─► [ PAPER MODE: Sandboxed Execution & Orderbook Fill Simulation ]
           └─► [ LIVE MODE: Real Venue Adapters (Polymarket CLOB / Kalshi / Solana) ]
                     │
                     ▼
           [ Order Confirmation / Acknowledgement ]
                     │
                     ├─► [ Partial / Full Fill Processing ]
                     ├─► [ Position & P&L Real-time Update ]
                     ├─► [ Durable WAL & Database Persistence ]
                     └─► [ Telemetry, Audit Logs & Metrics Update ]
```

---

## 2. Real Venue Adapters & Fail-Safe Architecture

PolyMaster Quantum enforces strict separation between **PAPER** and **LIVE** modes:

1. **Polymarket CLOB Adapter** (`/src/execution/adapters/polymarketClobAdapter.ts`):
   - Direct integration with Polymarket Central Limit Order Book (`https://clob.polymarket.com`).
   - Requires `POLYMARKET_API_KEY`, `POLYMARKET_API_SECRET`, `POLYMARKET_PASSPHRASE`, and `POLYMARKET_PRIVATE_KEY`.
   - Signs orders with EIP-712 (`Polymarket CTF Exchange`, chain 137) and signs every API request with L2 HMAC-SHA256 headers.
   - Optional: `POLYMARKET_FUNDER_ADDRESS`, `POLYMARKET_SIGNATURE_TYPE` (0 EOA, 1 proxy, 2 safe), `POLYMARKET_CHAIN_ID` (137 or 80002), `POLYMARKET_NEG_RISK=true`.
   - Symbols from the live Polymarket feed (`POLY:<slug>`) are mapped to both CLOB token IDs from Gamma data: YES and NO. Live orders choose the outcome with `outcome: 'YES' | 'NO'` (default `YES`), through the YES/NO selector in the Orderbook manual order ticket (which previews the token ID that will be signed), or through `POST /api/orders` with the `outcome` field. If a token is not in the live map yet, the adapter looks the slug up on the Gamma API. A plain numeric symbol (`POLY:<tokenId>`) is used as-is for the selected outcome. YES and NO positions are tracked separately, and closing a position uses its stored outcome so the same token is signed.
   - **Fail-Safe Gate**: If credentials are not configured, live orders are rejected immediately with `[LIVE_EXECUTION_BLOCKED]`. Missing credentials are never simulated.
2. **Kalshi CFTC-Regulated Adapter** (`/src/execution/adapters/kalshiAdapter.ts`):
   - Direct integration with Kalshi Trade API v2 (`https://external-api.kalshi.com/trade-api/v2`; demo: `https://external-api.demo.kalshi.co/trade-api/v2`).
   - Uses the V2 order endpoints: `POST /portfolio/events/orders` to create orders and `DELETE /portfolio/events/orders/{order_id}` to cancel. Single-order status uses `GET /portfolio/orders/{order_id}`.
   - Requires `KALSHI_API_KEY` and `KALSHI_RSA_PRIVATE_KEY` (PKCS#8 PEM).
   - Signs every request with RSA-PSS/SHA-256 headers (`KALSHI-ACCESS-KEY`, `KALSHI-ACCESS-TIMESTAMP`, `KALSHI-ACCESS-SIGNATURE`).
3. **Solana DEX Swap Adapter** (`/src/execution/adapters/solanaAdapter.ts`):
   - Uses the Jupiter Swap API (`JUPITER_API_URL`, default `https://lite-api.jup.ag/swap/v1`) to get a quote and build a transaction. Signs the transaction with `SOLANA_PRIVATE_KEY` and sends it through `SOLANA_RPC_URL`.
   - Requires `SOLANA_PRIVATE_KEY` (base58 secret key or JSON byte array).
   - Symbols use token names or mint addresses, for example `SOLANA:SOL/USDC`, `SOLANA:BONK/USDC`, or `SOLANA:<mint>/USDC`.
4. **Live Public Venue Feed** (`/src/data/liveVenueFeed.ts`):
   - Polls and streams real public YES and NO outcome prices, depth, and volume from Polymarket Gamma API. Each outcome quote marks its matching position, so NO positions update with NO prices.
   - Bounded exponential backoff with jitter on reconnects (1000ms - 30000ms).
   - Stale market quote filtration (quotes older than 3000ms rejected).

---

## 3. Supported Trading Strategies

1. **Trend Following** (`trend_following`): Dual EMA cross with ADX trend filter.
2. **Momentum** (`momentum`): RSI divergence + volume acceleration breakout.
3. **Mean Reversion** (`mean_reversion`): Bollinger Bands $2.2\sigma$ with VWAP reversion.
4. **Market Making** (`market_making`): Avellaneda-Stoikov micro-price quoting.
5. **Cross-Venue Arbitrage** (`cross_venue_arb`): Polymarket vs Kalshi vs CEX price discrepancies.
6. **Funding Rate Arbitrage** (`funding_arb`): Cash & Carry (Spot Long + Perp Short).
7. **Prediction Market Probabilities** (`pred_market_prob`): Calibrated Bayesian odds convexities.
8. **Whale Activity & Smart Money** (`whale_activity`): PolyCop/Stand style wallet tracking with price degradation guards.
9. **Logical Hedge Implication** (`logical_hedge`): PolyClaw style truth-table state exhaustion.
10. **Orderbook Imbalance** (`orderbook_imbalance`): Microstructure L2 depth skew momentum.
11. **Natural-Language Compiled** (`nl_compiled`): User prompts compiled into executable AST.
12. **Solana LP Sub-Slot Sniper** (`solana_lp_sniper`): Jito tip optimization, volume velocity histogram, dynamic pool explorer.
13. **Novig 0% Vig Engine** (`novig_arbitrage`): Cross-venue zero-fee peer-to-peer matching.

---

## 4. Hard Risk Engine & Quadruple Safety Architecture

- **Max Order Size**: Defaults to $25,000 per order. Live orders also require a positive price.
- **Max Risk Per Trade**: Defaults to 1.5% of equity (stops position sizing from over-allocating). Orders over this cap are resized before signing when no other rule fails.
- **Max Daily Loss Limit**: 3.0% 24h loss ceiling halts all new position opening.
- **Max Drawdown Limit**: 10.0% peak-to-trough high-water mark drawdown cap.
- **Max Leverage**: 3.0x maximum gross portfolio exposure.
- **Max Venue & Strategy Exposure**: Caps single venue to 35% and single strategy to 25%.
- **Slippage & Spread Cutoffs**: Blocks orders if spread exceeds 50 bps or slippage exceeds 30 bps.
- **Liquidity Floor**: Minimum $15,000 USD depth in top 5 book levels.
- **Pre-Signing Gate**: Before any live order is signed, the engine and the venue adapter check the live cash balance, kill switch, circuit breaker, max order size, and risk limits against the live portfolio container. A failed check returns `[LIVE_ORDER_SAFETY_REJECTED]` and the order is not signed.
- **Live Response Handling**: Rejected orders never change the portfolio. Resting orders wait as `SUBMITTED` with no position. Partial fills update the portfolio for the filled size only. A timeout, dropped connection, or fill status without a valid size or price leaves the order `PENDING` with `[EXCHANGE_UNCONFIRMED]`. A background reconciliation worker checks `PENDING` and unconfirmed live orders with the venue, books confirmed fills, and marks orders it cannot resolve with `[MANUAL_REVIEW]` after 3 attempts or immediately when no venue order ID is stored. At startup the server restores saved `PENDING` and unconfirmed orders from the ledger so the worker can check them after a restart. Orders flagged for manual review appear in the **Order Review** tab with their review note. An operator can clear the flag with the server API token; this pauses auto-reconciliation for that order.
- **Emergency Kill Switch**: Instantly pauses entries, cancels working live orders at the venue, and closes live positions with reduce-only orders in the opposite direction. Paper positions are flattened locally. A close that fails or stays unconfirmed leaves the position open in the app, marks it as `CLOSE FAILED` in the positions table, and logs the failure. While the kill switch is active, the app retries failed live closes with a delay between tries until the position is flat or the retry limit is reached.
- **Zero-Capital Guard**: Live accounts start strictly at $0.00; live order placement without deposited capital is rejected.
- **Idempotency Guard**: Rejects duplicate identical order submissions within a 1500ms sliding window.

---

## 5. Quickstart & Commands

### Development Server:
```bash
npm install
npm run dev
# Running on http://localhost:3000
```

### Full-Stack Production Server:
```bash
npm run build
npm start
# Express full-stack backend running on http://0.0.0.0:3000
```

### Run All 22 Verification Tests:
```bash
npm test
# Executes cliTestRunner verifying unit, failure, integration, and backtesting suites
```

### Typecheck & Lint:
```bash
npm run lint
```

### Health & Readiness Endpoints:
```bash
# Liveness
curl http://localhost:3000/healthz

# Readiness
curl http://localhost:3000/readyz

# Prometheus Metrics
curl http://localhost:3000/metrics

# Venue Credential Status (Safe - never exposes secrets)
curl http://localhost:3000/api/venues
```

---

## 6. Docker Deployment

### Single-Command Production Run:
```bash
docker compose up -d --build
```

### Verify Container Status & Logs:
```bash
docker compose ps
docker compose logs -f polymaster-engine
```

### Production Health Check:
The container automatically monitors `http://localhost:3000/healthz` every 30s.

---

## 7. Rollback Procedure

If a deployed version experiences unexpected exchange errors or regression:
1. Trigger Emergency Kill Switch via API:
   ```bash
   curl -X POST http://localhost:3000/api/kill-switch -H "Content-Type: application/json" -d '{"active": true}'
   ```
2. Revert Docker container to previous commit:
   ```bash
   git checkout HEAD~1
   docker compose up -d --build
   ```
3. State recovery: The durable WAL ledger (`./data/ledger.json`) saves live positions, cash, and P&L. At boot the server restores that snapshot and reconciles live positions and balances with configured venue APIs. Unsupported or unreachable venues keep the restored positions visible.

---

## 8. Kraken MCP Bridge

The **Kraken MCP** tab reads live Kraken market data through Kraken's local MCP server (`kraken-mcp` from [kraken-cli](https://github.com/krakenfx/kraken-cli)). The Express server starts `kraken-mcp` over stdio and exposes these endpoints:

- `GET /api/kraken/mcp/status` — connection state, server version, services and tool count.
- `GET /api/kraken/mcp/tools` — tools listed by the MCP server, marked callable or blocked.
- `POST /api/kraken/mcp/call` — body `{ "name": "kraken_ticker", "arguments": { "pairs": ["BTC/USD"] } }`. Rate-limited and **read-only tools only**. Order placement, withdrawals and destructive tools are blocked by the bridge.

Setup:

```bash
# 1. Install kraken-cli (adds kraken-mcp to PATH)
curl --proto '=https' --tlsv1.2 -LsSf https://github.com/krakenfx/kraken-cli/releases/latest/download/kraken-cli-installer.sh | sh

# 2. Start the full app with the API server (not vite alone)
npm start
```

Optional env vars: `KRAKEN_MCP_COMMAND` (default `kraken-mcp`) and `KRAKEN_MCP_SERVICES` (default `market,paper`). No Kraken API key is needed for the read-only tools.

---

## 9. Performance & Risk Disclaimer

**Past or simulated performance is not a guarantee of future live trading results.** Markets can experience black swan events, regulatory changes, and catastrophic liquidity freezes. Always deploy risk-controlled capital and maintain strict loss cutoffs.
