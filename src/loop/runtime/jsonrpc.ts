import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';

/** Handler für einen eingehenden Request; der Rückgabewert wird zum `result` der Antwort. */
export type RpcHandler = (params: unknown) => Promise<unknown>;

/** Fehler einer JSON-RPC-Antwort oder des Transports (`-32000`, Verbindung geschlossen). */
export class RpcError extends Error {
  code: number;
  data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
    this.data = data;
  }
}

type Pending = { resolve: (value: never) => void; reject: (error: RpcError) => void };

type Incoming = {
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
};

/**
 * JSON-RPC 2.0 über NDJSON (`backstube.md §2.11.2`): eine Nachricht pro Zeile, ohne eingebettete
 * Zeilenumbrüche. Zeilen, die kein JSON sind, werden verworfen, ohne den Peer zu schließen.
 */
export class RpcPeer {
  readonly closed: Promise<void>;

  private nextId = 1;
  private isClosed = false;
  private readonly output: Writable;
  private readonly pending = new Map<number | string, Pending>();
  private readonly requestHandlers = new Map<string, RpcHandler>();
  private readonly notificationHandlers = new Map<string, (params: unknown) => void>();

  constructor(input: Readable, output: Writable) {
    this.output = output;
    // Schreibfehler (Agent-Prozess tot) dürfen nie als unbehandeltes Event hochkommen.
    output.on('error', () => undefined);
    const lines = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
    lines.on('line', (line) => this.onLine(line));
    this.closed = new Promise<void>((resolve) => {
      lines.on('close', () => {
        this.isClosed = true;
        for (const p of this.pending.values()) p.reject(new RpcError(-32000, 'connection closed'));
        this.pending.clear();
        resolve();
      });
    });
  }

  request<T>(method: string, params: unknown): Promise<T> {
    if (this.isClosed) return Promise.reject(new RpcError(-32000, 'connection closed'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: never) => void, reject });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    this.send({ jsonrpc: '2.0', method, params });
  }

  onRequest(method: string, handler: RpcHandler): void {
    this.requestHandlers.set(method, handler);
  }

  onNotification(method: string, handler: (params: unknown) => void): void {
    this.notificationHandlers.set(method, handler);
  }

  private send(message: object): void {
    if (this.output.destroyed || this.output.writableEnded) return;
    try {
      this.output.write(`${JSON.stringify(message)}\n`);
    } catch {
      // Die Gegenseite ist weg; `closed` meldet das über das Ende von `input`.
    }
  }

  private onLine(line: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof msg !== 'object' || msg === null) return;
    const m = msg as Incoming;
    if (typeof m.method === 'string') {
      if (m.id === undefined || m.id === null) this.notificationHandlers.get(m.method)?.(m.params);
      else void this.answer(m.id, m.method, m.params);
      return;
    }
    if (m.id === undefined || m.id === null) return;
    const pending = this.pending.get(m.id);
    if (!pending) return;
    this.pending.delete(m.id);
    if (m.error)
      pending.reject(new RpcError(m.error.code ?? -32603, m.error.message ?? '', m.error.data));
    else pending.resolve(m.result as never);
  }

  private async answer(id: number | string, method: string, params: unknown): Promise<void> {
    const handler = this.requestHandlers.get(method);
    if (!handler) {
      this.send({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
      return;
    }
    try {
      this.send({ jsonrpc: '2.0', id, result: (await handler(params)) ?? null });
    } catch (error) {
      const code = error instanceof RpcError ? error.code : -32603;
      const message = error instanceof Error ? error.message : String(error);
      const data = error instanceof RpcError ? error.data : undefined;
      this.send({
        jsonrpc: '2.0',
        id,
        error: { code, message, ...(data === undefined ? {} : { data }) },
      });
    }
  }
}
