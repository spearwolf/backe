import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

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
    // Zeilen werden ausschließlich an `\n` getrennt: `node:readline` trennte auch an U+2028/U+2029,
    // die `JSON.stringify` in Strings unescaped lässt, und würde gültige Nachrichten zerreißen.
    const decoder = new StringDecoder('utf8');
    let buffer = '';
    const flushLines = (final: boolean) => {
      let i = buffer.indexOf('\n');
      while (i >= 0) {
        this.onLine(buffer.slice(0, i).replace(/\r$/, ''));
        buffer = buffer.slice(i + 1);
        i = buffer.indexOf('\n');
      }
      if (final && buffer.length > 0) this.onLine(buffer.replace(/\r$/, ''));
    };
    input.on('data', (chunk: Buffer | string) => {
      buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      flushLines(false);
    });
    this.closed = new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        buffer += decoder.end();
        flushLines(true);
        this.isClosed = true;
        for (const p of this.pending.values()) p.reject(new RpcError(-32000, 'connection closed'));
        this.pending.clear();
        resolve();
      };
      input.on('end', finish);
      input.on('close', finish);
    });
  }

  request<T>(method: string, params: unknown): Promise<T> {
    if (this.isClosed || this.outputDead()) {
      return Promise.reject(new RpcError(-32000, 'connection closed'));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: never) => void, reject });
      if (!this.send({ jsonrpc: '2.0', id, method, params })) {
        this.pending.delete(id);
        reject(new RpcError(-32000, 'connection closed'));
      }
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

  private outputDead(): boolean {
    return this.output.destroyed || this.output.writableEnded;
  }

  /** Schreibt eine Zeile; `false`, wenn der Output tot ist oder das Schreiben sofort scheiterte. */
  private send(message: object): boolean {
    if (this.outputDead()) return false;
    try {
      this.output.write(`${JSON.stringify(message)}\n`);
      return true;
    } catch {
      return false;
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
      if (m.id === undefined || m.id === null) this.dispatchNotification(m.method, m.params);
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

  /** Ein werfender Notification-Handler darf weder den Prozess noch das Lesen der Leitung treffen. */
  private dispatchNotification(method: string, params: unknown): void {
    try {
      Promise.resolve(this.notificationHandlers.get(method)?.(params)).catch(() => undefined);
    } catch {
      // Notifications haben keine Antwort, an die ein Fehler gehen könnte.
    }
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
