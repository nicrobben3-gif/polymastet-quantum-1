# PolyMaster Quantum - REST & WebSocket API Reference

Sensitive POST endpoints (`POST /api/orders`, `POST /api/orders/:id/clear-manual-review`, `POST /api/kill-switch`, `POST /api/kraken/mcp/call`) require a server API token. Send `Authorization: Bearer <API_AUTH_TOKEN>` or `X-API-Key: <API_AUTH_TOKEN>`. If `API_AUTH_TOKEN` is not set on the server, these endpoints return 503. Missing or wrong tokens return 401.

## 1. REST API Endpoints

### System & Health
- `GET /api/health` - System health, database connection, exchange ping status.
- `GET /api/status` - Current execution mode (`BACKTEST` | `PAPER` | `LIVE`), active strategies, circuit breaker status.
- `POST /api/kill-switch` - Emergency kill switch toggle (`{ "active": true | false }`). The action is written to the operator audit trail.
- `GET /api/operator-audit` - Recent operator actions, newest first. Each entry has a time (`timestamp`), a `source`, and an `action` (`CLEAR_MANUAL_REVIEW`, `RECORD_ORDER_OUTCOME`, `KILL_SWITCH_ENGAGE`, `KILL_SWITCH_RELEASE`, `MANUAL_ORDER_SUBMIT`). Use `?limit=` to set the count (default 100, max 500).
  Operator actions record the source from the `X-Operator-Source` request header or `body.source`; the default source is `api`.

### Portfolio & Positions
- `GET /api/portfolio` - Portfolio equity, margin, cash balance, unrealized/realized P&L.
- `GET /api/positions` - List of open positions with mark price, entry price, liquidation price, P&L.
- `POST /api/positions/close` - Close specific position or all positions.

### Orders & Execution
- `GET /api/orders` - Active working orders, fills, cancel records.
- `POST /api/orders` - Submit new order (passes through Hard Risk Engine). For Polymarket, set optional `outcome` to `YES` or `NO` (default `YES`).
- `DELETE /api/orders/:id` - Cancel specific order.
- `POST /api/orders/:id/clear-manual-review` - Clear the manual review flag on an order after an operator has acted on it. The order stays in the ledger and auto-reconciliation is paused for it. Returns 404 if the order is not found and 409 if it is not flagged.
- `POST /api/orders/:id/record-outcome` - Record the real outcome of a cleared order. Body: `{ "outcome": "FILLED" | "CANCELLED" | "IGNORED" }`. For `FILLED`, send `filledSize` (total filled size, greater than 0 and no more than the order size), and optionally `avgFillPrice` (default: the order average fill price or limit price) and `feeUsd`. The new fill size is booked so positions and cash match the venue. `CANCELLED` sets the order status to `CANCELED`. `IGNORED` leaves the status unchanged. All three pause auto-reconciliation and write a `RECORD_ORDER_OUTCOME` entry to the operator audit trail. Returns 400 for an invalid outcome, size, or price, 404 if the order is not found, and 409 if the order is not cleared or already has an outcome.

### Strategies & Signals
- `GET /api/strategies` - Catalog of 16 strategies with status, weights, parameters, win rate, Sharpe.
- `PATCH /api/strategies/:id` - Enable/disable strategy, update weight or parameters.
- `GET /api/signals` - Real-time aggregated master signals feed with EV and confidence.

### Market Scanner & Arbitrage
- `GET /api/scanner/opportunities` - Real-time scanned opportunities ranked by EV and liquidity.
- `GET /api/arbitrage/opportunities` - Cross-venue arbitrage spreads with true net edge calculations.
- `POST /api/flashloan/simulate` - Simulate blockchain flash-loan arbitrage route.

### AI & Strategy Compiler
- `POST /api/ai/compile` - Compile natural language trading prompt into validated DSL.
- `POST /api/ai/hedge` - Compute formal implication hedge matrix ($P \implies Q$).

---

## 2. WebSocket Streams (`ws://localhost:3000/ws`)

### Subscriptions:
```json
{ "action": "subscribe", "channels": ["ticker", "orderbook", "signals", "trades", "risk_alerts"] }
```
- `channel: orderbook` - L2 delta updates with micro-price and imbalance.
- `channel: signals` - New master signals emitted from engine.
- `channel: trades` - Real-time trade fills and copy trader executions.
- `channel: risk_alerts` - Immediate notification of circuit breakers or limit rejections.
