/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, ChildProcessWithoutNullStreams } from 'node:child_process';
import { globalLogger } from '../observability/logger';

export interface IKrakenMcpTool {
  name: string;
  title?: string;
  description: string;
  readOnly: boolean;
  destructive: boolean;
  callable: boolean;
}

export interface IKrakenMcpCallResult {
  success: boolean;
  tool: string;
  data?: unknown;
  blocked?: boolean;
  message?: string;
}

interface IRawMcpTool {
  name: string;
  title?: string;
  description?: string;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

interface IJsonRpcResponse {
  jsonrpc: '2.0';
  id?: number;
  result?: any;
  error?: { code: number; message: string };
}

const CONNECT_TIMEOUT_MS = 10000;
const CALL_TIMEOUT_MS = 20000;
const RETRY_COOLDOWN_MS = 5000;

/**
 * Minimal MCP client for the local `kraken-mcp` server (kraken-cli, stdio transport).
 * Speaks newline-delimited JSON-RPC 2.0 and only allows read-only tools.
 */
export class KrakenMcpClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private buffer = '';
  private nextId = 1;
  private pending = new Map<number, { resolve: (value: any) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>();
  private connectPromise: Promise<void> | null = null;
  private tools: IRawMcpTool[] = [];
  private serverInfo: { name?: string; version?: string } | null = null;
  private lastError: string | null = null;
  private lastAttempt = 0;
  private connected = false;

  public get command(): string {
    return process.env.KRAKEN_MCP_COMMAND || 'kraken-mcp';
  }

  public get services(): string {
    return process.env.KRAKEN_MCP_SERVICES || 'market,paper';
  }

  public getStatus() {
    return {
      command: this.command,
      services: this.services.split(',').map(s => s.trim()).filter(Boolean),
      connected: this.connected,
      serverInfo: this.serverInfo,
      toolCount: this.tools.length,
      lastError: this.lastError
    };
  }

  public async ensureConnected(): Promise<void> {
    if (this.connected) return;
    if (this.connectPromise) return this.connectPromise;

    // Throttle restarts after a failure so status polls do not spawn a server every time.
    if (this.lastError && Date.now() - this.lastAttempt < RETRY_COOLDOWN_MS) {
      throw new Error(this.lastError);
    }

    this.lastAttempt = Date.now();
    this.connectPromise = this.connect().finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  public async listTools(): Promise<IKrakenMcpTool[]> {
    await this.ensureConnected();
    return this.tools.map(t => ({
      name: t.name,
      title: t.title,
      description: t.description || '',
      readOnly: t.annotations?.readOnlyHint === true,
      destructive: t.annotations?.destructiveHint === true,
      callable: this.isCallable(t)
    }));
  }

  public async callTool(name: string, args: Record<string, unknown>): Promise<IKrakenMcpCallResult> {
    await this.ensureConnected();
    const tool = this.tools.find(t => t.name === name);
    if (!tool) {
      return { success: false, tool: name, blocked: true, message: `Tool not available: ${name}` };
    }
    if (!this.isCallable(tool)) {
      return {
        success: false,
        tool: name,
        blocked: true,
        message: `Tool ${name} is blocked. The bridge only allows read-only Kraken MCP tools.`
      };
    }

    const result = await this.request('tools/call', { name, arguments: args });
    const content = Array.isArray(result?.content) ? result.content : [];
    const text = content
      .filter((part: any) => part && part.type === 'text')
      .map((part: any) => String(part.text))
      .join('\n');

    let data: unknown = result?.structuredContent;
    if (data === undefined && text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }

    if (result?.isError) {
      return { success: false, tool: name, data, message: text || 'Kraken MCP tool returned an error.' };
    }
    return { success: true, tool: name, data };
  }

  public disconnect(): void {
    this.cleanupChild();
    this.lastError = null;
  }

  private isCallable(tool: IRawMcpTool): boolean {
    return tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true;
  }

  private async connect(): Promise<void> {
    this.cleanupChild();
    this.tools = [];
    this.serverInfo = null;
    this.lastError = null;

    try {
      const child = spawn(this.command, ['-s', this.services, '--no-update-check'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, KRAKEN_NO_UPDATE_CHECK: '1' }
      });
      this.child = child;

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => this.onStdout(chunk));
      // The server writes audit and diagnostic logs on stderr; keep draining it.
      child.stderr.resume();
      child.stdin.on('error', () => {
        // The exit/error handler updates the status.
      });
      child.on('error', (err: Error) => {
        if (this.child === child) {
          this.child = null;
          this.connected = false;
        }
        const message = `Failed to start Kraken MCP server (${this.command}): ${err.message}`;
        this.lastError = message;
        this.rejectPending(message);
      });
      child.on('exit', (code, signal) => {
        if (this.child !== child) return;
        this.child = null;
        this.connected = false;
        const message = `Kraken MCP server stopped (${signal || `exit code ${code}`}).`;
        this.lastError = message;
        this.rejectPending(message);
      });

      const initResult = await this.request(
        'initialize',
        {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'polymaster-quantum', version: '3.4.2' }
        },
        CONNECT_TIMEOUT_MS
      );
      this.serverInfo = initResult?.serverInfo ?? null;
      this.notify('notifications/initialized');

      const listResult = await this.request('tools/list', {}, CONNECT_TIMEOUT_MS);
      this.tools = Array.isArray(listResult?.tools) ? listResult.tools : [];
      this.connected = true;
      this.lastError = null;
      globalLogger.info(`Kraken MCP connected: ${this.tools.length} tools from ${this.serverInfo?.name || 'kraken-mcp'} ${this.serverInfo?.version || ''}`.trim());
    } catch (err: any) {
      const message = err?.message || 'Kraken MCP connection failed';
      this.lastError = message;
      this.cleanupChild();
      throw new Error(message);
    }
  }

  private request(method: string, params: Record<string, unknown>, timeoutMs: number = CALL_TIMEOUT_MS): Promise<any> {
    return new Promise((resolve, reject) => {
      const child = this.child;
      if (!child || !child.stdin.writable) {
        reject(new Error('Kraken MCP server is not running.'));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Kraken MCP request timed out: ${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  private notify(method: string, params?: Record<string, unknown>): void {
    const child = this.child;
    if (!child || !child.stdin.writable) return;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }) + '\n');
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    let newline = this.buffer.indexOf('\n');
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      newline = this.buffer.indexOf('\n');
      if (!line) continue;

      try {
        const message = JSON.parse(line) as IJsonRpcResponse;
        if (typeof message.id !== 'number') continue;
        const callback = this.pending.get(message.id);
        if (!callback) continue;
        this.pending.delete(message.id);
        clearTimeout(callback.timer);
        if (message.error) {
          callback.reject(new Error(message.error.message || 'Kraken MCP returned an error.'));
        } else {
          callback.resolve(message.result);
        }
      } catch {
        // Ignore lines that are not JSON-RPC responses.
      }
    }
  }

  private rejectPending(message: string): void {
    for (const callback of this.pending.values()) {
      clearTimeout(callback.timer);
      callback.reject(new Error(message));
    }
    this.pending.clear();
  }

  private cleanupChild(): void {
    const child = this.child;
    this.child = null;
    this.connected = false;
    this.buffer = '';
    if (child) {
      child.removeAllListeners();
      child.stdout.removeAllListeners();
      try {
        child.kill();
      } catch {
        // Process already stopped.
      }
    }
  }
}

export const globalKrakenMcp = new KrakenMcpClient();
