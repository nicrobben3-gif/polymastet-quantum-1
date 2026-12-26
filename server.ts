/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import express, { Request, Response, NextFunction } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { globalLogger } from './src/observability/logger';
import { globalMetrics } from './src/observability/metrics';
import { globalOrchestrator } from './src/core/orchestrator';
import { globalPortfolio } from './src/portfolio/portfolioEngine';
import { globalExecutionEngine } from './src/execution/executionEngine';
import { globalDbPool } from './src/db/dbPool';
import { globalTelegramNotifier } from './src/observability/telegramAlerts';
import { globalVenueRegistry } from './src/execution/adapters/venueRegistry';
import { globalLiveVenueFeed } from './src/data/liveVenueFeed';
import { globalKrakenMcp } from './src/kraken/krakenMcpClient';
import { checkApiRequestAuth } from './src/auth/apiAuth';
import { reconcileLivePortfolioWithVenues } from './src/portfolio/liveReconciliation';
import { globalOrderReconciliationWorker } from './src/execution/orderReconciliationWorker';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = '0.0.0.0';
const isProduction = process.env.NODE_ENV === 'production';

// Strict body parsing with size limitation to prevent memory exhaustion
app.use(express.json({ limit: '512kb' }));
app.use(express.urlencoded({ extended: true, limit: '512kb' }));

// In-memory sliding window rate limiter for API protection
interface IRateLimitBucket {
  count: number;
  resetTime: number;
}
const rateLimitMap: Map<string, IRateLimitBucket> = new Map();

function apiRateLimiter(maxRequests: number, windowMs: number) {
  return (req: Request, res: Response, next: NextFunction) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const key = `${ip}_${req.baseUrl || req.path}`;
    const now = Date.now();

    let bucket = rateLimitMap.get(key);
    if (!bucket || now > bucket.resetTime) {
      bucket = { count: 1, resetTime: now + windowMs };
      rateLimitMap.set(key, bucket);
    } else {
      bucket.count++;
      if (bucket.count > maxRequests) {
        return res.status(429).json({
          success: false,
          error: 'RATE_LIMIT_EXCEEDED',
          message: `Too many requests. Rate limit is ${maxRequests} requests per ${windowMs / 1000}s.`,
          retryAfterSec: Math.ceil((bucket.resetTime - now) / 1000)
        });
      }
    }
    next();
  };
}

// Where an operator action came from. Use the X-Operator-Source header or body.source, else "api".
function getOperatorSource(req: Request): string {
  const bodySource = req.body && typeof req.body.source === 'string' ? req.body.source : '';
  const clean = String(req.header('x-operator-source') || bodySource || 'api').trim().slice(0, 64);
  return clean || 'api';
}

// Server-side gate for sensitive POST endpoints. The browser login is not checked by the server.
function requireApiToken(req: Request, res: Response, next: NextFunction) {
  const auth = checkApiRequestAuth(req);
  if (auth.allowed) return next();
  globalLogger.warn(`[API_AUTH] Denied ${req.method} ${req.path}: ${auth.code}`);
  return res.status(auth.status || 401).json({
    success: false,
    error: auth.code,
    message: auth.message
  });
}

// Security headers & Request tracking
app.use((req: Request, res: Response, next: NextFunction) => {
  const reqId = (req.headers['x-request-id'] as string) || `REQ_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  res.setHeader('X-Request-Id', reqId);
  (req as any).requestId = reqId;

  // OWASP security headers compatible with iframe embedding
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');

  const start = Date.now();
  res.on('finish', () => {
    const duration = Date.now() - start;
    if (req.path.startsWith('/api') || req.path.startsWith('/health')) {
      globalLogger.info(`${req.method} ${req.path} -> ${res.statusCode} (${duration}ms)`, undefined, reqId);
    }
  });

  next();
});

// -----------------------------------------------------------------------------
// HEALTH & OBSERVABILITY ENDPOINTS
// -----------------------------------------------------------------------------
app.get('/healthz', (_req: Request, res: Response) => {
  res.status(200).json({
    status: 'ok',
    uptimeSec: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
    service: 'polymaster-quantum'
  });
});

app.get('/livez', (_req: Request, res: Response) => {
  res.status(200).json({ status: 'alive' });
});

app.get('/readyz', (_req: Request, res: Response) => {
  const status = globalOrchestrator.getStatus();
  const dbHealth = globalDbPool.getHealth();
  const isReady = dbHealth.healthy && !status.killSwitchActive;

  if (isReady) {
    res.status(200).json({
      status: 'ready',
      mode: status.mode,
      engineState: status.state,
      dbHealthy: dbHealth.healthy,
      ledgerLastSavedAt: dbHealth.lastSavedAt,
      killSwitchActive: status.killSwitchActive
    });
  } else {
    res.status(503).json({
      status: 'unready',
      reason: status.killSwitchActive ? 'KILL_SWITCH_ACTIVE' : 'DB_UNHEALTHY',
      ledgerSaveError: dbHealth.lastSaveError
    });
  }
});

app.get('/metrics', (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'text/plain; version=0.0.4');
  res.send(globalMetrics.toPrometheusFormat());
});

// -----------------------------------------------------------------------------
// REST API ENDPOINTS
// -----------------------------------------------------------------------------
app.get('/api/status', (_req: Request, res: Response) => {
  res.json({
    ...globalOrchestrator.getStatus(),
    db: globalDbPool.getHealth(),
    metrics: globalMetrics.getSnapshot(),
    liveFeed: globalLiveVenueFeed.getStatus()
  });
});

app.get('/api/venues', (_req: Request, res: Response) => {
  res.json({
    venues: globalVenueRegistry.getAllStatuses(),
    liveTradingEnabled: globalExecutionEngine.isLiveMode(),
    liveTradingEnvEnabled: process.env.LIVE_TRADING_ENABLED === 'true',
    tradingMode: globalOrchestrator.getStatus().mode
  });
});

app.get('/api/portfolio', (_req: Request, res: Response) => {
  res.json(globalPortfolio.getState());
});

app.get('/api/positions', (_req: Request, res: Response) => {
  res.json(globalPortfolio.getPositions());
});

app.get('/api/orders', (_req: Request, res: Response) => {
  res.json(globalExecutionEngine.getOrders());
});

app.post('/api/orders/:id/clear-manual-review', apiRateLimiter(20, 10000), requireApiToken, async (req: Request, res: Response) => {
  const result = await globalExecutionEngine.clearManualReview(req.params.id, getOperatorSource(req));
  if (result.success) return res.json(result);
  return res.status(result.code === 'ORDER_NOT_FOUND' ? 404 : 409).json(result);
});

app.post('/api/orders/:id/record-outcome', apiRateLimiter(20, 10000), requireApiToken, async (req: Request, res: Response) => {
  const rawOutcome = String(req.body?.outcome || '').toUpperCase();
  if (rawOutcome !== 'FILLED' && rawOutcome !== 'CANCELLED' && rawOutcome !== 'IGNORED') {
    return res.status(400).json({ success: false, code: 'INVALID_OUTCOME', message: 'Outcome must be FILLED, CANCELLED, or IGNORED.' });
  }
  const result = await globalExecutionEngine.recordOperatorOutcome(
    req.params.id,
    rawOutcome,
    {
      filledSize: req.body?.filledSize !== undefined ? Number(req.body.filledSize) : undefined,
      avgFillPrice: req.body?.avgFillPrice !== undefined ? Number(req.body.avgFillPrice) : undefined,
      feeUsd: req.body?.feeUsd !== undefined ? Number(req.body.feeUsd) : undefined
    },
    getOperatorSource(req)
  );
  if (result.success) return res.json(result);
  if (result.code === 'ORDER_NOT_FOUND') return res.status(404).json(result);
  if (result.code === 'INVALID_FILLED_SIZE' || result.code === 'INVALID_PRICE') return res.status(400).json(result);
  return res.status(409).json(result);
});

app.get('/api/operator-audit', (req: Request, res: Response) => {
  const rawLimit = Number(req.query.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(500, Math.floor(rawLimit)) : 100;
  res.json(globalDbPool.getOperatorAudit(limit));
});

app.get('/api/audit', (_req: Request, res: Response) => {
  res.json(globalOrchestrator.runQuadrupleSafetyAudit());
});

// Trading endpoint with strict schema validation and rate limiting
app.post('/api/orders', apiRateLimiter(20, 10000), requireApiToken, async (req: Request, res: Response) => {
  try {
    const { symbol, venue, direction, orderType, outcome, size, price, stopPrice, takeProfitPrice, clientOrderId } = req.body;
    
    // Strict Input Validation
    if (!symbol || typeof symbol !== 'string' || symbol.length > 80) {
      return res.status(400).json({ success: false, message: 'Invalid or missing symbol parameter' });
    }
    if (!venue || typeof venue !== 'string') {
      return res.status(400).json({ success: false, message: 'Invalid or missing venue parameter' });
    }
    if (direction !== 'BUY' && direction !== 'SELL') {
      return res.status(400).json({ success: false, message: 'Invalid direction parameter. Must be BUY or SELL.' });
    }
    const parsedSize = parseFloat(size);
    if (isNaN(parsedSize) || parsedSize <= 0) {
      return res.status(400).json({ success: false, message: 'Size must be a positive number' });
    }
    let parsedOutcome: 'YES' | 'NO' | undefined;
    if (outcome !== undefined && outcome !== null && outcome !== '') {
      const normalizedOutcome = String(outcome).toUpperCase();
      if (normalizedOutcome !== 'YES' && normalizedOutcome !== 'NO') {
        return res.status(400).json({ success: false, message: 'Invalid outcome parameter. Must be YES or NO.' });
      }
      parsedOutcome = normalizedOutcome;
    }

    const operatorSource = getOperatorSource(req);
    const result = await globalExecutionEngine.submitOrder({
      symbol: symbol.trim(),
      venue: venue as any,
      direction,
      orderType: orderType || 'MARKET',
      outcome: parsedOutcome,
      size: parsedSize,
      price: price ? parseFloat(price) : undefined,
      stopPrice: stopPrice ? parseFloat(stopPrice) : undefined,
      takeProfitPrice: takeProfitPrice ? parseFloat(takeProfitPrice) : undefined,
      clientOrderId: clientOrderId ? String(clientOrderId).slice(0, 64) : undefined
    });

    globalDbPool.recordOperatorAction('MANUAL_ORDER_SUBMIT', operatorSource, {
      orderId: result.orderId || null,
      symbol: symbol.trim(),
      venue,
      direction,
      orderType: orderType || 'MARKET',
      outcome: parsedOutcome || null,
      size: parsedSize,
      price: price ? parseFloat(price) : null,
      success: result.success,
      message: String(result.message || '').slice(0, 200)
    });

    const status = result.success ? 200 : result.message.includes('[LIVE_TRADING_DISABLED]') ? 403 : 422;
    return res.status(status).json(result);
  } catch (err: any) {
    globalLogger.error(`API order submission exception: ${err.message}`);
    return res.status(500).json({ success: false, message: 'Internal execution processing error' });
  }
});

app.post('/api/kill-switch', requireApiToken, async (req: Request, res: Response) => {
  const { active } = req.body;
  if (typeof active !== 'boolean') {
    return res.status(400).json({ success: false, message: 'Invalid payload: active must be boolean' });
  }
  await globalOrchestrator.setKillSwitch(active, getOperatorSource(req));
  globalTelegramNotifier.sendAlert({
    level: active ? 'CRITICAL' : 'INFO',
    title: active ? 'Kill Switch Activated via API' : 'Kill Switch Deactivated via API',
    details: `Operator changed kill switch state to ${active ? 'ENGAGED' : 'NORMAL'}.`
  });
  return res.json({ success: true, killSwitchActive: active });
});

// -----------------------------------------------------------------------------
// KRAKEN MCP BRIDGE (local kraken-mcp server over stdio, read-only tools only)
// -----------------------------------------------------------------------------
app.get('/api/kraken/mcp/status', async (_req: Request, res: Response) => {
  try {
    await globalKrakenMcp.ensureConnected();
  } catch {
    // The status object carries the connection error.
  }
  res.json(globalKrakenMcp.getStatus());
});

app.get('/api/kraken/mcp/tools', async (_req: Request, res: Response) => {
  try {
    const tools = await globalKrakenMcp.listTools();
    return res.json({ success: true, tools });
  } catch (err: any) {
    return res.status(503).json({ success: false, message: err.message, tools: [] });
  }
});

app.post('/api/kraken/mcp/call', apiRateLimiter(20, 10000), requireApiToken, async (req: Request, res: Response) => {
  const { name, arguments: args } = req.body || {};
  if (typeof name !== 'string' || !/^[a-z0-9_]{1,80}$/.test(name)) {
    return res.status(400).json({ success: false, message: 'Invalid tool name.' });
  }
  if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) {
    return res.status(400).json({ success: false, message: 'Tool arguments must be an object.' });
  }

  try {
    const result = await globalKrakenMcp.callTool(name, args || {});
    if (!result.success) {
      return res.status(result.blocked ? 403 : 422).json(result);
    }
    return res.json(result);
  } catch (err: any) {
    globalLogger.error(`Kraken MCP tool call failed: ${err.message}`);
    return res.status(503).json({ success: false, tool: name, message: err.message || 'Kraken MCP unavailable.' });
  }
});

// Environment Contract Validator
function validateEnvironmentContract() {
  const mode = (process.env.TRADING_MODE || 'PAPER').toUpperCase();
  const liveEnabled = process.env.LIVE_TRADING_ENABLED === 'true';

  globalLogger.info(`[STARTUP_AUDIT] Mode: ${mode} | Live Trading Enabled: ${liveEnabled}`);

  if (!(process.env.API_AUTH_TOKEN || '').trim()) {
    globalLogger.warn('[STARTUP_WARNING] API_AUTH_TOKEN is not set. POST /api/orders, POST /api/kill-switch, and POST /api/kraken/mcp/call are blocked with 503 until it is configured.');
  }

  if (mode === 'LIVE' && !liveEnabled) {
    globalLogger.warn('[STARTUP_WARNING] TRADING_MODE=LIVE requires LIVE_TRADING_ENABLED=true. Live mode and live orders are blocked; server starts in PAPER mode.');
  } else if (liveEnabled && mode !== 'LIVE') {
    globalLogger.warn('[STARTUP_WARNING] LIVE_TRADING_ENABLED=true but TRADING_MODE is not LIVE. Server starts in PAPER mode; switch to LIVE mode explicitly to place live orders.');
  }

  globalOrchestrator.setMode(mode === 'LIVE' && liveEnabled ? 'LIVE' : 'PAPER');

  if (liveEnabled) {
    const statuses = globalVenueRegistry.getAllStatuses();
    const missing = statuses.filter(s => !s.configured).map(s => `${s.venue} (${s.missingVariables.join(', ')})`);
    const configured = statuses.filter(s => s.configured).map(s => s.venue);

    if (missing.length > 0) {
      globalLogger.warn(`[STARTUP_WARNING] Live mode is enabled but credentials are missing for: ${missing.join('; ')}. Live orders for these venues will fail closed with [LIVE_EXECUTION_BLOCKED] until the variables are added.`);
    }
    if (configured.length > 0) {
      globalLogger.info(`[STARTUP_AUDIT] Configured live venues: ${configured.join(', ')}`);
    }
  }
}

// Bootstrap Server & Static Assets
async function bootstrapServer() {
  validateEnvironmentContract();
  await globalDbPool.initialize();

  // Restore the saved live portfolio, then compare it with venue positions and balances.
  const restoredLive = globalPortfolio.restoreLiveSnapshot(globalDbPool.getLivePortfolio());
  if (restoredLive) {
    globalLogger.info(`[STARTUP_RESTORE] Restored live portfolio snapshot: cash=$${restoredLive.restoredCashUsd.toFixed(2)}, positions=${restoredLive.restoredPositions}.`);
  }
  try {
    await reconcileLivePortfolioWithVenues();
  } catch (err: any) {
    globalLogger.error(`[STARTUP_RECONCILIATION] Reconciliation failed; kept restored live state: ${err?.message || String(err)}`);
  }

  // Restore saved PENDING and unconfirmed orders so the worker can check them after restart.
  const restoredOrders = globalExecutionEngine.restoreOrdersFromLedger(globalDbPool.getOrders());
  if (restoredOrders.length > 0) {
    globalLogger.info(`[STARTUP_RESTORE] Restored ${restoredOrders.length} pending or unconfirmed order(s) for reconciliation: ${restoredOrders.map(o => `${o.id} (${o.symbol}, ${o.status})`).join('; ')}`);
  }

  // Start live public venue data feed and pending-order reconciliation worker
  globalLiveVenueFeed.start(10000);
  globalOrderReconciliationWorker.start(10000);

  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa'
    });
    app.use(vite.middlewares);
    globalLogger.info('Mounted Vite HMR middlewares for development.');
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath, { maxAge: '1h', etag: true }));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
    globalLogger.info(`Serving static production assets from ${distPath}`);
  }

  const server = app.listen(PORT, HOST, () => {
    globalLogger.info(`PolyMaster Quantum Server active on http://${HOST}:${PORT}`);
  });

  // Graceful shutdown handling
  const shutdown = (signal: string) => {
    globalLogger.info(`Received ${signal}. Starting graceful shutdown...`);
    globalOrchestrator.stop();
    globalLiveVenueFeed.stop();
    globalOrderReconciliationWorker.stop();
    globalKrakenMcp.disconnect();
    server.close(() => {
      globalLogger.info('HTTP server closed. Exiting process safely.');
      process.exit(0);
    });

    setTimeout(() => {
      globalLogger.error('Forced shutdown due to timeout.');
      process.exit(1);
    }, 10000).unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

// Start the server only when this file is the process entry point, so tests can import app.
const isDirectRun = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === __filename;

if (isDirectRun) {
  bootstrapServer().catch((err) => {
    globalLogger.error(`Server initialization failure: ${err.message}`);
    process.exit(1);
  });
}

export default app;
